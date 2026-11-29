/* SPDX-License-Identifier: GPL-2.0-only */
'use strict';
const path = require('node:path');
const {execFile, execFileSync} = require('node:child_process');

const HELPER_PS1 = path.join(__dirname, 'mtp-helper.ps1');

function runMtpPsAsync(args, timeout = 15000) {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') return resolve('');
    execFile(
      'powershell.exe',
      ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', HELPER_PS1, ...args],
      {windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024},
      (err, stdout, stderr) => {
        if (err) return reject(new Error((stderr || stdout || err.message).trim()));
        resolve(String(stdout || '').trim());
      }
    );
  });
}

function runMtpPsSync(args, timeout = 180000) {
  if (process.platform !== 'win32') throw new Error('MTP is only supported on Windows.');
  const out = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-File', HELPER_PS1, ...args],
    {windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8'}
  );
  return String(out || '').trim();
}

function parseJsonArray(raw) {
  if (!raw) return [];
  const parsed = JSON.parse(raw);
  return Array.isArray(parsed) ? parsed : [parsed];
}

async function listMtpDevices() {
  try {
    const raw = await runMtpPsAsync(['-Action', 'list'], 10000);
    return parseJsonArray(raw);
  } catch {
    return [];
  }
}

function scanMtpGames(storagePath) {
  const raw = runMtpPsSync(['-Action', 'scan', '-StoragePath', storagePath], 60000);
  return parseJsonArray(raw);
}

function pullMtpGameExefs(storagePath, relPath, destDir, exefsRelPath = '') {
  const args = ['-Action', 'pull', '-StoragePath', storagePath, '-RelPath', relPath, '-DestDir', destDir];
  if (exefsRelPath && exefsRelPath !== relPath) args.push('-ExefsRelPath', exefsRelPath);
  runMtpPsSync(args, 240000);
}

function pullMtpTree(storagePath, relPath, destDir) {
  return runMtpPsSync(['-Action', 'pulltree', '-StoragePath', storagePath, '-RelPath', relPath, '-DestDir', destDir], 300000);
}

function pushMtpFile(storagePath, relPath, srcFile) {
  runMtpPsSync(['-Action', 'push', '-StoragePath', storagePath, '-RelPath', relPath, '-SrcFile', srcFile], 60000);
}

module.exports = {listMtpDevices, scanMtpGames, pullMtpGameExefs, pullMtpTree, pushMtpFile};
