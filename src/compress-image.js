const fs = require('fs/promises');
const path = require('path');
const sharp = require('sharp');
const { uniqueOutputPath } = require('./utils');

// Animated images (animated WebP/GIF) need special handling — disable here.
sharp.cache(false);

async function encodeWebp(pipeline, quality, lossless = false) {
  return pipeline
    .clone()
    .webp({ quality, lossless, effort: 6, smartSubsample: true })
    .toBuffer();
}

async function encodeAvif(pipeline, quality) {
  return pipeline
    .clone()
    .avif({ quality, effort: 4 })
    .toBuffer();
}

async function tryLossless(inputPath, targetBytes, onProgress) {
  onProgress?.({ stage: 'lossless probe' });
  const buf = await sharp(inputPath).webp({ lossless: true, effort: 6 }).toBuffer();
  if (buf.length <= targetBytes) return { buffer: buf, mode: 'webp-lossless' };
  return null;
}

async function searchLossy(pipeline, targetBytes, onProgress, encoder) {
  // Binary search on quality 30..95
  let low = 30;
  let high = 95;
  let best = null;
  for (let iter = 0; iter < 7; iter++) {
    const q = Math.round((low + high) / 2);
    onProgress?.({ stage: `try q=${q}` });
    const buf = await encoder(pipeline, q);
    if (buf.length <= targetBytes) {
      best = { buffer: buf, quality: q };
      low = q + 1;
    } else {
      high = q - 1;
    }
    if (low > high) break;
  }
  return best;
}

async function compressImage({ inputPath, targetBytes, prefix = 'notion-', outputDir = null, onProgress }) {
  const meta = await sharp(inputPath).metadata();

  // If file is already small enough, just copy through as-is.
  const inStat = await fs.stat(inputPath);
  if (inStat.size <= targetBytes) {
    const outPath = uniqueOutputPath(inputPath, prefix, path.extname(inputPath), outputDir);
    await fs.copyFile(inputPath, outPath);
    return {
      outputPath: outPath,
      meta: { mode: 'passthrough', width: meta.width, height: meta.height },
    };
  }

  // Step 1: try lossless WebP — only worth it for screenshots / illustrations.
  const lossless = await tryLossless(inputPath, targetBytes, onProgress);
  if (lossless) {
    const outPath = uniqueOutputPath(inputPath, prefix, '.webp', outputDir);
    await fs.writeFile(outPath, lossless.buffer);
    return {
      outputPath: outPath,
      meta: { mode: lossless.mode, width: meta.width, height: meta.height },
    };
  }

  // Step 2: lossy WebP at native resolution.
  const basePipeline = sharp(inputPath).rotate(); // honor EXIF orientation
  let best = await searchLossy(basePipeline, targetBytes, onProgress, encodeWebp);
  let scale = 1.0;

  // Step 3: progressively scale down if we still can't fit.
  let width = meta.width;
  while (!best && scale > 0.35) {
    scale *= 0.8;
    width = Math.max(640, Math.floor(meta.width * scale));
    onProgress?.({ stage: `scale ${(scale * 100).toFixed(0)}% (w=${width})` });
    const scaled = sharp(inputPath).rotate().resize({ width, withoutEnlargement: true });
    best = await searchLossy(scaled, targetBytes, onProgress, encodeWebp);
  }

  if (!best) {
    // Last resort: minimum quality + small width.
    width = Math.max(480, Math.floor(meta.width * 0.4));
    const buf = await sharp(inputPath)
      .rotate()
      .resize({ width })
      .webp({ quality: 30, effort: 6 })
      .toBuffer();
    best = { buffer: buf, quality: 30 };
  }

  const outPath = uniqueOutputPath(inputPath, prefix, '.webp', outputDir);
  await fs.writeFile(outPath, best.buffer);
  return {
    outputPath: outPath,
    meta: {
      mode: scale < 1.0 ? `webp q=${best.quality} scale=${scale.toFixed(2)}` : `webp q=${best.quality}`,
      width: scale < 1.0 ? width : meta.width,
      height: meta.height,
    },
  };
}

module.exports = { compressImage };
