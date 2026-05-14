const { spawn } = require('child_process');
const fs = require('fs/promises');
const path = require('path');
const ffmpegPath = require('ffmpeg-static');
const ffprobePath = require('@ffprobe-installer/ffprobe').path;
const { uniqueOutputPath } = require('./utils');

// In the packaged app the ffmpeg binary lives inside app.asar.unpacked.
function resolveBinary(p) {
  if (!p) return p;
  return p.replace('app.asar', 'app.asar.unpacked');
}

const FFMPEG = resolveBinary(ffmpegPath);
const FFPROBE = resolveBinary(ffprobePath);

function runFfmpeg(args, onLine) {
  return new Promise((resolve, reject) => {
    const proc = spawn(FFMPEG, args, { windowsHide: true });
    let stderr = '';
    proc.stderr.on('data', (chunk) => {
      const s = chunk.toString('utf8');
      stderr += s;
      if (onLine) {
        for (const line of s.split(/\r|\n/)) {
          if (line.trim()) onLine(line);
        }
      }
    });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited ${code}\n${stderr.slice(-2000)}`));
    });
  });
}

function runFfprobeJson(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn(FFPROBE, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', (c) => (stdout += c));
    proc.stderr.on('data', (c) => (stderr += c));
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code !== 0) return reject(new Error(`ffprobe exited ${code}\n${stderr}`));
      try {
        resolve(JSON.parse(stdout));
      } catch (e) {
        reject(e);
      }
    });
  });
}

async function probe(inputPath) {
  const data = await runFfprobeJson([
    '-v', 'error',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    inputPath,
  ]);
  const v = (data.streams || []).find((s) => s.codec_type === 'video');
  const a = (data.streams || []).find((s) => s.codec_type === 'audio');
  const duration = parseFloat(data.format?.duration ?? v?.duration ?? '0');
  return {
    duration: isFinite(duration) && duration > 0 ? duration : 0,
    width: v?.width ?? 0,
    height: v?.height ?? 0,
    hasAudio: !!a,
  };
}

async function detectNvenc() {
  if (!FFMPEG) return false;
  return new Promise((resolve) => {
    const proc = spawn(FFMPEG, ['-hide_banner', '-encoders'], { windowsHide: true });
    let out = '';
    proc.stdout.on('data', (c) => (out += c));
    proc.stderr.on('data', (c) => (out += c));
    proc.on('error', () => resolve(false));
    proc.on('close', () => resolve(/h264_nvenc/i.test(out)));
  });
}

// Pick a target width that the chosen video bitrate can actually carry.
// Rough rule of thumb: ~0.07 bits/pixel for h264 at "decent" quality.
function pickWidth(originalWidth, originalHeight, videoBitrate) {
  if (!originalWidth || !originalHeight) return originalWidth;
  const aspect = originalWidth / originalHeight;
  const candidates = [originalWidth, 1920, 1600, 1280, 960, 854, 720, 640, 480];
  for (const w of candidates) {
    if (w > originalWidth) continue;
    const h = Math.round(w / aspect);
    const pixels = w * h;
    const bitsPerPixelSec = videoBitrate / (pixels * 30); // assume 30fps for sizing
    if (bitsPerPixelSec >= 0.07) return w;
  }
  return Math.min(480, originalWidth);
}

function progressFromLine(line, durationSec) {
  // ffmpeg prints "time=00:00:12.34" lines on stderr
  const m = line.match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!m || !durationSec) return null;
  const t = (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]);
  return Math.min(1, t / durationSec);
}

async function encodeOnce({ inputPath, outputPath, videoBitrate, audioBitrate, width, height, useNvenc, durationSec, onProgress, hasAudio }) {
  const args = ['-y', '-hide_banner', '-loglevel', 'error', '-stats', '-i', inputPath];

  // scale filter only if we're changing width
  const filters = [];
  if (width && height) {
    filters.push(`scale=${width}:${height}:flags=lanczos`);
  }
  if (filters.length) args.push('-vf', filters.join(','));

  if (useNvenc) {
    args.push(
      '-c:v', 'h264_nvenc',
      '-preset', 'p7',
      '-tune', 'hq',
      '-rc', 'vbr',
      '-multipass', 'fullres',
      '-b:v', `${videoBitrate}`,
      '-maxrate', `${Math.floor(videoBitrate * 1.4)}`,
      '-bufsize', `${videoBitrate * 2}`,
      '-pix_fmt', 'yuv420p',
    );
  } else {
    args.push(
      '-c:v', 'libx264',
      '-preset', 'medium',
      '-b:v', `${videoBitrate}`,
      '-maxrate', `${Math.floor(videoBitrate * 1.4)}`,
      '-bufsize', `${videoBitrate * 2}`,
      '-pix_fmt', 'yuv420p',
    );
  }

  if (hasAudio) {
    args.push('-c:a', 'aac', '-b:a', `${audioBitrate}`);
  } else {
    args.push('-an');
  }

  args.push('-movflags', '+faststart', outputPath);

  await runFfmpeg(args, (line) => {
    const p = progressFromLine(line, durationSec);
    if (p != null) onProgress?.({ stage: 'encoding', progress: p });
  });
}

async function compressVideo({ inputPath, targetBytes, useNvenc, prefix = 'notion-', outputDir = null, onProgress }) {
  const info = await probe(inputPath);
  if (!info.duration) throw new Error('Could not determine video duration.');

  // Pass-through if already small enough.
  const inStat = await fs.stat(inputPath);
  if (inStat.size <= targetBytes && path.extname(inputPath).toLowerCase() === '.mp4') {
    const outPath = uniqueOutputPath(inputPath, prefix, '.mp4', outputDir);
    await fs.copyFile(inputPath, outPath);
    return { outputPath: outPath, meta: { mode: 'passthrough', duration: info.duration } };
  }

  const outPath = uniqueOutputPath(inputPath, prefix, '.mp4', outputDir);

  // Iterate: encode, measure, adjust. Most files hit it in 1-2 passes.
  let audioBitrate = info.hasAudio ? (info.duration > 30 ? 128_000 : 96_000) : 0;
  let totalBudgetBits = targetBytes * 8;
  let videoBitrate = Math.floor((totalBudgetBits - audioBitrate * info.duration) / info.duration);
  if (videoBitrate < 200_000) {
    // very long video — drop audio quality further
    audioBitrate = info.hasAudio ? 64_000 : 0;
    videoBitrate = Math.floor((totalBudgetBits - audioBitrate * info.duration) / info.duration);
  }
  if (videoBitrate < 100_000) {
    throw new Error(`Video is too long (${info.duration.toFixed(0)}s) for a ${(targetBytes/1024/1024).toFixed(1)}MB target.`);
  }

  let width = pickWidth(info.width, info.height, videoBitrate);
  const aspect = info.width && info.height ? info.width / info.height : null;
  let height = aspect ? Math.round(width / aspect / 2) * 2 : 0;
  if (width === info.width) { width = 0; height = 0; } // signals "don't scale"

  for (let attempt = 1; attempt <= 4; attempt++) {
    onProgress?.({ stage: `pass ${attempt} (${useNvenc ? 'NVENC' : 'x264'}, ${Math.round(videoBitrate/1000)}kbps)`, progress: 0 });
    await encodeOnce({
      inputPath,
      outputPath: outPath,
      videoBitrate,
      audioBitrate,
      width,
      height,
      useNvenc,
      durationSec: info.duration,
      onProgress,
      hasAudio: info.hasAudio,
    });
    const stat = await fs.stat(outPath);
    if (stat.size <= targetBytes) {
      return {
        outputPath: outPath,
        meta: {
          mode: `${useNvenc ? 'NVENC' : 'x264'} ${Math.round(videoBitrate/1000)}kbps${width ? ` @ ${width}w` : ''}`,
          duration: info.duration,
          attempts: attempt,
        },
      };
    }
    // Overshoot: scale bitrate down by actual ratio (with safety).
    const ratio = targetBytes / stat.size;
    videoBitrate = Math.floor(videoBitrate * ratio * 0.93);
    if (videoBitrate < 100_000) break;
    // If we keep missing, also drop resolution.
    if (attempt >= 2 && (width === 0 || width > 854)) {
      width = pickWidth(info.width, info.height, videoBitrate);
      height = aspect ? Math.round(width / aspect / 2) * 2 : 0;
      if (width === info.width) { width = 0; height = 0; }
    }
  }
  throw new Error('Could not reach target size after 4 attempts. The clip may be too long.');
}

module.exports = { compressVideo, detectNvenc };
