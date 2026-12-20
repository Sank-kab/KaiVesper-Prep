'use strict';
const $ = id => document.getElementById(id);
const KV_TOKEN = (document.querySelector('meta[name="kv-token"]') || {}).content || '';

let savedLang = null;
try { savedLang = localStorage.getItem('kvp_lang'); } catch {}
let lang = (savedLang && window.KVP_I18N[savedLang]) ? savedLang : 'en';
let currentMode = 'nup';
let shuttingDown = false;
let logs = [];
let khLogs = [];
let lastOutput = null;
let lastEnv = null;
let lastJobState = {status: 'idle', kind: null, lastOutput: null};
let lastKaihenState = {status: 'idle', ready: false, smileBasicCmd: null};
let lastKaihenDirInfo = null;
let sw1PatchesDir = null;
let sw1BaseRomfsPath = null;
let sw1DlcDir = null;

const DRIVE_SELECT_IDS = ['global-sd-drive', 'sd-drive', 'sw1-sd-drive', 'kh-sd-drive'];

function t(key, vars = {}) {
  const dict = window.KVP_I18N[lang] || window.KVP_I18N.en;
  let str = dict[key] !== undefined ? dict[key] : (window.KVP_I18N.en[key] || key);
  for (const [k, v] of Object.entries(vars)) str = str.replaceAll(`{${k}}`, String(v));
  return str;
}

function updateWorkspaceTitle() {
  const map = {nup: 'sec1Title', sw1: 'sec2Title', kaihen: 'tabKaihen'};
  const el = $('workspace-title');
  if (el) el.textContent = t(map[currentMode] || 'sec1Title');
}

function applyLanguage() {
  document.documentElement.lang = lang;
  $('lang-select').value = lang;
  document.querySelectorAll('[data-i18n]').forEach(el => { el.textContent = t(el.dataset.i18n); });
  document.querySelectorAll('[data-i18n-html]').forEach(el => { el.innerHTML = t(el.dataset.i18nHtml); });
  document.querySelectorAll('[data-i18n-placeholder]').forEach(el => { el.placeholder = t(el.dataset.i18nPlaceholder); });
  updateWorkspaceTitle();
  if (lastEnv) renderEnv(lastEnv);
  renderJobState(lastJobState);
  renderKaihenState(lastKaihenState);
  renderKaihenDirBadge(lastKaihenDirInfo);
  renderLogs();
  renderKhLogs();
}

$('lang-select').addEventListener('change', e => {
  lang = e.target.value;
  try { localStorage.setItem('kvp_lang', lang); } catch {}
  applyLanguage();
});

function switchMode(mode) {
  currentMode = mode;
  for (const m of ['nup', 'sw1', 'kaihen']) {
    const active = m === mode;
    const btn = $(`tab-btn-${m}`);
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
    $(`panel-${m}`).classList.toggle('hidden', !active);
  }
  updateWorkspaceTitle();
}
$('tab-btn-nup').addEventListener('click', () => switchMode('nup'));
$('tab-btn-sw1').addEventListener('click', () => switchMode('sw1'));
$('tab-btn-kaihen').addEventListener('click', () => switchMode('kaihen'));

function toast(msg, isErr = false) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.toggle('err', isErr);
  el.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add('hidden'), 4200);
}

async function api(url, opts = {}) {
  const headers = {'Content-Type': 'application/json', 'X-KV-Token': KV_TOKEN, ...(opts.headers || {})};
  const res = await fetch(url, {...opts, headers});
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function classifyLogLine(line, stream) {
  if (stream === 'stderr' || /\b(ERROR|FAIL|FAILED|Traceback)\b/i.test(line)) return 'err';
  if (/\[(OK|BAKED|DONE)\]|\bDONE!|\bREADY!|exit code 0\)/i.test(line)) return 'ok';
  if (/\[(PATCHED|COMPAT|TURBO|MTP|INFO)\]/i.test(line)) return 'info';
  if (/\b(WARN|WARNING)\b/i.test(line)) return 'warn';
  return '';
}

function renderLogContainer(el, items, emptyKey) {
  if (!el) return;
  const frag = document.createDocumentFragment();
  if (!items.length) {
    const empty = document.createElement('div');
    empty.className = 'log-empty';
    empty.textContent = t(emptyKey);
    frag.appendChild(empty);
  } else {
    for (const item of items) {
      const row = document.createElement('div');
      const cls = classifyLogLine(item.line || '', item.stream);
      row.className = cls ? `log-line ${cls}` : 'log-line';
      const ts = document.createElement('span');
      ts.className = 'log-ts';
      ts.textContent = `[${item.ts}]`;
      row.appendChild(ts);
      row.appendChild(document.createTextNode(item.line || ''));
      frag.appendChild(row);
    }
  }
  el.replaceChildren(frag);
  el.scrollTop = el.scrollHeight;
}

