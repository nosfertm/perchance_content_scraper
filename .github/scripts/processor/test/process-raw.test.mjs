import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { run } from '../process-raw.mjs';
import { tmpDir, writeFile, writeQueueFolder, writeDbFolder } from './helpers.mjs';

const DB_REPO = process.env.DB_REPO || path.resolve(import.meta.dirname, '../../../../../perchance-character-database');
const { readFolders } = await import(pathToFileURL(path.join(DB_REPO, '.github/scripts/sync-characters.mjs')).href);

const RAW = 'scrape/perchance_comments/Raw';
const CATEGORIES = [
    { name: 'Rating', description: 'r', required: true, tags: { general: ['SFW', 'NSFW'], nsfw: [] } },
    { name: 'Personality', description: 'p', required: false, tags: { general: ['Kind'], nsfw: [] } }
];

async function fixture() {
    const root = tmpDir();
    const queueRoot = path.join(root, 'queue');
    const dbRoot = path.join(root, 'db');
    writeFile(path.join(dbRoot, 'categories.json'), JSON.stringify(CATEGORIES, null, 4));
    writeDbFolder(dbRoot, 'sfw', 'Old by y', { name: 'Old', author: 'y', fileId: 'old', roleInstruction: 'Old is a published character.' });

    const avatar = `data:image/png;base64,${(await sharp({ create: { width: 300, height: 300, channels: 3, background: '#0a0' } }).png().toBuffer()).toString('base64')}`;
    const character = (name, role) => ({ name, roleInstruction: role, avatar: { url: avatar }, scene: { background: { url: '' } } });
    const raw = name => path.join(queueRoot, RAW, name);
    writeQueueFolder(raw('Copy by z'), { name: 'Copy', author: 'z', versions: [{ fileId: 'c1', character: character('Copy', 'OLD is a published   character.') }], captured: { time: 1, username: 'z' } });
    writeQueueFolder(raw('Broken by z'), { name: 'Broken', author: 'z', versions: [{ fileId: 'b1', raw: Buffer.from('nope') }], captured: { time: 2 } });
    writeQueueFolder(raw('Ann by z'), { name: 'Ann', author: 'z', versions: [{ fileId: 'a1', character: character('Ann', 'Ann is kind.') }], captured: { time: 3, username: 'z', publicId: 'pz' } });
    writeQueueFolder(raw('Bob by z'), { name: 'Bob', author: 'z', versions: [{ fileId: 'b2', character: character('Bob', 'Bob is grumpy.') }], captured: { time: 4, username: 'z', publicId: 'pz' } });
    return { root, queueRoot, dbRoot };
}

function deps() {
    const d = {
        uploads: 0,
        upload: async () => `https://iili.io/${++d.uploads}.png`,
        fetchImage: async () => null,
        generate: async () => null,
        classifyImage: async () => ({ predictions: [], containsNSFW: false })
    };
    return d;
}

const options = ({ queueRoot, dbRoot }) => ({
    queueRoot, dbRoot, batchSize: 25, perCall: 5, env: { PROCESSOR_FAKE_AI: '1' }, now: () => new Date('2026-12-06T12:00:00Z'),
    syncScript: path.join(DB_REPO, '.github/scripts/sync-characters.mjs')
});

test('run publishes new characters and discards duplicates and broken shares', async () => {
    const dirs = await fixture();
    const summary = await run(options(dirs), deps());

    assert.deepEqual(summary.published.map(p => p.folder).sort(), ['Ann by z', 'Bob by z']);
    assert.deepEqual(summary.discarded.map(d => [d.folder, d.reason]).sort(), [['Broken by z', 'invalid: unreadable-gz'], ['Copy by z', 'duplicate']]);
    assert.equal(summary.discarded.find(d => d.folder === 'Copy by z').ref, 'ai-character-chat/characters/sfw/Old by y');
    assert.deepEqual(fs.readdirSync(path.join(dirs.queueRoot, RAW)), []);
    assert.ok(fs.existsSync(path.join(dirs.queueRoot, 'scrape/perchance_comments/Discarded/Copy by z/_reason.json')));

    const created = readFolders(dirs.dbRoot).filter(f => f.folder !== 'ai-character-chat/characters/sfw/Old by y');
    assert.equal(created.length, 2);
    for (const folder of created) {
        assert.deepEqual(folder.errors, [], folder.folder);
        assert.deepEqual(folder.warnings, [], folder.folder);
        for (const file of fs.readdirSync(folder.dir, { recursive: true })) {
            const full = path.join(folder.dir, file);
            if (fs.statSync(full).isFile() && !file.endsWith('.gz') && !file.endsWith('.webp')) {
                assert.ok(!fs.readFileSync(full, 'utf8').includes('data:image'), `${folder.folder}/${file}`);
            }
        }
    }
    const state = JSON.parse(fs.readFileSync(path.join(dirs.queueRoot, 'scrape/perchance_comments/processor-state.json'), 'utf8'));
    assert.equal(state.providers.fake.calls, 1);
});

