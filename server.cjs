/* SPDX-License-Identifier: GPL-2.0-only */
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {spawn, execFile} = require('node:child_process');
const {pickFile, pickFolder, openInExplorer} = require('./lib/win-dialogs.cjs');
const {listMtpDevices} = require('./lib/win-mtp.cjs');
const {resolveWindowsNup, nupEnv, inspectSw1Folder, VENV_DIR, DEFAULT_OUT_BASE} = require('./prepare-win.cjs');
const {
  KAIHEN_TAG,
  DEFAULT_PATCHED_DIR,
  DEFAULT_NS2JB_DIR,
  detectDocker,
  detectWslNode,
  toWslPath,
  inspectKaihenDir,
  findLatestStockKaihenDir,
  listLanIps,
  findNs2jbDir,
  ensureNs2jb
} = require('./kaihen-win.cjs');

const PORT = Number(process.env.KV_PREP_PORT || 47822);
const SESSION_TOKEN = crypto.randomBytes(24).toString('hex');
const PUBLIC_DIR = path.join(__dirname, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8'
};
const SECURITY_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff'
};
const HOST_RE = /^(127\.0\.0\.1|localhost):\d+$/;
const ORIGIN_RE = /^http:\/\/(127\.0\.0\.1|localhost):\d+$/;
const IPV4_RE = /^((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;
const FOLDER_DIALOG_DESCRIPTIONS = new Map([
  ['Select folder', 'Select folder'],
  ['Select output folder', 'Select output folder'],
  ['Select game folder containing exefs/ and romfs/', 'Select game folder containing exefs/ and romfs/'],
  ['Select unencrypted exefs/ folder', 'Select unencrypted exefs/ folder'],
  ['Select unencrypted romfs/ folder', 'Select unencrypted romfs/ folder'],
  ['Select stock kaiHEN folder (optional)', 'Select stock kaiHEN folder (optional)'],
  ['Select output folder for patched kaiHEN', 'Select output folder for patched kaiHEN'],
  ['Select patched kaiHEN folder to launch', 'Select patched kaiHEN folder to launch'],
  ['Select local folder to patch (exefs/, game profile, sw2/, or ns2jb-modloader/)', 'Select local folder to patch (exefs/, game profile, sw2/, or ns2jb-modloader/)']
]);

function hasValidSessionToken(req) {
  const hdr = req.headers['x-kv-token'];
  if (typeof hdr !== 'string') return false;
  const a = Buffer.from(hdr, 'utf8');
  const b = Buffer.from(SESSION_TOKEN, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function createLineBuffer(onLine) {
  let buf = '';
  return {
    push(chunk) {
      buf += String(chunk).replace(/\r\n/g, '\n');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line) onLine(line);
      }
    },
    flush() {
      if (buf) {
        const line = buf;
        buf = '';
        onLine(line);
      }
    }
  };
}

const sseClients = new Set();
const job = {proc: null, kind: null, status: 'idle', lastOutput: null, progress: null, logs: []};
const kaihenJob = {
  proc: null,
  status: 'idle',
  ready: false,
  dir: null,
  ip: null,
  smileBasicCmd: null,
  wslPrefix: null,
  stopping: false,
  logs: []
};

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try { res.write(payload); } catch { sseClients.delete(res); }
  }
}

function pushLogLine(stream, line) {
  if (!line) return;
  const pm = line.match(/^\[KV_PROG\]\s*(\d+)\|(.*)$/);
  if (pm) {
    const rawPct = Math.min(100, Math.max(0, Number(pm[1])));
    const pct = job.status === 'running' ? Math.min(99, rawPct) : rawPct;
    job.progress = {pct, detail: pm[2].trim()};
    broadcast('progress', job.progress);
    return;
  }
  const entry = {ts: new Date().toLocaleTimeString(), stream, line};
  job.logs.push(entry);
  if (job.logs.length > 500) job.logs.shift();
  broadcast('log', entry);
  const m = line.match(/^\s+([A-Za-z]:\\.+)$/);
  if (m) job.lastOutput = m[1].trim();

  const wm = line.match(/^Wrote\s+(\d+)\/(\d+)\s+files/i);
  if (wm) {
    const done = Number(wm[1]), tot = Number(wm[2]);
    if (tot > 0) {
      const pct = Math.min(job.status === 'running' ? 99 : 100, Math.round((done / tot) * 100));
      job.progress = {pct, detail: `Packing romfs.bin: ${done} / ${tot} files`};
      broadcast('progress', job.progress);
    }
  } else {
    const mm = line.match(/^\[(\d+)\/(\d+)\]\s+Reading exefs\/ for (.+) over MTP/);
    if (mm) {
      const cur = Number(mm[1]), tot = Number(mm[2]);
      job.progress = {pct: Math.min(99, Math.round(((cur - 0.5) / tot) * 100)), detail: `MTP (${cur}/${tot}): ${mm[3]}`};
      broadcast('progress', job.progress);
    }
  }
}

