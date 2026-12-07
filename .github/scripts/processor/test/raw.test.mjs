import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { readRawFolder, listRawFolders } from '../raw.mjs';
import { dedupKeys } from '../dedup.mjs';
import { tmpDir, writeQueueFolder, writeFile } from './helpers.mjs';

const RAW = 'scrape/perchance_comments/Raw';

test('readRawFolder uses the newest metadata entry', async () => {
    const dir = path.join(tmpDir(), 'Alastor by l0');
    writeQueueFolder(dir, {
        name: 'Alastor', author: 'l0',
        versions: [
            { fileId: 'aaa', character: { name: 'Alastor', roleInstruction: 'old' } },
            { fileId: 'aaa', character: { name: 'Alastor', roleInstruction: 'old' } },
            { fileId: 'bbb', character: { name: 'Alastor', roleInstruction: 'new text' } }
        ],
        captured: { time: 5, username: 'l0' }
    });
    const entry = await readRawFolder(dir);
    assert.equal(entry.folder, 'Alastor by l0');
    assert.equal(entry.gzName, 'bbb.gz');
    assert.equal(entry.metadata.fileId, 'bbb.gz');
    assert.equal(entry.character.roleInstruction, 'new text');
    assert.equal(entry.fileHash, crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, 'bbb.gz'))).digest('hex'));
    assert.equal(entry.captured.time, 5);
    assert.equal(entry.error, null);
    assert.deepEqual(entry.keys, dedupKeys({ fileId: 'bbb.gz', fileHash: entry.fileHash, roleInstruction: 'new text', name: 'Alastor', author: 'l0' }));
});

test('readRawFolder accepts a single metadata object', async () => {
    const dir = path.join(tmpDir(), 'Solo by x');
    writeQueueFolder(dir, { name: 'Solo', author: 'x', versions: [{ fileId: 'ccc', character: { roleInstruction: 'hi' } }] });
    const list = JSON.parse(fs.readFileSync(path.join(dir, 'metadata.json'), 'utf8'));
    fs.writeFileSync(path.join(dir, 'metadata.json'), JSON.stringify(list[0]));
    const entry = await readRawFolder(dir);
    assert.equal(entry.gzName, 'ccc.gz');
    assert.equal(entry.error, null);
});

test('readRawFolder flags unreadable, missing and empty shares', async () => {
    const broken = path.join(tmpDir(), 'Broken by x');
    writeQueueFolder(broken, { name: 'Broken', author: 'x', versions: [{ fileId: 'ddd', raw: Buffer.from('not gzip') }] });
    assert.equal((await readRawFolder(broken)).error, 'unreadable-gz');

    const missing = path.join(tmpDir(), 'Missing by x');
    writeQueueFolder(missing, { name: 'Missing', author: 'x', versions: [{ fileId: 'eee', character: {} }] });
    fs.rmSync(path.join(missing, 'eee.gz'));
    assert.equal((await readRawFolder(missing)).error, 'missing-gz');

    const empty = path.join(tmpDir(), 'Empty by x');
    writeQueueFolder(empty, { name: 'Empty', author: 'x', versions: [{ fileId: 'fff', character: { roleInstruction: '  \n ' } }] });
    const entry = await readRawFolder(empty);
    assert.equal(entry.error, 'empty-role');
    assert.deepEqual(entry.character, { roleInstruction: '  \n ' });
});

test('listRawFolders orders by captured time, folders without time last', () => {
    const root = tmpDir();
    writeFile(path.join(root, RAW, 'B by x', 'capturedMessage.json'), JSON.stringify({ time: 20 }));
    writeFile(path.join(root, RAW, 'A by x', 'capturedMessage.json'), JSON.stringify({ time: 30 }));
    writeFile(path.join(root, RAW, 'D by x', 'metadata.json'), '[]');
    writeFile(path.join(root, RAW, 'C by x', 'metadata.json'), '[]');
    assert.deepEqual(listRawFolders(root), ['B by x', 'A by x', 'C by x', 'D by x']);
});