let logRafId = 0;
function renderLogs() {
  if (logRafId) return;
  logRafId = requestAnimationFrame(() => {
    logRafId = 0;
    renderLogContainer($('log-view'), logs, 'logEmpty');
  });
}

let khLogRafId = 0;
function renderKhLogs() {
  if (khLogRafId) return;
  khLogRafId = requestAnimationFrame(() => {
    khLogRafId = 0;
    renderLogContainer($('kh-log-view'), khLogs, 'khLogEmpty');
  });
}

function updateTargetTypeBadge(val) {
  const badge = $('target-type-badge');
  if (!badge) return;
  if (!val) {
    badge.classList.add('hidden');
    return;
  }
  badge.classList.remove('hidden', 'ok', 'warn', 'violet');
  if (val.startsWith('mtp::')) {
    badge.textContent = 'MTP';
    badge.classList.add('ok');
  } else {
    badge.textContent = `${val}: SD`;
  }
}

function syncDriveSelects(value, sourceId) {
  for (const id of DRIVE_SELECT_IDS) {
    if (id === sourceId) continue;
    const sel = $(id);
    if (!sel) continue;
    if ([...sel.options].some(o => o.value === value)) sel.value = value;
  }
  updateTargetTypeBadge(value);
}

for (const id of DRIVE_SELECT_IDS) {
  const sel = $(id);
  if (sel) sel.addEventListener('change', () => syncDriveSelects(sel.value, id));
}

function renderKaihenDirBadge(info) {
  lastKaihenDirInfo = info;
  const badge = $('kh-dir-badge');
  if (!info || !$('kh-launch-dir').value.trim()) {
    badge.classList.add('hidden');
    return;
  }
  badge.classList.remove('hidden', 'ok', 'warn', 'err');
  if (info.valid && info.nativeLfs && info.metaMerge) {
    badge.textContent = t('khBadgeNativeLfsMeta') + (info.tag ? ` (${info.tag})` : '');
    badge.classList.add('ok');
  } else if (info.valid && info.nativeLfs) {
    badge.textContent = t('khBadgeNativeLfs') + (info.tag ? ` (${info.tag})` : '');
    badge.classList.add('ok');
  } else if (info.valid && info.patched) {
    badge.textContent = t('khBadgePatched');
    badge.classList.add('ok');
  } else if (info.valid) {
    badge.textContent = t('khBadgeStock');
    badge.classList.add('warn');
  } else {
    badge.textContent = t('khBadgeInvalid');
    badge.classList.add('err');
  }
}

async function inspectKaihenLaunchDir() {
  const p = $('kh-launch-dir').value.trim();
  if (!p) return renderKaihenDirBadge(null);
  try {
    const info = await api('/api/kaihen/inspect', {method: 'POST', body: JSON.stringify({path: p})});
    renderKaihenDirBadge(info);
  } catch {}
}

function renderProgress(prog) {
  const wrap = $('job-progress-wrap');
  if (!wrap) return;
  if (!prog || typeof prog.pct !== 'number') {
    wrap.classList.add('hidden');
    return;
  }
  const pct = Math.min(100, Math.max(0, Math.round(prog.pct)));
  wrap.classList.remove('hidden');
  $('job-progress-pct').textContent = `${pct}%`;
  $('job-progress-detail').textContent = prog.detail || '';
  $('job-progress-fill').style.width = `${pct}%`;
}