function pushLog(stream, text) {
  for (const line of String(text).replace(/\r\n/g, '\n').split('\n')) {
    pushLogLine(stream, line);
  }
}

function getKaihenState() {
  return {
    status: kaihenJob.status,
    ready: kaihenJob.ready,
    dir: kaihenJob.dir,
    ip: kaihenJob.ip,
    smileBasicCmd: kaihenJob.smileBasicCmd,
    logs: kaihenJob.logs.slice(-150)
  };
}

function pushKaihenLogLine(stream, line) {
  if (!line) return;
  let stateChanged = false;
  const entry = {ts: new Date().toLocaleTimeString(), stream, line};
  kaihenJob.logs.push(entry);
  if (kaihenJob.logs.length > 500) kaihenJob.logs.shift();
  broadcast('kaihen-log', entry);

  const cmdMatch = line.match(/\bV=START\([^)]+\)/);
  if (cmdMatch && kaihenJob.smileBasicCmd !== cmdMatch[0]) {
    kaihenJob.smileBasicCmd = cmdMatch[0];
    stateChanged = true;
  }
  if (/HEN launch completed!/i.test(line) && !kaihenJob.ready) {
    kaihenJob.ready = true;
    stateChanged = true;
  }
  if (stateChanged) broadcast('kaihen-state', getKaihenState());
}

function pushKaihenLog(stream, text) {
  for (const line of String(text).replace(/\r\n/g, '\n').split('\n')) {
    pushKaihenLogLine(stream, line);
  }
}

function detectDrives() {
  const drives = [];
  for (let c = 68; c <= 90; c++) { // D:..Z:
    const letter = String.fromCharCode(c);
    try {
      if (fs.existsSync(`${letter}:\\`)) {
        const hasModloader = fs.existsSync(`${letter}:\\ns2jb-modloader`) ||
                             fs.existsSync(`${letter}:\\kaihen`) ||
                             fs.existsSync(`${letter}:\\Nintendo`);
        drives.push({letter, hasModloader});
      }
    } catch {}
  }
  return drives;
}

function killProcessTree(proc) {
  if (!proc || !proc.pid) return;
  if (process.platform === 'win32') {
    execFile('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {windowsHide: true}, () => {
      try { proc.kill(); } catch {}
    });
  } else {
    try { proc.kill(); } catch {}
  }
}

function stopKaihen() {
  const proc = kaihenJob.proc;
  if (proc) killProcessTree(proc);
  if (process.platform === 'win32' && kaihenJob.wslPrefix) {
    // taskkill only ends wsl.exe; the Linux-side node processes must be stopped inside WSL
    try {
      const k = spawn('wsl.exe', [...kaihenJob.wslPrefix, 'bash', '-s'], {windowsHide: true, stdio: ['pipe', 'ignore', 'ignore']});
      k.on('error', () => {});
      k.stdin.on('error', () => {});
      k.stdin.end("pkill -f '/[.]kaivesper-prep/ns2jb/'; exit 0\n");
    } catch {}
  }
}

function checkPython() {
  const tryCmd = (bin, args) => new Promise(resolve => {
    execFile(bin, [...args, '--version'], {windowsHide: true, timeout: 5000}, (err, stdout, stderr) => {
      if (err) return resolve(null);
      const ver = String(stdout || stderr || '').trim();
      if (!/^Python\s+3\./i.test(ver)) return resolve(null);
      resolve({ok: true, bin, args, version: ver});
    });
  });
  return tryCmd('python', []).then(res => res || tryCmd('py', ['-3'])).then(res => res || {ok: false, bin: null, args: [], version: 'Missing'});
}

