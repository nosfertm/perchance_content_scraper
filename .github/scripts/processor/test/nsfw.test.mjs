import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { isNsfw, classifyImage } from '../nsfw.mjs';

test('isNsfw applies the old processor thresholds', () => {
    const p = (Porn, Sexy, Hentai) => [{ className: 'Porn', probability: Porn }, { className: 'Sexy', probability: Sexy }, { className: 'Hentai', probability: Hentai }, { className: 'Neutral', probability: 0.9 }];
    assert.equal(isNsfw(p(0.69, 0.79, 0.69)), false);
    assert.equal(isNsfw(p(0.7, 0, 0)), true);
    assert.equal(isNsfw(p(0, 0.8, 0)), true);
    assert.equal(isNsfw(p(0, 0, 0.7)), true);
});

// Loads the real model (slow): NSFW_TEST=1 npm test
test('classifyImage runs the model on a plain image', { skip: process.env.NSFW_TEST !== '1' }, async () => {
    const image = await sharp({ create: { width: 300, height: 300, channels: 3, background: '#f00' } }).png().toBuffer();
    const result = await classifyImage(image);
    assert.equal(result.predictions.length, 5);
    assert.equal(result.containsNSFW, false);
});
