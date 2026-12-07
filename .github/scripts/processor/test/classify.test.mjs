import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeCategories, buildPrompt, parseAnalyses, classifyEntries } from '../classify.mjs';
import { ProviderError } from '../providers.mjs';

const CATEGORIES = [
    { name: 'Rating', description: 'r', required: true, nsfw_only: false, tags: { general: ['SFW'], nsfw: ['NSFW'] } },
    { name: 'Personality', description: 'p', required: false, nsfw_only: false, tags: { general: ['Kind', 'Shy', 'Brave'], nsfw: ['Lewd'] } }
];

const analysis = (id, extra = {}) => ({
    id, name: `F${id}`, rating: 'sfw', charState: 'valid', needsManualReview: false, description: `d${id}`,
    stateReason: null, categories: { Personality: ['kind'] }, imagePrompt: 'a person', ...extra
});
const entry = i => ({ folder: `F${i} by x`, character: { name: `F${i}`, roleInstruction: `{{char}} is ${'x'.repeat(10)} with {{user}}` } });

/** Chain stub: answer(prompt) returns the text, or throws a ProviderError. */
function fakeChain(answer) {
    const prompts = [];
    return {
        prompts,
        async run(prompt, { skip = new Set() } = {}) {
            prompts.push({ prompt, skip: [...skip] });
            return { provider: 'fake', text: await answer(prompt, skip) };
        }
    };
}
const idsIn = prompt => [...prompt.matchAll(/"id": (\d+)/g)].map(m => Number(m[1]));
/** The answer a well-behaved provider gives: one analysis per character sent, echoing id and name */
const answer = (prompt, extra = () => ({})) => JSON.stringify([...prompt.matchAll(/"id": (\d+),\s*"name": "([^"]*)"/g)]
    .map(m => analysis(Number(m[1]), { name: m[2], ...extra(Number(m[1])) })));

test('summarizeCategories puts the most used tags first and fills from categories.json', () => {
    const manifests = [{ categories: { Personality: ['brave', 'Shy'] } }, { categories: { personality: ['Brave'] } }];
    const summary = summarizeCategories(CATEGORIES, manifests, 2);
    const personality = summary.find(c => c.name === 'Personality');
    assert.deepEqual(personality.tags, ['Brave', 'Shy']);
    assert.deepEqual(summarizeCategories(CATEGORIES, [], 2).find(c => c.name === 'Personality').tags, ['Kind', 'Shy']);
    assert.equal(summary.find(c => c.name === 'Rating').required, true);
});

test('buildPrompt lists every character by id, replaces placeholders and truncates', () => {
    const long = { folder: 'L', character: { name: 'Long', roleInstruction: 'y'.repeat(9000), userCharacter: { name: 'Bob' } } };
    const prompt = buildPrompt([entry(0), long], summarizeCategories(CATEGORIES, []));
    assert.deepEqual(idsIn(prompt), [0, 1]);
    assert.match(prompt, /F0 is x+ with User/);
    assert.ok(!prompt.includes('y'.repeat(6001)));
    assert.match(prompt, /imagePrompt/);
});

test('parseAnalyses accepts fenced JSON, a wrapper object and ignores bad items', () => {
    const fenced = '```json\n' + JSON.stringify([analysis(0), analysis(1, { rating: ['NSFW'] })]) + '\n```';
    const parsed = parseAnalyses(fenced, ['F0', 'F1']);
    assert.equal(parsed.size, 2);
    assert.equal(parsed.get(1).rating, 'nsfw');

    const wrapped = parseAnalyses(JSON.stringify({ characters: [analysis(0), analysis(7), { id: 1 }, analysis(0, { description: 'dup' })] }), ['F0', 'F1', 'F2']);
    assert.deepEqual([...wrapped.keys()], [0]);
    assert.equal(wrapped.get(0).description, 'd0');

    assert.equal(parseAnalyses('not json', ['F0']).size, 0);
    assert.equal(parseAnalyses(JSON.stringify([analysis(0, { name: ' f0 ' })]), ['F0']).size, 1, 'name compared loosely');
});

