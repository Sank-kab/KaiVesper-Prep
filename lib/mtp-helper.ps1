# SPDX-License-Identifier: GPL-2.0-only
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('list', 'scan', 'pull', 'pulltree', 'push')]
  [string]$Action,
  [string]$StoragePath = '',
  [string]$RelPath = '',
  [string]$DestDir = '',
  [string]$SrcFile = ''
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$sh = New-Object -ComObject Shell.Application

function Find-ChildItem($folder, [string]$name) {
  if (-not $folder) { return $null }
  foreach ($it in $folder.Items()) {
    if ($it.Name -ieq $name) { return $it }
  }
  return $null
}

function Get-MtpStorageFolder([string]$storagePath) {
  $pc = $sh.NameSpace(17)
  foreach ($dev in $pc.Items()) {
    if ($dev.Path -notlike '::{20D04FE0-3AEA-1069-A2D8-08002B30309D}\\\?\*') { continue }
    $df = $dev.GetFolder
    if (-not $df) { continue }
    foreach ($st in $df.Items()) {
      if ($st.Path -eq $storagePath) { return $st.GetFolder }
    }
  }
  return $null
}

function Navigate-RelFolder($rootFolder, [string]$relPath, [bool]$createMissing = $false) {
  $cur = $rootFolder
  $parts = $relPath -split '[\\/]' | Where-Object { $_ -ne '' }
  foreach ($p in $parts) {
    $child = Find-ChildItem $cur $p
    if (-not $child) {
      if (-not $createMissing) { return $null }
      $cur.NewFolder($p)
      for ($i = 0; $i -lt 40; $i++) {
        Start-Sleep -Milliseconds 150
        $child = Find-ChildItem $cur $p
        if ($child) { break }
      }
      if (-not $child) { throw "Failed to create MTP folder: $p" }
    }
    $cur = $child.GetFolder
    if (-not $cur) { throw "Not a folder on MTP: $p" }
  }
  return $cur
}

function Wait-LocalFileReady([string]$filePath, [int]$timeoutMs = 120000) {
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $lastSize = -1
  $stableCount = 0
  while ($sw.ElapsedMilliseconds -lt $timeoutMs) {
    if (Test-Path -LiteralPath $filePath) {
      try {
        $fi = Get-Item -LiteralPath $filePath
        $fs = [System.IO.File]::Open($filePath, 'Open', 'Read', 'None')
        $fs.Close()
        if ($fi.Length -eq $lastSize -and $fi.Length -gt 0) {
          $stableCount++
          if ($stableCount -ge 2) { return $true }
        } else {
          $lastSize = $fi.Length
          $stableCount = 0
        }
      } catch {
        $stableCount = 0
      }
    }
    Start-Sleep -Milliseconds 150
  }
  return (Test-Path -LiteralPath $filePath)
}

if ($Action -eq 'list') {
  $result = @()
  $pc = $sh.NameSpace(17)
  foreach ($dev in $pc.Items()) {
    if ($dev.Path -notlike '::{20D04FE0-3AEA-1069-A2D8-08002B30309D}\\\?\*') { continue }
    $df = $dev.GetFolder
    if (-not $df) { continue }
    foreach ($st in $df.Items()) {
      $sf = $st.GetFolder
      if (-not $sf) { continue }
      $hasMl = $null -ne (Find-ChildItem $sf 'ns2jb-modloader')
      $result += [PSCustomObject]@{
        id           = $st.Path
        deviceName   = $dev.Name
        storageName  = $st.Name
        hasModloader = $hasMl
      }
    }
  }
  if ($result.Count -eq 0) {
    Write-Output '[]'
  } else {
    Write-Output ($result | ConvertTo-Json -Depth 4 -Compress)
  }
  exit 0
}

$storageFolder = Get-MtpStorageFolder $StoragePath
if (-not $storageFolder) {
  throw "MTP device/storage not found (is Switch 2 still connected via OunceMTP?)."
}

if ($Action -eq 'scan') {
  $ml = Navigate-RelFolder $storageFolder 'ns2jb-modloader' $false
  if (-not $ml) {
    Write-Output '[]'
    exit 0
  }

  $games = @()
  foreach ($gen in @('sw2', 'sw1')) {
    $genItem = Find-ChildItem $ml $gen
    if (-not $genItem -or -not $genItem.IsFolder) { continue }
    foreach ($gItem in $genItem.GetFolder.Items()) {
      if (-not $gItem.IsFolder -or $gItem.Name.StartsWith('.')) { continue }
      $gf = $gItem.GetFolder
      $exefsItem = Find-ChildItem $gf 'exefs'
      $exefsNspItem = Find-ChildItem $gf 'exefs.nsp'
      $hasMeta = $false
      if ($exefsItem -and $exefsItem.IsFolder) {
        $hasMeta = $null -ne (Find-ChildItem $exefsItem.GetFolder 'meta.bin')
      }
      $games += [PSCustomObject]@{
        label       = "$gen/$($gItem.Name)"
        gen         = $gen
        relPath     = "ns2jb-modloader/$gen/$($gItem.Name)"
        hasExefs    = ($null -ne $exefsItem -and $exefsItem.IsFolder)
        hasExefsNsp = ($null -ne $exefsNspItem)
        hasMeta     = $hasMeta
      }
    }
  }

  $contentsItem = Find-ChildItem $ml 'contents'
  if ($contentsItem -and $contentsItem.IsFolder) {
    foreach ($tidItem in $contentsItem.GetFolder.Items()) {
      if (-not $tidItem.IsFolder -or $tidItem.Name -notmatch '^0[14][0-9a-fA-F]{14}$') { continue }
      $gen = if ($tidItem.Name.StartsWith('01')) { 'sw1' } else { 'sw2' }
      $gamesDir = Find-ChildItem $tidItem.GetFolder 'games'
      if (-not $gamesDir -or -not $gamesDir.IsFolder) { continue }
      foreach ($gItem in $gamesDir.GetFolder.Items()) {
        if (-not $gItem.IsFolder -or $gItem.Name.StartsWith('.')) { continue }
        $gf = $gItem.GetFolder
        $exefsItem = Find-ChildItem $gf 'exefs'
        $exefsNspItem = Find-ChildItem $gf 'exefs.nsp'
        $hasMeta = $false
        if ($exefsItem -and $exefsItem.IsFolder) {
          $hasMeta = $null -ne (Find-ChildItem $exefsItem.GetFolder 'meta.bin')
        }
        $games += [PSCustomObject]@{
          label       = "contents/$($tidItem.Name)/$($gItem.Name)"
          gen         = $gen
          relPath     = "ns2jb-modloader/contents/$($tidItem.Name)/games/$($gItem.Name)"
          hasExefs    = ($null -ne $exefsItem -and $exefsItem.IsFolder)
          hasExefsNsp = ($null -ne $exefsNspItem)
          hasMeta     = $hasMeta
        }
      }
    }
  }

  if ($games.Count -eq 0) {
    Write-Output '[]'
  } else {
    Write-Output ($games | ConvertTo-Json -Depth 4 -Compress)
  }
  exit 0
}