test('a published folder that comes back to Raw is discarded, not published again', async () => {
    const dirs = await fixture();
    const backup = path.join(dirs.root, 'ann-backup');
    fs.cpSync(path.join(dirs.queueRoot, RAW, 'Ann by z'), backup, { recursive: true });
    await run(options(dirs), deps());

    // The queue push failed: Raw still has the folder on the next run
    fs.cpSync(backup, path.join(dirs.queueRoot, RAW, 'Ann by z'), { recursive: true });
    const summary = await run(options(dirs), deps());
    assert.deepEqual(summary.published, []);
    assert.deepEqual(summary.discarded.map(d => [d.folder, d.reason]), [['Ann by z', 'duplicate']]);
});

test('a character whose avatar cannot be made stays in Raw until the third run', async () => {
    const dirs = await fixture();
    const noUpload = { ...deps(), upload: async () => null };
    for (const attempt of [1, 2]) {
        const summary = await run(options(dirs), noUpload);
        assert.deepEqual(summary.published, [], `run ${attempt}`);
        assert.ok(fs.existsSync(path.join(dirs.queueRoot, RAW, 'Ann by z')));
    }
    const summary = await run(options(dirs), noUpload);
    assert.deepEqual(summary.published.map(p => p.folder).sort(), ['Ann by z', 'Bob by z']);
    const ann = readFolders(dirs.dbRoot).find(f => f.folder.endsWith('Ann by z'));
    assert.deepEqual(ann.errors, []);
    assert.deepEqual(ann.warnings, ['no avatar file']);
    assert.equal(ann.manifest.imageUrl, '');
});

