/**
 * NSFW check of an avatar with nsfwjs (bundled MobileNetV2 model, pure JS
 * TensorFlow: no native binary to build on the runner). The image is decoded
 * by sharp, so any format sharp reads works.
 */
import sharp from 'sharp';

// Same thresholds as the old processor
export const NSFW_THRESHOLDS = { Porn: 0.7, Sexy: 0.8, Hentai: 0.7 };
const MODEL_INPUT = 224;

export const isNsfw = predictions =>
    predictions.some(p => p.className in NSFW_THRESHOLDS && p.probability >= NSFW_THRESHOLDS[p.className]);

let modelPromise = null;

async function loadModel() {
    const tf = await import('@tensorflow/tfjs');
    const nsfwjs = await import('nsfwjs');
    await tf.ready();
    return { tf, model: await nsfwjs.load() };
}

/** { predictions: [{ className, probability }], containsNSFW } */
export async function classifyImage(buffer) {
    modelPromise ??= loadModel();
    const { tf, model } = await modelPromise;
    const pixels = await sharp(buffer, { animated: false })
        .removeAlpha()
        .resize(MODEL_INPUT, MODEL_INPUT, { fit: 'fill' })
        .raw()
        .toBuffer();
    const input = tf.tensor3d(new Uint8Array(pixels), [MODEL_INPUT, MODEL_INPUT, 3], 'int32');
    try {
        const predictions = await model.classify(input, 5);
        return { predictions, containsNSFW: isNsfw(predictions) };
    } finally {
        input.dispose();
    }
}
