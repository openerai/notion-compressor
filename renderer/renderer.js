const dropZone = document.getElementById('drop-zone');
const browseBtn = document.getElementById('browse-btn');
const jobList = document.getElementById('job-list');
const gpuBadge = document.getElementById('gpu-badge');

const jobs = new Map(); // id -> {row, els}

function humanBytes(bytes) {
  if (bytes == null) return '';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v < 10 ? 2 : 1)} ${units[i]}`;
}

function fileName(p) {
  return p.replace(/^.*[\\\/]/, '');
}

function addJobRow(id, name) {
  const li = document.createElement('li');
  li.className = 'job';
  li.innerHTML = `
    <div class="job-head">
      <div class="job-name"></div>
      <div class="job-stat">queued…</div>
    </div>
    <div class="job-bar"><div></div></div>
    <div class="job-meta"></div>
    <div class="job-actions">
      <button class="btn-mini btn-open">Open</button>
      <button class="btn-mini btn-reveal">Show in folder</button>
    </div>
    <div class="job-err"></div>
  `;
  li.querySelector('.job-name').textContent = name;
  jobList.appendChild(li);
  const els = {
    row: li,
    stat: li.querySelector('.job-stat'),
    bar: li.querySelector('.job-bar > div'),
    meta: li.querySelector('.job-meta'),
    open: li.querySelector('.btn-open'),
    reveal: li.querySelector('.btn-reveal'),
    err: li.querySelector('.job-err'),
  };
  jobs.set(id, els);
  return els;
}

function setBar(els, pct) {
  els.bar.style.width = `${Math.max(0, Math.min(100, pct))}%`;
}

window.api.onProgress((p) => {
  const els = jobs.get(p.id);
  if (!els) return;
  if (p.phase === 'start') {
    els.stat.textContent = `${p.kind} · ${humanBytes(p.inputBytes)}`;
    setBar(els, 4);
  } else if (p.phase === 'working') {
    if (typeof p.progress === 'number') {
      setBar(els, 5 + p.progress * 90);
    }
    if (p.stage) els.stat.textContent = p.stage;
  } else if (p.phase === 'done') {
    els.row.classList.add('ok');
    setBar(els, 100);
    const ratio = ((1 - p.outputBytes / p.inputBytes) * 100).toFixed(0);
    els.stat.textContent = `${humanBytes(p.outputBytes)} (−${ratio}%)`;
    const m = p.meta || {};
    const parts = [];
    if (m.mode) parts.push(m.mode);
    if (m.srcWidth && m.width && (m.srcWidth !== m.width || m.srcHeight !== m.height)) {
      parts.push(`${m.srcWidth}×${m.srcHeight} → ${m.width}×${m.height}`);
    } else if (m.width && m.height) {
      parts.push(`${m.width}×${m.height}`);
    }
    els.meta.textContent = parts.join(' · ');
    els.open.onclick = () => window.api.openFile(p.outputPath);
    els.reveal.onclick = () => window.api.revealFile(p.outputPath);
  } else if (p.phase === 'error') {
    els.row.classList.add('error');
    setBar(els, 100);
    els.stat.textContent = 'failed';
    els.err.textContent = p.error;
  }
});

// ----- Settings (output folder + filename prefix), persisted to localStorage -----
const SETTINGS_KEY = 'notion-compressor-settings/v2';
const DEFAULT_PREFIX = 'notion-';
const defaultSettings = { outputMode: 'source', outputDir: null, prefix: DEFAULT_PREFIX, imageFormat: 'webp', scalePercent: 100, imageMode: 'fit', quality: 90 };
let settings = { ...defaultSettings, ...(JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}')) };

const outputModeEl = document.getElementById('output-mode');
const outputCustomBtn = document.getElementById('output-custom-btn');
const outputPathEl = document.getElementById('output-path');
const prefixInput = document.getElementById('prefix-input');
const formatModeEl = document.getElementById('format-mode');
const formatHintEl = document.getElementById('format-hint');
const scaleInput = document.getElementById('scale-input');
const imageModeEl = document.getElementById('image-mode');
const qualitySettingEl = document.getElementById('quality-setting');
const qualityInput = document.getElementById('quality-input');
const advancedEl = document.getElementById('advanced');
const advancedNoteEl = document.getElementById('advanced-note');
const targetBadge = document.getElementById('target-badge');
const FORMAT_LABELS = { webp: 'WebP', jpg: 'JPG', png: 'PNG' };

function clampScale(v) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return 100;
  return Math.min(100, Math.max(1, n));
}

function abbreviatePath(p, max = 38) {
  if (!p) return '';
  if (p.length <= max) return p;
  const head = p.slice(0, 12);
  const tail = p.slice(-(max - head.length - 1));
  return `${head}…${tail}`;
}

function renderSettings() {
  for (const btn of outputModeEl.querySelectorAll('.seg-btn')) {
    btn.classList.toggle('active', btn.dataset.mode === settings.outputMode);
  }
  if (settings.outputMode === 'custom' && settings.outputDir) {
    outputCustomBtn.textContent = abbreviatePath(settings.outputDir);
    outputCustomBtn.title = settings.outputDir;
    outputPathEl.hidden = false;
    outputPathEl.innerHTML = '';
    outputPathEl.appendChild(document.createTextNode(`Saving to: ${settings.outputDir} `));
    const clear = document.createElement('button');
    clear.className = 'clear-btn';
    clear.textContent = 'change';
    clear.onclick = pickCustomFolder;
    outputPathEl.appendChild(clear);
  } else {
    outputCustomBtn.textContent = 'Custom folder…';
    outputCustomBtn.title = '';
    outputPathEl.hidden = true;
  }
  prefixInput.value = settings.prefix;
  for (const btn of formatModeEl.querySelectorAll('.seg-btn')) {
    btn.classList.toggle('active', btn.dataset.format === settings.imageFormat);
  }
  formatHintEl.textContent = FORMAT_LABELS[settings.imageFormat] || 'WebP';
  scaleInput.value = settings.scalePercent;

  const resizeOnly = settings.imageMode === 'resize';
  for (const btn of imageModeEl.querySelectorAll('.seg-btn')) {
    btn.classList.toggle('active', btn.dataset.imagemode === settings.imageMode);
  }
  qualitySettingEl.hidden = !resizeOnly || settings.imageFormat === 'png';
  qualityInput.value = settings.quality;
  advancedNoteEl.textContent = resizeOnly
    ? `이미지를 현재 해상도의 ${settings.scalePercent}%로만 줄여요 (용량 제한 없음). ` +
      (settings.imageFormat === 'png' ? 'PNG는 무손실로 저장돼요.' : `화질 ${settings.quality}로 저장돼요.`) +
      ' 영상은 그대로 4.7 MB 맞춤.'
    : '이미지를 4.7 MB 이하로 맞춰요. Resolution %는 먼저 적용되고, 그래도 크면 화질·해상도를 더 낮춰요.';
  targetBadge.textContent = resizeOnly ? `Images: ${settings.scalePercent}% only` : 'Target: 4.7 MB';
  if (resizeOnly) advancedEl.open = true;
}

function saveSettings() {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
}

async function pickCustomFolder() {
  const dir = await window.api.pickDirectory();
  if (!dir) return;
  settings.outputMode = 'custom';
  settings.outputDir = dir;
  saveSettings();
  renderSettings();
}

outputModeEl.addEventListener('click', async (e) => {
  const btn = e.target.closest('.seg-btn');
  if (!btn) return;
  const mode = btn.dataset.mode;
  if (mode === 'source') {
    settings.outputMode = 'source';
    saveSettings();
    renderSettings();
  } else if (mode === 'custom') {
    if (settings.outputDir && settings.outputMode === 'custom') {
      // Already in custom mode and have a folder — clicking the button reopens picker
      await pickCustomFolder();
    } else if (settings.outputDir) {
      // Was set previously, just switch back
      settings.outputMode = 'custom';
      saveSettings();
      renderSettings();
    } else {
      await pickCustomFolder();
    }
  }
});

prefixInput.addEventListener('input', () => {
  settings.prefix = prefixInput.value;
  saveSettings();
});

formatModeEl.addEventListener('click', (e) => {
  const btn = e.target.closest('.seg-btn');
  if (!btn) return;
  settings.imageFormat = btn.dataset.format;
  saveSettings();
  renderSettings();
});

scaleInput.addEventListener('input', () => {
  if (scaleInput.value === '') return; // let the user finish typing
  settings.scalePercent = clampScale(scaleInput.value);
  saveSettings();
});
scaleInput.addEventListener('change', () => {
  settings.scalePercent = clampScale(scaleInput.value);
  saveSettings();
  renderSettings();
});

imageModeEl.addEventListener('click', (e) => {
  const btn = e.target.closest('.seg-btn');
  if (!btn) return;
  settings.imageMode = btn.dataset.imagemode === 'resize' ? 'resize' : 'fit';
  saveSettings();
  renderSettings();
});

qualityInput.addEventListener('change', () => {
  settings.quality = clampScale(qualityInput.value);
  saveSettings();
  renderSettings();
});

renderSettings();

let nextId = 1;
async function startCompression(paths) {
  if (!paths.length) return;
  const prefix = settings.prefix ?? DEFAULT_PREFIX;
  const outputDir = settings.outputMode === 'custom' ? settings.outputDir : null;
  const jobsPayload = paths.map((p) => ({
    id: `j${nextId++}`,
    inputPath: p,
    prefix,
    outputDir,
    imageFormat: settings.imageFormat,
    scalePercent: clampScale(settings.scalePercent),
    imageMode: settings.imageMode,
    quality: clampScale(settings.quality),
  }));
  for (const j of jobsPayload) addJobRow(j.id, fileName(j.inputPath));
  await window.api.startCompression(jobsPayload);
}

// ----- Drag & drop with UI feedback + temp-file fallback -----
function showDropMessage(msg, kind = 'info') {
  let el = document.getElementById('drop-message');
  if (!el) {
    el = document.createElement('div');
    el.id = 'drop-message';
    el.className = 'drop-message';
    dropZone.parentNode.insertBefore(el, dropZone.nextSibling);
  }
  el.dataset.kind = kind;
  el.textContent = msg;
  clearTimeout(showDropMessage._t);
  if (kind !== 'error') {
    showDropMessage._t = setTimeout(() => { el.textContent = ''; }, 4000);
  }
}

['dragenter', 'dragover'].forEach((evt) => {
  dropZone.addEventListener(evt, (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    dropZone.classList.add('dragover');
  });
});
['dragleave'].forEach((evt) => {
  dropZone.addEventListener(evt, (e) => {
    e.preventDefault();
    e.stopPropagation();
    dropZone.classList.remove('dragover');
  });
});

dropZone.addEventListener('drop', async (e) => {
  e.preventDefault();
  e.stopPropagation();
  dropZone.classList.remove('dragover');

  const files = Array.from(e.dataTransfer?.files || []);
  const items = Array.from(e.dataTransfer?.items || []);
  console.log('[drop] files=', files.length, 'items=', items.length, files);

  if (!files.length) {
    showDropMessage(
      '드롭이 감지됐지만 파일이 없어요. 브라우저 이미지나 외부 앱이 아닌 파일 탐색기에서 파일을 끌어와 주세요.',
      'error'
    );
    return;
  }

  showDropMessage(`${files.length}개 파일 읽는 중…`, 'info');

  const paths = [];
  const failures = [];
  for (const f of files) {
    // 1) Try native path (fast path — works in most setups)
    let p = '';
    try { p = window.api.getDroppedPath(f); } catch {}
    // 2) Fallback: stream bytes through IPC to a temp file
    if (!p) {
      try {
        const buf = await f.arrayBuffer();
        p = await window.api.saveTempFile(f.name || 'dropped', buf);
        console.log('[drop] fallback saved temp file', p);
      } catch (err) {
        console.error('[drop] temp file fallback failed for', f.name, err);
        failures.push(f.name || '(unnamed)');
      }
    }
    if (p) paths.push(p);
  }

  if (!paths.length) {
    showDropMessage(
      `파일 ${files.length}개를 읽지 못했어요. 관리자 권한 차이가 원인일 수 있어요 ` +
      `— 이 앱과 파일 탐색기를 같은 권한 레벨로 실행해 보세요.`,
      'error'
    );
    return;
  }
  if (failures.length) {
    showDropMessage(`일부 파일 실패: ${failures.join(', ')}`, 'error');
  } else {
    showDropMessage(`${paths.length}개 압축 시작`, 'info');
  }

  startCompression(paths);
});

browseBtn.addEventListener('click', async () => {
  const paths = await window.api.pickFiles();
  startCompression(paths);
});

// Block default navigation on file drop outside the zone.
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => e.preventDefault());

window.api.getCapabilities().then((caps) => {
  if (caps.nvenc) {
    gpuBadge.textContent = 'GPU: NVENC';
    gpuBadge.classList.add('ok');
  } else {
    gpuBadge.textContent = 'GPU: CPU only';
    gpuBadge.classList.add('no');
  }
});

// ----- Auto-update status badge -----
const updateBadge = document.getElementById('update-badge');
let currentVersion = '';
function renderUpdate(st) {
  updateBadge.classList.remove('update', 'no');
  updateBadge.onclick = null;
  updateBadge.title = '';
  const v = currentVersion ? `v${currentVersion}` : '';
  switch (st.status) {
    case 'checking':
      updateBadge.textContent = `${v} · 업데이트 확인 중…`; break;
    case 'downloading':
      updateBadge.textContent = `v${st.version} 받는 중 ${st.percent ?? 0}%`; break;
    case 'ready':
      updateBadge.textContent = `v${st.version} 설치 (재시작)`;
      updateBadge.classList.add('update');
      updateBadge.onclick = () => window.api.installUpdate();
      break;
    case 'latest':
      updateBadge.textContent = `${v} · 최신`; break;
    case 'error':
      updateBadge.textContent = `${v} · 업데이트 확인 실패`;
      updateBadge.title = st.message || '';
      updateBadge.classList.add('no');
      break;
    default:
      updateBadge.textContent = v ? `${v} · dev` : '';
  }
  updateBadge.hidden = !updateBadge.textContent;
}
window.api.getUpdateState().then((st) => { currentVersion = st.current; renderUpdate(st); });
window.api.onUpdateState(renderUpdate);
