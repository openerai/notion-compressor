const fs = require('fs/promises');
const path = require('path');
const sharp = require('sharp');
const { uniqueOutputPath } = require('./utils');

// Animated images (animated WebP/GIF) need special handling — disable here.
sharp.cache(false);

// Notion renders images at ~1920px wide on desktop. 2560px gives 2x retina
// headroom without bloating files. Anything larger is wasted bytes for Notion.
const MAX_DIMENSION = 2560;
// If an image is comfortably under all limits we still pass it through to
// preserve the original. This threshold says "small file + small dimensions".
const PASSTHROUGH_BYTES = 1.5 * 1024 * 1024; // 1.5 MB

async function encodeWebp(pipeline, quality, lossless = false) {
  return pipeline
    .clone()
    .webp({ quality, lossless, effort: 6, smartSubsample: true })
    .toBuffer();
}

async function tryLossless(pipeline, targetBytes, onProgress) {
  onProgress?.({ stage: 'lossless probe' });
  const buf = await pipeline.clone().webp({ lossless: true, effort: 6 }).toBuffer();
  if (buf.length <= targetBytes) return { buffer: buf, mode: 'webp-lossless' };
  return null;
}

async function searchLossy(pipeline, targetBytes, onProgress, encoder) {
  // Binary search on quality 30..95 — find the highest quality that fits.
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

/**
 * Compute target dimensions so the longer side ≤ MAX_DIMENSION while
 * preserving aspect ratio. Returns `null` if no downscale needed.
 */
function plannedSize(width, height) {
  if (!width || !height) return null;
  const longer = Math.max(width, height);
  if (longer <= MAX_DIMENSION) return null;
  const scale = MAX_DIMENSION / longer;
  return {
    width: Math.round(width * scale),
    height: Math.round(height * scale),
    scale,
  };
}

async function compressImage({ inputPath, targetBytes, prefix = 'notion-', outputDir = null, onProgress }) {
  const meta = await sharp(inputPath).rotate().metadata(); // rotate() honors EXIF first
  const inStat = await fs.stat(inputPath);

  const planned = plannedSize(meta.width, meta.height);
  const needsDownscale = planned !== null;

  // Genuinely small + reasonable resolution → keep original.
  if (inStat.size <= PASSTHROUGH_BYTES && !needsDownscale) {
    const outPath = uniqueOutputPath(inputPath, prefix, path.extname(inputPath), outputDir);
    await fs.copyFile(inputPath, outPath);
    return {
      outputPath: outPath,
      meta: {
        mode: 'passthrough',
        width: meta.width,
        height: meta.height,
        srcWidth: meta.width,
        srcHeight: meta.height,
      },
    };
  }

  // Build the base pipeline: EXIF-rotate, then downscale to ≤ MAX_DIMENSION
  // if needed. Everything downstream operates on this rotated/resized image.
  function buildPipeline(width) {
    let p = sharp(inputPath).rotate();
    if (width) p = p.resize({ width, withoutEnlargement: true, fit: 'inside' });
    return p;
  }

  const baseWidth = planned ? planned.width : meta.width;
  const baseHeight = planned ? planned.height : meta.height;

  if (needsDownscale) {
    onProgress?.({ stage: `resize ${meta.width}x${meta.height} → ${baseWidth}x${baseHeight}` });
  }

  // Step 1: lossless WebP at planned size — only viable for screenshots / line art.
  const lossless = await tryLossless(buildPipeline(baseWidth), targetBytes, onProgress);
  if (lossless) {
    const outPath = uniqueOutputPath(inputPath, prefix, '.webp', outputDir);
    await fs.writeFile(outPath, lossless.buffer);
    return {
      outputPath: outPath,
      meta: {
        mode: lossless.mode,
        width: baseWidth,
        height: baseHeight,
        srcWidth: meta.width,
        srcHeight: meta.height,
      },
    };
  }

  // Step 2: lossy WebP at planned size.
  let best = await searchLossy(buildPipeline(baseWidth), targetBytes, onProgress, encodeWebp);

  // Step 3: progressively shrink further if still too big.
  let width = baseWidth;
  let scale = 1.0;
  while (!best && scale > 0.35) {
    scale *= 0.8;
    width = Math.max(640, Math.floor(baseWidth * scale));
    onProgress?.({ stage: `scale ${(scale * 100).toFixed(0)}% (w=${width})` });
    best = await searchLossy(buildPipeline(width), targetBytes, onProgress, encodeWebp);
  }

  if (!best) {
    // Last resort: minimum quality + small width.
    width = Math.max(480, Math.floor(baseWidth * 0.4));
    const buf = await buildPipeline(width).webp({ quality: 30, effort: 6 }).toBuffer();
    best = { buffer: buf, quality: 30 };
  }

  // Read final dimensions so we can report what actually landed on disk.
  const finalMeta = await sharp(best.buffer).metadata();
  const outPath = uniqueOutputPath(inputPath, prefix, '.webp', outputDir);
  await fs.writeFile(outPath, best.buffer);

  const downscaleNote = needsDownscale || scale < 1.0
    ? ` · resized ${meta.width}x${meta.height} → ${finalMeta.width}x${finalMeta.height}`
    : '';

  return {
    outputPath: outPath,
    meta: {
      mode: `webp q=${best.quality}${downscaleNote}`,
      width: finalMeta.width,
      height: finalMeta.height,
      srcWidth: meta.width,
      srcHeight: meta.height,
    },
  };
}

module.exports = { compressImage, MAX_DIMENSION };