function checkNup() {
  const {pyBin, pyArgs} = resolveWindowsNup();
  return new Promise(resolve => {
    execFile(pyBin, [...pyArgs, '-c', 'import zstandard, nup.cli; print("NUP_OK")'], {
      windowsHide: true, timeout: 5000, env: nupEnv()
    }, (err, stdout) => {
      const valid = !err && String(stdout || '').includes('NUP_OK');
      resolve({ok: valid, bin: pyBin});
    });
  });
}

async function installNupNative() {
  const py = await checkPython();
  if (!py.ok) throw new Error('Python 3.9+ not found on Windows. Install Python from python.org first.');
  return new Promise((resolve, reject) => {
    const pyExe = path.join(VENV_DIR, 'Scripts', 'python.exe');
    const pipExe = path.join(VENV_DIR, 'Scripts', 'pip.exe');
    const stepPip = () => {
      execFile(pipExe, ['install', '--upgrade', 'zstandard>=0.22'], {windowsHide: true, timeout: 180000, maxBuffer: 4 * 1024 * 1024}, (err, stdout, stderr) => {
        if (err) return reject(new Error((stderr || stdout || err.message).trim()));
        resolve(String(stdout || '').trim() || 'zstandard installed — bundled nup is ready on Windows!');
      });
    };
    if (fs.existsSync(pipExe) && fs.existsSync(pyExe)) return stepPip();
    fs.mkdirSync(path.dirname(VENV_DIR), {recursive: true});
    execFile(py.bin, [...py.args, '-m', 'venv', VENV_DIR], {windowsHide: true, timeout: 60000}, (err, stdout, stderr) => {
      if (err) return reject(new Error((stderr || stdout || err.message).trim()));
      stepPip();
    });
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    let settled = false;
    req.setEncoding('utf8');
    req.on('data', chunk => {
      if (settled) return;
      raw += chunk;
      if (raw.length > 256 * 1024) {
        settled = true;
        req.destroy();
        reject(new Error('Request body too large'));
      }
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('Invalid JSON payload')); }
    });
    req.on('error', err => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(data));
}

function getJobState() {
  return {status: job.status, kind: job.kind, lastOutput: job.lastOutput, progress: job.progress, logs: job.logs.slice(-150)};
}

function startWorker(scriptName, flag, payload, kind) {
  job.logs = [];
  job.kind = kind || null;
  job.status = 'running';
  job.lastOutput = null;
  job.progress = null;
  broadcast('state', getJobState());

  const proc = spawn(process.execPath, [path.join(__dirname, scriptName), flag, JSON.stringify(payload)], {windowsHide: true});
  job.proc = proc;
  const outBuf = createLineBuffer(line => pushLogLine('stdout', line));
  const errBuf = createLineBuffer(line => pushLogLine('stderr', line));
  proc.stdout.on('data', d => outBuf.push(d));
  proc.stderr.on('data', d => errBuf.push(d));
  proc.on('error', err => pushLog('stderr', 'Process error: ' + err.message));
  proc.on('close', code => {
    outBuf.flush();
    errBuf.flush();
    job.proc = null;
    job.status = code === 0 ? 'done' : 'error';
    if (code === 0 && job.progress) {
      const doneDetail = /ETA .+$/.test(job.progress.detail)
        ? job.progress.detail.replace(/ETA .+$/, 'Done')
        : `${job.progress.detail} · Done`;
      job.progress = {pct: 100, detail: doneDetail};
    } else if (code !== 0) {
      job.progress = null;
    }
    pushLog('info', `--- Finished (exit code ${code}) ---`);
    broadcast('state', getJobState());
  });
}

