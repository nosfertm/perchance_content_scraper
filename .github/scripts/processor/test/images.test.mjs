import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { avatarSource, fetchImage, toAvatarWebp, uploadFreeimage, generateAvatar, resolveAvatar, replaceDataImages, stripDataImages, hasDataImage } from '../images.mjs';

const png = (width = 600, height = 400) => sharp({ create: { width, height, channels: 3, background: '#f00' } }).png().toBuffer();
const dataUrl = async () => `data:image/png;base64,${(await png(40, 40)).toString('base64')}`;
const imageResponse = (buffer, type = 'image/png') => new Response(buffer, { status: 200, headers: { 'content-type': type } });

test('avatarSource reads data URLs, rewrites the dead Perchance host and reports missing avatars', async () => {
    const data = avatarSource({ avatar: { url: await dataUrl() } });
    assert.equal(data.kind, 'data');
    assert.equal(data.mime, 'image/png');
    assert.ok(Buffer.isBuffer(data.buffer));
    assert.deepEqual(avatarSource({ avatar: { url: 'https://user-uploads.perchance.org/file/abc.jpg' } }),
        { kind: 'url', url: 'https://user.uploads.dev/file/abc.jpg' });
    assert.deepEqual(avatarSource({ avatar: { url: '' } }), { kind: 'none' });
    assert.deepEqual(avatarSource({}), { kind: 'none' });
});

test('fetchImage returns null for HTML, errors and oversized files', async () => {
    const image = await png();
    assert.ok(await fetchImage('https://x/a.png', async () => imageResponse(image)));
    assert.equal(await fetchImage('https://x/a', async () => new Response('<html>', { headers: { 'content-type': 'text/html' } })), null);
    assert.equal(await fetchImage('https://x/a', async () => new Response('', { status: 404 })), null);
    assert.equal(await fetchImage('https://x/a', async () => new Response('x', { headers: { 'content-type': 'image/png', 'content-length': String(11 * 1024 * 1024) } })), null);
    assert.equal(await fetchImage('https://x/a', async () => { throw new Error('offline'); }), null);
});

test('toAvatarWebp shrinks to 256 px, keeps the first GIF frame and rejects non-images', async () => {
    const webp = await toAvatarWebp(await png(600, 400));
    const meta = await sharp(webp).metadata();
    assert.equal(meta.format, 'webp');
    assert.equal(meta.width, 256);

    // Two different frames (identical ones are merged by the GIF encoder)
    const red = await png(40, 40);
    const blue = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#00f' } }).png().toBuffer();
    const gif = await sharp([red, blue], { join: { animated: true } }).gif().toBuffer();
    assert.equal((await sharp(gif).metadata()).pages, 2);
    const gifWebp = await toAvatarWebp(gif);
    assert.equal((await sharp(gifWebp).metadata()).pages ?? 1, 1);

    assert.equal(await toAvatarWebp(Buffer.from('not an image')), null);
});

test('uploadFreeimage posts the image and returns its URL', async () => {
    let form;
    const url = await uploadFreeimage(await png(), 'key', async (target, init) => {
        assert.equal(target, 'https://freeimage.host/api/1/upload');
        form = init.body;
        return new Response(JSON.stringify({ status_code: 200, image: { url: 'https://iili.io/x.png' } }));
    });
    assert.equal(url, 'https://iili.io/x.png');
    assert.equal(form.get('key'), 'key');
    assert.equal(form.get('format'), 'json');
    assert.equal(await uploadFreeimage(await png(), 'key', async () => new Response('', { status: 500 })), null);
});

test('generateAvatar uses Workers AI and falls back to Pollinations', async () => {
    const image = await png(64, 64);
    const env = { CLOUDFLARE_ACCOUNT_ID: 'a', CLOUDFLARE_API_TOKEN: 't' };
    const hosts = [];
    const ok = await generateAvatar('a red cat', env, async url => {
        hosts.push(new URL(url).hostname);
        return new Response(JSON.stringify({ result: { image: image.toString('base64') } }));
    });
    assert.ok(ok.equals(image));
    const fallback = await generateAvatar('a red cat', env, async url => {
        hosts.push(new URL(url).hostname);
        return url.includes('cloudflare') ? new Response('', { status: 429 }) : imageResponse(image, 'image/jpeg');
    });
    assert.ok(fallback.equals(image));
    assert.deepEqual(hosts, ['api.cloudflare.com', 'api.cloudflare.com', 'image.pollinations.ai']);
});

