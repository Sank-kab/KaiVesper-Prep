/* SPDX-License-Identifier: GPL-2.0-only */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const {spawn, execFile} = require('node:child_process');
const {pullMtpTree, pushMtpFile, pushMtpTreeStream} = require('./lib/win-mtp.cjs');

const KAIHEN_RELEASE_TAG = '20261201.1';
const KAIHEN_SRC_COMMIT = '75b2ab1c1c25028e3181c33dbbfdeb9eec0be8ec';
const KAIHEN_TAG = '20261208-v14';
const KAIHEN_LATEST_FALLBACK_TAG = KAIHEN_RELEASE_TAG;
const KAIHEN_RELEASE_ZIP_URL = `https://github.com/ouncebrew/kaihen/releases/download/${KAIHEN_RELEASE_TAG}/kaiHEN-${KAIHEN_RELEASE_TAG}.zip`;
const KAIHEN_SRC_ZIP_URL = `https://github.com/ouncebrew/kaihen/archive/${KAIHEN_SRC_COMMIT}.zip`;
const DEVKIT_SRC_ZIP_URL = 'https://github.com/ouncebrew/ounce-devkit/archive/refs/heads/main.zip';
const NS2JB_ZIP_URL = 'https://gitlab.com/kurumuz/ns2jb/-/archive/main/ns2jb-main.zip';
const BUNDLED_PATCH_DIR = path.join(__dirname, 'patches');
const PATCH_FILES = [
  'kaivesper-20261208-v14-meta-merge.patch',
];

const BASE_DATA_DIR = path.join(os.homedir(), '.kaivesper-prep');
const DEFAULT_PATCHED_DIR = path.join(BASE_DATA_DIR, `kaiHEN-${KAIHEN_TAG}-kaivesper-patched`);
const DEFAULT_NS2JB_DIR = path.join(BASE_DATA_DIR, 'ns2jb');
const DEFAULT_DOCKER_IMAGE = 'ounce-devkit:latest';

function execQuiet(bin, args, timeout = 8000, extraEnv = null) {
  return new Promise(resolve => {
    const opts = {windowsHide: true, timeout, maxBuffer: 2 * 1024 * 1024};
    if (extraEnv) opts.env = {...process.env, ...extraEnv};
    execFile(bin, args, opts, (err, stdout, stderr) => {
      resolve({ok: !err, stdout: String(stdout || '').trim(), stderr: String(stderr || '').trim(), err});
    });
  });
}

function runStreaming(bin, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, args, {windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...opts});
    let stderrTail = '';
    p.stdout.on('data', d => {
      if (opts.onLog) opts.onLog(d.toString());
      else process.stdout.write(d);
    });
    p.stderr.on('data', d => {
      const s = d.toString();
      stderrTail = (stderrTail + s).slice(-4000);
      if (opts.onLog) opts.onLog(s);
      else process.stderr.write(d);
    });
    p.on('error', reject);
    p.on('close', code => {
      if (code === 0) resolve();
      else reject(new Error(`${bin} exited with code ${code}${stderrTail ? '\n' + stderrTail.trim() : ''}`));
    });
  });
}

async function detectDocker(imageName = DEFAULT_DOCKER_IMAGE) {
  const nat = await execQuiet('docker', ['info', '--format', '{{.ServerVersion}}'], 6000);
  if (nat.ok && nat.stdout) {
    const img = await execQuiet('docker', ['image', 'inspect', '--format', '{{.Id}}', imageName], 5000);
    return {ok: true, mode: 'native', distro: null, version: nat.stdout, hasDevkitImage: img.ok && !!img.stdout};
  }
  if (process.platform === 'win32') {
    const wslAttempts = [
      {distro: null, prefix: ['--']},
      {distro: 'Ubuntu', prefix: ['-d', 'Ubuntu', '--']},
    ];
    for (const att of wslAttempts) {
      const res = await execQuiet('wsl.exe', [...att.prefix, 'docker', 'info', '--format', '{{.ServerVersion}}'], 8000);
      if (res.ok && res.stdout) {
        const img = await execQuiet('wsl.exe', [...att.prefix, 'docker', 'image', 'inspect', '--format', '{{.Id}}', imageName], 6000);
        return {ok: true, mode: 'wsl', distro: att.distro, version: res.stdout, hasDevkitImage: img.ok && !!img.stdout};
      }
    }
  }
  return {ok: false, mode: null, distro: null, version: null, hasDevkitImage: false};
}

function dockerCmd(dockerInfo, dockerArgs) {
  if (dockerInfo.mode === 'native') return {bin: 'docker', args: dockerArgs};
  const prefix = dockerInfo.distro ? ['-d', dockerInfo.distro, '--'] : ['--'];
  return {bin: 'wsl.exe', args: [...prefix, 'docker', ...dockerArgs]};
}

function toWslPath(winPath) {
  const abs = path.resolve(winPath);
  const m = abs.match(/^([A-Za-z]):\\(.*)$/);
  if (m) return `/mnt/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/')}`;
  return abs.replace(/\\/g, '/');
}

function toDockerHostPath(winPath, dockerInfo) {
  if (dockerInfo.mode === 'native') return path.resolve(winPath);
  return toWslPath(winPath);
}

