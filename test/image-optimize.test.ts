import 'reflect-metadata';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { MAX_IMAGE_BYTES, StorageService } from '../src/uploads/storage.service';

const fakeConfig = { get: () => undefined } as never;
const storage = new StorageService(fakeConfig);

async function noisyJpeg(width: number, height: number, quality = 90) {
  const raw = Buffer.alloc(width * height * 3);
  let seed = 7;
  for (let i = 0; i < raw.length; i += 1) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    raw[i] = seed & 0xff;
  }
  return sharp(raw, { raw: { width, height, channels: 3 } }).jpeg({ quality }).toBuffer();
}

test('uploaded images convert to WebP under 60 KB with quality preserved', async () => {
  // 1. Realistic product-like image (smooth gradients) keeps full resolution and high quality.
  const gradient = Buffer.alloc(900 * 900 * 3);
  for (let y = 0; y < 900; y += 1) {
    for (let x = 0; x < 900; x += 1) {
      const o = (y * 900 + x) * 3;
      gradient[o] = Math.round((x / 900) * 220);
      gradient[o + 1] = Math.round((y / 900) * 200);
      gradient[o + 2] = 180 - Math.round((x / 900) * 100);
    }
  }
  const productJpeg = await sharp(gradient, { raw: { width: 900, height: 900, channels: 3 } }).jpeg({ quality: 95 }).toBuffer();
  const optimized = await storage.optimizeImage(productJpeg, 'image/jpeg', 'products');
  assert.equal(optimized.mimetype, 'image/webp');
  assert.equal(optimized.converted, true);
  assert.ok(optimized.buffer.length <= MAX_IMAGE_BYTES, `expected <= 60KB, got ${optimized.buffer.length}`);
  assert.equal(optimized.width, 900);
  assert.equal(optimized.height, 900);
  assert.ok((optimized.quality ?? 0) >= 80, `expected high quality, got ${optimized.quality}`);
  const meta = await sharp(optimized.buffer).metadata();
  assert.equal(meta.format, 'webp');

  // 2. Hard-to-compress photo still lands under 60 KB (falls back to smaller dimensions).
  const tough = await noisyJpeg(1200, 900);
  const toughOut = await storage.optimizeImage(tough, 'image/jpeg', 'products');
  assert.ok(toughOut.buffer.length <= MAX_IMAGE_BYTES, `expected <= 60KB, got ${toughOut.buffer.length}`);
  assert.equal(toughOut.mimetype, 'image/webp');

  // 3. Transparency is preserved for PNGs.
  const png = await sharp({
    create: { width: 300, height: 300, channels: 4, background: { r: 16, g: 70, b: 249, alpha: 0.4 } },
  }).png().toBuffer();
  const pngOut = await storage.optimizeImage(png, 'image/png', 'products');
  assert.ok(pngOut.buffer.length <= MAX_IMAGE_BYTES);
  const pngMeta = await sharp(pngOut.buffer).metadata();
  assert.equal(pngMeta.format, 'webp');
  assert.equal(pngMeta.hasAlpha, true);

  // 4. Already-small WebP files are stored untouched (no re-encode loss).
  const smallWebp = await sharp({ create: { width: 64, height: 64, channels: 3, background: { r: 10, g: 20, b: 30 } } }).webp({ quality: 80 }).toBuffer();
  const kept = await storage.optimizeImage(smallWebp, 'image/webp', 'products');
  assert.equal(kept.converted, false);
  assert.equal(kept.buffer, smallWebp);
});

test('saveImage stores converted .webp under uploads and rejects bad signatures', async () => {
  const jpeg = await noisyJpeg(400, 300, 85);
  const result = await storage.saveImage(
    { buffer: jpeg, mimetype: 'image/jpeg', size: jpeg.length } as Express.Multer.File,
    'products',
  );
  assert.ok(result.url.startsWith('/uploads/products/'));
  assert.ok(result.url.endsWith('.webp'), `expected .webp url, got ${result.url}`);
  assert.equal(result.mimetype, 'image/webp');
  assert.ok(result.size <= MAX_IMAGE_BYTES);
  assert.ok(result.originalSize === jpeg.length);
  await unlink(join(process.cwd(), result.url)).catch(() => undefined);

  await assert.rejects(
    storage.saveImage(
      { buffer: Buffer.from('not an image at all'), mimetype: 'image/jpeg', size: 19 } as Express.Multer.File,
      'products',
    ),
    /does not match its image type/,
  );
});
