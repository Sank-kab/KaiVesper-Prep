/* SPDX-License-Identifier: GPL-2.0-only */
'use strict';
const fs = require('node:fs');
const {execFile, spawn} = require('node:child_process');
const path = require('node:path');

const PS_PICK_FILE = [
  'Add-Type -AssemblyName System.Windows.Forms',
  '$dlg = New-Object System.Windows.Forms.OpenFileDialog',
  '$owner = New-Object System.Windows.Forms.Form',
  'try {',
  '  $dlg.Title = $env:KV_DLG_TITLE',
  '  $dlg.Filter = $env:KV_DLG_FILTER',
  '  $owner.TopMost = $true',
  "  $owner.StartPosition = 'CenterScreen'",
  '  $res = $dlg.ShowDialog($owner)',
  '  if ($res -eq [System.Windows.Forms.DialogResult]::OK) {',
  '    Write-Output ([Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($dlg.FileName)))',
  '  }',
  '} finally {',
  '  $dlg.Dispose()',
  '  $owner.Dispose()',
  '}'
].join('\n');

const PS_PICK_FOLDER = [
  'Add-Type -AssemblyName System.Windows.Forms',
  '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
  '$owner = New-Object System.Windows.Forms.Form',
  'try {',
  '  $dlg.Description = $env:KV_DLG_DESC',
  '  $dlg.ShowNewFolderButton = $true',
  '  $owner.TopMost = $true',
  "  $owner.StartPosition = 'CenterScreen'",
  '  $res = $dlg.ShowDialog($owner)',
  '  if ($res -eq [System.Windows.Forms.DialogResult]::OK) {',
  '    Write-Output ([Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($dlg.SelectedPath)))',
  '  }',
  '} finally {',
  '  $dlg.Dispose()',
  '  $owner.Dispose()',
  '}'
].join('\n');

function runPowerShell(script, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-Command', '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ' + script],
      {windowsHide: true, timeout: 120000, maxBuffer: 1024 * 1024, encoding: 'utf8', env: {...process.env, ...extraEnv}},
      (err, stdout) => {
        if (err) return reject(err);
        resolve(String(stdout || '').trim());
      }
    );
  });
}

function decodePsUtf8(b64) {
  if (!b64) return null;
  try { return Buffer.from(b64, 'base64').toString('utf8') || null; } catch { return b64; }
}

async function pickFile({title = 'Select file', filter = 'NUP Package (*.nup)|*.nup|All files (*.*)|*.*'} = {}) {
  const chosen = decodePsUtf8(await runPowerShell(PS_PICK_FILE, {
    KV_DLG_TITLE: String(title || 'Select file'),
    KV_DLG_FILTER: String(filter || 'All files (*.*)|*.*')
  }));
  return chosen || null;
}

async function pickFolder({description = 'Select output folder'} = {}) {
  const chosen = decodePsUtf8(await runPowerShell(PS_PICK_FOLDER, {
    KV_DLG_DESC: String(description || 'Select output folder')
  }));
  return chosen || null;
}

function openInExplorer(targetPath) {
  const raw = String(targetPath || '').trim();
  if (!raw || /^(\\\\|\/\/)/.test(raw)) {
    throw new Error('Refusing to open UNC or empty path');
  }
  const resolved = path.resolve(raw);
  if (/^\\\\/.test(resolved) || !fs.lstatSync(resolved).isDirectory()) {
    throw new Error('Target path is not a local directory');
  }
  const child = spawn('explorer.exe', [resolved], {detached: true, stdio: 'ignore'});
  child.unref();
}

module.exports = {pickFile, pickFolder, openInExplorer};