function renderJobState(st) {
  const prevStatus = lastJobState.status;
  lastJobState = st || {status: 'idle'};
  renderProgress(lastJobState.progress || null);
  const running = lastJobState.status === 'running';
  $('btn-start').disabled = running;
  $('btn-sw1-start').disabled = running;
  $('btn-patch-sd').disabled = running;
  $('btn-sw1-patch-sd').disabled = running;
  $('btn-patch-folder').disabled = running;
  $('btn-sw1-patch-folder').disabled = running;
  $('btn-update-nro').disabled = running;
  $('btn-backup-saves').disabled = running;
  $('btn-kh-download-stock').disabled = running;
  $('btn-kh-patch').disabled = running;
  $('btn-kh-install-sd').disabled = running;
  $('btn-stop').classList.toggle('hidden', !running);
  $('btn-sw1-stop').classList.toggle('hidden', !running);
  $('btn-kh-patch-stop').classList.toggle('hidden', !running);
  lastOutput = lastJobState.lastOutput || null;
  $('btn-open-out').classList.toggle('hidden', !lastOutput || running);
  $('btn-sw1-open-out').classList.toggle('hidden', !lastOutput || running);
  $('btn-kh-open-out').classList.toggle('hidden', !lastOutput || running || (lastJobState.kind !== 'kaihen-patch' && lastJobState.kind !== 'kaihen-stock'));

  const pill = $('pill-job');
  pill.className = 'pill';
  if (running) { pill.textContent = t('pillRunning'); pill.classList.add('cyan'); }
  else if (lastJobState.status === 'done') { pill.textContent = t('pillDone'); pill.classList.add('ok'); }
  else if (lastJobState.status === 'error') { pill.textContent = t('pillErr'); pill.classList.add('err'); }
  else { pill.textContent = t('pillReady'); }

  if (prevStatus === 'running' && lastJobState.status === 'done' && (lastJobState.kind === 'kaihen-patch' || lastJobState.kind === 'kaihen-stock') && lastOutput) {
    $('kh-launch-dir').value = lastOutput;
    inspectKaihenLaunchDir();
    toast(t(lastJobState.kind === 'kaihen-stock' ? 'toastKhStockDone' : 'toastKhPatchDone'));
  } else if (prevStatus === 'running' && lastJobState.status === 'done' && lastJobState.kind === 'kaihen-install-sd') {
    toast(t('toastKhInstallSdDone'));
  }
}

function renderKaihenState(st) {
  lastKaihenState = st || {status: 'idle', ready: false, smileBasicCmd: null};
  const running = lastKaihenState.status === 'running';
  $('btn-kh-launch').disabled = running;
  $('btn-kh-stop').classList.toggle('hidden', !running);
  $('btn-kh-send').disabled = !running;

  const pill = $('pill-kh-run');
  pill.className = 'pill';
  if (lastKaihenState.ready) {
    pill.textContent = t('khActive');
    pill.classList.add('ok');
  } else if (running) {
    pill.textContent = t('khRunning');
    pill.classList.add('cyan');
  } else if (lastKaihenState.status === 'error') {
    pill.textContent = t('pillErr');
    pill.classList.add('err');
  } else {
    pill.textContent = t('khIdle');
  }

  const cmd = lastKaihenState.smileBasicCmd;
  $('kh-cmd-banner').classList.toggle('hidden', !cmd);
  if (cmd) $('kh-cmd-code').textContent = cmd;
  $('kh-ready-banner').classList.toggle('hidden', !lastKaihenState.ready);
}

function populateDriveSelect(sel, drives, mtpDevices = []) {
  if (!sel) return;
  const prev = sel.value;
  sel.replaceChildren();
  const hasPhysicalModloader = drives.some(d => d.hasModloader);
  for (const d of drives) {
    const opt = document.createElement('option');
    opt.value = d.letter;
    opt.textContent = `${d.letter}:` + (d.hasModloader ? t('sdTag') : '');
    if (prev ? d.letter === prev : d.hasModloader) opt.selected = true;
    sel.appendChild(opt);
  }
  for (const m of (mtpDevices || [])) {
    const val = `mtp::${m.id}`;
    const opt = document.createElement('option');
    opt.value = val;
    opt.textContent = `MTP: ${m.deviceName} (${m.storageName})` + (m.hasModloader ? t('sdTag') : '');
    if (prev ? val === prev : (!hasPhysicalModloader && m.hasModloader)) opt.selected = true;
    sel.appendChild(opt);
  }
}

function populateAllDrives(drives, mtpDevices) {
  for (const id of DRIVE_SELECT_IDS) {
    populateDriveSelect($(id), drives, mtpDevices);
  }
  const activeVal = ($('global-sd-drive') && $('global-sd-drive').value) || '';
  updateTargetTypeBadge(activeVal);
}

function populateIpSelect(sel, ips) {
  const prev = sel.value;
  sel.replaceChildren();
  if (!ips || !ips.length) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = '(Auto)';
    sel.appendChild(opt);
    return;
  }
  ips.forEach((item, idx) => {
    const opt = document.createElement('option');
    opt.value = item.ip;
    opt.textContent = `${item.ip} (${item.iface})`;
    if (prev ? item.ip === prev : idx === 0) opt.selected = true;
    sel.appendChild(opt);
  });
}

