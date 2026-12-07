/**
 * Free text-generation providers, best models first:
 * Gemini -> Mistral -> Groq -> OpenRouter (:free models) -> Workers AI.
 * Workers AI goes last because its daily allowance also pays for the
 * generated avatars.
 *
 * Free limits change without notice, so the chain reacts to errors instead of
 * trusting fixed numbers: a 429 marks the provider exhausted (until
 * retry-after, or the next UTC midnight) and the next one is tried. dailyCap
 * is only a safety net below the published limits. Providers without
 * credentials are left out.
 */

export class ProviderError extends Error {
    /** kind: 'quota' | 'refused' | 'auth' | 'error' */
    constructor(kind, message, { retryAfter, provider } = {}) {
        super(message);
        this.kind = kind;
        this.retryAfter = retryAfter;
        this.provider = provider;
    }
}

const BLOCKED_FINISH = new Set(['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST', 'SPII']);

async function post(fetchImpl, name, url, headers, body) {
    let response;
    try {
        response = await fetchImpl(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...headers },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(120_000)
        });
    } catch (error) {
        throw new ProviderError('error', `${name}: ${error.message}`);
    }
    if (response.status === 429) {
        // Gemini puts the delay in the body (RetryInfo.retryDelay: "37s") instead of a header
        const body = await response.json().catch(() => null);
        const retryDelay = [].concat(body?.error?.details ?? []).find(d => d?.retryDelay)?.retryDelay;
        const retryAfter = Number(response.headers.get('retry-after')) || parseFloat(retryDelay) || undefined;
        throw new ProviderError('quota', `${name}: 429`, { retryAfter });
    }
    // 402: the key works but the account has no API plan (Mistral without billing)
    if ([401, 402, 403].includes(response.status)) throw new ProviderError('auth', `${name}: ${response.status}`);
    if (!response.ok) throw new ProviderError('error', `${name}: HTTP ${response.status} ${(await response.text()).slice(0, 200)}`);
    return response.json();
}

function gemini(env, fetchImpl) {
    // GEMINI_MODEL: comma-separated; an overloaded (503), slow or rate-limited model falls back to the
    // next. Flash-Lite first: Flash timed out on the batch prompt in the first runs (2026-12-07)
    const models = (env.GEMINI_MODEL || 'gemini-flash-lite-latest,gemini-flash-latest').split(',').map(m => m.trim()).filter(Boolean);
    const categories = ['HARASSMENT', 'HATE_SPEECH', 'SEXUALLY_EXPLICIT', 'DANGEROUS_CONTENT'];

    async function ask(model, prompt) {
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${env.GEMINI_TOKEN}`;
        const data = await post(fetchImpl, 'gemini', url, {}, {
            contents: [{ role: 'user', parts: [{ text: prompt }] }],
            generationConfig: { responseMimeType: 'application/json' },
            safetySettings: categories.map(c => ({ category: `HARM_CATEGORY_${c}`, threshold: 'BLOCK_NONE' }))
        });
        const candidate = data.candidates?.[0];
        if (data.promptFeedback?.blockReason || BLOCKED_FINISH.has(candidate?.finishReason)) {
            throw new ProviderError('refused', `gemini: blocked (${data.promptFeedback?.blockReason || candidate?.finishReason})`);
        }
        const text = candidate?.content?.parts?.map(p => p.text ?? '').join('') ?? '';
        if (!text.trim()) throw new ProviderError('error', 'gemini: empty response');
        return text;
    }

    return {
        name: 'gemini',
        dailyCap: 200,
        async complete(prompt) {
            let lastError;
            for (const model of models) {
                try {
                    return await ask(model, prompt);
                } catch (error) {
                    if (error.kind !== 'quota' && error.kind !== 'error') throw error;
                    console.warn(`    gemini ${model}: ${error.message.split('\n')[0]}`);
                    lastError = error;
                }
            }
            throw lastError;
        }
    };
}

function workersAi(env, fetchImpl) {
    const model = env.WORKERS_AI_TEXT_MODEL || '@cf/meta/llama-3.3-70b-instruct-fp8-fast';
    return {
        name: 'workers-ai',
        dailyCap: 300,
        async complete(prompt) {
            const url = `https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/ai/run/${model}`;
            const data = await post(fetchImpl, 'workers-ai', url, { authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}` }, {
                messages: [{ role: 'user', content: prompt }],
                max_tokens: 4096
            });
            const response = data.result?.response;
            // Some models return already-parsed JSON
            const text = typeof response === 'string' ? response : response == null ? '' : JSON.stringify(response);
            if (!text.trim()) throw new ProviderError('error', 'workers-ai: empty response');
            return text;
        }
    };
}

