import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { loadState, saveState } from '../state.mjs';
import { ProviderError, makeProviders, selectProviders, ProviderChain } from '../providers.mjs';
import { tmpDir } from './helpers.mjs';

const ENV = { GEMINI_TOKEN: 'g', CLOUDFLARE_ACCOUNT_ID: 'acc', CLOUDFLARE_API_TOKEN: 'cf' };
const NOW = new Date('2026-12-06T15:00:00Z');

const json = (body, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const geminiOk = text => json({ candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }] });
const workersOk = text => json({ success: true, result: { response: text } });

/** fetch stub routing by host; handlers: { gemini, workers, groq } -> () => Response */
function fakeFetch(handlers) {
    const calls = [];
    const fetchImpl = async (url, init) => {
        const host = new URL(url).hostname;
        const name = host.includes('googleapis') ? 'gemini' : host.includes('cloudflare') ? 'workers'
            : host.includes('mistral') ? 'mistral' : host.includes('openrouter') ? 'openrouter' : 'groq';
        calls.push({ name, url, body: init?.body ? JSON.parse(init.body) : null, headers: init?.headers });
        return handlers[name]();
    };
    return { fetchImpl, calls };
}

test('state: missing file is an empty state and saves round-trip', () => {
    const file = path.join(tmpDir(), 'state.json');
    assert.deepEqual(loadState(file), { providers: {}, attempts: {} });
    saveState(file, { providers: { gemini: { day: '2026-12-06', calls: 2, exhaustedUntil: null } }, attempts: { A: 1 } });
    assert.equal(loadState(file).attempts.A, 1);
});

test('makeProviders keeps only providers with credentials, in order', () => {
    const all = { ...ENV, MISTRAL_API_KEY: 'm', GROQ_API_KEY: 'q', OPENROUTER_API_KEY: 'o' };
    // Best free models first; Workers AI last, its daily allowance is shared with avatar generation
    assert.deepEqual(makeProviders(all).map(p => p.name), ['gemini', 'mistral', 'groq', 'openrouter', 'workers-ai']);
    assert.deepEqual(makeProviders({ CLOUDFLARE_ACCOUNT_ID: 'a', CLOUDFLARE_API_TOKEN: 'b' }).map(p => p.name), ['workers-ai']);
});

test('gemini request asks for JSON with safety filters off', async () => {
    const { fetchImpl, calls } = fakeFetch({ gemini: () => geminiOk('[]') });
    const [gemini] = makeProviders({ GEMINI_TOKEN: 'g' }, fetchImpl);
    assert.equal(await gemini.complete('hi'), '[]');
    assert.match(calls[0].url, /models\/gemini-flash-lite-latest:generateContent\?key=g$/);
    assert.equal(calls[0].body.generationConfig.responseMimeType, 'application/json');
    assert.ok(calls[0].body.safetySettings.every(s => s.threshold === 'BLOCK_NONE'));
});

test('gemini safety block is a refusal', async () => {
    const { fetchImpl } = fakeFetch({ gemini: () => json({ promptFeedback: { blockReason: 'PROHIBITED_CONTENT' } }) });
    const [gemini] = makeProviders({ GEMINI_TOKEN: 'g' }, fetchImpl);
    await assert.rejects(gemini.complete('x'), e => e instanceof ProviderError && e.kind === 'refused');
});

test('chain: 429 falls back and marks the provider exhausted until midnight UTC', async () => {
    const { fetchImpl } = fakeFetch({ gemini: () => json({}, 429), workers: () => workersOk('ok') });
    const state = loadState(path.join(tmpDir(), 's.json'));
    const chain = new ProviderChain(makeProviders(ENV, fetchImpl), state, () => NOW);
    assert.deepEqual(await chain.run('p'), { provider: 'workers-ai', text: 'ok' });
    assert.equal(state.providers.gemini.exhaustedUntil, '2026-12-07T00:00:00.000Z');
    assert.equal(state.providers['workers-ai'].calls, 1);
    assert.equal(state.providers.gemini.calls, 0);
});

test('chain: retry-after sets a shorter exhaustion', async () => {
    const { fetchImpl } = fakeFetch({ gemini: () => json({}, 429, { 'retry-after': '60' }), workers: () => workersOk('ok') });
    const state = { providers: {}, attempts: {} };
    await new ProviderChain(makeProviders(ENV, fetchImpl), state, () => NOW).run('p');
    assert.equal(state.providers.gemini.exhaustedUntil, '2026-12-06T15:01:00.000Z');
});

test('chain: invalid key skips the provider for this run only', async () => {
    const { fetchImpl, calls } = fakeFetch({ gemini: () => json({}, 401), workers: () => workersOk('ok') });
    const state = { providers: {}, attempts: {} };
    const chain = new ProviderChain(makeProviders(ENV, fetchImpl), state, () => NOW);
    await chain.run('p');
    await chain.run('p');
    assert.equal(calls.filter(c => c.name === 'gemini').length, 1);
    assert.equal(state.providers.gemini?.exhaustedUntil ?? null, null);
});

test('chain: provider at its daily cap is skipped; a new day resets the count', async () => {
    const { fetchImpl, calls } = fakeFetch({ gemini: () => geminiOk('g'), workers: () => workersOk('w') });
    const providers = makeProviders(ENV, fetchImpl);
    const cap = providers[0].dailyCap;
    const state = { providers: { gemini: { day: '2026-12-06', calls: cap, exhaustedUntil: null } }, attempts: {} };
    assert.equal((await new ProviderChain(providers, state, () => NOW).run('p')).provider, 'workers-ai');
    const tomorrow = new Date('2026-12-07T01:00:00Z');
    assert.equal((await new ProviderChain(providers, state, () => tomorrow).run('p')).provider, 'gemini');
    assert.equal(state.providers.gemini.calls, 1);
    assert.equal(calls.length, 2);
});