test('dry run writes locally without uploading', async () => {
    const dirs = await fixture();
    const d = deps();
    const summary = await run({ ...options(dirs), dryRun: true }, d);
    assert.equal(d.uploads, 0);
    assert.equal(summary.published.length, 2);
    const ann = readFolders(dirs.dbRoot).find(f => f.folder.endsWith('Ann by z'));
    assert.match(ann.manifest.imageUrl, /^https:\/\/example\.invalid\//);
});

test('an unexpected error on one character leaves it in Raw and the run goes on', async () => {
    const dirs = await fixture();
    writeQueueFolder(path.join(dirs.queueRoot, RAW, 'Cy by z'), {
        name: 'Cy', author: 'z', versions: [{ fileId: 'cy1', character: { name: 'Cy', roleInstruction: 'Cy is odd.', avatar: { url: 'https://host/cy.png' } } }], captured: { time: 5 }
    });
    const d = { ...deps(), fetchImage: async () => { throw new Error('boom'); } };
    const summary = await run(options(dirs), d);
    assert.deepEqual(summary.published.map(p => p.folder).sort(), ['Ann by z', 'Bob by z']);
    assert.equal(summary.pending, 1);
    assert.ok(fs.existsSync(path.join(dirs.queueRoot, RAW, 'Cy by z')));
});

test('unicode folder names are published intact', async () => {
    const dirs = await fixture();
    const name = 'Ami_Onuki by FinnamonRolls_\uA20D\u1D17\uA20D';
    writeQueueFolder(path.join(dirs.queueRoot, RAW, name), {
        name: 'Ami_Onuki', author: 'FinnamonRolls_\uA20D\u1D17\uA20D',
        versions: [{ fileId: 'ami1', character: { name: 'Ami', roleInstruction: 'Ami sings.', avatar: { url: 'https://host/ami.png' } } }], captured: { time: 6 }
    });
    const image = await sharp({ create: { width: 64, height: 64, channels: 3, background: '#123' } }).png().toBuffer();
    const summary = await run(options(dirs), { ...deps(), fetchImage: async () => image });
    const ami = summary.published.find(p => p.folder === name);
    assert.equal(ami?.path, `ai-character-chat/characters/sfw/${name}`);
    const folder = readFolders(dirs.dbRoot).find(f => f.folder === ami.path);
    assert.deepEqual(folder.errors, []);
});

test('an embedded avatar is uploaded once', async () => {
    const dirs = await fixture();
    const d = deps();
    const summary = await run(options(dirs), d);
    assert.equal(summary.published.length, 2);
    assert.equal(d.uploads, 2);
});

test('a folder that keeps failing goes to Manual Review after three runs', async () => {
    const dirs = await fixture();
    // No share link: the sync would reject the folder (empty shareUrl)
    const meta = path.join(dirs.queueRoot, RAW, 'Ann by z', 'metadata.json');
    fs.writeFileSync(meta, JSON.stringify(JSON.parse(fs.readFileSync(meta, 'utf8')).map(m => ({ ...m, link: '' }))));
    for (const attempt of [1, 2]) {
        const summary = await run(options(dirs), deps());
        assert.ok(fs.existsSync(path.join(dirs.queueRoot, RAW, 'Ann by z')), `run ${attempt}`);
        assert.deepEqual(summary.manualReview, []);
    }
    const summary = await run(options(dirs), deps());
    assert.deepEqual(summary.manualReview.map(m => m.folder), ['Ann by z']);
    assert.ok(fs.existsSync(path.join(dirs.queueRoot, 'scrape/perchance_comments/Manual Review/Ann by z/_reason.json')));
    assert.equal(fs.readdirSync(path.join(dirs.dbRoot, 'ai-character-chat/characters/sfw')).filter(n => n.startsWith('Ann')).length, 0);
});

test('an original is not discarded because its own duplicate sits in Discarded', async () => {
    const dirs = await fixture();
    // An earlier run kept "Ann by z" in Raw and discarded its copy
    const copy = path.join(dirs.queueRoot, 'scrape/perchance_comments/Discarded/Ann_again by z');
    writeQueueFolder(copy, { name: 'Ann_again', author: 'z', versions: [{ fileId: 'a9', character: { name: 'Ann', roleInstruction: 'Ann is kind.' } }] });
    writeFile(path.join(copy, '_reason.json'), JSON.stringify({ reason: 'duplicate', ref: `${RAW}/Ann by z` }));
    const summary = await run(options(dirs), deps());
    assert.ok(summary.published.some(p => p.folder === 'Ann by z'));
});

test('originals wrongly discarded as duplicates of a discarded duplicate go back to Raw', async () => {
    const dirs = await fixture();
    const discarded = path.join(dirs.queueRoot, 'scrape/perchance_comments/Discarded');
    fs.mkdirSync(discarded, { recursive: true });
    fs.renameSync(path.join(dirs.queueRoot, RAW, 'Ann by z'), path.join(discarded, 'Ann by z'));
    writeFile(path.join(discarded, 'Ann by z', '_reason.json'), JSON.stringify({ reason: 'duplicate', ref: 'scrape/perchance_comments/Discarded/Ann_again by z' }));
    writeQueueFolder(path.join(discarded, 'Ann_again by z'), { name: 'Ann_again', author: 'z', versions: [{ fileId: 'a9', character: { name: 'Ann', roleInstruction: 'Ann is kind.' } }] });
    writeFile(path.join(discarded, 'Ann_again by z', '_reason.json'), JSON.stringify({ reason: 'duplicate', ref: `${RAW}/Ann by z` }));

    const summary = await run(options(dirs), deps());
    assert.deepEqual(summary.restored, ['Ann by z']);
    assert.ok(summary.published.some(p => p.folder === 'Ann by z'));
    assert.ok(!fs.existsSync(path.join(discarded, 'Ann by z')));
});