function renderEnv(env) {
  lastEnv = env;
  const py = $('pill-py');
  py.textContent = env.python.ok ? env.python.version : t('pyMissing');
  py.className = 'pill ' + (env.python.ok ? 'ok' : 'err');

  const nup = $('pill-nup');
  nup.textContent = env.nup.ok ? t('nupOk') : t('nupMissing');
  nup.className = 'pill ' + (env.nup.ok ? 'ok' : 'warn');
  $('btn-install-nup').classList.toggle('hidden', env.nup.ok || !env.python.ok);

  const dk = $('pill-docker');
  if (env.docker && env.docker.ok) {
    dk.textContent = t('dockerOk', {mode: env.docker.mode});
    dk.className = 'pill ok';
  } else {
    dk.textContent = t('dockerMissing');
    dk.className = 'pill warn';
  }

  const mtpDevices = env.mtpDevices || [];
  const drives = (env.drives && env.drives.length) ? env.drives : (mtpDevices.length ? [] : [{letter: 'D', hasModloader: false}]);
  populateAllDrives(drives, mtpDevices);
  populateIpSelect($('kh-ip'), env.lanIps || []);

  if (!$('kh-launch-dir').value.trim()) {
    const preferredKh = (env.defaultPatchedKaihen && env.defaultPatchedKaihen.valid && env.defaultPatchedKaihen.metaMerge)
      ? env.defaultPatchedKaihen
      : ((env.defaultStockKaihen && env.defaultStockKaihen.valid)
        ? env.defaultStockKaihen
        : (env.defaultPatchedKaihen && env.defaultPatchedKaihen.valid ? env.defaultPatchedKaihen : null));
    if (preferredKh) {
      $('kh-launch-dir').value = preferredKh.path;
      renderKaihenDirBadge(preferredKh);
    }
  }
}

async function refreshEnv() {
  const env = await api('/api/env');
  renderEnv(env);
  if (env.job) {
    logs = env.job.logs || [];
    renderLogs();
    renderJobState(env.job);
  }
  if (env.kaihen) {
    khLogs = env.kaihen.logs || [];
    renderKhLogs();
    renderKaihenState(env.kaihen);
  }
}

$('dest-mode').addEventListener('change', () => {
  const isSd = $('dest-mode').value === 'sd';
  $('sd-field').classList.toggle('hidden', !isSd);
  $('custom-out-field').classList.toggle('hidden', isSd);
});

$('sw1-dest-mode').addEventListener('change', () => {
  const isSd = $('sw1-dest-mode').value === 'sd';
  $('sw1-sd-field').classList.toggle('hidden', !isSd);
  $('sw1-custom-out-field').classList.toggle('hidden', isSd);
});

function renderSw1DetectBadges(info) {
  const box = $('sw1-detect-badges');
  if (!box) return;
  box.replaceChildren();
  if (!info) {
    box.classList.add('hidden');
    return;
  }
  const tags = [];
  if (info.detectedGen) tags.push({text: info.detectedGen.toUpperCase(), cls: info.detectedGen === 'sw1' ? 'violet' : ''});
  if (info.layout === 'switch2-edition') tags.push({text: 'Switch 2 Edition (S2E)', cls: 'ok'});
  else if (info.layout === 'base-updates') tags.push({text: 'Base + Update Merged', cls: 'ok'});
  if (info.exefsPath) tags.push({text: 'exefs/ OK', cls: 'ok'});
  if (info.romfsPath) tags.push({text: 'romfs OK', cls: 'ok'});
  if (info.dlcDir) tags.push({text: '+DLC (AOC)', cls: 'warn'});
  if (!tags.length) {
    box.classList.add('hidden');
    return;
  }
  for (const tag of tags) {
    const sp = document.createElement('span');
    sp.className = tag.cls ? `micro-badge ${tag.cls}` : 'micro-badge';
    sp.textContent = tag.text;
    box.appendChild(sp);
  }
  box.classList.remove('hidden');
}

