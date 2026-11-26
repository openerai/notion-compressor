const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron');
const path = require('path');
const os = require('os');
const fs = require('fs/promises');

const { compressImage } = require('./src/compress-image');
const { compressVideo, detectNvenc } = require('./src/compress-video');
const { classifyFile, humanBytes } = require('./src/utils');

// Keep outputs below 4.7 MiB (with an additional safety margin below).
const TARGET_BYTES = Math.floor(4.7 * 1024 * 1024);
const SAFETY_BYTES = Math.floor(TARGET_BYTES * 0.97); // 3% headroom

let mainWindow = null;
let nvencAvailable = null;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 720,
    height: 640,
    minWidth: 520,
    minHeight: 440,
    backgroundColor: '#0f1115',
    title: 'Notion Compressor',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  mainWindow.removeMenu();
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

app.whenReady().then(async () => {
  nvencAvailable = await detectNvenc().catch(() => false);
  createWindow();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

ipcMain.handle('app:getCapabilities', async () => ({
  nvenc: nvencAvailable === true,
  targetBytes: TARGET_BYTES,
}));

ipcMain.handle('app:revealFile', async (_e, filePath) => {
  shell.showItemInFolder(filePath);
});

ipcMain.handle('app:openFile', async (_e, filePath) => {
  shell.openPath(filePath);
});

ipcMain.handle('app:pickFiles', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: 'Media', extensions: ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'tiff', 'mp4', 'mov', 'mkv', 'avi', 'webm', 'm4v'] },
    ],
  });
  if (res.canceled) return [];
  return res.filePaths;
});

// Fallback for drag-and-drop when webUtils.getPathForFile() returns empty
// (e.g., UAC privilege mismatch between this app and Explorer on Windows).
// Renderer reads file as ArrayBuffer and ships it here; we write it to a
// per-session temp dir and return the new path so the rest of the pipeline
// can treat it like any other source file.
const tempSessionDir = path.join(os.tmpdir(), `notion-compressor-${process.pid}`);
ipcMain.handle('app:saveTempFile', async (_e, { name, data }) => {
  await fs.mkdir(tempSessionDir, { recursive: true });
  const safe = String(name || 'dropped').replace(/[\\/:*?"<>|]/g, '_').slice(0, 120) || 'dropped';
  // Disambiguate so concurrent drops of same filename don't clobber.
  const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const ext = path.extname(safe);
  const base = path.basename(safe, ext);
  const outPath = path.join(tempSessionDir, `${base}-${stamp}${ext}`);
  await fs.writeFile(outPath, Buffer.from(data));
  return outPath;
});

// Best-effort cleanup of temp dropped files on exit.
app.on('will-quit', async () => {
  try { await fs.rm(tempSessionDir, { recursive: true, force: true }); } catch {}
});

ipcMain.handle('app:pickDirectory', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory', 'createDirectory'],
    title: 'Choose output folder',
  });
  if (res.canceled || !res.filePaths.length) return null;
  return res.filePaths[0];
});

ipcMain.handle('compress:start', async (event, jobs) => {
  const results = [];
  for (const job of jobs) {
    const { id, inputPath, prefix, outputDir } = job;
    const kind = classifyFile(inputPath);
    const inStat = await fs.stat(inputPath);

    const emit = (payload) => {
      mainWindow?.webContents.send('compress:progress', { id, ...payload });
    };

    emit({ phase: 'start', kind, inputBytes: inStat.size });

    try {
      // Resolve output dir: ensure it exists. Fall back to source dir if missing.
      let effectiveOutputDir = null;
      if (outputDir) {
        try {
          await fs.mkdir(outputDir, { recursive: true });
          effectiveOutputDir = outputDir;
        } catch (e) {
          emit({ phase: 'working', stage: `output folder missing, using source` });
        }
      }
      const effectivePrefix = typeof prefix === 'string' ? prefix : 'notion-';

      let output;
      if (kind === 'image') {
        output = await compressImage({
          inputPath,
          targetBytes: SAFETY_BYTES,
          prefix: effectivePrefix,
          outputDir: effectiveOutputDir,
          format: job.imageFormat || 'webp',
          scalePercent: job.scalePercent ?? 100,
          onProgress: (info) => emit({ phase: 'working', ...info }),
        });
      } else if (kind === 'video') {
        output = await compressVideo({
          inputPath,
          targetBytes: SAFETY_BYTES,
          useNvenc: nvencAvailable === true,
          prefix: effectivePrefix,
          outputDir: effectiveOutputDir,
          onProgress: (info) => emit({ phase: 'working', ...info }),
        });
      } else {
        throw new Error(`Unsupported file type: ${path.extname(inputPath)}`);
      }

      const outStat = await fs.stat(output.outputPath);
      const result = {
        id,
        ok: true,
        outputPath: output.outputPath,
        inputBytes: inStat.size,
        outputBytes: outStat.size,
        meta: output.meta,
      };
      emit({ phase: 'done', ...result });
      results.push(result);
    } catch (err) {
      const result = { id, ok: false, error: err.message || String(err) };
      emit({ phase: 'error', ...result });
      results.push(result);
    }
  }
  return results;
});