/** Any provider with the OpenAI chat completions API (Mistral, Groq, OpenRouter). */
function openAiChat(fetchImpl, { name, url, key, model, dailyCap }) {
    return {
        name,
        dailyCap,
        async complete(prompt) {
            const data = await post(fetchImpl, name, url, { authorization: `Bearer ${key}` },
                { model, messages: [{ role: 'user', content: prompt }], response_format: { type: 'json_object' } });
            const text = data.choices?.[0]?.message?.content ?? '';
            if (!text.trim()) throw new ProviderError('error', `${name}: empty response`);
            return text;
        }
    };
}

/** Providers that have credentials, in fallback order. */
export function makeProviders(env, fetchImpl = fetch) {
    const providers = [];
    if (env.GEMINI_TOKEN) providers.push(gemini(env, fetchImpl));
    if (env.MISTRAL_API_KEY) providers.push(openAiChat(fetchImpl, {
        name: 'mistral', url: 'https://api.mistral.ai/v1/chat/completions', key: env.MISTRAL_API_KEY,
        model: env.MISTRAL_MODEL || 'mistral-small-latest', dailyCap: 500
    }));
    if (env.GROQ_API_KEY) providers.push(openAiChat(fetchImpl, {
        name: 'groq', url: 'https://api.groq.com/openai/v1/chat/completions', key: env.GROQ_API_KEY,
        model: env.GROQ_MODEL || 'openai/gpt-oss-120b', dailyCap: 500
    }));
    // Free models allow 50 requests a day (failed ones count too); openrouter/free picks an available free model
    if (env.OPENROUTER_API_KEY) providers.push(openAiChat(fetchImpl, {
        name: 'openrouter', url: 'https://openrouter.ai/api/v1/chat/completions', key: env.OPENROUTER_API_KEY,
        model: env.OPENROUTER_MODEL || 'openrouter/free', dailyCap: 45
    }));
    if (env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_API_TOKEN) providers.push(workersAi(env, fetchImpl));
    return providers;
}

/** Only the named provider ('' or 'all': every one), for testing a single key. */
export function selectProviders(providers, name) {
    if (!name || name === 'all') return providers;
    const selected = providers.filter(p => p.name === name);
    if (!selected.length) throw new Error(`provider ${name} has no key; available: ${providers.map(p => p.name).join(', ')}`);
    return selected;
}

const utcDay = date => date.toISOString().slice(0, 10);
const nextUtcMidnight = date => new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1));

export class ProviderChain {
    #providers;
    #state;
    #now;
    #disabled = new Set();   // invalid credentials: skipped for this run only

    constructor(providers, state, now = () => new Date()) {
        this.#providers = providers;
        this.#state = state;
        this.#now = now;
    }

    #usage(name) {
        const today = utcDay(this.#now());
        const usage = this.#state.providers[name] ??= { day: today, calls: 0, exhaustedUntil: null };
        if (usage.day !== today) Object.assign(usage, { day: today, calls: 0 });
        return usage;
    }

    /** Providers that can be called right now. */
    available() {
        const now = this.#now();
        return this.#providers.filter(p => {
            if (this.#disabled.has(p.name)) return false;
            const usage = this.#usage(p.name);
            if (usage.exhaustedUntil && new Date(usage.exhaustedUntil) > now) return false;
            return usage.calls < p.dailyCap;
        });
    }

    /**
     * First provider that answers. A refusal is rethrown (the caller isolates
     * the character that caused it); quota, auth and other errors move on.
     */
    async run(prompt, { skip = new Set() } = {}) {
        for (const provider of this.available().filter(p => !skip.has(p.name))) {
            try {
                const text = await provider.complete(prompt);
                this.#usage(provider.name).calls++;
                return { provider: provider.name, text };
            } catch (error) {
                const kind = error instanceof ProviderError ? error.kind : 'error';
                console.warn(`    ${provider.name}: ${error.message}`);
                if (kind === 'refused') {
                    this.#usage(provider.name).calls++;
                    throw Object.assign(error, { provider: provider.name });
                }
                if (kind === 'quota') {
                    const now = this.#now();
                    const until = error.retryAfter ? new Date(now.getTime() + error.retryAfter * 1000) : nextUtcMidnight(now);
                    this.#usage(provider.name).exhaustedUntil = until.toISOString();
                }
                if (kind === 'auth') this.#disabled.add(provider.name);
            }
        }
        throw new ProviderError('quota', 'all providers unavailable');
    }
}
