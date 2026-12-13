/**
 * Where a classified character goes, and the files of a published character
 * folder in the perchance-character-database layout
 * (ai-character-chat/characters/<sfw|nsfw>/<Name by Author>/), the same
 * files the old processor wrote. The folder must pass the database repo's
 * sync validation (.github/scripts/sync-characters.mjs, readFolders).
 */
import fs from 'node:fs';
import zlib from 'node:zlib';
import { hasDataImage } from './images.mjs';

export const CHARACTERS_DIR = 'ai-character-chat/characters';

/**
 * { kind: 'publish', rating } | { kind: 'quarantine' | 'discarded' | 'manual-review', reason }
 * imageNsfw: the avatar's nsfwjs verdict (null when unknown); either the AI
 * or the image is enough to make the character NSFW.
 */
export function decideDestination(analysis, imageNsfw) {
    const reason = analysis.stateReason || analysis.charState;
    if (analysis.charState === 'quarantine') return { kind: 'quarantine', reason };
    if (analysis.charState === 'invalid') return { kind: 'discarded', reason: `invalid: ${reason}` };
    if (analysis.needsManualReview) return { kind: 'manual-review', reason: analysis.stateReason || 'needs manual review' };
    return { kind: 'publish', rating: analysis.rating === 'nsfw' || imageNsfw === true ? 'nsfw' : 'sfw' };
}

// Placeholder answers the AI gives instead of leaving a category out
const PLACEHOLDER_TAGS = new Set(['unspecified', 'unknown', 'none', 'n/a', 'na', 'not specified']);

/** Tags of known categories only, under the canonical category name, without placeholders; Rating is the folder's job. */
export function filterCategories(categories, knownCategories) {
    const canonical = new Map(knownCategories.map(name => [name.toLowerCase(), name]));
    const result = {};
    for (const [name, value] of Object.entries(categories ?? {})) {
        const category = canonical.get(name.trim().toLowerCase());
        if (!category || category === 'Rating') continue;
        const tags = [].concat(value ?? [])
            .filter(tag => typeof tag === 'string' && tag.trim() && !PLACEHOLDER_TAGS.has(tag.trim().toLowerCase()))
            .map(tag => tag.trim());
        if (tags.length) result[category] = [...new Set(tags)];
    }
    return result;
}

/** Tags of known categories that categories.json does not list yet. */
export function newTagsFor(categoriesJson, manifestCategories, rating) {
    const added = [];
    for (const [name, tags] of Object.entries(manifestCategories ?? {})) {
        const category = categoriesJson.find(c => c.name.toLowerCase() === name.toLowerCase());
        if (!category || category.name === 'Rating') continue;
        const known = new Set([...(category.tags?.general ?? []), ...(category.tags?.nsfw ?? [])].map(t => t.toLowerCase()));
        for (const tag of [].concat(tags)) {
            if (known.has(tag.toLowerCase())) continue;
            known.add(tag.toLowerCase());
            added.push({ category: category.name, tag, bucket: rating === 'nsfw' ? 'nsfw' : 'general' });
        }
    }
    return added;
}

/** categories.json with the new tags appended (case-insensitive, no duplicates); the input is not changed. */
export function mergeTags(categoriesJson, newTags) {
    const merged = structuredClone(categoriesJson);
    for (const { category, tag, bucket } of newTags) {
        const target = merged.find(c => c.name === category);
        if (!target) continue;
        target.tags ??= {};
        const all = [...(target.tags.general ?? []), ...(target.tags.nsfw ?? [])].map(t => t.toLowerCase());
        if (all.includes(tag.toLowerCase())) continue;
        (target.tags[bucket] ??= []).push(tag);
    }
    return merged;
}

/** base, base_2, base_3, ... the first one not taken */
export function uniqueFolderName(base, exists) {
    if (!exists(base)) return base;
    for (let n = 2; ; n++) if (!exists(`${base}_${n}`)) return `${base}_${n}`;
}

/**
 * Whether dir already holds an entry named name, ignoring case: the Action runs
 * on Linux, but two names that differ only in case collide in a Windows or
 * macOS checkout of the database repo.
 */
export function existsAnyCase(dir, name) {
    const lower = name.toLowerCase();
    return fs.existsSync(dir) && fs.readdirSync(dir).some(entry => entry.toLowerCase() === lower);
}

// Character fields saved as separate files under src/ (as the old processor did)
const SRC_FIELDS = {
    name: 'txt', roleInstruction: 'txt', reminderMessage: 'txt', customCode: 'js',
    imagePromptPrefix: 'txt', imagePromptSuffix: 'txt', imagePromptTriggers: 'txt',
    initialMessages: 'json', loreBookUrls: 'json', avatar: 'json', scene: 'json',
    userCharacter: 'json', systemCharacter: 'json'
};