async function detectWslNode() {
  if (process.platform !== 'win32') return {ok: true, distro: null, nodeBin: process.execPath, version: process.version};
  const findScript = 'n=$(command -v node 2>/dev/null || true); if [ -z "$n" ]; then for p in "$HOME"/.nvm/versions/node/*/bin/node "$HOME"/.volta/bin/node /usr/local/bin/node /usr/bin/node; do [ -x "$p" ] && n="$p"; done; fi; if [ -x "$n" ]; then echo "$n"; "$n" -v; fi\n';
  const attempts = [
    {distro: null, prefix: []},
    {distro: 'Ubuntu', prefix: ['-d', 'Ubuntu']},
  ];
  for (const att of attempts) {
    const res = await new Promise(resolve => {
      const p = spawn('wsl.exe', [...att.prefix, '--', 'bash', '-s'], {windowsHide: true});
      let out = '';
      const timer = setTimeout(() => { try { p.kill(); } catch {} resolve(''); }, 10000);
      p.stdout.on('data', d => { out += d; });
      p.on('error', () => { clearTimeout(timer); resolve(''); });
      p.on('close', () => { clearTimeout(timer); resolve(out); });
      p.stdin.on('error', () => {});
      p.stdin.end(findScript);
    });
    const lines = String(res).split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    if (lines.length >= 2 && /^v\d+\./.test(lines[1])) {
      return {ok: true, distro: att.distro, nodeBin: lines[0], version: lines[1]};
    }
  }
  return {ok: false, distro: null, nodeBin: null, version: null};
}

async function downloadFile(url, destPath) {
  fs.mkdirSync(path.dirname(destPath), {recursive: true});
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      headers: {'User-Agent': 'KaiVesper-Prep/1.0', 'Accept': '*/*'}
    });
    if (res.ok) {
      const buf = Buffer.from(await res.arrayBuffer());
      fs.writeFileSync(destPath, buf);
      return buf.length;
    }
    if (process.platform !== 'win32') throw new Error(`HTTP ${res.status} downloading ${url}`);
  } catch (err) {
    if (process.platform !== 'win32') throw err;
  }
  const r = await execQuiet('curl.exe', ['-fsSL', '--retry', '2', '-o', destPath, url], 120000);
  if (!r.ok || !fs.existsSync(destPath) || fs.statSync(destPath).size === 0) {
    throw new Error(`Download failed for ${url}: ${r.stderr || r.stdout || r.err?.message || 'empty file'}`);
  }
  return fs.statSync(destPath).size;
}

const PS_EXTRACT_ZIP_SAFE = [
  'Add-Type -AssemblyName System.IO.Compression.FileSystem',
  '$zipPath = $env:KV_ZIP_PATH',
  '$destRoot = [System.IO.Path]::GetFullPath($env:KV_ZIP_DEST)',
  'if (-not $destRoot.EndsWith([System.IO.Path]::DirectorySeparatorChar)) {',
  '  $destRoot = $destRoot + [System.IO.Path]::DirectorySeparatorChar',
  '}',
  '[System.IO.Directory]::CreateDirectory($destRoot) | Out-Null',
  '$archive = [System.IO.Compression.ZipFile]::OpenRead($zipPath)',
  'try {',
  '  foreach ($entry in $archive.Entries) {',
  '    $rel = $entry.FullName',
  '    if ([string]::IsNullOrEmpty($rel)) { continue }',
  '    if ($rel.Contains([char]0)) { throw "Unsafe ZIP entry: null byte" }',
  '    $full = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($destRoot, $rel))',
  '    if (-not $full.StartsWith($destRoot, [System.StringComparison]::OrdinalIgnoreCase)) {',
  '      throw "Zip-Slip blocked: $rel"',
  '    }',
  "    if ($rel.EndsWith('/') -or $rel.EndsWith('\\')) {",
  '      [System.IO.Directory]::CreateDirectory($full) | Out-Null',
  '    } else {',
  '      $parent = [System.IO.Path]::GetDirectoryName($full)',
  '      if ($parent) { [System.IO.Directory]::CreateDirectory($parent) | Out-Null }',
  '      [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $full, $true)',
  '    }',
  '  }',
  '} finally {',
  '  $archive.Dispose()',
  '}'
].join('\n');

async function extractZip(zipPath, destDir) {
  const absZip = path.resolve(zipPath);
  const absDest = path.resolve(destDir);
  fs.mkdirSync(absDest, {recursive: true});
  const r = await execQuiet(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', PS_EXTRACT_ZIP_SAFE],
    120000,
    {KV_ZIP_PATH: absZip, KV_ZIP_DEST: absDest}
  );
  if (!r.ok) throw new Error(`ZIP extraction failed: ${r.stderr || r.stdout || r.err?.message}`);
}

function isPathInsideDir(targetPath, parentDir) {
  const rel = path.relative(path.resolve(parentDir), path.resolve(targetPath));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function safePrepareCleanOutDir(outDir) {
  const resolved = path.resolve(outDir);
  if (path.parse(resolved).root === resolved || resolved.toLowerCase() === path.resolve(os.homedir()).toLowerCase()) {
    throw new Error(`Refusing to overwrite system or home directory: ${resolved}`);
  }
  if (fs.existsSync(resolved)) {
    const st = fs.lstatSync(resolved);
    if (!st.isDirectory()) {
      throw new Error(`Refusing to overwrite non-directory path: ${resolved}`);
    }
    const inBaseData = isPathInsideDir(resolved, BASE_DATA_DIR);
    const hasMarker = fs.existsSync(path.join(resolved, '.kaivesper-patched.json')) ||
                      fs.existsSync(path.join(resolved, '.kaivesper-stock.json'));
    const isEmpty = fs.readdirSync(resolved).length === 0;
    if (!inBaseData && !hasMarker && !isEmpty) {
      throw new Error(`Refusing to wipe non-empty directory that is not a KaiVesper kaiHEN folder: ${resolved}`);
    }
    fs.rmSync(resolved, {recursive: true, force: true});
  }
  fs.mkdirSync(resolved, {recursive: true});
}

function findDirContaining(rootDir, relPaths, maxDepth = 4) {
  const check = dir => relPaths.every(rp => fs.existsSync(path.join(dir, rp)));
  const walk = (dir, depth) => {
    if (check(dir)) return dir;
    if (depth >= maxDepth) return null;
    for (const ent of fs.readdirSync(dir, {withFileTypes: true})) {
      if (!ent.isDirectory()) continue;
      const found = walk(path.join(dir, ent.name), depth + 1);
      if (found) return found;
    }
    return null;
  };
  return walk(rootDir, 0);
}

function sha256File(filePath) {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(filePath));
  return h.digest('hex');
}

