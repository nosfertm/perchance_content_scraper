import test from 'node:test';
import assert from 'node:assert/strict';
import { KnownIndex, dedupKeys, isKnownShare } from '../dedup.mjs';

const index = new KnownIndex();
index.add(dedupKeys({ fileId: 'aaa.gz', fileHash: 'sha-a', roleInstruction: 'Emily text', name: 'Emily', author: 'b' }), 'ref');

test('isKnownShare: same content shared again is known', () => {
    assert.equal(isKnownShare(index, { fileId: 'zzz.gz', fileHash: 'sha-z', roleInstruction: '  emily   TEXT' }), true);
    assert.equal(isKnownShare(index, { fileId: 'AAA.gz' }), true);
    assert.equal(isKnownShare(index, { fileHash: 'sha-a' }), true);
});

test('isKnownShare: same name and author with new content is a new version', () => {
    assert.equal(isKnownShare(index, { fileId: 'new.gz', fileHash: 'sha-new', roleInstruction: 'Emily v2', name: 'Emily', author: 'b' }), false);
});
