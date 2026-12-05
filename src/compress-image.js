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

const FORMATS = ['webp', 'jpg', 'png'];

// Per-format encoders. `lossless` is tried first (null = format has none worth
// trying), then `lossy(q)` is binary-searched on quality.
const ENCODERS = {
  webp: {
    ext: '.webp',
    label: 'webp',
    lossless: (p) => p.clone().webp({ lossless: true, effort: 6 }).toBuffer(),
    lossy: (p, q) => p.clone().webp({ quality: q, effort: 6, smartSubsample: true }).toBuffer(),
  },
  jpg: {
    ext: '.jpg',
    label: 'jpg',
    lossless: null,
    // JPEG has no alpha: flatten transparent areas onto white.
    lossy: (p, q) => p.clone().flatten({ background: '#ffffff' })
      .jpeg({ quality: q, mozjpeg: true, chromaSubsampling: q >= 90 ? '4:4:4' : '4:2:0' })
      .toBuffer(),
  },
  png: {
    ext: '.png',
    label: 'png',
    // NB: sharp's `effort` option for PNG silently switches on palette (256-colour)
    // mode, so it must NOT be set here or "lossless" output loses colour.
    lossless: (p) => p.clone().png({ compressionLevel: 9, adaptiveFiltering: true }).toBuffer(),
    // "Lossy" PNG = palette quantization (pngquant-style, ≤256 colours).
    lossy: (p, q) => p.clone().png({ palette: true, quality: q, compressionLevel: 9, effort: 10 }).toBuffer(),
  },
};