function inspectKaihenDir(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return {valid: false, patched: false, nativeLfs: false, layout: null, path: dirPath || null};
  const hasBoot = fs.existsSync(path.join(dirPath, 'bootstrap.bin'));
  const hasRoFlat = fs.existsSync(path.join(dirPath, 'ro', 'main'));
  const hasRoSd = fs.existsSync(path.join(dirPath, 'sdcard', 'kaihen', 'bin', 'ro', 'main'));
  const hasHenFlat = fs.existsSync(path.join(dirPath, 'hen', 'main'));
  const hasHenSd = fs.existsSync(path.join(dirPath, 'sdcard', 'kaihen', 'bin', 'hen', 'main'));
  const hasSystemJson = fs.existsSync(path.join(dirPath, 'sdcard', 'kaihen', 'system.json'));

  const isSdLayout = hasBoot && hasRoSd && hasHenSd;
  const isLegacyLayout = hasBoot && hasRoFlat && (hasHenFlat || hasHenSd);
  const valid = isSdLayout || isLegacyLayout;
  const layout = isSdLayout ? 'sdcard' : (isLegacyLayout ? 'legacy' : null);

  let meta = null;
  const metaPath = path.join(dirPath, '.kaivesper-patched.json');
  if (fs.existsSync(metaPath)) {
    try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch {}
  }
  let stockMeta = null;
  const stockPath = path.join(dirPath, '.kaivesper-stock.json');
  if (fs.existsSync(stockPath)) {
    try { stockMeta = JSON.parse(fs.readFileSync(stockPath, 'utf8')); } catch {}
  }
  const nativeLfs = Boolean(isSdLayout && (hasSystemJson || (stockMeta && stockMeta.nativeLfs) || (meta && meta.nativeLfs)));
  const metaMerge = Boolean(meta && meta.metaMerge);
  return {
    valid,
    patched: !!meta,
    nativeLfs,
    metaMerge,
    layout,
    tag: (meta && meta.kaihenVersion) || (stockMeta && stockMeta.tag) || null,
    meta,
    path: path.resolve(dirPath)
  };
}

function findLatestStockKaihenDir() {
  if (!fs.existsSync(BASE_DATA_DIR)) return null;
  const dirs = fs.readdirSync(BASE_DATA_DIR, {withFileTypes: true})
    .filter(e => e.isDirectory() && /^kaiHEN-.+-stock$/i.test(e.name))
    .map(e => path.join(BASE_DATA_DIR, e.name))
    .sort()
    .reverse();
  for (const d of dirs) {
    const info = inspectKaihenDir(d);
    if (info.valid) return info;
  }
  return null;
}

function listLanIps() {
  const ifaces = os.networkInterfaces();
  const seen = new Set();
  const items = [];
  for (const [name, list] of Object.entries(ifaces)) {
    if (!Array.isArray(list)) continue;
    for (const a of list) {
      if (a.family !== 'IPv4' || a.internal) continue;
      if (a.netmask === '255.255.255.255') continue;
      if (a.address.startsWith('169.254.')) continue;
      if (seen.has(a.address)) continue;
      seen.add(a.address);
      const isVirtual = /vethernet|wsl|hyper-v|docker|virtualbox|vmware|tailscale|zerotier|loopback/i.test(name);
      const isPrivateLan = a.address.startsWith('192.168.') || a.address.startsWith('10.');
      const score = (isVirtual ? 0 : 10) + (isPrivateLan ? 5 : 0);
      items.push({ip: a.address, iface: name, preferred: !isVirtual && isPrivateLan, _score: score});
    }
  }
  items.sort((a, b) => b._score - a._score || a.ip.localeCompare(b.ip));
  return items.map(({ip, iface, preferred}) => ({ip, iface, preferred}));
}

function findNs2jbDir(customDir) {
  const candidates = [];
  if (customDir) candidates.push(path.resolve(customDir));
  candidates.push(DEFAULT_NS2JB_DIR);
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'hen.cjs')) && fs.existsSync(path.join(dir, 'run.cjs'))) {
      return dir;
    }
  }
  return null;
}

function ns2jbSupportsSdcardLayout(dir) {
  try {
    const henSrc = fs.readFileSync(path.join(dir, 'hen.cjs'), 'utf8');
    return henSrc.includes('kaihen/bin/ro/main') || henSrc.includes('sdcard/kaihen/bin/ro/main');
  } catch {
    return false;
  }
}

async function ensureNs2jb(customDir, onLog = msg => console.log(msg), opts = {}) {
  const existing = findNs2jbDir(customDir);
  const needsUpdate = Boolean(existing && (opts.forceUpdate || (opts.requireNewLayout && !ns2jbSupportsSdcardLayout(existing))));
  if (existing && !needsUpdate) return existing;
  if (needsUpdate) {
    onLog('Cached ns2jb is older than kaiHEN 20261127.1+ (sdcard/ layout) — updating ns2jb automatically...');
  }

  onLog(`Downloading latest ns2jb (hen.cjs) from ${NS2JB_ZIP_URL}...`);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kv-ns2jb-'));
  try {
    const zipPath = path.join(tmpRoot, 'ns2jb.zip');
    const bytes = await downloadFile(NS2JB_ZIP_URL, zipPath);
    onLog(`  Downloaded ${(bytes / 1024).toFixed(1)} KB. Extracting...`);
    const extDir = path.join(tmpRoot, 'ext');
    await extractZip(zipPath, extDir);
    const found = findDirContaining(extDir, ['hen.cjs', 'run.cjs']);
    if (!found) throw new Error('Downloaded ns2jb archive is missing hen.cjs / run.cjs');
    fs.rmSync(DEFAULT_NS2JB_DIR, {recursive: true, force: true});
    fs.mkdirSync(path.dirname(DEFAULT_NS2JB_DIR), {recursive: true});
    fs.cpSync(found, DEFAULT_NS2JB_DIR, {recursive: true, force: true});
    onLog(`ns2jb ready at ${DEFAULT_NS2JB_DIR}`);
    return DEFAULT_NS2JB_DIR;
  } finally {
    try { fs.rmSync(tmpRoot, {recursive: true, force: true}); } catch {}
  }
}