test('classifyEntries batches and maps results by folder', async () => {
    const chain = fakeChain(prompt => answer(prompt));
    const results = await classifyEntries([0, 1, 2, 3, 4, 5].map(entry), chain, [], 5);
    assert.equal(chain.prompts.length, 2);
    assert.equal(results.get('F5 by x').analysis.description, 'd0');
    assert.equal(results.get('F5 by x').provider, 'fake');
});

test('classifyEntries isolates a refusal and sends the refused one to the other providers', async () => {
    const chain = fakeChain((prompt, skip) => {
        const ids = idsIn(prompt);
        if (prompt.includes('F3 is')) throw new ProviderError('refused', 'blocked', { provider: skip.size ? 'other' : 'gemini' });
        return answer(prompt);
    });
    const results = await classifyEntries([0, 1, 2, 3, 4].map(entry), chain, [], 5);
    assert.deepEqual(results.get('F3 by x'), { refused: true });
    for (const i of [0, 1, 2, 4]) assert.equal(results.get(`F${i} by x`).analysis.charState, 'valid');
    // 1 batch + 5 single calls + retries of F3 with the refusing providers skipped
    assert.deepEqual(chain.prompts.filter(p => p.prompt.includes('F3 is')).map(p => p.skip), [[], [], ['gemini'], ['gemini', 'other']]);
});

test('classifyEntries leaves characters missing from the answer pending', async () => {
    const chain = fakeChain(prompt => JSON.stringify(JSON.parse(answer(prompt)).slice(0, 4)));
    const results = await classifyEntries([0, 1, 2, 3, 4].map(entry), chain, [], 5);
    assert.deepEqual(results.get('F4 by x'), { pending: true });
    assert.equal(results.get('F3 by x').analysis.description, 'd3');
});

test('classifyEntries stops and leaves the rest pending when every provider is down', async () => {
    let calls = 0;
    const chain = fakeChain(prompt => {
        if (calls++ > 0) throw new ProviderError('quota', 'all providers unavailable');
        return answer(prompt);
    });
    const results = await classifyEntries([0, 1, 2, 3, 4, 5, 6].map(entry), chain, [], 5);
    assert.equal(results.get('F0 by x').analysis.charState, 'valid');
    assert.deepEqual(results.get('F6 by x'), { pending: true });
    assert.equal(calls, 2);
});

test('classifyEntries retries an unusable answer on the next provider', async () => {
    const chain = {
        skips: [],
        async run(prompt, { skip = new Set() } = {}) {
            this.skips.push([...skip]);
            return skip.has('bad') ? { provider: 'good', text: answer(prompt) } : { provider: 'bad', text: 'oops' };
        }
    };
    const results = await classifyEntries([entry(0)], chain, [], 5);
    assert.equal(results.get('F0 by x').provider, 'good');
    assert.deepEqual(chain.skips, [[], ['bad']]);
});

test('an answer with renumbered ids is not applied to the wrong characters', async () => {
    // Counts from 1: id 1 carries F0's analysis, and so on
    const chain = fakeChain(prompt => JSON.stringify(JSON.parse(answer(prompt)).map(a => ({ ...a, id: a.id + 1 }))));
    const results = await classifyEntries([0, 1, 2].map(entry), chain, [], 5);
    for (const i of [0, 1, 2]) assert.deepEqual(results.get(`F${i} by x`), { pending: true });
});

test('one unusable answer does not stop the rest of the run', async () => {
    let calls = 0;
    const chain = {
        async run(prompt, { skip = new Set() } = {}) {
            calls++;
            if (skip.size) throw new ProviderError('quota', 'all providers unavailable');
            return { provider: 'only', text: calls === 1 ? '[{"id": 0' : answer(prompt) };
        }
    };
    const results = await classifyEntries([0, 1, 2, 3, 4, 5].map(entry), chain, [], 5);
    assert.deepEqual(results.get('F0 by x'), { pending: true });
    assert.equal(results.get('F5 by x').analysis.charState, 'valid');
});

test('buildPrompt tells the AI to leave out categories instead of using Unspecified', () => {
    assert.match(buildPrompt([entry(0)], []), /Leave a category out[^\n]*never use "Unspecified"/);
});