async function searchLossy(pipeline, targetBytes, onProgress, encoder) {
  // Binary search on quality 30..95 — find the highest quality that fits.
  let low = 30;
  let high = 95;
  let best = null;
  for (let iter = 0; iter < 7; iter++) {
    const q = Math.round((low + high) / 2);
    onProgress?.({ stage: `${encoder.label} q=${q}` });
    const buf = await encoder.lossy(pipeline, q);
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
 * Compute target dimensions: first apply the user's resolution percentage,
 * then cap the longer side at MAX_DIMENSION. Returns `null` if no resize needed.
 */
function plannedSize(width, height, scalePercent = 100) {
  if (!width || !height) return null;
  let scale = Math.min(1, Math.max(0.01, scalePercent / 100));
  const longer = Math.max(width, height) * scale;
  if (longer > MAX_DIMENSION) scale *= MAX_DIMENSION / longer;
  if (scale >= 1) return null;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    scale,
  };
}

function normalizeFormat(format) {
  const f = String(format || 'webp').toLowerCase();
  if (f === 'jpeg') return 'jpg';
  return FORMATS.includes(f) ? f : 'webp';
}

/**
 * Advanced "resize only" mode: shrink to `scalePercent` of the current
 * resolution and encode once at a fixed quality. No size target, no 2560px cap,
 * no extra shrinking — the output is exactly N% of the original dimensions.
 */
async function resizeOnlyImage({
  inputPath,
  prefix = 'notion-',
  outputDir = null,
  format = 'webp',
  scalePercent = 100,
  quality = 90,
  onProgress,
}) {
  const fmt = normalizeFormat(format);
  const encoder = ENCODERS[fmt];
  const pct = Math.min(100, Math.max(1, Math.round(Number(scalePercent) || 100)));
  const q = Math.min(100, Math.max(1, Math.round(Number(quality) || 90)));

  const meta = await sharp(inputPath).rotate().metadata();
  // EXIF orientation 5-8 means width/height are swapped once rotated.
  const swapped = (meta.orientation || 1) >= 5;
  const srcWidth = swapped ? meta.height : meta.width;
  const srcHeight = swapped ? meta.width : meta.height;
  const width = Math.max(1, Math.round(srcWidth * pct / 100));
  const height = Math.max(1, Math.round(srcHeight * pct / 100));

  onProgress?.({ stage: `resize ${srcWidth}x${srcHeight} → ${width}x${height}` });
  // keepIccProfile: carry the source colour profile (e.g. Display P3) through unchanged.
  let pipeline = sharp(inputPath).rotate().keepIccProfile();
  if (pct < 100) pipeline = pipeline.resize({ width, height, fit: 'fill' });

  onProgress?.({ stage: `${encoder.label} ${fmt === 'png' ? 'lossless' : `q=${q}`}`, progress: 0.5 });
  // PNG has no quality knob worth using here — keep it lossless.
  const buffer = fmt === 'png' ? await encoder.lossless(pipeline) : await encoder.lossy(pipeline, q);

  const finalMeta = await sharp(buffer).metadata();
  const outPath = uniqueOutputPath(inputPath, prefix, encoder.ext, outputDir);
  await fs.writeFile(outPath, buffer);

  return {
    outputPath: outPath,
    meta: {
      mode: `resize only ${pct}% · ${fmt === 'png' ? 'png lossless' : `${encoder.label} q=${q}`}`,
      width: finalMeta.width,
      height: finalMeta.height,
      srcWidth,
      srcHeight,
    },
  };
}

async function compressImage({
  inputPath,
  targetBytes,
  prefix = 'notion-',
  outputDir = null,
  format = 'webp',
  scalePercent = 100,
  mode: imageMode = 'fit',
  quality = 90,
  onProgress,
}) {
  if (imageMode === 'resize') {
    return resizeOnlyImage({ inputPath, prefix, outputDir, format, scalePercent, quality, onProgress });
  }
  const fmt = normalizeFormat(format);
  const encoder = ENCODERS[fmt];
  const pct = Number.isFinite(Number(scalePercent)) ? Number(scalePercent) : 100;

  const meta = await sharp(inputPath).rotate().metadata(); // rotate() honors EXIF first
  const inStat = await fs.stat(inputPath);

  const planned = plannedSize(meta.width, meta.height, pct);
  const needsDownscale = planned !== null;

  // Keep the original only when it's small, needs no resize, and either we're in
  // the default WebP mode (original behaviour) or it already has the chosen format.
  const srcExt = path.extname(inputPath).toLowerCase();
  const srcFmt = srcExt === '.jpeg' ? 'jpg' : srcExt.slice(1);
  const formatOk = fmt === 'webp' || srcFmt === fmt;
  if (inStat.size <= PASSTHROUGH_BYTES && !needsDownscale && formatOk) {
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

  // Build the base pipeline: EXIF-rotate, then resize if needed.
  function buildPipeline(width) {
    let p = sharp(inputPath).rotate().keepIccProfile();
    if (width && width !== meta.width) p = p.resize({ width, withoutEnlargement: true, fit: 'inside' });
    return p;
  }

  const baseWidth = planned ? planned.width : meta.width;
  const baseHeight = planned ? planned.height : meta.height;

  if (needsDownscale) {
    onProgress?.({ stage: `resize ${meta.width}x${meta.height} → ${baseWidth}x${baseHeight}` });
  }

  let best = null;
  let mode = null;

  // Step 1: lossless at planned size (WebP/PNG). Great for screenshots / line art.
  if (encoder.lossless) {
    onProgress?.({ stage: `${encoder.label} lossless` });
    const buf = await encoder.lossless(buildPipeline(baseWidth));
    if (buf.length <= targetBytes) {
      best = { buffer: buf };
      mode = `${encoder.label} lossless`;
    }
  }

  // Step 2: lossy at planned size.
  if (!best) best = await searchLossy(buildPipeline(baseWidth), targetBytes, onProgress, encoder);

  // Step 3: progressively shrink further if still too big.
  let scale = 1.0;
  while (!best && scale > 0.35) {
    scale *= 0.8;
    const width = Math.max(Math.min(640, baseWidth), Math.floor(baseWidth * scale));
    onProgress?.({ stage: `scale ${(scale * 100).toFixed(0)}% (w=${width})` });
    best = await searchLossy(buildPipeline(width), targetBytes, onProgress, encoder);
  }

  if (!best) {
    // Last resort: minimum quality + small width.
    const width = Math.max(Math.min(480, baseWidth), Math.floor(baseWidth * 0.4));
    best = { buffer: await encoder.lossy(buildPipeline(width), 30), quality: 30 };
  }
  if (!mode) mode = `${encoder.label} q=${best.quality}`;

  // Read final dimensions so we can report what actually landed on disk.
  const finalMeta = await sharp(best.buffer).metadata();
  const outPath = uniqueOutputPath(inputPath, prefix, encoder.ext, outputDir);
  await fs.writeFile(outPath, best.buffer);

  const pctNote = pct < 100 ? ` · ${pct}%` : '';

  return {
    outputPath: outPath,
    meta: {
      mode: `${mode}${pctNote}`,
      width: finalMeta.width,
      height: finalMeta.height,
      srcWidth: meta.width,
      srcHeight: meta.height,
    },
  };
}

module.exports = { compressImage, MAX_DIMENSION, FORMATS };