const DEXIE_TABLES = [
    ['characters', '++id,modelName,fitMessagesInContextMethod,uuid,creationTime,lastMessageTime'],
    ['threads', '++id,name,characterId,creationTime,lastMessageTime,lastViewTime'],
    ['messages', '++id,threadId,characterId,creationTime,order'],
    ['misc', 'key'],
    ['summaries', 'hash,threadId'],
    ['memories', '++id,[summaryHash+threadId],[characterId+status],[threadId+status],[threadId+index],threadId'],
    ['lore', '++id,bookId,bookUrl'],
    ['textEmbeddingCache', '++id,textHash,&[textHash+modelName]'],
    ['textCompressionCache', '++id,uncompressedTextHash,&[uncompressedTextHash+modelName+tokenLimit]'],
    ['usageStats', '[dateHour+threadId+modelName],threadId,characterId,dateHour']
];

/** The import file Perchance's "load from file" accepts (a dexie export with one character). */
function dexieExport(character, now) {
    const time = now.getTime();
    return {
        formatName: 'dexie',
        formatVersion: 1,
        data: {
            databaseName: 'chatbot-ui-v1',
            databaseVersion: 90,
            tables: DEXIE_TABLES.map(([name, schema]) => ({ name, schema, rowCount: name === 'characters' ? 1 : 0 })),
            data: DEXIE_TABLES.map(([tableName]) => ({
                tableName,
                inbound: true,
                rows: tableName !== 'characters' ? [] : [{
                    ...character,
                    id: 1,
                    creationTime: time,
                    lastMessageTime: time,
                    $types: {
                        maxParagraphCountPerMessage: 'undef',
                        initialMessages: 'arrayNonindexKeys',
                        shortcutButtons: 'arrayNonindexKeys',
                        loreBookUrls: 'arrayNonindexKeys'
                    }
                }]
            }))
        }
    };
}

const json = value => JSON.stringify(value, null, 2);

/**
 * Files of a published character folder, as relative path -> content.
 * entry.data must already have its embedded images replaced by URLs.
 */
export function buildCharacterFiles({ entry, analysis, rating, folderName, avatarWebp, avatarUrl, nsfwPredictions, uuid, now }) {
    const character = entry.data.addCharacter ?? {};
    const folderPath = `${CHARACTERS_DIR}/${rating}/${folderName}`;
    const importFile = `character_${folderName}.gz`;
    const captured = entry.captured ?? {};
    const categories = { Rating: rating, ...analysis.categories };

    const files = new Map();
    for (const [field, format] of Object.entries(SRC_FIELDS)) {
        const value = character[field];
        if (!value) continue;
        files.set(`src/${field}.${format}`, format === 'json' || typeof value === 'object' ? json(value) : String(value));
    }

    const manifest = {
        uuid,
        name: character.name || entry.metadata.characterName || entry.folder,
        description: analysis.description,
        author: captured.username || captured.userNickname || entry.metadata.authorName || 'Anonymous',
        authorId: captured.publicId || entry.metadata.authorId || '',
        source: 'SCRAPER',
        imageUrl: avatarUrl || '',
        shareUrl: entry.metadata.link,
        shareLinkFileHash: entry.fileHash,
        downloadPath: `${folderPath}/${importFile}`,
        forkedFrom: '',
        shapeShifter_Pulls: 0,
        galleryChat_Clicks: 0,
        galleryDownload_Clicks: 0,
        groupSettings: { requires: [], recommends: [] },
        features: { customCode: character.customCode ? [`${folderPath}/src/customCode.js`] : [], assets: [] },
        categories
    };
    const created = now.toISOString();

    files.set('manifest.json', json(manifest));
    files.set(entry.gzName, zlib.gzipSync(JSON.stringify(entry.data)));
    files.set(importFile, zlib.gzipSync(json(dexieExport(character, now))));
    if (avatarWebp) files.set('avatar.webp', avatarWebp);
    files.set('metadata.json', json(entry.metadata));
    if (entry.captured) files.set('capturedMessage.json', json(entry.captured));
    files.set('changelog.json', json({
        currentVersion: '1.0.0',
        created,
        lastUpdated: created,
        history: [{
            version: '1.0.0',
            date: captured.time ? new Date(captured.time).toISOString() : created,
            type: 'initial',
            changes: ['Captured via scraper']
        }]
    }));
    files.set('aiAnalysis.json', json({ ...analysis, categories }));
    if (nsfwPredictions) files.set('nsfwjsPredictions.json', json([{ image: avatarUrl || '', fileType: 'webp', ...nsfwPredictions, error: null }]));

    // Embedded images must never reach the database repo
    for (const [file, content] of files) {
        const text = Buffer.isBuffer(content) && file.endsWith('.gz') ? zlib.gunzipSync(content).toString('utf8') : String(content);
        if (!file.endsWith('.webp') && hasDataImage(text)) throw new Error(`${folderName}/${file} still holds a data:image URL`);
    }
    return files;
}
