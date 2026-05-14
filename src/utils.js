const path = require('path');

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.tif', '.tiff']);
const VIDEO_EXTS = new Set(['.mp4', '.mov', '.mkv', '.avi', '.webm', '.m4v']);

function classifyFile(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (ext === '.gif') return 'video'; // animated GIF → re-encode as video for size
  return 'unknown';
}

function humanBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 2 : 1)} ${units[i]}`;
}

function uniqueOutputPath(inputPath, prefix, ext, outputDir = null) {
  const dir = outputDir || path.dirname(inputPath);
  const base = path.basename(inputPath, path.extname(inputPath));
  const fs = require('fs');
  let candidate = path.join(dir, `${prefix}${base}${ext}`);
  let n = 1;
  while (fs.existsSync(candidate) || path.resolve(candidate) === path.resolve(inputPath)) {
    candidate = path.join(dir, `${prefix}${base}-${n}${ext}`);
    n++;
  }
  return candidate;
}

module.exports = { classifyFile, humanBytes, uniqueOutputPath };