async function patchAndBuildKaihen(opts = {}) {
  const log = msg => console.log(msg);
  const dockerImage = DEFAULT_DOCKER_IMAGE;

  log('========================================================');
  log(`  KaiVesper Prep — 1-Click Patched kaiHEN Builder (${KAIHEN_TAG})`);
  log('  Protocol v14 (PR #63 plugin-reload + PR #65 HEN hot-reload + PR #70)');
  log('  + Built-in LayeredFS + meta.bin auto-merge + loose IPS');
  log('========================================================');

  log('[1/6] Checking Docker environment...');
  const docker = await detectDocker(dockerImage);
  if (!docker.ok) {
    throw new Error(
      'Docker not found or not running!\n' +
      'Install Docker Desktop for Windows (https://www.docker.com/products/docker-desktop/) OR start Docker inside WSL2, then try again.'
    );
  }
  log(`  Docker detected (${docker.mode}${docker.distro ? ':' + docker.distro : ''}, engine ${docker.version})`);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kv-kaihen-'));
  try {
    if (!docker.hasDevkitImage) {
      log(`[2/6] Docker image "${dockerImage}" not found — building ounce-devkit (one-time ~1-2 min)...`);
      const dkZip = path.join(tmpRoot, 'ounce-devkit.zip');
      await downloadFile(DEVKIT_SRC_ZIP_URL, dkZip);
      const dkExt = path.join(tmpRoot, 'ounce-devkit');
      await extractZip(dkZip, dkExt);
      const dkDir = findDirContaining(dkExt, ['Dockerfile']);
      if (!dkDir) throw new Error('ounce-devkit archive missing Dockerfile');
      const cmd = dockerCmd(docker, ['build', '-t', dockerImage, toDockerHostPath(dkDir, docker)]);
      await runStreaming(cmd.bin, cmd.args);
      log(`  Image "${dockerImage}" built successfully!`);
    } else {
      log(`[2/6] Docker image "${dockerImage}" is ready!`);
    }

    let stockRoot = null;
    if (opts.stockDir && String(opts.stockDir).trim()) {
      const candidate = path.resolve(String(opts.stockDir).trim());
      const info = inspectKaihenDir(candidate);
      if (!info.valid || info.layout !== 'sdcard') {
        throw new Error(`Selected stock kaiHEN folder is not a valid 20261128.1+ package (missing bootstrap.bin or sdcard/kaihen/bin/hen/main):\n  ${candidate}`);
      }
      stockRoot = candidate;
      log(`[3/6] Using local stock kaiHEN folder: ${stockRoot}`);
    } else {
      log(`[3/6] Downloading official kaiHEN ${KAIHEN_RELEASE_TAG} base release (libs, hbmenu, OunceShell)...`);
      const relZip = path.join(tmpRoot, `kaiHEN-${KAIHEN_RELEASE_TAG}.zip`);
      const sz = await downloadFile(KAIHEN_RELEASE_ZIP_URL, relZip);
      log(`  Downloaded ${(sz / 1024 / 1024).toFixed(2)} MB. Extracting...`);
      const relExt = path.join(tmpRoot, 'release');
      await extractZip(relZip, relExt);
      stockRoot = findDirContaining(relExt, ['bootstrap.bin', 'sdcard/kaihen/bin/hen/main']);
      if (!stockRoot) throw new Error('Official kaiHEN release archive layout not recognized (missing bootstrap.bin or sdcard/kaihen/bin/hen/main)');
      log(`  Extracted stock base release cleanly.`);
    }

    let outDir;
    if (opts.outDir && String(opts.outDir).trim()) {
      outDir = path.resolve(String(opts.outDir).trim());
    } else if (opts.stockDir && String(opts.stockDir).trim()) {
      outDir = path.resolve(String(opts.stockDir).trim()).replace(/[\\\/]+$/, '') + '-kaivesper-patched';
    } else {
      outDir = DEFAULT_PATCHED_DIR;
    }

    log(`[4/6] Downloading kaiHEN ${KAIHEN_TAG} (${KAIHEN_SRC_COMMIT.slice(0, 8)}) source + staging KaiVesper meta.bin patch...`);
    const srcZip = path.join(tmpRoot, 'kaihen-src.zip');
    await downloadFile(KAIHEN_SRC_ZIP_URL, srcZip);
    const srcExt = path.join(tmpRoot, 'src-ext');
    await extractZip(srcZip, srcExt);
    const srcDir = findDirContaining(srcExt, ['Makefile', 'layeredfs', 'hen', 'libkaihen']);
    if (!srcDir) throw new Error('kaiHEN source archive missing Makefile / layeredfs / hen / libkaihen');

    const workDir = path.join(tmpRoot, 'work');
    const workSrc = path.join(workDir, 'src');
    const workPatches = path.join(workDir, 'patches');
    const workBuilt = path.join(workDir, 'built');
    fs.mkdirSync(workPatches, {recursive: true});
    fs.mkdirSync(workBuilt, {recursive: true});
    fs.cpSync(srcDir, workSrc, {recursive: true});

    for (const pf of PATCH_FILES) {
      const srcPatch = path.join(BUNDLED_PATCH_DIR, pf);
      if (!fs.existsSync(srcPatch)) throw new Error(`Missing bundled patch file: ${srcPatch}`);
      const dst = path.join(workPatches, pf);
      // Normalize CRLF -> LF so Linux patch/git apply always applies cleanly
      const text = fs.readFileSync(srcPatch, 'utf8').replace(/\r\n/g, '\n');
      fs.writeFileSync(dst, text, 'utf8');
      log(`  Bundled patch staged: ${pf} (${Buffer.byteLength(text)} B)`);
    }

    log('[5/6] Applying patch and compiling kaiHEN v14 (libkaihen + ro + hen + bootstrap + attach) inside Docker...');
    const buildScript = [
      'set -eu',
      'cd /work/src',
      'for p in /work/patches/*.patch; do',
      '  echo "  -> Applying $(basename "$p")"',
      '  if command -v git >/dev/null 2>&1; then',
      '    git apply --whitespace=nowarn "$p"',
      '  else',
      '    patch -p1 --batch --forward < "$p"',
      '  fi',
      'done',
      'echo "  -> Compiling libkaihen + ro + hen (LayeredFS resident) + bootstrap + attach..."',
      'make -C libkaihen -j"$(nproc)"',
      'make -C ro -j"$(nproc)"',
      'make -C hen -j"$(nproc)"',
      'make -C bootstrap -j"$(nproc)"',
      'make -C attach -j"$(nproc)"',
      'cp bootstrap/build/bootstrap.bin /work/built/bootstrap.bin',
      'cp ro/build/main /work/built/ro_main',
      'cp hen/build/main /work/built/hen_main',
      'cp attach/build/subsdk /work/built/attach_subsdk',
      'cp layeredfs/build/builtin-resident.bin /work/built/builtin-resident.bin',
      'chmod 644 /work/built/bootstrap.bin /work/built/ro_main /work/built/hen_main /work/built/attach_subsdk /work/built/builtin-resident.bin',
      'RES_SZ=$(stat -c%s layeredfs/build/builtin-resident.bin)',
      'HEADROOM=$((32768 - RES_SZ))',
      'echo "  -> Compilation succeeded! Resident size: ${RES_SZ} / 32768 B (headroom: ${HEADROOM} B)"',
      'if [ "$HEADROOM" -lt 512 ]; then echo "  -> [WARN] LayeredFS resident headroom is below 512 B (${HEADROOM} B)!"; fi',
    ].join('\n');
    fs.writeFileSync(path.join(workDir, 'build.sh'), buildScript + '\n', 'utf8');

    const hostWork = toDockerHostPath(workDir, docker);
    const runCmd = dockerCmd(docker, [
      'run', '--rm',
      '-v', `${hostWork}:/work`,
      '-w', '/work/src',
      dockerImage,
      'sh', '/work/build.sh'
    ]);
    await runStreaming(runCmd.bin, runCmd.args);

    const builtBoot = path.join(workBuilt, 'bootstrap.bin');
    const builtRo = path.join(workBuilt, 'ro_main');
    const builtHen = path.join(workBuilt, 'hen_main');
    const builtAttach = path.join(workBuilt, 'attach_subsdk');
    const builtResident = path.join(workBuilt, 'builtin-resident.bin');
    for (const f of [builtBoot, builtRo, builtHen, builtAttach]) {
      if (!fs.existsSync(f) || fs.statSync(f).size < 256) {
        throw new Error(`Expected built binary missing or empty: ${f}`);
      }
    }
    let residentSize = null;
    let residentHeadroom = null;
    if (fs.existsSync(builtResident)) {
      residentSize = fs.statSync(builtResident).size;
      residentHeadroom = 32768 - residentSize;
      if (residentHeadroom < 512) {
        log(`  [WARN] LayeredFS resident headroom is tight: ${residentSize} / 32768 B (${residentHeadroom} B remaining < 512 B threshold).`);
      }
    }

    log(`[6/6] Assembling patched kaiHEN ${KAIHEN_TAG} release folder & checking ns2jb...`);
    if (path.resolve(outDir) !== path.resolve(stockRoot)) {
      safePrepareCleanOutDir(outDir);
      fs.cpSync(stockRoot, outDir, {recursive: true, force: true});
    }

    const henTargetRel = 'sdcard/kaihen/bin/hen/main';
    const roTargetRel = 'sdcard/kaihen/bin/ro/main';
    const attachTargetRel = 'sdcard/kaihen/bin/attach/subsdk';
    const sdHen = path.join(outDir, 'sdcard', 'kaihen', 'bin', 'hen', 'main');
    const sdRo = path.join(outDir, 'sdcard', 'kaihen', 'bin', 'ro', 'main');
    const sdAttach = path.join(outDir, 'sdcard', 'kaihen', 'bin', 'attach', 'subsdk');
    for (const [src, dst] of [[builtHen, sdHen], [builtRo, sdRo], [builtAttach, sdAttach]]) {
      fs.mkdirSync(path.dirname(dst), {recursive: true});
      fs.copyFileSync(src, dst);
    }

    // Install freshly compiled v14 bootstrap.bin at root AND BOTH Civ VII SD paths:
    //  - bootstrap.bin                   (SmileBASIC / ns2jb)
    //  - sdcard/kaihen/bootstrap.bin     (SeanHeuc/Civ-Autoloader)
    //  - sdcard/kaihen/bin/bootstrap.bin (s8n/CivSwitchFS-kaiHEN v1.1/v4/v5/v6)
    const rootBoot = path.join(outDir, 'bootstrap.bin');
    const sdBoot = path.join(outDir, 'sdcard', 'kaihen', 'bootstrap.bin');
    const sdBinBoot = path.join(outDir, 'sdcard', 'kaihen', 'bin', 'bootstrap.bin');
    for (const dst of [rootBoot, sdBoot, sdBinBoot]) {
      fs.mkdirSync(path.dirname(dst), {recursive: true});
      fs.copyFileSync(builtBoot, dst);
    }

    // Update sdcard/kaihen/system.json with "hen_reload": 1 (PR #65 HEN hot-reload manifest)
    const sysJsonPath = path.join(outDir, 'sdcard', 'kaihen', 'system.json');
    if (fs.existsSync(sysJsonPath)) {
      try {
        const sysJson = JSON.parse(fs.readFileSync(sysJsonPath, 'utf8'));
        sysJson.version = KAIHEN_TAG;
        sysJson.hen_reload = 1;
        fs.writeFileSync(sysJsonPath, JSON.stringify(sysJson, null, 2) + '\n', 'utf8');
      } catch {}
    }

    const meta = {
      tool: 'KaiVesper Prep',
      kaihenVersion: KAIHEN_TAG,
      kaihenCommit: KAIHEN_SRC_COMMIT,
      protocolVersion: 14,
      pluginReload: true,
      henHotReload: true,
      nativeLfs: true,
      metaMerge: true,
      looseIps: true,
      civAutoloaderReady: fs.existsSync(sdBoot),
      residentSize,
      residentHeadroom,
      patchedAt: new Date().toISOString(),
      patches: PATCH_FILES,
      sha256: {
        [henTargetRel]: sha256File(sdHen),
        [roTargetRel]: sha256File(sdRo),
        'bootstrap.bin': sha256File(rootBoot),
        [attachTargetRel]: sha256File(sdAttach),
      }
    };
    fs.writeFileSync(path.join(outDir, '.kaivesper-patched.json'), JSON.stringify(meta, null, 2) + '\n', 'utf8');

    await ensureNs2jb(null, log, {requireNewLayout: true});

    log('');
    log(`Patched kaiHEN ${KAIHEN_TAG} (protocol v14, commit ${KAIHEN_SRC_COMMIT.slice(0, 8)}) compiled cleanly:`);
    log(`  ${henTargetRel} : ${fs.statSync(sdHen).size} B (sha256 ${meta.sha256[henTargetRel].slice(0, 12)}...)`);
    log(`  ${roTargetRel}  : ${fs.statSync(sdRo).size} B (sha256 ${meta.sha256[roTargetRel].slice(0, 12)}...)`);
    log(`  bootstrap.bin               : ${fs.statSync(rootBoot).size} B (Civ VII + SmileBASIC ready!)`);
    log(`  ${attachTargetRel} : ${fs.statSync(sdAttach).size} B`);
    log('  Features: PR #63 plugin-reload (v14) + PR #65 HEN hot-reload + PR #70 R-launch + Built-in LFS + meta.bin merge + loose IPS');
    log('');
    log('DONE! Patched kaiHEN ready for Launch kaiHEN (SmileBASIC) or Install to SD / MTP (Civ VII):');
    log(`  ${outDir}`);
    log('Reminder: Reboot your Switch 2 once if an older kaiHEN ran since last boot!');
    return outDir;
  } finally {
    try { fs.rmSync(tmpRoot, {recursive: true, force: true}); } catch {}
  }
}