/* Mode 1 browse handlers */
$('btn-browse-nup').addEventListener('click', async () => {
  try {
    const res = await api('/api/dialog/file', {method: 'POST', body: JSON.stringify({kind: 'nup'})});
    if (res.path) {
      $('nup-path').value = res.path;
      if (!$('game-name').value.trim()) {
        const stem = res.path.split(/[\\/]/).pop().replace(/\.nup$/i, '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
        $('game-name').value = stem;
      }
    }
  } catch (e) { toast(e.message, true); }
});

$('btn-browse-out').addEventListener('click', async () => {
  try {
    const res = await api('/api/dialog/folder', {method: 'POST', body: JSON.stringify({description: 'Select output folder'})});
    if (res.path) $('out-dir').value = res.path;
  } catch (e) { toast(e.message, true); }
});

/* Mode 2 (ExeFS + RomFS) browse handlers */
$('btn-browse-sw1-parent').addEventListener('click', async () => {
  try {
    const res = await api('/api/dialog/folder', {method: 'POST', body: JSON.stringify({description: 'Select game folder containing exefs/ and romfs/'})});
    if (!res.path) return;
    $('sw1-parent').value = res.path;
    const info = await api('/api/sw1/inspect', {method: 'POST', body: JSON.stringify({path: res.path})});
    $('sw1-exefs').value = info.exefsPath || '';
    $('sw1-romfs').value = info.romfsPath || '';
    $('sw1-name').value = info.suggestedName || '';
    if (info.detectedGen) $('sw1-gen').value = info.detectedGen;
    sw1PatchesDir = info.patchesDir || null;
    sw1BaseRomfsPath = info.baseRomfsPath || null;
    sw1DlcDir = info.dlcDir || null;
    renderSw1DetectBadges(info);
    const extra = [
      info.detectedGen ? info.detectedGen.toUpperCase() : null,
      info.layout === 'switch2-edition' ? 'S2E' : (info.layout === 'base-updates' ? 'Base+Upd' : null),
      info.dlcDir ? '+DLC' : null
    ].filter(Boolean).join(' ');
    toast(t('toastSw1Detected') + (extra ? ` (${extra})` : ''));
  } catch (e) { toast(e.message, true); }
});

$('btn-browse-sw1-exefs').addEventListener('click', async () => {
  try {
    const res = await api('/api/dialog/folder', {method: 'POST', body: JSON.stringify({description: 'Select unencrypted exefs/ folder'})});
    if (res.path) {
      $('sw1-exefs').value = res.path;
      sw1PatchesDir = null;
      const info = await api('/api/sw1/inspect', {method: 'POST', body: JSON.stringify({path: res.path})}).catch(() => null);
      if (info && info.detectedGen) $('sw1-gen').value = info.detectedGen;
    }
  } catch (e) { toast(e.message, true); }
});

$('btn-browse-sw1-romfs-dir').addEventListener('click', async () => {
  try {
    const res = await api('/api/dialog/folder', {method: 'POST', body: JSON.stringify({description: 'Select unencrypted romfs/ folder'})});
    if (res.path) {
      $('sw1-romfs').value = res.path;
      sw1PatchesDir = null;
    }
  } catch (e) { toast(e.message, true); }
});

$('btn-browse-sw1-romfs-file').addEventListener('click', async () => {
  try {
    const res = await api('/api/dialog/file', {method: 'POST', body: JSON.stringify({kind: 'romfs'})});
    if (res.path) {
      $('sw1-romfs').value = res.path;
      sw1PatchesDir = null;
    }
  } catch (e) { toast(e.message, true); }
});

$('sw1-exefs').addEventListener('input', () => { sw1PatchesDir = null; sw1BaseRomfsPath = null; sw1DlcDir = null; });
$('sw1-romfs').addEventListener('input', () => { sw1PatchesDir = null; sw1BaseRomfsPath = null; sw1DlcDir = null; });

$('btn-browse-sw1-out').addEventListener('click', async () => {
  try {
    const res = await api('/api/dialog/folder', {method: 'POST', body: JSON.stringify({description: 'Select output folder'})});
    if (res.path) $('sw1-out-dir').value = res.path;
  } catch (e) { toast(e.message, true); }
});

/* Mode 3 (kaiHEN) browse & action handlers */
$('btn-browse-kh-stock').addEventListener('click', async () => {
  try {
    const res = await api('/api/dialog/folder', {method: 'POST', body: JSON.stringify({description: 'Select stock kaiHEN folder (optional)'})});
    if (res.path) $('kh-stock-dir').value = res.path;
  } catch (e) { toast(e.message, true); }
});

$('btn-browse-kh-out').addEventListener('click', async () => {
  try {
    const res = await api('/api/dialog/folder', {method: 'POST', body: JSON.stringify({description: 'Select output folder for patched kaiHEN'})});
    if (res.path) $('kh-out-dir').value = res.path;
  } catch (e) { toast(e.message, true); }
});

$('btn-browse-kh-launch').addEventListener('click', async () => {
  try {
    const res = await api('/api/dialog/folder', {method: 'POST', body: JSON.stringify({description: 'Select patched kaiHEN folder to launch'})});
    if (res.path) {
      $('kh-launch-dir').value = res.path;
      inspectKaihenLaunchDir();
    }
  } catch (e) { toast(e.message, true); }
});

$('kh-launch-dir').addEventListener('change', inspectKaihenLaunchDir);

$('btn-kh-download-stock').addEventListener('click', async () => {
  if (!window.confirm(t('confirmKhStockWarn'))) return;
  try {
    logs = [];
    lastOutput = null;
    renderLogs();
    await api('/api/kaihen/download-stock', {
      method: 'POST',
      body: JSON.stringify({outDir: $('kh-out-dir').value.trim() || null})
    });
    toast(t('toastKhStockStarted'));
  } catch (e) { toast(e.message, true); }
});

$('btn-kh-patch').addEventListener('click', async () => {
  try {
    logs = [];
    lastOutput = null;
    renderLogs();
    await api('/api/kaihen/patch', {
      method: 'POST',
      body: JSON.stringify({
        stockDir: $('kh-stock-dir').value.trim() || null,
        outDir: $('kh-out-dir').value.trim() || null
      })
    });
    toast(t('toastKhPatchStarted'));
  } catch (e) { toast(e.message, true); }
});

$('btn-kh-launch').addEventListener('click', async () => {
  const kaihenDir = $('kh-launch-dir').value.trim();
  if (!kaihenDir) return toast(t('toastKhMissingDir'), true);
  try {
    khLogs = [];
    renderKhLogs();
    await api('/api/kaihen/start', {
      method: 'POST',
      body: JSON.stringify({
        kaihenDir,
        ip: $('kh-ip').value || null
      })
    });
    toast(t('toastKhLaunchStarted'));
  } catch (e) { toast(e.message, true); }
});

$('btn-kh-install-sd').addEventListener('click', async () => {
  const kaihenDir = $('kh-launch-dir').value.trim();
  const sdVal = $('kh-sd-drive').value;
  if (!kaihenDir) return toast(t('toastKhMissingDir'), true);
  if (!sdVal) return toast(t('toastNoSdDrive'), true);
  const isMtp = sdVal.startsWith('mtp::');
  try {
    logs = [];
    lastOutput = null;
    renderLogs();
    await api('/api/kaihen/install-sd', {
      method: 'POST',
      body: JSON.stringify({
        kaihenDir,
        sdDrive: isMtp ? null : sdVal,
        mtpPath: isMtp ? sdVal.slice(5) : null,
        createCivSkipCheck: $('kh-civ-skipcheck').checked
      })
    });
    toast(t('toastKhInstallSdStarted'));
  } catch (e) { toast(e.message, true); }
});

$('btn-kh-stop').addEventListener('click', () => {
  api('/api/kaihen/stop', {method: 'POST'}).catch(e => toast(e.message, true));
});

const sendKhStdin = async () => {
  const text = $('kh-stdin').value;
  try {
    await api('/api/kaihen/stdin', {method: 'POST', body: JSON.stringify({text})});
    $('kh-stdin').value = '';
  } catch (e) { toast(e.message, true); }
};
$('btn-kh-send').addEventListener('click', sendKhStdin);
$('kh-stdin').addEventListener('keydown', e => { if (e.key === 'Enter') sendKhStdin(); });

$('btn-kh-copy').addEventListener('click', async () => {
  const txt = $('kh-cmd-code').textContent;
  if (!txt) return;
  try {
    await navigator.clipboard.writeText(txt);
    toast(t('toastCopied'));
  } catch { toast(txt); }
});
$('btn-kh-clear').addEventListener('click', () => { khLogs = []; renderKhLogs(); });

$('btn-install-nup').addEventListener('click', async () => {
  try {
    $('btn-install-nup').disabled = true;
    toast(t('toastInstallingNup'));
    await api('/api/install-nup', {method: 'POST', body: '{}'});
    toast(t('toastNupDone'));
    await refreshEnv();
  } catch (e) {
    toast(e.message, true);
  } finally {
    $('btn-install-nup').disabled = false;
  }
});

$('btn-start').addEventListener('click', async () => {
  const nupPath = $('nup-path').value.trim();
  const gameName = $('game-name').value.trim();
  if (!nupPath || !gameName) return toast(t('toastMissingFields'), true);
  const isSd = $('dest-mode').value === 'sd';
  const sdVal = isSd ? $('sd-drive').value : '';
  if (isSd && !sdVal) return toast(t('toastNoSdDrive'), true);
  const isMtp = isSd && sdVal.startsWith('mtp::');
  try {
    logs = [];
    lastOutput = null;
    renderLogs();
    await api('/api/prepare/start', {
      method: 'POST',
      body: JSON.stringify({
        nupPath,
        gameName,
        sdDrive: (isSd && !isMtp) ? sdVal : null,
        mtpPath: isMtp ? sdVal.slice(5) : null,
        outDir: isSd ? null : $('out-dir').value.trim(),
        autoPatch: $('auto-patch').checked,
        splitFat32: $('nup-split-fat32').checked
      })
    });
    toast(t('toastStarted'));
  } catch (e) { toast(e.message, true); }
});

$('btn-sw1-start').addEventListener('click', async () => {
  const exefsPath = $('sw1-exefs').value.trim();
  const romfsPath = $('sw1-romfs').value.trim();
  const gameName = $('sw1-name').value.trim();
  if ((!exefsPath && !romfsPath) || !gameName) return toast(t('toastSw1Missing'), true);
  const isSd = $('sw1-dest-mode').value === 'sd';
  const sdVal = isSd ? $('sw1-sd-drive').value : '';
  if (isSd && !sdVal) return toast(t('toastNoSdDrive'), true);
  const isMtp = isSd && sdVal.startsWith('mtp::');
  try {
    logs = [];
    lastOutput = null;
    renderLogs();
    await api('/api/sw1/start', {
      method: 'POST',
      body: JSON.stringify({
        exefsPath: exefsPath || null,
        romfsPath: romfsPath || null,
        baseRomfsPath: sw1BaseRomfsPath,
        dlcDir: sw1DlcDir,
        patchesDir: sw1PatchesDir,
        gameName,
        targetGen: $('sw1-gen').value,
        sdDrive: (isSd && !isMtp) ? sdVal : null,
        mtpPath: isMtp ? sdVal.slice(5) : null,
        outDir: isSd ? null : $('sw1-out-dir').value.trim(),
        packRomfs: $('sw1-pack-romfs').checked,
        splitFat32: $('sw1-split-fat32').checked
      })
    });
    toast(t('toastStarted'));
  } catch (e) { toast(e.message, true); }
});

const runPatchSd = async (selectId) => {
  const val = $(selectId).value;
  if (!val) return toast(t('toastNoSdDrive'), true);
  try {
    logs = [];
    lastOutput = null;
    renderLogs();
    if (val.startsWith('mtp::')) {
      await api('/api/patch-sd', {method: 'POST', body: JSON.stringify({mtpPath: val.slice(5)})});
      toast(t('toastPatchMtpStarted'));
    } else {
      await api('/api/patch-sd', {method: 'POST', body: JSON.stringify({sdDrive: val})});
      toast(t('toastPatchSdStarted'));
    }
  } catch (e) { toast(e.message, true); }
};
const runPatchFolder = async () => {
  try {
    const res = await api('/api/dialog/folder', {
      method: 'POST',
      body: JSON.stringify({description: 'Select local folder to patch (exefs/, game profile, sw2/, or ns2jb-modloader/)'})
    });
    if (!res.path) return;
    logs = [];
    lastOutput = null;
    renderLogs();
    await api('/api/patch-sd', {method: 'POST', body: JSON.stringify({targetDir: res.path})});
    toast(t('toastPatchFolderStarted'));
  } catch (e) { toast(e.message, true); }
};
$('btn-patch-sd').addEventListener('click', () => runPatchSd('sd-drive'));
$('btn-sw1-patch-sd').addEventListener('click', () => runPatchSd('sw1-sd-drive'));
$('btn-patch-folder').addEventListener('click', runPatchFolder);
$('btn-sw1-patch-folder').addEventListener('click', runPatchFolder);

const refreshDrives = async () => {
  try {
    const res = await api('/api/drives');
    const mtpDevices = res.mtpDevices || [];
    const drives = (res.drives && res.drives.length) ? res.drives : (mtpDevices.length ? [] : [{letter: 'D', hasModloader: false}]);
    populateAllDrives(drives, mtpDevices);
    toast(t('toastDrivesRefreshed', {sd: (res.drives || []).length, mtp: mtpDevices.length}));
  } catch (e) { toast(e.message, true); }
};
$('btn-global-refresh').addEventListener('click', refreshDrives);
$('btn-refresh-drives').addEventListener('click', refreshDrives);
$('btn-sw1-refresh-drives').addEventListener('click', refreshDrives);
$('btn-kh-refresh-drives').addEventListener('click', refreshDrives);

let currentKhExploit = 'smilebasic';
function setKhExploit(exploit) {
  currentKhExploit = (exploit === 'civ') ? 'civ' : 'smilebasic';
  try { localStorage.setItem('kvp_kh_exploit', currentKhExploit); } catch {}
  const isCiv = currentKhExploit === 'civ';
  $('btn-exploit-smilebasic').classList.toggle('active', !isCiv);
  $('btn-exploit-smilebasic').setAttribute('aria-selected', !isCiv ? 'true' : 'false');
  $('btn-exploit-civ').classList.toggle('active', isCiv);
  $('btn-exploit-civ').setAttribute('aria-selected', isCiv ? 'true' : 'false');
  $('kh-pane-smilebasic').classList.toggle('hidden', isCiv);
  $('kh-pane-civ').classList.toggle('hidden', !isCiv);
  $('pill-kh-run').classList.toggle('hidden', isCiv && lastKaihenState.status !== 'running' && !lastKaihenState.ready);
}
$('btn-exploit-smilebasic').addEventListener('click', () => setKhExploit('smilebasic'));
$('btn-exploit-civ').addEventListener('click', () => setKhExploit('civ'));

function getActiveSdDriveValue() {
  if ($('global-sd-drive') && $('global-sd-drive').value) return $('global-sd-drive').value;
  if (!$('panel-kaihen').classList.contains('hidden')) return $('kh-sd-drive').value || '';
  if (!$('panel-sw1').classList.contains('hidden')) return $('sw1-sd-drive').value || '';
  return $('sd-drive').value || '';
}

$('btn-update-nro').addEventListener('click', async () => {
  const val = getActiveSdDriveValue();
  if (!val) return toast(t('toastNoSdDrive'), true);
  try {
    logs = [];
    lastOutput = null;
    renderLogs();
    const payload = val.startsWith('mtp::') ? {mtpPath: val.slice(5)} : {sdDrive: val};
    await api('/api/update-nro', {method: 'POST', body: JSON.stringify(payload)});
    toast(t('toastUpdateNroStarted'));
  } catch (e) { toast(e.message, true); }
});

$('btn-backup-saves').addEventListener('click', async () => {
  const val = getActiveSdDriveValue();
  if (!val) return toast(t('toastNoSdDrive'), true);
  try {
    logs = [];
    lastOutput = null;
    renderLogs();
    const payload = val.startsWith('mtp::') ? {mtpPath: val.slice(5)} : {sdDrive: val};
    await api('/api/backup-saves', {method: 'POST', body: JSON.stringify(payload)});
    toast(t('toastBackupSavesStarted'));
  } catch (e) { toast(e.message, true); }
});

const stopJob = () => api('/api/prepare/stop', {method: 'POST'}).catch(e => toast(e.message, true));
const openOut = () => {
  if (lastOutput) api('/api/open-folder', {method: 'POST', body: JSON.stringify({path: lastOutput})}).catch(e => toast(e.message, true));
};
$('btn-stop').addEventListener('click', stopJob);
$('btn-sw1-stop').addEventListener('click', stopJob);
$('btn-kh-patch-stop').addEventListener('click', stopJob);
$('btn-open-out').addEventListener('click', openOut);
$('btn-sw1-open-out').addEventListener('click', openOut);
$('btn-kh-open-out').addEventListener('click', openOut);
$('btn-clear-log').addEventListener('click', () => { logs = []; renderLogs(); });
$('btn-copy-log').addEventListener('click', async () => {
  const text = logs.map(l => `[${l.ts}] ${l.line}`).join('\n');
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    toast(t('toastLogCopied'));
  } catch { toast(t('toastLogCopied')); }
});
$('btn-quit').addEventListener('click', async () => {
  shuttingDown = true;
  await api('/api/shutdown', {method: 'POST'}).catch(() => {});
  toast(t('toastStopped'));
  setTimeout(() => window.close(), 500);
});