async function launchKaihen({kaihenDir, ip}) {
  const targetDir = path.resolve(String(kaihenDir || DEFAULT_PATCHED_DIR).trim());
  const info = inspectKaihenDir(targetDir);
  if (!info.valid) {
    throw new Error(`Invalid kaiHEN folder (missing ro/main, hen/main, or bootstrap.bin): ${targetDir}`);
  }
  const ipTrimmed = (ip && String(ip).trim()) ? String(ip).trim() : '';
  if (ipTrimmed && !IPV4_RE.test(ipTrimmed)) {
    throw new Error(`Invalid IPv4 address: ${ipTrimmed}`);
  }

  kaihenJob.logs = [];
  kaihenJob.status = 'running';
  kaihenJob.stopping = false;
  kaihenJob.ready = false;
  kaihenJob.dir = targetDir;
  kaihenJob.ip = ipTrimmed || null;
  kaihenJob.smileBasicCmd = null;
  kaihenJob.wslPrefix = null;
  broadcast('kaihen-state', getKaihenState());

  let resolvedNs2jb;
  try {
    resolvedNs2jb = await ensureNs2jb(DEFAULT_NS2JB_DIR, msg => pushKaihenLog('info', msg), {requireNewLayout: info.layout === 'sdcard'});
  } catch (err) {
    kaihenJob.status = 'error';
    pushKaihenLog('stderr', 'Failed to prepare ns2jb: ' + (err.message || err));
    broadcast('kaihen-state', getKaihenState());
    return;
  }

  if (info.nativeLfs && info.metaMerge) {
    pushKaihenLog('info', `Detected KaiVesper-patched kaiHEN ${info.tag || KAIHEN_TAG} (Built-in LayeredFS + meta.bin auto-merge + loose IPS — full compatibility!).`);
  } else if (info.nativeLfs) {
    pushKaihenLog('info', `Detected stock kaiHEN ${info.tag || '20261201+'} with Built-in LayeredFS (Tip: use "Patch & Build kaiHEN" to enable meta.bin auto-merge for maximum compatibility).`);
  } else if (!info.patched) {
    pushKaihenLog('info', 'Note: This looks like an older stock kaiHEN folder. Use "Patch & Build kaiHEN" or "Download Latest kaiHEN" for Hot-Swapping.');
  }

  let proc;
  let launchTmpDir = null;
  const cleanupLaunchTmp = () => {
    if (launchTmpDir) {
      const dir = launchTmpDir;
      launchTmpDir = null;
      try { fs.rmSync(dir, {recursive: true, force: true}); } catch {}
    }
  };

  if (process.platform === 'win32') {
    const wslNode = await detectWslNode();
    if (!wslNode.ok) {
      kaihenJob.status = 'error';
      pushKaihenLog('stderr', 'WSL2 with Node.js is required to run ns2jb (hen.cjs) on Windows because ns2jb uses Linux Unix domain sockets (.sock).');
      pushKaihenLog('stderr', 'Install WSL2 (wsl --install) and Node.js 18+ inside WSL, then try Launch kaiHEN again.');
      broadcast('kaihen-state', getKaihenState());
      return;
    }
    const wslNs2jbSrc = toWslPath(resolvedNs2jb);
    const wslTargetDir = toWslPath(targetDir);
    const prefix = wslNode.distro ? ['-d', wslNode.distro, '--'] : ['--'];
    kaihenJob.wslPrefix = prefix;
    const shq = s => "'" + String(s).replace(/'/g, "'\\''") + "'";
    const script = [
      '#!/bin/bash',
      'set -eu',
      'mkdir -p "$HOME/.kaivesper-prep/ns2jb"',
      'cp -rf ' + shq(wslNs2jbSrc) + '/. "$HOME/.kaivesper-prep/ns2jb/"',
      'cd "$HOME/.kaivesper-prep/ns2jb"',
      'exec ' + shq(wslNode.nodeBin) + ' "$HOME/.kaivesper-prep/ns2jb/hen.cjs" --dir ' + shq(wslTargetDir) + (ipTrimmed ? ' ' + shq(ipTrimmed) : '')
    ].join('\n') + '\n';
    launchTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kv-launch-'));
    const scriptWin = path.join(launchTmpDir, 'launch.sh');
    fs.writeFileSync(scriptWin, script, {encoding: 'utf8', mode: 0o600});
    pushKaihenLog('info', `Launching kaiHEN via WSL (${wslNode.version}): node hen.cjs --dir "${wslTargetDir}"${ipTrimmed ? ' ' + ipTrimmed : ''}`);
    proc = spawn('wsl.exe', [...prefix, 'bash', toWslPath(scriptWin)], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });
  } else {
    const henScript = path.join(resolvedNs2jb, 'hen.cjs');
    const args = [henScript, '--dir', targetDir];
    if (ipTrimmed) args.push(ipTrimmed);
    pushKaihenLog('info', `Launching kaiHEN: node hen.cjs --dir "${targetDir}"${ipTrimmed ? ' ' + ipTrimmed : ''}`);
    proc = spawn(process.execPath, args, {
      cwd: resolvedNs2jb,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe']
    });
  }
  kaihenJob.proc = proc;
  const outBuf = createLineBuffer(line => pushKaihenLogLine('stdout', line));
  const errBuf = createLineBuffer(line => pushKaihenLogLine('stderr', line));
  proc.stdout.on('data', d => outBuf.push(d));
  proc.stderr.on('data', d => errBuf.push(d));
  proc.on('error', err => {
    cleanupLaunchTmp();
    pushKaihenLog('stderr', 'Process error: ' + err.message);
  });
  proc.on('close', code => {
    outBuf.flush();
    errBuf.flush();
    cleanupLaunchTmp();
    const wasReady = kaihenJob.ready;
    kaihenJob.proc = null;
    if (!kaihenJob.stopping) stopKaihen();
    kaihenJob.status = kaihenJob.stopping ? 'idle' : ((code === 0 || wasReady) ? 'done' : 'error');
    pushKaihenLog('info', `--- kaiHEN launcher exited (code ${code}) ---`);
    broadcast('kaihen-state', getKaihenState());
  });
}

