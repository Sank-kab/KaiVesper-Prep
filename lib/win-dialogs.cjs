/* SPDX-License-Identifier: GPL-2.0-only */
'use strict';
const {execFile, spawn} = require('node:child_process');
const path = require('node:path');

function runPowerShell(script) {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-Command', '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; ' + script],
      {windowsHide: true, timeout: 120000, maxBuffer: 1024 * 1024, encoding: 'utf8'},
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
  const safeTitle = title.replace(/'/g, "''");
  const safeFilter = filter.replace(/'/g, "''");
  const ps = `
Add-Type -AssemblyName System.Windows.Forms
$dlg = New-Object System.Windows.Forms.OpenFileDialog
$dlg.Title = '${safeTitle}'
$dlg.Filter = '${safeFilter}'
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.StartPosition = 'CenterScreen'
$res = $dlg.ShowDialog($owner)
$owner.Dispose()
if ($res -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output ([Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($dlg.FileName))) }
`;
  const chosen = decodePsUtf8(await runPowerShell(ps));
  return chosen || null;
}

async function pickFolder({description = 'Select output folder'} = {}) {
  const safeDesc = description.replace(/'/g, "''");
  const ps = `
Add-Type -AssemblyName System.Windows.Forms
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = '${safeDesc}'
$dlg.ShowNewFolderButton = $true
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.StartPosition = 'CenterScreen'
$res = $dlg.ShowDialog($owner)
$owner.Dispose()
if ($res -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output ([Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($dlg.SelectedPath))) }
`;
  const chosen = decodePsUtf8(await runPowerShell(ps));
  return chosen || null;
}

function openInExplorer(targetPath) {
  const resolved = path.resolve(String(targetPath || ''));
  const child = spawn('explorer.exe', [resolved], {detached: true, stdio: 'ignore'});
  child.unref();
}

module.exports = {pickFile, pickFolder, openInExplorer};
