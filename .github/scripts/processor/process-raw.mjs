/**
 * Raw characters -> perchance-character-database.
 *
 * Reads the scraper queue (a checkout of perchance_comments) and writes into
 * a checkout of the database repo; the workflow commits and pushes both
 * (database first). One run:
 *   1. walks all of Raw without AI: unreadable/empty shares and characters
 *      already known (database, Discarded, Manual Review, Quarantine, or an
 *      older Raw folder) go to Discarded;
 *   2. classifies the oldest --batch-size remaining ones, --per-call per AI call;
 *   3. publishes the valid ones (avatar, nsfwjs, folder files), sends the
 *      rest to Manual Review / Quarantine / Discarded with a _reason.json;
 *   4. checks every new folder with the database repo's sync validation,
 *      appends new tags to categories.json and saves the processor state.
 *
 * Usage:
 *   node .github/scripts/processor/process-raw.mjs --queue=<dir> --db=<dir>
 *        [--batch-size=25] [--per-call=5] [--provider=<name>] [--dry-run] [--summary=<file.json>]
 *
 * Environment: GEMINI_TOKEN, MISTRAL_API_KEY, GROQ_API_KEY, OPENROUTER_API_KEY,
 * CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN (and *_MODEL overrides, see
 * providers.mjs), FREEIMAGE_TOKEN; PROCESSOR_FAKE_AI=1
 * replaces the AI with a stub that accepts everything (local tests only).
 * --dry-run uploads nothing and generates no image; files are still written
 * locally (the workflow does not commit them).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { QUEUE_DIR, buildKnownIndex } from './dedup.mjs';
import { RAW_DIR, readRawFolder, listRawFolders } from './raw.mjs';
import { loadState, saveState } from './state.mjs';
import { makeProviders, selectProviders, ProviderChain } from './providers.mjs';
import { summarizeCategories, classifyEntries } from './classify.mjs';
import { fetchImage, uploadFreeimage, generateAvatar, resolveAvatar, replaceDataImages, stripDataImages } from './images.mjs';
import { classifyImage } from './nsfw.mjs';
import {
    CHARACTERS_DIR, decideDestination, filterCategories, buildCharacterFiles, uniqueFolderName, existsAnyCase, newTagsFor, mergeTags
} from './folder.mjs';

const STATE_FILE = `${QUEUE_DIR}/processor-state.json`;
const MAX_ATTEMPTS = 3;
const TARGETS = { discarded: 'Discarded', 'manual-review': 'Manual Review', quarantine: 'Quarantine' };
const SUMMARY_KEYS = { discarded: 'discarded', 'manual-review': 'manualReview', quarantine: 'quarantine' };

/** Stub provider for local runs: every character valid and SFW, no tags. */
const fakeProvider = {
    name: 'fake',
    dailyCap: Infinity,
    async complete(prompt) {
        const sent = [...prompt.matchAll(/"id": (\d+),\s*"name": ("(?:[^"\\]|\\.)*")/g)].map(m => ({ id: Number(m[1]), name: JSON.parse(m[2]) }));
        return JSON.stringify(sent.map(({ id, name }) => ({
            id, name, rating: 'sfw', charState: 'valid', needsManualReview: false,
            description: 'Stub description.', stateReason: null, categories: {}, imagePrompt: 'a portrait'
        })));
    }
};

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const contentKeys = ({ file, sha, role }) => Object.fromEntries(Object.entries({ file, sha, role }).filter(([, v]) => v));

function readManifests(dbRoot) {
    const manifests = [];
    for (const rating of ['sfw', 'nsfw']) {
        const dir = path.join(dbRoot, CHARACTERS_DIR, rating);
        if (!fs.existsSync(dir)) continue;
        for (const name of fs.readdirSync(dir)) {
            try { manifests.push(readJson(path.join(dir, name, 'manifest.json'))); } catch { /* not a character folder */ }
        }
    }
    return manifests;
}

function writeFiles(dir, files) {
    for (const [file, content] of files) {
        const target = path.join(dir, file);
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
    }
}

/** Moves back to Raw the Discarded folders whose duplicate ref is itself a discarded duplicate. */
function restoreWrongDuplicates(queueRoot) {
    const discardedDir = path.join(queueRoot, QUEUE_DIR, 'Discarded');
    const rawDir = path.join(queueRoot, RAW_DIR);
    if (!fs.existsSync(discardedDir)) return [];
    const reasonOf = dir => { try { return readJson(path.join(dir, '_reason.json')); } catch { return null; } };
    const restored = [];
    for (const name of fs.readdirSync(discardedDir)) {
        const reason = reasonOf(path.join(discardedDir, name));
        const prefix = `${QUEUE_DIR}/Discarded/`;
        if (reason?.reason !== 'duplicate' || !reason.ref?.startsWith(prefix)) continue;
        if (reasonOf(path.join(discardedDir, reason.ref.slice(prefix.length)))?.reason !== 'duplicate') continue;
        if (fs.existsSync(path.join(rawDir, name))) continue;
        fs.mkdirSync(rawDir, { recursive: true });
        fs.renameSync(path.join(discardedDir, name), path.join(rawDir, name));
        fs.rmSync(path.join(rawDir, name, '_reason.json'), { force: true });
        restored.push(name);
    }
    return restored;
}

/** Grey placeholder used instead of a generated avatar in dry runs. */
const placeholderImage = () => sharp({ create: { width: 256, height: 256, channels: 3, background: '#888' } }).png().toBuffer();

/**
 * options: { queueRoot, dbRoot, batchSize, perCall, provider, dryRun, summaryFile, env, now, syncScript }
 * deps (all optional, for tests): { providers, fetchImpl, fetchImage, generate, upload, classifyImage }
 */
export async function run(options, deps = {}) {
    const { queueRoot, dbRoot, batchSize = 25, perCall = 5, dryRun = false, env = process.env, now = () => new Date() } = options;
    const fetchImpl = deps.fetchImpl ?? fetch;
    const rawRoot = path.join(queueRoot, RAW_DIR);
    const stateFile = path.join(queueRoot, STATE_FILE);
    const state = loadState(stateFile);
    const summary = { restored: [], published: [], discarded: [], manualReview: [], quarantine: [], pending: 0, remaining: 0, newTags: 0, providers: {} };
    const moves = [];   // { folder, kind, reason, ref?, provider? }

    // 0. Before the fix in dedup.mjs, an original could be discarded as a duplicate of its own
    // discarded copy (ref -> a Discarded duplicate): those go back to Raw
    summary.restored = restoreWrongDuplicates(queueRoot);
    if (summary.restored.length) console.log(`Restored ${summary.restored.length} originals discarded as duplicates of duplicates`);

    // 1. Pre-filter all of Raw (no AI)
    const known = await buildKnownIndex({ dbRoot, queueRoot, includeRaw: false });
    const published = await buildKnownIndex({ dbRoot });
    const candidates = [];
    for (const folder of listRawFolders(queueRoot)) {
        const entry = await readRawFolder(path.join(rawRoot, folder));
        if (entry.error) { moves.push({ folder, kind: 'discarded', reason: `invalid: ${entry.error}` }); continue; }
        const duplicate = known.match(contentKeys(entry.keys));
        if (duplicate) { moves.push({ folder, kind: 'discarded', reason: 'duplicate', ref: duplicate.ref }); continue; }
        const existing = entry.keys.nameAuthor && published.match({ nameAuthor: entry.keys.nameAuthor });
        if (existing) { moves.push({ folder, kind: 'discarded', reason: 'existing-character', ref: existing.ref }); continue; }
        known.add(entry.keys, `${RAW_DIR}/${folder}`);
        candidates.push(folder);
    }
    console.log(`Raw: ${candidates.length + moves.length} folders, ${moves.length} discarded before AI, ${candidates.length} to classify`);

    // 2. Classify a batch
    const batch = [];
    for (const folder of candidates.slice(0, batchSize)) batch.push(await readRawFolder(path.join(rawRoot, folder)));
    summary.remaining = Math.max(0, candidates.length - batch.length);

    const categoriesFile = path.join(dbRoot, 'categories.json');
    let categoriesJson = readJson(categoriesFile);
    const knownCategories = categoriesJson.map(c => c.name);
    const providers = deps.providers
        ?? (env.PROCESSOR_FAKE_AI === '1' ? [fakeProvider] : selectProviders(makeProviders(env, fetchImpl), options.provider));
    console.log(`AI providers: ${providers.map(p => p.name).join(', ') || 'none'}`);
    const chain = new ProviderChain(providers, state, now);
    const results = batch.length
        ? await classifyEntries(batch, chain, summarizeCategories(categoriesJson, readManifests(dbRoot)), perCall)
        : new Map();

    // 3. Publish or move
    const upload = dryRun
        ? async buffer => `https://example.invalid/${crypto.createHash('sha1').update(buffer).digest('hex')}.webp`
        : deps.upload ?? (buffer => env.FREEIMAGE_TOKEN ? uploadFreeimage(buffer, env.FREEIMAGE_TOKEN, fetchImpl) : null);
    const avatarDeps = {
        fetchImage: deps.fetchImage ?? (url => fetchImage(url, fetchImpl)),
        generate: dryRun ? () => placeholderImage() : deps.generate ?? (prompt => generateAvatar(prompt, env, fetchImpl)),
        upload
    };
    const checkImage = deps.classifyImage ?? classifyImage;
    const newTags = [];
    const created = [];   // { entry, rating, folderName, categories, provider, files }

    // A character that fails MAX_ATTEMPTS runs goes to Manual Review, so it
    // cannot keep spending AI calls or block the head of the queue
    const fail = (entry, why) => {
        const attempts = state.attempts[entry.folder] = (state.attempts[entry.folder] ?? 0) + 1;
        if (attempts >= MAX_ATTEMPTS) {
            moves.push({ folder: entry.folder, kind: 'manual-review', reason: `failed ${attempts} runs: ${why}` });
        } else {
            console.warn(`  ${entry.folder}: ${why} (attempt ${attempts}), stays in Raw`);
            summary.pending++;
        }
    };

    for (const entry of batch) {
        const result = results.get(entry.folder);
        if (!result || result.pending) { summary.pending++; continue; }
        if (result.refused) { moves.push({ folder: entry.folder, kind: 'manual-review', reason: 'refused by every AI provider' }); continue; }

        // Any unexpected error only costs this character a run: it stays in Raw
        let target = null;
        try {
            const { analysis, provider } = result;
            const first = decideDestination(analysis, null);
            if (first.kind !== 'publish') { moves.push({ folder: entry.folder, kind: first.kind, reason: first.reason, provider }); continue; }

            const avatar = await resolveAvatar(entry.character, analysis.imagePrompt, env, avatarDeps);
            // The avatar is already uploaded (or replaced by a generated one): only the other images are left
            if (!avatar.retry) entry.character.avatar = { ...entry.character.avatar, url: avatar.publicUrl };
            const embeddedOk = !avatar.retry && await replaceDataImages(entry.data, upload);
            if (avatar.retry || !embeddedOk) {
                const attempts = state.attempts[entry.folder] = (state.attempts[entry.folder] ?? 0) + 1;
                if (attempts < MAX_ATTEMPTS) {
                    console.warn(`  ${entry.folder}: no usable avatar/image upload (attempt ${attempts}), stays in Raw`);
                    summary.pending++;
                    continue;
                }
                console.warn(`  ${entry.folder}: publishing without the missing images after ${attempts} attempts`);
            }
            // Whatever upload still failed is dropped rather than committed as base64
            stripDataImages(entry.data);

            let nsfw = null;
            if (!avatar.retry) {
                try { nsfw = await checkImage(avatar.original); } catch (error) { console.warn(`  ${entry.folder}: nsfwjs failed (${error.message})`); }
            }
            const { rating } = decideDestination(analysis, nsfw?.containsNSFW ?? null);
            const categories = filterCategories(analysis.categories, knownCategories);
            const folderName = uniqueFolderName(entry.folder, name =>
                ['sfw', 'nsfw'].some(r => existsAnyCase(path.join(dbRoot, CHARACTERS_DIR, r), name)));

            const files = buildCharacterFiles({
                entry, analysis: { ...analysis, categories }, rating, folderName,
                avatarWebp: avatar.retry ? null : avatar.webp, avatarUrl: avatar.retry ? '' : avatar.publicUrl,
                nsfwPredictions: nsfw, uuid: crypto.randomUUID(), now: now()
            });
            target = path.join(dbRoot, CHARACTERS_DIR, rating, folderName);
            writeFiles(target, files);
            created.push({ entry, rating, folderName, categories, provider, files });
        } catch (error) {
            console.error(`  ${entry.folder}: ${error.stack || error}`);
            if (target) fs.rmSync(target, { recursive: true, force: true });
            fail(entry, error.message);
        }
    }

    // 4. Same validation as the sync; a folder it would reject is not published
    const syncScript = options.syncScript ?? path.join(dbRoot, '.github/scripts/sync-characters.mjs');
    const { readFolders } = await import(pathToFileURL(syncScript).href);
    const checkRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'processor-check-'));
    // (written again from memory: fs.cpSync crashes Node 22 on Windows with some unicode folder names)
    for (const { rating, folderName, files } of created) writeFiles(path.join(checkRoot, CHARACTERS_DIR, rating, folderName), files);
    const invalid = new Map(readFolders(checkRoot).filter(f => f.errors.length).map(f => [f.folder, f.errors]));
    fs.rmSync(checkRoot, { recursive: true, force: true });

    for (const item of created) {
        const folderPath = `${CHARACTERS_DIR}/${item.rating}/${item.folderName}`;
        if (invalid.has(folderPath)) {
            fs.rmSync(path.join(dbRoot, folderPath), { recursive: true, force: true });
            fail(item.entry, `rejected by the sync validation (${invalid.get(folderPath).join('; ')})`);
            continue;
        }
        newTags.push(...newTagsFor(mergeTags(categoriesJson, newTags), item.categories, item.rating));
        summary.published.push({ folder: item.entry.folder, rating: item.rating, path: folderPath, provider: item.provider });
        delete state.attempts[item.entry.folder];
        fs.rmSync(path.join(rawRoot, item.entry.folder), { recursive: true, force: true });
    }

    if (newTags.length) {
        categoriesJson = mergeTags(categoriesJson, newTags);
        fs.writeFileSync(categoriesFile, JSON.stringify(categoriesJson, null, 4));
        summary.newTags = newTags.length;
    }

    for (const move of moves) {
        const targetDir = path.join(queueRoot, QUEUE_DIR, TARGETS[move.kind]);
        const name = uniqueFolderName(move.folder, n => existsAnyCase(targetDir, n));
        fs.mkdirSync(targetDir, { recursive: true });
        fs.renameSync(path.join(rawRoot, move.folder), path.join(targetDir, name));
        fs.writeFileSync(path.join(targetDir, name, '_reason.json'), JSON.stringify({
            reason: move.reason, ref: move.ref ?? null, provider: move.provider ?? null, date: now().toISOString()
        }, null, 2) + '\n');
        delete state.attempts[move.folder];
        summary[SUMMARY_KEYS[move.kind]].push({ folder: move.folder, reason: move.reason, ...(move.ref && { ref: move.ref }) });
    }

    for (const [name, usage] of Object.entries(state.providers)) summary.providers[name] = usage.calls;
    saveState(stateFile, state);
    if (options.summaryFile) fs.writeFileSync(options.summaryFile, JSON.stringify(summary, null, 2) + '\n');

    console.log(`Published ${summary.published.length}, discarded ${summary.discarded.length}, manual review ${summary.manualReview.length}, `
        + `quarantine ${summary.quarantine.length}, pending ${summary.pending}, not reached ${summary.remaining}, new tags ${summary.newTags}`);
    return summary;
}

function parseArgs(argv) {
    const args = Object.fromEntries(argv.map(arg => {
        const [key, ...value] = arg.replace(/^--/, '').split('=');
        return [key, value.length ? value.join('=') : true];
    }));
    if (!args.queue || !args.db) throw new Error('usage: process-raw.mjs --queue=<dir> --db=<dir> [--batch-size=25] [--per-call=5] [--dry-run] [--summary=<file>]');
    return {
        queueRoot: path.resolve(args.queue),
        dbRoot: path.resolve(args.db),
        batchSize: Number(args['batch-size'] ?? 25),
        perCall: Number(args['per-call'] ?? 5),
        provider: typeof args.provider === 'string' ? args.provider : '',
        dryRun: args['dry-run'] === true || args['dry-run'] === 'true',
        summaryFile: args.summary ? path.resolve(args.summary) : null
    };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    run(parseArgs(process.argv.slice(2))).catch(error => {
        console.error(error);
        process.exit(1);
    });
}