test('chain: every provider down is an "all providers unavailable" quota error', async () => {
    const { fetchImpl } = fakeFetch({ gemini: () => json({}, 429), workers: () => json({}, 429), groq: () => json({}, 429) });
    const chain = new ProviderChain(makeProviders({ ...ENV, GROQ_API_KEY: 'q' }, fetchImpl), { providers: {}, attempts: {} }, () => NOW);
    await assert.rejects(chain.run('p'), e => e.kind === 'quota' && /all providers unavailable/.test(e.message));
});

test('chain: refusal is rethrown with the provider name; skip excludes providers', async () => {
    const { fetchImpl } = fakeFetch({ gemini: () => json({ promptFeedback: { blockReason: 'SAFETY' } }), workers: () => workersOk('w') });
    const chain = new ProviderChain(makeProviders(ENV, fetchImpl), { providers: {}, attempts: {} }, () => NOW);
    await assert.rejects(chain.run('p'), e => e.kind === 'refused' && e.provider === 'gemini');
    assert.equal((await chain.run('p', { skip: new Set(['gemini']) })).provider, 'workers-ai');
});

test('chain: server error tries the next provider', async () => {
    const { fetchImpl } = fakeFetch({ gemini: () => json({}, 500), workers: () => workersOk('w') });
    const chain = new ProviderChain(makeProviders(ENV, fetchImpl), { providers: {}, attempts: {} }, () => NOW);
    assert.equal((await chain.run('p')).provider, 'workers-ai');
});

test('chain: a Gemini 429 with a retry delay in the body waits only that long', async () => {
    const body = { error: { code: 429, details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '37s' }] } };
    const { fetchImpl } = fakeFetch({ gemini: () => json(body, 429), workers: () => workersOk('ok') });
    const state = { providers: {}, attempts: {} };
    await new ProviderChain(makeProviders(ENV, fetchImpl), state, () => NOW).run('p');
    assert.equal(state.providers.gemini.exhaustedUntil, '2026-12-06T15:00:37.000Z');
});

test('gemini tries the next model when one is overloaded', async () => {
    let n = 0;
    const { fetchImpl, calls } = fakeFetch({ gemini: () => (n++ === 0 ? json({ error: { code: 503 } }, 503) : geminiOk('[]')) });
    const [gemini] = makeProviders({ GEMINI_TOKEN: 'g' }, fetchImpl);
    assert.equal(await gemini.complete('hi'), '[]');
    assert.deepEqual(calls.map(c => c.url.match(/models\/([^:]+):/)[1]), ['gemini-flash-lite-latest', 'gemini-flash-latest']);

    const custom = fakeFetch({ gemini: () => json({}, 429) });
    const [only] = makeProviders({ GEMINI_TOKEN: 'g', GEMINI_MODEL: 'a, b' }, custom.fetchImpl);
    await assert.rejects(only.complete('hi'), e => e.kind === 'quota');
    assert.deepEqual(custom.calls.map(c => c.url.match(/models\/([^:]+):/)[1]), ['a', 'b']);
});

test('mistral and openrouter use the OpenAI chat format', async () => {
    const ok = text => json({ choices: [{ message: { content: text } }] });
    const { fetchImpl, calls } = fakeFetch({ mistral: () => ok('m'), openrouter: () => ok('o') });
    const [mistral, openrouter] = makeProviders({ MISTRAL_API_KEY: 'mk', OPENROUTER_API_KEY: 'ok' }, fetchImpl);
    assert.equal(await mistral.complete('p'), 'm');
    assert.equal(await openrouter.complete('p'), 'o');
    assert.equal(calls[0].url, 'https://api.mistral.ai/v1/chat/completions');
    assert.equal(calls[0].headers.authorization, 'Bearer mk');
    assert.equal(calls[0].body.model, 'mistral-small-latest');
    assert.deepEqual(calls[0].body.response_format, { type: 'json_object' });
    assert.equal(calls[1].url, 'https://openrouter.ai/api/v1/chat/completions');
    assert.equal(calls[1].body.model, 'openrouter/free');

    const groq = fakeFetch({ groq: () => ok('g') });
    await makeProviders({ GROQ_API_KEY: 'q' }, groq.fetchImpl)[0].complete('p');
    assert.equal(groq.calls[0].body.model, 'openai/gpt-oss-120b');
});

test('selectProviders keeps only the requested provider', () => {
    const providers = makeProviders({ ...ENV, GROQ_API_KEY: 'q' });
    assert.deepEqual(selectProviders(providers, 'groq').map(p => p.name), ['groq']);
    assert.deepEqual(selectProviders(providers, '').map(p => p.name), ['gemini', 'groq', 'workers-ai']);
    assert.deepEqual(selectProviders(providers, 'all').length, 3);
    assert.throws(() => selectProviders(providers, 'mistral'), /mistral.*available: gemini, groq, workers-ai/);
});

test('chain: a key without billing (402) is skipped for the run like an invalid key', async () => {
    const { fetchImpl, calls } = fakeFetch({ gemini: () => json({}, 402), workers: () => workersOk('ok') });
    const chain = new ProviderChain(makeProviders(ENV, fetchImpl), { providers: {}, attempts: {} }, () => NOW);
    await chain.run('p');
    await chain.run('p');
    assert.equal(calls.filter(c => c.name === 'gemini').length, 1);
});