async function downloadLatestStockKaihen(opts = {}) {
  const log = msg => console.log(msg);
  log('========================================================');
  log('  KaiVesper Prep — Download Latest Stock kaiHEN (Native LFS)');
  log('========================================================');

  let tag = KAIHEN_LATEST_FALLBACK_TAG;
  let zipUrl = `https://github.com/ouncebrew/kaihen/releases/download/${tag}/kaiHEN-${tag}.zip`;

  log('[1/3] Checking latest ouncebrew/kaihen release on GitHub...');
  try {
    const res = await fetch('https://api.github.com/repos/ouncebrew/kaihen/releases/latest', {
      headers: {'User-Agent': 'KaiVesper-Prep', Accept: 'application/vnd.github+json'}
    });
    if (res.ok) {
      const rel = await res.json();
      const asset = (rel.assets || []).find(a => a.name && /^kaiHEN-.+\.zip$/i.test(a.name));
      if (rel.tag_name && asset && asset.browser_download_url) {
        tag = rel.tag_name;
        zipUrl = asset.browser_download_url;
      }
    }
  } catch {}
  log(`  Latest release: kaiHEN ${tag}`);

  const outDir = (opts.outDir && String(opts.outDir).trim())
    ? path.resolve(String(opts.outDir).trim())
    : path.join(BASE_DATA_DIR, `kaiHEN-${tag}-stock`);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kv-kaihen-stock-'));
  try {
    log(`[2/3] Downloading kaiHEN-${tag}.zip...`);
    const zipPath = path.join(tmpRoot, `kaiHEN-${tag}.zip`);
    const sz = await downloadFile(zipUrl, zipPath);
    log(`  Downloaded ${(sz / 1024 / 1024).toFixed(2)} MB. Extracting...`);
    const extDir = path.join(tmpRoot, 'ext');
    await extractZip(zipPath, extDir);

    let root = findDirContaining(extDir, ['bootstrap.bin', 'sdcard/kaihen/bin/ro/main']);
    if (!root) root = findDirContaining(extDir, ['bootstrap.bin', 'ro/main']);
    if (!root) throw new Error(`kaiHEN-${tag}.zip archive layout not recognized (missing bootstrap.bin / ro/main)`);

    safePrepareCleanOutDir(outDir);
    fs.cpSync(root, outDir, {recursive: true, force: true});

    // Include bootstrap.bin at BOTH Civ VII paths (/kaihen/bootstrap.bin & /kaihen/bin/bootstrap.bin)
    const rootBoot = path.join(outDir, 'bootstrap.bin');
    const sdBoot = path.join(outDir, 'sdcard', 'kaihen', 'bootstrap.bin');
    const sdBinBoot = path.join(outDir, 'sdcard', 'kaihen', 'bin', 'bootstrap.bin');
    if (fs.existsSync(rootBoot) && fs.existsSync(path.join(outDir, 'sdcard'))) {
      for (const dst of [sdBoot, sdBinBoot]) {
        fs.mkdirSync(path.dirname(dst), {recursive: true});
        fs.copyFileSync(rootBoot, dst);
      }
    }

    const hasSystemJson = fs.existsSync(path.join(outDir, 'sdcard', 'kaihen', 'system.json'));
    fs.writeFileSync(path.join(outDir, '.kaivesper-stock.json'), JSON.stringify({
      tool: 'KaiVesper Prep',
      tag,
      nativeLfs: hasSystemJson || tag >= '20261128',
      civAutoloaderReady: fs.existsSync(sdBoot),
      downloadedAt: new Date().toISOString()
    }, null, 2) + '\n', 'utf8');

    log('[3/3] Ensuring ns2jb is up to date for sdcard/ layout...');
    await ensureNs2jb(null, log, {requireNewLayout: true});

    log('');
    log(`DONE! Stock kaiHEN ${tag} (with Built-in LayeredFS — ZERO Docker!) is ready:`);
    log(`  ${outDir}`);
    log('Reminder: Reboot your Switch 2 once if an older kaiHEN ran since last boot, then click "Launch kaiHEN" below!');
    return outDir;
  } finally {
    try { fs.rmSync(tmpRoot, {recursive: true, force: true}); } catch {}
  }
}