const server = http.createServer(async (req, res) => {
  const hostHdr = String(req.headers.host || '');
  if (!HOST_RE.test(hostHdr)) {
    return sendJson(res, 403, {error: 'Forbidden Host header'});
  }

  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const pathname = url.pathname;

  try {
    if (pathname === '/api/ping' && req.method === 'GET') {
      return sendJson(res, 200, {ok: true, apiVersion: 6});
    }

    if (pathname.startsWith('/api/')) {
      const origin = req.headers.origin;
      if (origin !== undefined && !ORIGIN_RE.test(String(origin))) {
        return sendJson(res, 403, {error: 'Forbidden cross-origin request'});
      }
      const secFetchSite = req.headers['sec-fetch-site'];
      if (secFetchSite !== undefined && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
        return sendJson(res, 403, {error: 'Forbidden cross-site request'});
      }
      if (req.method === 'POST') {
        const ctype = String(req.headers['content-type'] || '').toLowerCase();
        if (!ctype.startsWith('application/json')) {
          return sendJson(res, 403, {error: 'Content-Type must be application/json'});
        }
        if (!hasValidSessionToken(req)) {
          return sendJson(res, 403, {error: 'Invalid or missing session token'});
        }
      }
    }

    if (pathname === '/api/events' && req.method === 'GET') {
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive'
      });
      res.write(`event: state\ndata: ${JSON.stringify(getJobState())}\n\n`);
      res.write(`event: kaihen-state\ndata: ${JSON.stringify(getKaihenState())}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    if (pathname === '/api/env' && req.method === 'GET') {
      const [py, nup, docker, mtpDevices] = await Promise.all([checkPython(), checkNup(), detectDocker(), listMtpDevices()]);
      const defaultKaihenInfo = inspectKaihenDir(DEFAULT_PATCHED_DIR);
      const defaultStockKaihenInfo = findLatestStockKaihenDir();
      return sendJson(res, 200, {
        apiVersion: 6,
        node: process.version,
        python: py,
        nup,
        docker,
        drives: detectDrives(),
        mtpDevices,
        lanIps: listLanIps(),
        ns2jbDir: findNs2jbDir(null),
        defaultPatchedKaihen: defaultKaihenInfo,
        defaultStockKaihen: defaultStockKaihenInfo,
        defaultOut: DEFAULT_OUT_BASE,
        job: getJobState(),
        kaihen: getKaihenState()
      });
    }

    if (pathname === '/api/install-nup' && req.method === 'POST') {
      const output = await installNupNative();
      const nup = await checkNup();
      return sendJson(res, 200, {ok: true, output, nup});
    }

    if (pathname === '/api/prepare/start' && req.method === 'POST') {
      if (job.status === 'running' || job.proc) return sendJson(res, 409, {error: 'A task is already running!'});
      const body = await readBody(req);
      startWorker('prepare-win.cjs', '--prepare-json', body, 'nup');
      return sendJson(res, 200, {ok: true});
    }

    if (pathname === '/api/sw1/inspect' && req.method === 'POST') {
      const body = await readBody(req);
      if (!body.path) return sendJson(res, 400, {error: 'Missing folder path'});
      return sendJson(res, 200, inspectSw1Folder(body.path));
    }

    if (pathname === '/api/sw1/start' && req.method === 'POST') {
      if (job.status === 'running' || job.proc) return sendJson(res, 409, {error: 'A task is already running!'});
      const body = await readBody(req);
      startWorker('prepare-win.cjs', '--prepare-sw1-json', body, 'sw1');
      return sendJson(res, 200, {ok: true});
    }

    if (pathname === '/api/drives' && req.method === 'GET') {
      const mtpDevices = await listMtpDevices();
      return sendJson(res, 200, {drives: detectDrives(), mtpDevices});
    }

    if (pathname === '/api/patch-sd' && req.method === 'POST') {
      if (job.status === 'running' || job.proc) return sendJson(res, 409, {error: 'A task is already running!'});
      const body = await readBody(req);
      startWorker('prepare-win.cjs', '--patch-sd-json', body, 'patch-sd');
      return sendJson(res, 200, {ok: true});
    }

    if (pathname === '/api/update-nro' && req.method === 'POST') {
      if (job.status === 'running' || job.proc) return sendJson(res, 409, {error: 'A task is already running!'});
      const body = await readBody(req);
      const safePayload = {
        sdDrive: body.sdDrive || null,
        mtpPath: body.mtpPath || null
      };
      startWorker('prepare-win.cjs', '--update-nro-json', safePayload, 'update-nro');
      return sendJson(res, 200, {ok: true});
    }

    if (pathname === '/api/backup-saves' && req.method === 'POST') {
      if (job.status === 'running' || job.proc) return sendJson(res, 409, {error: 'A task is already running!'});
      const body = await readBody(req);
      startWorker('prepare-win.cjs', '--backup-saves-json', body, 'backup-saves');
      return sendJson(res, 200, {ok: true});
    }

    if (pathname === '/api/kaihen/patch' && req.method === 'POST') {
      if (job.status === 'running' || job.proc) return sendJson(res, 409, {error: 'A task is already running!'});
      const body = await readBody(req);
      const safePayload = {
        stockDir: body.stockDir || null,
        outDir: body.outDir || null
      };
      startWorker('kaihen-win.cjs', '--patch-json', safePayload, 'kaihen-patch');
      return sendJson(res, 200, {ok: true});
    }

    if (pathname === '/api/kaihen/download-stock' && req.method === 'POST') {
      if (job.status === 'running' || job.proc) return sendJson(res, 409, {error: 'A task is already running!'});
      const body = await readBody(req);
      const safePayload = {outDir: body.outDir || null};
      startWorker('kaihen-win.cjs', '--download-stock-json', safePayload, 'kaihen-stock');
      return sendJson(res, 200, {ok: true});
    }

    if (pathname === '/api/kaihen/install-sd' && req.method === 'POST') {
      if (job.status === 'running' || job.proc) return sendJson(res, 409, {error: 'A task is already running!'});
      const body = await readBody(req);
      startWorker('kaihen-win.cjs', '--install-sd-json', body, 'kaihen-install-sd');
      return sendJson(res, 200, {ok: true});
    }

    if (pathname === '/api/kaihen/inspect' && req.method === 'POST') {
      const body = await readBody(req);
      return sendJson(res, 200, inspectKaihenDir(body.path));
    }

    if (pathname === '/api/kaihen/start' && req.method === 'POST') {
      if (kaihenJob.status === 'running' || kaihenJob.proc) return sendJson(res, 409, {error: 'kaiHEN launcher is already running!'});
      const body = await readBody(req);
      const targetDir = path.resolve(String(body.kaihenDir || DEFAULT_PATCHED_DIR).trim());
      if (!inspectKaihenDir(targetDir).valid) {
        return sendJson(res, 400, {error: `Selected folder is not a valid kaiHEN package (missing ro/main, hen/main, or bootstrap.bin): ${targetDir}`});
      }
      const ipStr = (body.ip && String(body.ip).trim()) ? String(body.ip).trim() : '';
      if (ipStr && !IPV4_RE.test(ipStr)) {
        return sendJson(res, 400, {error: 'Invalid IPv4 address'});
      }
      kaihenJob.status = 'running';
      launchKaihen({kaihenDir: targetDir, ip: ipStr || null}).catch(err => {
        kaihenJob.status = 'error';
        pushKaihenLog('stderr', err.message || String(err));
        broadcast('kaihen-state', getKaihenState());
      });
      return sendJson(res, 200, {ok: true});
    }

    if (pathname === '/api/kaihen/stop' && req.method === 'POST') {
      if (kaihenJob.proc) {
        kaihenJob.stopping = true;
        stopKaihen();
        pushKaihenLog('info', 'kaiHEN launcher stopped by user.');
      }
      return sendJson(res, 200, {ok: true});
    }

    if (pathname === '/api/kaihen/stdin' && req.method === 'POST') {
      const body = await readBody(req);
      if (!kaihenJob.proc || !kaihenJob.proc.stdin) {
        return sendJson(res, 400, {error: 'kaiHEN launcher is not running.'});
      }
      const line = String(body.text ?? '');
      kaihenJob.proc.stdin.write(line + '\n');
      pushKaihenLog('info', `> ${line}`);
      return sendJson(res, 200, {ok: true});
    }

    if (pathname === '/api/prepare/stop' && req.method === 'POST') {
      if (job.proc) {
        killProcessTree(job.proc);
        pushLog('info', 'Operation cancelled by user.');
      }
      return sendJson(res, 200, {ok: true});
    }

    if (pathname === '/api/dialog/file' && req.method === 'POST') {
      const body = await readBody(req);
      const filter = body.kind === 'romfs'
        ? 'RomFS Image (romfs.bin;*.bin)|*.bin|All files (*.*)|*.*'
        : 'NUP Package (*.nup)|*.nup|All files (*.*)|*.*';
      const title = body.kind === 'romfs' ? 'Select romfs.bin file' : 'Select .nup package to extract';
      const chosen = await pickFile({title, filter});
      return sendJson(res, 200, {path: chosen});
    }

    if (pathname === '/api/dialog/folder' && req.method === 'POST') {
      const body = await readBody(req);
      const rawDesc = typeof body.description === 'string' ? body.description.trim() : '';
      const desc = FOLDER_DIALOG_DESCRIPTIONS.get(rawDesc) || 'Select folder';
      const chosen = await pickFolder({description: desc});
      return sendJson(res, 200, {path: chosen});
    }

    if (pathname === '/api/open-folder' && req.method === 'POST') {
      const body = await readBody(req);
      const rawPath = typeof body.path === 'string' ? body.path.trim() : '';
      if (!rawPath) {
        return sendJson(res, 400, {error: 'Missing folder path'});
      }
      if (/^(\\\\|\/\/)/.test(rawPath)) {
        return sendJson(res, 400, {error: 'UNC network paths are not allowed'});
      }
      const resolved = path.resolve(rawPath);
      if (/^\\\\/.test(resolved)) {
        return sendJson(res, 400, {error: 'UNC network paths are not allowed'});
      }
      let st;
      try {
        st = fs.lstatSync(resolved);
      } catch {
        return sendJson(res, 404, {error: 'Output folder not found: ' + resolved});
      }
      if (!st.isDirectory()) {
        return sendJson(res, 400, {error: 'Path is not a directory: ' + resolved});
      }
      openInExplorer(resolved);
      return sendJson(res, 200, {ok: true});
    }

    if (pathname === '/api/shutdown' && req.method === 'POST') {
      sendJson(res, 200, {ok: true});
      if (job.proc) killProcessTree(job.proc);
      if (kaihenJob.proc) stopKaihen();
      for (const c of sseClients) { try { c.end(); } catch {} }
      setTimeout(() => { server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 400).unref(); }, 150);
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return sendJson(res, 405, {error: 'Method Not Allowed'});
    }

    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const filePath = path.resolve(PUBLIC_DIR, rel);
    if (!filePath.startsWith(PUBLIC_DIR + path.sep) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404, SECURITY_HEADERS);
      return res.end('Not Found');
    }
    if (rel === 'index.html') {
      const html = fs.readFileSync(filePath, 'utf8');
      const tokenMeta = `  <meta name="kv-token" content="${SESSION_TOKEN}" />\n`;
      const injected = /<\/head>/i.test(html)
        ? html.replace(/<\/head>/i, tokenMeta + '</head>')
        : tokenMeta + html;
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'Content-Type': MIME['.html'],
        'Cache-Control': 'no-store'
      });
      return res.end(req.method === 'HEAD' ? undefined : injected);
    }
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream',
      'Cache-Control': 'no-store'
    });
    if (req.method === 'HEAD') return res.end();
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(500, SECURITY_HEADERS);
        res.end('Internal Read Error');
      } else {
        res.end();
      }
    });
    stream.pipe(res);
  } catch (err) {
    sendJson(res, 500, {error: err.message || String(err)});
  }
});

if (require.main === module) {
  server.listen(PORT, '127.0.0.1', () => console.log(`KaiVesper Prep (Windows Native) listening on http://127.0.0.1:${PORT}`));
}
module.exports = {server, PORT};
