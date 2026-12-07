/**
 * Character images.
 *
 * Most shares carry the avatar as a base64 data URL inside the .gz; others
 * link to an image host, and some have none. The processor needs:
 *   - avatar.webp (max 256 px) in the character folder, which the site shows;
 *   - a public URL (freeimage) to put in the character file instead of the
 *     base64, so no image data ends up in the database repo.
 * Characters without a usable avatar get one generated from the AI's
 * imagePrompt (Workers AI, then Pollinations).
 */
import sharp from 'sharp';

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const AVATAR_SIZE = 256;
const FETCH_TIMEOUT_MS = 20_000;
const DEAD_PERCHANCE_HOST = /^https?:\/\/user-uploads\.perchance\.org\/file\//i;

const DATA_URL = /^data:(image\/[\w.+-]+);base64,(.*)$/is;

/** Where the avatar comes from: { kind: 'data', buffer, mime } | { kind: 'url', url } | { kind: 'none' } */
export function avatarSource(character) {
    const url = String(character?.avatar?.url ?? '').trim();
    const data = DATA_URL.exec(url);
    if (data) return { kind: 'data', buffer: Buffer.from(data[2], 'base64'), mime: data[1].toLowerCase() };
    if (/^https?:\/\//i.test(url)) return { kind: 'url', url: url.replace(DEAD_PERCHANCE_HOST, 'https://user.uploads.dev/file/') };
    return { kind: 'none' };
}

/** Image bytes, or null for errors, non-image answers and files over 10 MB. */
export async function fetchImage(url, fetchImpl = fetch) {
    try {
        const response = await fetchImpl(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
        if (!response.ok) return null;
        if (!String(response.headers.get('content-type') ?? '').toLowerCase().startsWith('image/')) return null;
        if (Number(response.headers.get('content-length')) > MAX_IMAGE_BYTES) return null;
        const buffer = Buffer.from(await response.arrayBuffer());
        return buffer.length && buffer.length <= MAX_IMAGE_BYTES ? buffer : null;
    } catch {
        return null;
    }
}

/** avatar.webp bytes (first frame, max 256 px), or null when the image cannot be read. */
export async function toAvatarWebp(buffer) {
    try {
        return await sharp(buffer, { animated: false })
            .rotate()
            .resize(AVATAR_SIZE, AVATAR_SIZE, { fit: 'inside', withoutEnlargement: true })
            .webp({ quality: 80 })
            .toBuffer();
    } catch {
        return null;
    }
}

/** Public URL of the uploaded image, or null. */
export async function uploadFreeimage(buffer, key, fetchImpl = fetch) {
    const form = new FormData();
    form.set('key', key);
    form.set('action', 'upload');
    form.set('source', buffer.toString('base64'));
    form.set('format', 'json');
    try {
        const response = await fetchImpl('https://freeimage.host/api/1/upload', { method: 'POST', body: form, signal: AbortSignal.timeout(60_000) });
        if (!response.ok) return null;
        return (await response.json())?.image?.url || null;
    } catch {
        return null;
    }
}

/** A generated image for the prompt: Workers AI (FLUX schnell), then Pollinations. */
export async function generateAvatar(prompt, env, fetchImpl = fetch) {
    if (!String(prompt ?? '').trim()) return null;
    if (env.CLOUDFLARE_ACCOUNT_ID && env.CLOUDFLARE_API_TOKEN) {
        try {
            const model = env.WORKERS_AI_IMAGE_MODEL || '@cf/black-forest-labs/flux-1-schnell';
            const response = await fetchImpl(`https://api.cloudflare.com/client/v4/accounts/${env.CLOUDFLARE_ACCOUNT_ID}/ai/run/${model}`, {
                method: 'POST',
                headers: { authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}`, 'content-type': 'application/json' },
                body: JSON.stringify({ prompt, steps: 4 }),
                signal: AbortSignal.timeout(60_000)
            });
            const image = response.ok ? (await response.json())?.result?.image : null;
            if (image) return Buffer.from(image, 'base64');
        } catch (error) {
            console.warn(`    workers-ai image: ${error.message}`);
        }
    }
    const url = `https://image.pollinations.ai/prompt/${encodeURIComponent(prompt)}?width=512&height=512&nologo=true`;
    return fetchImage(url, fetchImpl);
}

/**
 * Avatar for a character being published.
 * deps: { fetchImage(url), generate(prompt), upload(buffer) -> url | null }
 * Returns { webp, original, publicUrl, generated }, or { retry: true } when
 * no image could be made or an embedded/generated one could not be uploaded.
 */
export async function resolveAvatar(character, imagePrompt, env, deps) {
    const source = avatarSource(character);
    let original = source.kind === 'data' ? source.buffer : source.kind === 'url' ? await deps.fetchImage(source.url) : null;
    let webp = original && await toAvatarWebp(original);
    let generated = false;

    if (!webp) {
        original = await deps.generate(imagePrompt);
        webp = original && await toAvatarWebp(original);
        generated = true;
        if (!webp) return { retry: true };
    }

    let publicUrl = await deps.upload(original);
    if (!publicUrl) {
        if (source.kind !== 'url' || generated) return { retry: true };
        publicUrl = source.url;
    }
    return { webp, original, publicUrl, generated };
}

/**
 * Replaces the base64 images left in a character (avatar, scene background)
 * with uploaded copies. False when an upload failed; that image is left as is.
 */
export async function replaceDataImages(character, upload) {
    const slots = [
        [character.avatar, 'url'],
        [character.scene?.background, 'url']
    ];
    let ok = true;
    for (const [holder, key] of slots) {
        const data = holder && DATA_URL.exec(String(holder[key] ?? ''));
        if (!data) continue;
        const url = await upload(Buffer.from(data[2], 'base64'));
        if (url) holder[key] = url;
        else ok = false;
    }
    return ok;
}