if ($Action -eq 'pull') {
  $gameFolder = Navigate-RelFolder $storageFolder $RelPath $false
  if (-not $gameFolder) { throw "Game folder not found on MTP: $RelPath" }

  $exefsDest = Join-Path $DestDir 'exefs'
  $patchDest = Join-Path $DestDir 'exefs_patches'
  New-Item -ItemType Directory -Force -Path $exefsDest | Out-Null
  New-Item -ItemType Directory -Force -Path $patchDest | Out-Null

  $exefsItem = Find-ChildItem $gameFolder 'exefs'
  if ($exefsItem -and $exefsItem.IsFolder) {
    $destSh = $sh.NameSpace($exefsDest)
    foreach ($f in $exefsItem.GetFolder.Items()) {
      if ($f.IsFolder) { continue }
      $n = $f.Name.ToLowerInvariant()
      if ($n -eq 'main' -or $n -eq 'sdk' -or $n -eq 'main.npdm' -or $n -eq 'meta.bin' -or $n -like 'subsdk*') {
        $destSh.CopyHere($f, 20) # FOF_SILENT | FOF_NOCONFIRMATION
        Wait-LocalFileReady (Join-Path $exefsDest $f.Name) | Out-Null
      }
    }
  }

  $patchesItem = Find-ChildItem $gameFolder 'exefs_patches'
  if ($patchesItem -and $patchesItem.IsFolder) {
    $destPSh = $sh.NameSpace($patchDest)
    foreach ($f in $patchesItem.GetFolder.Items()) {
      if ($f.IsFolder) { continue }
      if ($f.Name -like '*.ips32') {
        $destPSh.CopyHere($f, 20)
        Wait-LocalFileReady (Join-Path $patchDest $f.Name) | Out-Null
      }
    }
  }

  $vinfoItem = Find-ChildItem $gameFolder 'vesper.info'
  if ($vinfoItem -and -not $vinfoItem.IsFolder) {
    $destRootSh = $sh.NameSpace($DestDir)
    $destRootSh.CopyHere($vinfoItem, 20)
    Wait-LocalFileReady (Join-Path $DestDir 'vesper.info') | Out-Null
  }

  Write-Output 'OK'
  exit 0
}

if ($Action -eq 'pulltree') {
  $srcFolder = Navigate-RelFolder $storageFolder $RelPath $false
  if (-not $srcFolder) {
    Write-Output 'MISSING'
    exit 0
  }
  function Copy-MtpRecursive($mtpFolder, [string]$localDir) {
    New-Item -ItemType Directory -Force -Path $localDir | Out-Null
    $destSh = $sh.NameSpace($localDir)
    foreach ($it in $mtpFolder.Items()) {
      if ($it.IsFolder) {
        Copy-MtpRecursive $it.GetFolder (Join-Path $localDir $it.Name)
      } else {
        $destSh.CopyHere($it, 20)
        Wait-LocalFileReady (Join-Path $localDir $it.Name) | Out-Null
      }
    }
  }
  Copy-MtpRecursive $srcFolder $DestDir
  Write-Output 'OK'
  exit 0
}

if ($Action -eq 'push') {
  if (-not (Test-Path -LiteralPath $SrcFile)) { throw "Source file not found: $SrcFile" }
  $destMtp = Navigate-RelFolder $storageFolder $RelPath $true
  $srcDir = Split-Path -Parent $SrcFile
  $srcName = Split-Path -Leaf $SrcFile
  $srcSh = $sh.NameSpace($srcDir)
  $srcItem = $srcSh.ParseName($srcName)
  if (-not $srcItem) { throw "Failed to resolve source file for Shell copy: $SrcFile" }

  $destMtp.CopyHere($srcItem, 20) # FOF_SILENT | FOF_NOCONFIRMATION
  for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Milliseconds 150
    if (Find-ChildItem $destMtp $srcName) { break }
  }
  if (-not (Find-ChildItem $destMtp $srcName)) {
    throw "Failed to verify uploaded file on MTP: $RelPath/$srcName"
  }
  Write-Output 'OK'
  exit 0
}
