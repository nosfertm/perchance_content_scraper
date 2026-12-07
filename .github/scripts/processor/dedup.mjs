/**
 * Duplicate detection shared by the scraper (before saving a share) and the
 * processor (before spending AI calls on a Raw folder).
 *
 * A character is known when one of these keys matches something already in
 * the database repo or in the scraper's queue folders:
 *   file        the share file id (the "<id>.gz" in the share link)
 *   sha         sha256 of the share .gz (metadata.shareLinkFileHash)
 *   role        sha1 of the normalized roleInstruction (catches re-shares,
 *               which get a new file id and a new file hash)
 *   nameAuthor  character name + author; only a hint (an update of the same
 *               character), never proof of a duplicate on its own
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const CHARACTERS_DIR = 'ai-character-chat/characters';
export const QUEUE_DIR = 'scrape/perchance_comments';
export const QUEUE_FOLDERS = ['Discarded', 'Manual Review', 'Quarantine'];
const RATINGS = ['sfw', 'nsfw'];
const CONTENT_KEYS = ['file', 'sha', 'role'];

export const normalizeText = s => String(s ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

const sha1 = s => crypto.createHash('sha1').update(s).digest('hex');

/** Keys of one character; empty values are left out. */
export function dedupKeys({ fileId, fileHash, roleInstruction, name, author } = {}) {
    const keys = {};
    const file = normalizeText(fileId).replace(/\.gz$/, '');
    if (file) keys.file = file;
    const sha = normalizeText(fileHash);
    if (sha) keys.sha = sha;
    const role = normalizeText(roleInstruction);
    if (role) keys.role = sha1(role);
    const nameKey = normalizeText(name), authorKey = normalizeText(author);
    if (nameKey && authorKey) keys.nameAuthor = `${nameKey}|${authorKey}`;
    return keys;
}

/** "https://perchance.org/ai-character-chat?data=Name~<id>.gz" -> "<id>" (lower case) */
export function fileIdFromShareUrl(url) {
    const match = /~([^~?&#]+)\.gz/i.exec(String(url ?? ''));
    return match ? match[1].toLowerCase() : null;
}

export class KnownIndex {
    #maps = { file: new Map(), sha: new Map(), role: new Map(), nameAuthor: new Map() };
    #refs = new Set();

    add(keys, ref) {
        for (const [kind, value] of Object.entries(keys)) {
            if (this.#maps[kind] && !this.#maps[kind].has(value)) this.#maps[kind].set(value, ref);
        }
        this.#refs.add(ref);
    }

    /** First match by content (file, sha, role), then by name + author. */
    match(keys) {
        for (const kind of [...CONTENT_KEYS, 'nameAuthor']) {
            const ref = keys[kind] && this.#maps[kind].get(keys[kind]);
            if (ref) return { ref, by: kind };
        }
        return null;
    }

    get size() { return this.#refs.size; }
}

/** True when a share is already known by content; a name + author match alone is a new version. */
export function isKnownShare(index, { fileId, fileHash, roleInstruction }) {
    const found = index.match(dedupKeys({ fileId, fileHash, roleInstruction }));
    return !!found && CONTENT_KEYS.includes(found.by);
}

const listDirs = dir => fs.existsSync(dir)
    ? fs.readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name).sort()
    : [];

const readText = file => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };

const readJson = file => { const text = readText(file); try { return text == null ? null : JSON.parse(text); } catch { return null; } };

/** roleInstruction from a share .gz, or null when it cannot be read */
export function readShareRole(file) {
    try {
        return JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString('utf8'))?.addCharacter?.roleInstruction ?? null;
    } catch {
        return null;
    }
}

function addDatabase(index, dbRoot) {
    for (const rating of RATINGS) {
        for (const name of listDirs(path.join(dbRoot, CHARACTERS_DIR, rating))) {
            const ref = `${CHARACTERS_DIR}/${rating}/${name}`;
            const dir = path.join(dbRoot, ref);
            const manifest = readJson(path.join(dir, 'manifest.json'));
            if (!manifest) continue;
            index.add(dedupKeys({
                fileId: fileIdFromShareUrl(manifest.shareUrl),
                fileHash: manifest.shareLinkFileHash,
                roleInstruction: readText(path.join(dir, 'src', 'roleInstruction.txt')),
                name: manifest.name,
                author: manifest.author
            }), ref);
        }
    }
}

/** Every metadata entry of a queue folder; the newest share's roleInstruction. */
function addQueueFolder(index, dir, ref) {
    const metadata = [].concat(readJson(path.join(dir, 'metadata.json')) ?? []);
    for (const entry of metadata) {
        index.add(dedupKeys({
            fileId: entry.fileId, fileHash: entry.shareLinkFileHash, name: entry.characterName, author: entry.authorName
        }), ref);
    }
    const newest = metadata.at(-1);
    if (newest?.fileId) {
        const role = readShareRole(path.join(dir, newest.fileId));
        if (role) index.add(dedupKeys({ roleInstruction: role }), ref);
    }
}

/**
 * Index of the characters already known.
 * dbRoot     checkout of perchance-character-database (published folders)
 * queueRoot  checkout of the scraper's perchance_comments branch
 * includeRaw also index Raw (the scraper does; the processor walks Raw itself)
 */
export async function buildKnownIndex({ dbRoot, queueRoot, includeRaw = false } = {}) {
    const index = new KnownIndex();
    if (dbRoot) addDatabase(index, dbRoot);
    if (queueRoot) {
        const folders = includeRaw ? [...QUEUE_FOLDERS, 'Raw'] : QUEUE_FOLDERS;
        for (const folder of folders) {
            for (const name of listDirs(path.join(queueRoot, QUEUE_DIR, folder))) {
                const ref = `${QUEUE_DIR}/${folder}/${name}`;
                // A discarded duplicate is a copy of a character indexed where its original is;
                // indexing it too would make that original look like a duplicate of its own copy
                if (readJson(path.join(queueRoot, ref, '_reason.json'))?.reason === 'duplicate') continue;
                addQueueFolder(index, path.join(queueRoot, ref), ref);
            }
        }
    }
    return index;
}
