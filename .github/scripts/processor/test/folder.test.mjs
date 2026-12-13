import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { decideDestination, filterCategories, buildCharacterFiles, uniqueFolderName, existsAnyCase, newTagsFor, mergeTags } from '../folder.mjs';
import { tmpDir, writeFile } from './helpers.mjs';

const DB_REPO = process.env.DB_REPO || path.resolve(import.meta.dirname, '../../../../../perchance-character-database');
const { readFolders } = await import(pathToFileURL(path.join(DB_REPO, '.github/scripts/sync-characters.mjs')).href);

const valid = (extra = {}) => ({ rating: 'sfw', charState: 'valid', needsManualReview: false, description: 'A knight.', stateReason: null, categories: {}, imagePrompt: 'knight', ...extra });

const CATEGORIES = [
    { name: 'Rating', tags: { general: ['SFW'], nsfw: ['NSFW'] } },
    { name: 'Personality', tags: { general: ['Kind'], nsfw: [] } },
    { name: 'Species', tags: { general: ['Human'], nsfw: [] } }
];

function rawEntry(folder, name) {
    const character = {
        name, roleInstruction: `${name} is brave.`, reminderMessage: 'Stay brave.',
        initialMessages: [{ author: 'ai', content: 'Hello' }], loreBookUrls: [],
        avatar: { url: 'https://iili.io/a.png', size: 1, shape: 'square' },
        scene: { background: { url: '' }, music: { url: '' } }, userCharacter: {}, systemCharacter: {}, customCode: ''
    };
    return {
        folder, gzName: 'abc123.gz',
        metadata: { fileId: 'abc123.gz', link: `https://perchance.org/ai-character-chat?data=${name}~abc123.gz`, characterName: name, authorName: 'x', authorId: 'pid' },
        captured: { username: 'x', publicId: 'pid', time: 1765000000000 },
        fileHash: 'f'.repeat(64),
        data: { addCharacter: character, quickAdd: false },
        character
    };
}

test('decideDestination: quarantine, invalid, manual review, then publish', () => {
    assert.deepEqual(decideDestination(valid({ charState: 'quarantine', needsManualReview: true, stateReason: 'illegal' }), false), { kind: 'quarantine', reason: 'illegal' });
    assert.equal(decideDestination(valid({ charState: 'invalid', needsManualReview: true }), false).kind, 'discarded');
    assert.equal(decideDestination(valid({ needsManualReview: true }), false).kind, 'manual-review');
    assert.deepEqual(decideDestination(valid(), false), { kind: 'publish', rating: 'sfw' });
    assert.deepEqual(decideDestination(valid(), true), { kind: 'publish', rating: 'nsfw' });
    assert.deepEqual(decideDestination(valid({ rating: 'nsfw' }), null), { kind: 'publish', rating: 'nsfw' });
});

test('filterCategories drops invented categories and uses the canonical name', () => {
    assert.deepEqual(filterCategories({ personality: ['kind'], Mood: ['x'], Rating: 'nsfw', Species: 'Elf' }, ['Rating', 'Personality', 'Species']),
        { Personality: ['kind'], Species: ['Elf'] });
});

test('newTagsFor and mergeTags add only unknown tags of known categories', () => {
    const added = newTagsFor(CATEGORIES, { Personality: ['kind', 'Grumpy'], Species: ['Elf'] }, 'nsfw');
    assert.deepEqual(added, [{ category: 'Personality', tag: 'Grumpy', bucket: 'nsfw' }, { category: 'Species', tag: 'Elf', bucket: 'nsfw' }]);
    const merged = mergeTags(CATEGORIES, [...added, { category: 'Personality', tag: 'grumpy', bucket: 'general' }]);
    assert.deepEqual(merged.find(c => c.name === 'Personality').tags.nsfw, ['Grumpy']);
    assert.deepEqual(merged.find(c => c.name === 'Personality').tags.general, ['Kind']);
    assert.deepEqual(CATEGORIES[1].tags.nsfw, [], 'input left untouched');
});

test('uniqueFolderName adds a suffix when taken', () => {
    const taken = new Set(['A by x', 'A by x_2']);
    assert.equal(uniqueFolderName('B by x', n => taken.has(n)), 'B by x');
    assert.equal(uniqueFolderName('A by x', n => taken.has(n)), 'A by x_3');
});

test('existsAnyCase ignores case', () => {
    const dir = tmpDir();
    fs.mkdirSync(path.join(dir, 'SPAMTON by nonee'));
    assert.equal(existsAnyCase(dir, 'Spamton by nonee'), true);
    assert.equal(existsAnyCase(dir, 'Spamton by other'), false);
    assert.equal(existsAnyCase(path.join(dir, 'missing'), 'x'), false);
});

test('buildCharacterFiles refuses to write embedded images', () => {
    const entry = rawEntry('K by x', 'K');
    entry.character.userCharacter = { avatar: { url: 'data:image/png;base64,' + 'A'.repeat(200) } };
    assert.throws(() => buildCharacterFiles({
        entry, analysis: valid(), rating: 'sfw', folderName: 'K by x', avatarWebp: Buffer.from('w'), avatarUrl: 'https://iili.io/a.png',
        nsfwPredictions: null, uuid: crypto.randomUUID(), now: new Date()
    }), /data:image/);
});

test('built folders pass the sync validation, unicode names included', () => {
    const root = tmpDir();
    const cases = [['sfw', 'Sir_Knight by x', 'Sir Knight'], ['nsfw', 'Blaziken️ by 69c26d6d2e1b9c37e16c', 'Blaziken️']];
    for (const [rating, folderName, name] of cases) {
        const files = buildCharacterFiles({
            entry: rawEntry(folderName, name),
            analysis: valid({ rating, categories: { Personality: ['Kind'] } }),
            rating, folderName,
            avatarWebp: Buffer.from('webp'), avatarUrl: 'https://iili.io/a.png',
            nsfwPredictions: { predictions: [], containsNSFW: rating === 'nsfw' },
            uuid: crypto.randomUUID(), now: new Date('2026-12-06T00:00:00Z')
        });
        for (const [file, content] of files) writeFile(path.join(root, 'ai-character-chat/characters', rating, folderName, file), content);
    }
    const folders = readFolders(root);
    assert.equal(folders.length, 2);
    for (const folder of folders) {
        assert.deepEqual(folder.errors, [], folder.folder);
        assert.deepEqual(folder.warnings, [], folder.folder);
    }
    const knight = folders.find(f => f.folder.includes('Sir_Knight'));
    assert.equal(knight.manifest.categories.Rating, 'sfw');
    assert.equal(knight.manifest.imageUrl, 'https://iili.io/a.png');
    assert.equal(knight.manifest.source, 'SCRAPER');
    assert.deepEqual(knight.tags, [{ category: 'Personality', tag: 'Kind' }]);
    assert.equal(knight.desired.features_roleInstruction, 'tiny');

    const dexie = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(root, knight.manifest.downloadPath))));
    assert.equal(dexie.formatName, 'dexie');
    assert.equal(dexie.data.data[0].rows[0].name, 'Sir Knight');
});

test('filterCategories drops placeholder tags like Unspecified', () => {
    assert.deepEqual(filterCategories({ Species: ['Unspecified'], Personality: ['Kind', 'unknown', 'N/A', 'None'] }, ['Species', 'Personality']),
        { Personality: ['Kind'] });
});