function safeJsonParse(raw) {
  try { return JSON.parse(raw); } catch { return null; }
}

const ev = new EventSource('/api/events');
let sseDisconnected = false;
ev.addEventListener('open', () => {
  if (sseDisconnected) {
    sseDisconnected = false;
    refreshEnv().catch(() => {});
  }
});
ev.onerror = () => {
  if (!shuttingDown && !sseDisconnected) {
    sseDisconnected = true;
    toast('Connection to local server lost — reconnecting...', true);
  }
};
ev.addEventListener('state', e => {
  const data = safeJsonParse(e.data);
  if (data) renderJobState(data);
});
ev.addEventListener('progress', e => {
  const data = safeJsonParse(e.data);
  if (data !== null) renderProgress(data);
});
ev.addEventListener('log', e => {
  const data = safeJsonParse(e.data);
  if (!data) return;
  logs.push(data);
  if (logs.length > 500) logs.shift();
  renderLogs();
});
ev.addEventListener('kaihen-state', e => {
  const data = safeJsonParse(e.data);
  if (data) renderKaihenState(data);
});
ev.addEventListener('kaihen-log', e => {
  const data = safeJsonParse(e.data);
  if (!data) return;
  khLogs.push(data);
  if (khLogs.length > 500) khLogs.shift();
  renderKhLogs();
});

applyLanguage();
setKhExploit((() => { try { return localStorage.getItem('kvp_kh_exploit') || 'smilebasic'; } catch { return 'smilebasic'; } })());
refreshEnv().catch(e => toast(e.message, true));
