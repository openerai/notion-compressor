const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron');
const path = require('path');
const fs = require('fs/promises');

const { compressImage } = require('./src/compress-image');
const { compressVideo, detectNvenc } = require('./src/compress-video');
const { classifyFile, humanBytes } = require('./src/utils');

const TARGET_BYTES = 5 * 1024 * 1024; // Notion's per-file limit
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
