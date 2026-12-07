/**
 * Reading the scraper's Raw queue (branch perchance_comments,
 * scrape/perchance_comments/Raw/<Name by Author>/).
 *
 * A Raw folder holds one .gz per shared version, metadata.json (a list, one
 * entry appended per capture, oldest first) and capturedMessage.json (the
 * latest comment). Only the newest version is processed.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { QUEUE_DIR, dedupKeys } from './dedup.mjs';

export const RAW_DIR = `${QUEUE_DIR}/Raw`;

const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };

/**
 * @returns {Promise<{ folder, dir, metadata, captured, gzName, gzBuffer, fileHash, data, character, keys,
 *   error: null|'missing-gz'|'unreadable-gz'|'empty-role' }>}
 */
export async function readRawFolder(dir) {
    const folder = path.basename(dir);
    const metadata = [].concat(readJson(path.join(dir, 'metadata.json')) ?? []).at(-1) ?? {};
    const captured = readJson(path.join(dir, 'capturedMessage.json'));
    const gzName = metadata.fileId || fs.readdirSync(dir).filter(f => f.endsWith('.gz')).sort().at(-1) || null;
    const entry = { folder, dir, metadata, captured, gzName, gzBuffer: null, fileHash: null, data: null, character: {}, keys: {}, error: null };

    const gzPath = gzName && path.join(dir, gzName);
    if (!gzPath || !fs.existsSync(gzPath)) return { ...entry, error: 'missing-gz' };

    entry.gzBuffer = fs.readFileSync(gzPath);
    entry.fileHash = crypto.createHash('sha256').update(entry.gzBuffer).digest('hex');
    try {
        entry.data = JSON.parse(zlib.gunzipSync(entry.gzBuffer).toString('utf8'));
    } catch {
        entry.error = 'unreadable-gz';
    }
    entry.character = entry.data?.addCharacter ?? {};
    entry.keys = dedupKeys({
        fileId: gzName,
        fileHash: entry.fileHash,
        roleInstruction: entry.character.roleInstruction,
        name: metadata.characterName ?? entry.character.name,
        author: metadata.authorName
    });
    if (!entry.error && !String(entry.character.roleInstruction ?? '').trim()) entry.error = 'empty-role';
    return entry;
}

/** Raw folder names, oldest capture first; folders without a capture time last, by name. */
export function listRawFolders(queueRoot) {
    const rawDir = path.join(queueRoot, RAW_DIR);
    if (!fs.existsSync(rawDir)) return [];
    return fs.readdirSync(rawDir, { withFileTypes: true })
        .filter(d => d.isDirectory())
        .map(d => ({ name: d.name, time: Number(readJson(path.join(rawDir, d.name, 'capturedMessage.json'))?.time) || Infinity }))
        .sort((a, b) => a.time - b.time || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .map(d => d.name);
}