async function installKaihenToSd({kaihenDir, sdDrive = null, mtpPath = null, createCivSkipCheck = true}) {
  const log = msg => console.log(msg);
  const srcRoot = path.resolve(String(kaihenDir || DEFAULT_PATCHED_DIR).trim());
  const info = inspectKaihenDir(srcRoot);
  if (!info.valid || info.layout !== 'sdcard') {
    throw new Error(`Selected kaiHEN folder is not a valid 20261128.1+ sdcard/ layout:\n  ${srcRoot}`);
  }
  const sdSrc = path.join(srcRoot, 'sdcard');
  if (!fs.existsSync(sdSrc)) throw new Error(`Missing sdcard/ subfolder inside: ${srcRoot}`);

  const mtpStorage = String(mtpPath || '').trim();
  const isMtp = Boolean(mtpStorage);
  const letter = String(sdDrive || '').replace(/[^A-Za-z]/g, '').toUpperCase();
  if (!isMtp && !letter) throw new Error('Select a MicroSD drive letter or Switch 2 (MTP) first.');
  if (!isMtp && letter === 'C') throw new Error('Refusing to install kaiHEN onto system drive C:. Select your MicroSD drive letter.');

  // Ensure bootstrap.bin exists at BOTH Civ VII paths before copying:
  //  - sdcard/kaihen/bootstrap.bin     (Civ-Autoloader)
  //  - sdcard/kaihen/bin/bootstrap.bin (CivSwitchFS-kaiHEN v1.1/v4/v5/v6)
  const rootBoot = path.join(srcRoot, 'bootstrap.bin');
  const sdBoot = path.join(sdSrc, 'kaihen', 'bootstrap.bin');
  const sdBinBoot = path.join(sdSrc, 'kaihen', 'bin', 'bootstrap.bin');
  if (fs.existsSync(rootBoot)) {
    for (const dst of [sdBoot, sdBinBoot]) {
      if (!fs.existsSync(dst)) {
        fs.mkdirSync(path.dirname(dst), {recursive: true});
        fs.copyFileSync(rootBoot, dst);
      }
    }
  }

  const defaultIniText = '[layeredfs]\nenabled = 1\n\n[hbloader]\noverride_key = R\n\n[modules]\nattach = 0\n';

  if (isMtp) {
    log('========================================================');
    log('  KaiVesper Prep — Install kaiHEN to Switch 2 via MTP');
    log('  Compatible with Civ VII Semi-Untethered (Civ-Autoloader) & SmileBASIC');
    log('========================================================');
    const tmpMtpWork = fs.mkdtempSync(path.join(os.tmpdir(), 'kv-kh-mtp-'));
    try {
      let hasExistingIni = false;
      try {
        const cfgCheckDir = path.join(tmpMtpWork, 'cfg-check');
        fs.mkdirSync(cfgCheckDir, {recursive: true});
        const pullRes = pullMtpTree(mtpStorage, 'kaihen/config', cfgCheckDir);
        if (pullRes !== 'MISSING' && fs.existsSync(path.join(cfgCheckDir, 'kaihen.ini'))) {
          hasExistingIni = true;
        }
      } catch {}

      let uploadSrc = sdSrc;
      const bundledIni = path.join(sdSrc, 'kaihen', 'config', 'kaihen.ini');
      if (hasExistingIni && fs.existsSync(bundledIni)) {
        uploadSrc = path.join(tmpMtpWork, 'sdcard-stage');
        fs.cpSync(sdSrc, uploadSrc, {recursive: true});
        try { fs.rmSync(path.join(uploadSrc, 'kaihen', 'config', 'kaihen.ini'), {force: true}); } catch {}
      }

      log(`Uploading sdcard/ from ${srcRoot} -> Switch 2 (MTP)...`);
      await pushMtpTreeStream(mtpStorage, '', uploadSrc, 'MTP install kaiHEN');

      if (hasExistingIni) {
        log('  Preserved existing kaihen/config/kaihen.ini on Switch 2');
      } else if (!fs.existsSync(bundledIni)) {
        const tmpIni = path.join(tmpMtpWork, 'kaihen.ini');
        fs.writeFileSync(tmpIni, defaultIniText, 'utf8');
        pushMtpFile(mtpStorage, 'kaihen/config', tmpIni);
        log('  Created kaihen/config/kaihen.ini ([layeredfs] enabled=1)');
      }

      if (createCivSkipCheck) {
        const tmpSkip = path.join(tmpMtpWork, 'civswitchfs-skipcheck');
        fs.writeFileSync(tmpSkip, '');
        pushMtpFile(mtpStorage, 'kaihen', tmpSkip);
        log('  Uploaded kaihen/civswitchfs-skipcheck (allows patched/custom kaiHEN with CivSwitchFS)');
      }
    } finally {
      try { fs.rmSync(tmpMtpWork, {recursive: true, force: true}); } catch {}
    }
    log('');
    log('DONE! Patched kaiHEN installed to Switch 2 via MTP (existing kaihen.ini, plugins, contents preserved).');
    log('Reboot your Switch 2 once and boot kaiHEN (Civ VII Load Game or SmileBASIC)!');
    return 'SD:/kaihen';
  }

  const sdDest = `${letter}:\\`;
  if (!fs.existsSync(sdDest)) throw new Error(`MicroSD drive not found: ${sdDest}`);

  log('========================================================');
  log(`  KaiVesper Prep — Install kaiHEN to MicroSD (${sdDest})`);
  log('  Compatible with Civ VII Semi-Untethered (Civ-Autoloader) & SmileBASIC');
  log('========================================================');

  const iniPath = path.join(sdDest, 'kaihen', 'config', 'kaihen.ini');
  const iniPathNorm = path.resolve(iniPath).toLowerCase();
  let copiedFiles = 0;
  let copiedBytes = 0;
  function copyTree(src, dst) {
    if (!fs.existsSync(dst)) fs.mkdirSync(dst, {recursive: true});
    for (const ent of fs.readdirSync(src, {withFileTypes: true})) {
      const s = path.join(src, ent.name);
      const d = path.join(dst, ent.name);
      if (ent.isDirectory()) {
        copyTree(s, d);
      } else if (ent.isFile()) {
        if (path.resolve(d).toLowerCase() === iniPathNorm && fs.existsSync(d)) {
          continue;
        }
        fs.copyFileSync(s, d);
        copiedFiles++;
        copiedBytes += fs.statSync(s).size;
      }
    }
  }
  log(`Copying sdcard/ from ${srcRoot} -> ${sdDest}...`);
  copyTree(sdSrc, sdDest);

  // Ensure standard folders exist for first-time users on a blank MicroSD
  for (const rel of ['kaihen\\config', 'ns2jb-modloader\\sw2', 'ns2jb-modloader\\sw1', 'switch']) {
    const dir = path.join(sdDest, rel);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, {recursive: true});
  }

  if (!fs.existsSync(iniPath)) {
    fs.writeFileSync(iniPath, defaultIniText, 'utf8');
    log('  Created kaihen/config/kaihen.ini ([layeredfs] enabled=1)');
  } else {
    log('  Preserved existing kaihen/config/kaihen.ini');
  }

  const skipCheckPath = path.join(sdDest, 'kaihen', 'civswitchfs-skipcheck');
  if (createCivSkipCheck) {
    if (!fs.existsSync(skipCheckPath)) {
      fs.writeFileSync(skipCheckPath, '');
      log('  Created kaihen/civswitchfs-skipcheck (allows patched/custom kaiHEN with CivSwitchFS)');
    } else {
      log('  Preserved existing kaihen/civswitchfs-skipcheck');
    }
  }

  const installedHen = path.join(sdDest, 'kaihen', 'bin', 'hen', 'main');
  const installedBoot = path.join(sdDest, 'kaihen', 'bootstrap.bin');
  const installedBinBoot = path.join(sdDest, 'kaihen', 'bin', 'bootstrap.bin');
  log('');
  log(`Installed ${copiedFiles} file(s) (${(copiedBytes / 1024 / 1024).toFixed(2)} MB) to ${sdDest}`);
  log(`  kaihen/bin/hen/main         : ${fs.existsSync(installedHen) ? 'OK' : 'MISSING'}`);
  log(`  kaihen/bootstrap.bin        : ${fs.existsSync(installedBoot) ? 'OK (Civ-Autoloader ready!)' : 'MISSING'}`);
  log(`  kaihen/bin/bootstrap.bin    : ${fs.existsSync(installedBinBoot) ? 'OK (CivSwitchFS-kaiHEN ready!)' : 'MISSING'}`);
  log(`  kaihen/civswitchfs-skipcheck: ${fs.existsSync(skipCheckPath) ? 'OK' : 'not created'}`);
  log('');
  log('DONE! Safely eject your MicroSD, reboot Switch 2, and boot kaiHEN (Civ VII Load Game or SmileBASIC):');
  log(`  ${sdDest}`);
  return sdDest;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  if (args[0] === '--patch-json' && args[1]) {
    patchAndBuildKaihen(JSON.parse(args[1])).catch(err => {
      console.error('ERROR:', err.message || err);
      process.exit(1);
    });
  } else if (args[0] === '--download-stock-json' && args[1]) {
    downloadLatestStockKaihen(JSON.parse(args[1])).catch(err => {
      console.error('ERROR:', err.message || err);
      process.exit(1);
    });
  } else if (args[0] === '--install-sd-json' && args[1]) {
    installKaihenToSd(JSON.parse(args[1])).catch(err => {
      console.error('ERROR:', err.message || err);
      process.exit(1);
    });
  } else {
    console.log('Usage: node kaihen-win.cjs --patch-json <json> | --download-stock-json <json> | --install-sd-json <json>');
  }
}

module.exports = {
  KAIHEN_TAG,
  KAIHEN_LATEST_FALLBACK_TAG,
  DEFAULT_PATCHED_DIR,
  DEFAULT_NS2JB_DIR,
  DEFAULT_DOCKER_IMAGE,
  detectDocker,
  detectWslNode,
  toWslPath,
  inspectKaihenDir,
  findLatestStockKaihenDir,
  listLanIps,
  findNs2jbDir,
  ensureNs2jb,
  patchAndBuildKaihen,
  downloadLatestStockKaihen,
  installKaihenToSd,
};
