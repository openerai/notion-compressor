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

// ----- Auto-update: check GitHub Releases on every launch -----
// Only in the installed (packaged) app; `npm start` skips it. The release feed
// comes from build.publish in package.json (baked into resources/app-update.yml).
let updateState = { status: 'idle' };
function sendUpdateState(patch) {
  updateState = { ...updateState, ...patch };
  mainWindow?.webContents.send('update:state', updateState);
}

function setupAutoUpdate() {
  if (!app.isPackaged) {
    sendUpdateState({ status: 'dev' });
    return;
  }
  let autoUpdater;
  try {
    ({ autoUpdater } = require('electron-updater'));
  } catch (e) {
    sendUpdateState({ status: 'error', message: String(e?.message || e) });
    return;
  }
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true; // "later" still installs on next quit

  autoUpdater.on('checking-for-update', () => sendUpdateState({ status: 'checking' }));
  autoUpdater.on('update-not-available', () => sendUpdateState({ status: 'latest' }));
  autoUpdater.on('update-available', (info) => sendUpdateState({ status: 'downloading', version: info.version, percent: 0 }));
  autoUpdater.on('download-progress', (p) => sendUpdateState({ status: 'downloading', percent: Math.round(p.percent || 0) }));
  autoUpdater.on('error', (err) => sendUpdateState({ status: 'error', message: String(err?.message || err).split(/\r?\n/)[0] }));
  autoUpdater.on('update-downloaded', async (info) => {
    sendUpdateState({ status: 'ready', version: info.version });
    const { response } = await dialog.showMessageBox(mainWindow, {
      type: 'info',
      buttons: ['지금 재시작', '나중에'],
      defaultId: 0,
      cancelId: 1,
      title: '업데이트 준비 완료',
      message: `새 버전 v${info.version}을 받았어요.`,
      detail: '지금 재시작하면 바로 설치돼요. "나중에"를 누르면 앱을 닫을 때 설치돼요.',
    });
    if (response === 0) autoUpdater.quitAndInstall(true, true);
  });

  ipcMain.removeHandler('update:install');
  ipcMain.handle('update:install', () => autoUpdater.quitAndInstall(true, true));

  autoUpdater.checkForUpdates().catch(() => {}); // errors arrive via the 'error' event
}

ipcMain.handle('update:getState', () => ({ ...updateState, current: app.getVersion() }));

app.whenReady().then(async () => {
  nvencAvailable = await detectNvenc().catch(() => false);
  createWindow();
  mainWindow.webContents.once('did-finish-load', setupAutoUpdate);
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
          mode: job.imageMode === 'resize' ? 'resize' : 'fit',
          quality: job.quality ?? 90,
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