test('resolveAvatar: a broken avatar URL falls back to a generated image', async () => {
    const image = await png();
    const calls = [];
    const deps = {
        fetchImage: async url => { calls.push(`fetch ${url}`); return null; },
        generate: async prompt => { calls.push(`generate ${prompt}`); return image; },
        upload: async () => 'https://iili.io/gen.png'
    };
    const result = await resolveAvatar({ avatar: { url: 'https://dead.example/a.png' } }, 'a red cat', {}, deps);
    assert.deepEqual(calls, ['fetch https://dead.example/a.png', 'generate a red cat']);
    assert.equal(result.publicUrl, 'https://iili.io/gen.png');
    assert.equal((await sharp(result.webp).metadata()).width, 256);
});

test('resolveAvatar keeps the original URL when the upload fails, retries for embedded images', async () => {
    const image = await png();
    const failingUpload = { fetchImage: async () => image, generate: async () => image, upload: async () => null };
    const fromUrl = await resolveAvatar({ avatar: { url: 'https://user.uploads.dev/file/a.png' } }, '', {}, failingUpload);
    assert.equal(fromUrl.publicUrl, 'https://user.uploads.dev/file/a.png');
    assert.deepEqual(await resolveAvatar({ avatar: { url: await dataUrl() } }, '', {}, failingUpload), { retry: true });
    assert.deepEqual(await resolveAvatar({}, 'x', {}, { ...failingUpload, generate: async () => null }), { retry: true });
});

test('replaceDataImages leaves no data URL in the character', async () => {
    const character = { avatar: { url: await dataUrl() }, scene: { background: { url: await dataUrl() }, music: { url: '' } } };
    assert.equal(await replaceDataImages(character, async () => 'https://iili.io/up.png'), true);
    assert.ok(!JSON.stringify(character).includes('data:image'));
    assert.equal(character.scene.background.url, 'https://iili.io/up.png');

    const other = { avatar: { url: 'https://keep/me.png' }, scene: { background: { url: await dataUrl() } } };
    assert.equal(await replaceDataImages(other, async () => null), false);
    assert.equal(other.avatar.url, 'https://keep/me.png');
});

test('replaceDataImages covers every field and images embedded in code, one upload per image', async () => {
    const a = await dataUrl();
    const b = `data:image/png;base64,${(await png(30, 30)).toString('base64')}`;
    const character = {
        avatar: { url: 'https://keep/me.png' },
        userCharacter: { avatar: { url: a } },
        metaImage: ` ${a}`,
        customData: { PUBLIC: { characters: { x: { url: b } } } },
        customCode: `oc.thread.avatar = "${a}"; if (url.startsWith("data:image/")) {}`,
        messageWrapperStyle: `background: url(${b});`,
        initialMessages: [{ content: `<img src="${a}">` }]
    };
    const uploaded = [];
    assert.equal(await replaceDataImages(character, async buffer => { uploaded.push(buffer); return `https://iili.io/${uploaded.length}.png`; }), true);
    assert.equal(uploaded.length, 2);
    assert.ok(!hasDataImage(JSON.stringify(character)));
    assert.equal(character.userCharacter.avatar.url, 'https://iili.io/1.png');
    assert.match(character.customCode, /startsWith\("data:image\/"\)/, 'short literals are left alone');
});

test('stripDataImages removes what could not be uploaded', () => {
    const character = { avatar: { url: 'data:image/png;base64,' + 'A'.repeat(200) }, customCode: 'x = "data:image/png;base64,' + 'B'.repeat(200) + '"' };
    stripDataImages(character);
    assert.equal(character.avatar.url, '');
    assert.equal(character.customCode, 'x = ""');
    assert.ok(!hasDataImage(JSON.stringify(character)));
});
