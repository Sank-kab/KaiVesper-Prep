# SPDX-License-Identifier: GPL-2.0-only
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('list', 'scan', 'pull', 'pulltree', 'push')]
  [string]$Action,
  [string]$StoragePath = '',
  [string]$RelPath = '',
  [string]$ExefsRelPath = '',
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

  # Also detect currently ACTIVE games staged in kaihen/contents/<TID>/ by KaiVesper v0.4.0+
  $vesperFolder = Navigate-RelFolder $storageFolder 'vesper' $false
  $khContentsFolder = Navigate-RelFolder $storageFolder 'kaihen/contents' $false
  if ($vesperFolder -and $khContentsFolder) {
    $cfgTmp = Join-Path ([System.IO.Path]::GetTempPath()) ("kvp-mtp-cfg-" + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Force -Path $cfgTmp | Out-Null
    try {
      $cfgDestSh = $sh.NameSpace($cfgTmp)
      foreach ($cf in $vesperFolder.Items()) {
        if ($cf.IsFolder -or $cf.Name -notmatch '^kaihen_lfs_([0-9a-fA-F]{16})\.cfg$') { continue }
        $tid = $Matches[1].ToLowerInvariant()
        $tidItem = Find-ChildItem $khContentsFolder $tid
        if (-not $tidItem -or -not $tidItem.IsFolder) { continue }
        $stagedExefs = Find-ChildItem $tidItem.GetFolder 'exefs'
        if (-not $stagedExefs -or -not $stagedExefs.IsFolder) { continue }
        $stagedMeta = $null -ne (Find-ChildItem $stagedExefs.GetFolder 'meta.bin')

        $localCfg = Join-Path $cfgTmp $cf.Name
        if (Test-Path -LiteralPath $localCfg) { Remove-Item -LiteralPath $localCfg -Force -ErrorAction SilentlyContinue }
        $cfgDestSh.CopyHere($cf, 20)
        Wait-LocalFileReady $localCfg 15000 | Out-Null
        if (-not (Test-Path -LiteralPath $localCfg)) { continue }
        $cfgText = Get-Content -LiteralPath $localCfg -Raw -ErrorAction SilentlyContinue
        if ($cfgText -notmatch '(?m)^src_dir=(.+)$') { continue }
        $srcRel = ($Matches[1].Trim() -replace '^sdmc:/', '' -replace '\\', '/').Trim('/')
        $profName = if ($cfgText -match '(?m)^name=(.+)$') { $Matches[1].Trim() } else { $tid }
        $gen = if ($tid.StartsWith('01')) { 'sw1' } else { 'sw2' }
        $stagedRel = "kaihen/contents/$tid"

        $matched = $null
        foreach ($g in $games) {
          if ($g.relPath -ieq $srcRel) { $matched = $g; break }
        }
        if ($matched) {
          $matched.hasExefs = $true
          $matched.hasMeta = $stagedMeta
          $matched.label = "$($matched.label) [ACTIVE in kaihen/contents]"
          $matched | Add-Member -NotePropertyName exefsRelPath -NotePropertyValue $stagedRel -Force
        } else {
          $games += [PSCustomObject]@{
            label        = "$profName [ACTIVE in kaihen/contents]"
            gen          = $gen
            relPath      = $srcRel
            exefsRelPath = $stagedRel
            hasExefs     = $true
            hasExefsNsp  = $false
            hasMeta      = $stagedMeta
          }
        }
      }
    } finally {
      Remove-Item -LiteralPath $cfgTmp -Recurse -Force -ErrorAction SilentlyContinue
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
  $exefsParent = if ($ExefsRelPath -and $ExefsRelPath.Trim() -ne '') {
    Navigate-RelFolder $storageFolder $ExefsRelPath $false
  } else {
    $gameFolder
  }
  if (-not $gameFolder -and -not $exefsParent) { throw "Game folder not found on MTP: $RelPath" }

  $exefsDest = Join-Path $DestDir 'exefs'
  $patchDest = Join-Path $DestDir 'exefs_patches'
  New-Item -ItemType Directory -Force -Path $exefsDest | Out-Null
  New-Item -ItemType Directory -Force -Path $patchDest | Out-Null

  $exefsItem = if ($exefsParent) { Find-ChildItem $exefsParent 'exefs' } else { $null }
  if ($exefsItem -and $exefsItem.IsFolder) {
    $destSh = $sh.NameSpace($exefsDest)
    foreach ($f in $exefsItem.GetFolder.Items()) {
      if ($f.IsFolder) { continue }
      $n = $f.Name.ToLowerInvariant()
      # KaiVesper creates empty subsdk*.stub markers for unused Host modules.
      # Only real subsdk executables are needed for SDK patch detection.
      if ($n -eq 'main' -or $n -eq 'sdk' -or $n -eq 'main.npdm' -or $n -eq 'meta.bin' -or $n -match '^subsdk[0-9]+$') {
        $destSh.CopyHere($f, 20) # FOF_SILENT | FOF_NOCONFIRMATION
        Wait-LocalFileReady (Join-Path $exefsDest $f.Name) | Out-Null
      }
    }
  }

  $patchesItem = if ($gameFolder) { Find-ChildItem $gameFolder 'exefs_patches' } else { $null }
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

  $vinfoItem = if ($gameFolder) { Find-ChildItem $gameFolder 'vesper.info' } else { $null }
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
