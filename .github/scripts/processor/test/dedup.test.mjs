import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { normalizeText, dedupKeys, KnownIndex, fileIdFromShareUrl, buildKnownIndex } from '../dedup.mjs';
import { tmpDir, writeQueueFolder, writeDbFolder, writeFile } from './helpers.mjs';

test('normalizeText ignores case and whitespace', () => {
    assert.equal(normalizeText('  Hello\nWorld '), 'hello world');
    assert.equal(dedupKeys({ roleInstruction: '  Hello\nWorld ' }).role, dedupKeys({ roleInstruction: 'hello world' }).role);
});

test('dedupKeys leaves out empty values', () => {
    assert.deepEqual(dedupKeys({ roleInstruction: '   ', fileId: '', name: 'A' }), {});
    assert.equal(dedupKeys({ fileId: 'ABC.gz' }).file, 'abc');
});

test('fileIdFromShareUrl extracts the file id', () => {
    assert.equal(fileIdFromShareUrl('https://perchance.org/ai-character-chat?data=A~ABC123.gz'), 'abc123');
    assert.equal(fileIdFromShareUrl('https://example.com'), null);
});

test('KnownIndex matches content before name and author', () => {
    const index = new KnownIndex();
    index.add(dedupKeys({ roleInstruction: 'text', name: 'Emily', author: 'x' }), 'ref-a');
    assert.deepEqual(index.match(dedupKeys({ roleInstruction: 'TEXT', name: 'Emily', author: 'x' })), { ref: 'ref-a', by: 'role' });
    assert.deepEqual(index.match(dedupKeys({ roleInstruction: 'other', name: 'emily', author: 'X' })), { ref: 'ref-a', by: 'nameAuthor' });
    assert.equal(index.match({}), null);
    assert.equal(index.size, 1);
});

test('buildKnownIndex reads database manifests and every scraper metadata entry', async () => {
    const root = tmpDir();
    const dbRoot = path.join(root, 'db');
    const queueRoot = path.join(root, 'queue');
    writeDbFolder(dbRoot, 'sfw', 'Asoda by s4pph1r3', { name: 'Asoda', author: 's4pph1r3', fileId: 'aaa', fileHash: 'sha-a', roleInstruction: 'Asoda text' });
    writeQueueFolder(path.join(queueRoot, 'scrape/perchance_comments/Discarded/Emily by b'), {
        name: 'Emily', author: 'b',
        versions: [
            { fileId: 'old1', fileHash: 'sha-old', character: { name: 'Emily', roleInstruction: 'old text' } },
            { fileId: 'new1', fileHash: 'sha-new', character: { name: 'Emily', roleInstruction: 'Emily text' } }
        ]
    });
    writeQueueFolder(path.join(queueRoot, 'scrape/perchance_comments/Raw/Zed by c'), {
        name: 'Zed', author: 'c', versions: [{ fileId: 'zzz', character: { name: 'Zed', roleInstruction: 'Zed text' } }]
    });

    const index = await buildKnownIndex({ dbRoot, queueRoot, includeRaw: false });
    assert.equal(index.match({ file: 'old1' })?.by, 'file');
    assert.equal(index.match({ sha: 'sha-new' })?.by, 'sha');
    assert.equal(index.match(dedupKeys({ roleInstruction: 'emily TEXT' }))?.by, 'role');
    assert.equal(index.match(dedupKeys({ roleInstruction: 'asoda text' }))?.ref, 'ai-character-chat/characters/sfw/Asoda by s4pph1r3');
    assert.equal(index.match({ file: 'zzz' }), null, 'Raw is skipped unless includeRaw');

    const withRaw = await buildKnownIndex({ queueRoot, includeRaw: true });
    assert.equal(withRaw.match({ file: 'zzz' })?.ref, 'scrape/perchance_comments/Raw/Zed by c');
});

test('buildKnownIndex skips Discarded duplicates: they are copies of a character indexed elsewhere', async () => {
    const queueRoot = tmpDir();
    const dir = path.join(queueRoot, 'scrape/perchance_comments/Discarded/Copy by z');
    writeQueueFolder(dir, { name: 'Copy', author: 'z', versions: [{ fileId: 'c1', character: { roleInstruction: 'Same text' } }] });
    writeFile(path.join(dir, '_reason.json'), JSON.stringify({ reason: 'duplicate', ref: 'scrape/perchance_comments/Raw/Orig by z' }));
    const invalid = path.join(queueRoot, 'scrape/perchance_comments/Discarded/Bad by z');
    writeQueueFolder(invalid, { name: 'Bad', author: 'z', versions: [{ fileId: 'b1', character: { roleInstruction: 'Bad text' } }] });
    writeFile(path.join(invalid, '_reason.json'), JSON.stringify({ reason: 'invalid: trolling' }));

    const index = await buildKnownIndex({ queueRoot });
    assert.equal(index.match(dedupKeys({ roleInstruction: 'same text' })), null);
    assert.equal(index.match(dedupKeys({ roleInstruction: 'bad text' }))?.by, 'role');
});
