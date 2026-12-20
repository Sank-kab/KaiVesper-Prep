# SPDX-License-Identifier: GPL-2.0-only
param(
  [Parameter(Mandatory = $true)]
  [ValidateSet('list', 'scan', 'pull', 'pulltree', 'push', 'pushtree')]
  [string]$Action,
  [string]$StoragePath = '',
  [string]$RelPath = '',
  [string]$ExefsRelPath = '',
  [string]$DestDir = '',
  [string]$SrcFile = '',
  [string]$SrcDir = '',
  [string]$DestName = '',
  [string]$ProgressLabel = ''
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

function Test-SafeMtpName([string]$name) {
  if ([string]::IsNullOrWhiteSpace($name)) { return $false }
  if ($name -eq '.' -or $name -eq '..') { return $false }
  if ($name.IndexOfAny([char[]]@('/', '\', ':', [char]0)) -ge 0) { return $false }
  return $true
}

function Test-SafeRelPath([string]$relPath) {
  if ([string]::IsNullOrWhiteSpace($relPath)) { return $false }
  if ($relPath.IndexOf([char]0) -ge 0 -or $relPath.Contains(':')) { return $false }
  $parts = $relPath -split '[\\/]' | Where-Object { $_ -ne '' }
  if ($parts.Count -eq 0) { return $false }
  foreach ($p in $parts) {
    if (-not (Test-SafeMtpName $p)) { return $false }
  }
  return $true
}

function Navigate-RelFolder($rootFolder, [string]$relPath, [bool]$createMissing = $false) {
  $cur = $rootFolder
  $parts = $relPath -split '[\\/]' | Where-Object { $_ -ne '' }
  foreach ($p in $parts) {
    if (-not (Test-SafeMtpName $p)) { throw "Invalid MTP path segment: $p" }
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
  $lastSize = -1L
  $stableCount = 0
  while ($sw.ElapsedMilliseconds -lt $timeoutMs) {
    if (Test-Path -LiteralPath $filePath) {
      try {
        $fi = Get-Item -LiteralPath $filePath
        $fs = [System.IO.File]::Open($filePath, 'Open', 'Read', 'None')
        try {
          $len = $fi.Length
        } finally {
          $fs.Dispose()
        }
        if ($len -eq $lastSize -and $len -ge 0) {
          $stableCount++
          if ($stableCount -ge 2) { return $true }
        } else {
          $lastSize = $len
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
  throw "MTP device/storage not found (is Switch 2 still connected via Kai-MTP or OunceMTP?)."
}

if ($Action -eq 'scan') {
  $ml = Navigate-RelFolder $storageFolder 'ns2jb-modloader' $false
  if (-not $ml) {
    Write-Output '[]'
    exit 0
  }

  $games = @()
  foreach ($gen in @('sw2', 's2e', 'sw1')) {
    $genItem = Find-ChildItem $ml $gen
    if (-not $genItem -or -not $genItem.IsFolder) { continue }
    foreach ($gItem in $genItem.GetFolder.Items()) {
      if (-not $gItem.IsFolder -or $gItem.Name.StartsWith('.') -or -not (Test-SafeMtpName $gItem.Name)) { continue }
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
        if (-not $gItem.IsFolder -or $gItem.Name.StartsWith('.') -or -not (Test-SafeMtpName $gItem.Name)) { continue }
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
        if (-not (Test-SafeRelPath $srcRel)) { continue }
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
      if ($f.IsFolder -or -not (Test-SafeMtpName $f.Name)) { continue }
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
      if ($f.IsFolder -or -not (Test-SafeMtpName $f.Name)) { continue }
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
    $rootFull = [System.IO.Path]::GetFullPath($localDir).TrimEnd('\', '/') + '\'
    $destSh = $sh.NameSpace($localDir)
    foreach ($it in $mtpFolder.Items()) {
      if (-not (Test-SafeMtpName $it.Name)) { continue }
      $targetPath = [System.IO.Path]::GetFullPath((Join-Path $localDir $it.Name))
      if (-not $targetPath.StartsWith($rootFull, [System.StringComparison]::OrdinalIgnoreCase)) { continue }
      if ($it.IsFolder) {
        Copy-MtpRecursive $it.GetFolder $targetPath
      } else {
        $destSh.CopyHere($it, 20)
        Wait-LocalFileReady $targetPath | Out-Null
      }
    }
  }
  Copy-MtpRecursive $srcFolder $DestDir
  Write-Output 'OK'
  exit 0
}

if ($Action -eq 'push' -or $Action -eq 'pushtree') {
  if ($Action -eq 'push' -and -not (Test-Path -LiteralPath $SrcFile -PathType Leaf)) {
    throw "Source file not found: $SrcFile"
  }
  if ($Action -eq 'pushtree' -and -not (Test-Path -LiteralPath $SrcDir -PathType Container)) {
    throw "Source directory not found: $SrcDir"
  }

  # Windows Shell CopyHere/IFileOperation silently aborts on MTP/WPD for non-media files (.nro, sdk, .ips32)
  # and skips overwriting existing files when FOF_SILENT is set.
  # Use native Windows Portable Devices (WPD) COM API (IPortableDeviceContent) directly!
  $csCode = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;

public static class MtpWpdPush {
    [StructLayout(LayoutKind.Sequential)]
    struct PROPERTYKEY {
        public Guid fmtid;
        public uint pid;
        public PROPERTYKEY(string g, uint p) { fmtid = new Guid(g); pid = p; }
    }

    [StructLayout(LayoutKind.Explicit, Size = 24)]
    struct PROPVARIANT {
        [FieldOffset(0)] public ushort vt;
        [FieldOffset(8)] public uint ulVal;
        [FieldOffset(8)] public IntPtr ptrVal;
    }

    [ComImport, Guid("6848f6f2-3155-4f86-b6f5-263eeeab3143"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IPortableDeviceValues {
        void GetCount(out uint pcelt);
        void GetAt(uint index, ref PROPERTYKEY pKey, out PROPVARIANT pValue);
        void SetValue(ref PROPERTYKEY key, ref PROPVARIANT pValue);
        void GetValue(ref PROPERTYKEY key, out PROPVARIANT pValue);
        void SetStringValue(ref PROPERTYKEY key, [MarshalAs(UnmanagedType.LPWStr)] string Value);
        void GetStringValue(ref PROPERTYKEY key, [MarshalAs(UnmanagedType.LPWStr)] out string pValue);
        void SetUnsignedIntegerValue(ref PROPERTYKEY key, uint Value);
        void GetUnsignedIntegerValue(ref PROPERTYKEY key, out uint pValue);
        void SetSignedIntegerValue(ref PROPERTYKEY key, int Value);
        void GetSignedIntegerValue(ref PROPERTYKEY key, out int pValue);
        void SetUnsignedLargeIntegerValue(ref PROPERTYKEY key, ulong Value);
        void GetUnsignedLargeIntegerValue(ref PROPERTYKEY key, out ulong pValue);
        void SetSignedLargeIntegerValue(ref PROPERTYKEY key, long Value);
        void GetSignedLargeIntegerValue(ref PROPERTYKEY key, out long pValue);
        void SetFloatValue(ref PROPERTYKEY key, float Value);
        void GetFloatValue(ref PROPERTYKEY key, out float pValue);
        void SetErrorValue(ref PROPERTYKEY key, int Value);
        void GetErrorValue(ref PROPERTYKEY key, out int pValue);
        void SetKeyValue(ref PROPERTYKEY key, ref PROPERTYKEY Value);
        void GetKeyValue(ref PROPERTYKEY key, out PROPERTYKEY pValue);
        void SetBoolValue(ref PROPERTYKEY key, int Value);
        void GetBoolValue(ref PROPERTYKEY key, out int pValue);
        void SetIUnknownValue(ref PROPERTYKEY key, [MarshalAs(UnmanagedType.IUnknown)] object pValue);
        void GetIUnknownValue(ref PROPERTYKEY key, [MarshalAs(UnmanagedType.IUnknown)] out object ppValue);
        void SetGuidValue(ref PROPERTYKEY key, ref Guid Value);
        void GetGuidValue(ref PROPERTYKEY key, out Guid pValue);
        void SetBufferValue(ref PROPERTYKEY key, IntPtr pValue, uint cbValue);
        void GetBufferValue(ref PROPERTYKEY key, out IntPtr ppValue, out uint pcbValue);
        void SetIPortableDeviceValuesValue(ref PROPERTYKEY key, IPortableDeviceValues pValue);
        void GetIPortableDeviceValuesValue(ref PROPERTYKEY key, out IPortableDeviceValues ppValue);
    }

    [ComImport, Guid("89b2e422-4f1b-4316-bcef-a44afea83eb3"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IPortableDevicePropVariantCollection {
        void GetCount(out uint pcElems);
        void GetAt(uint dwIndex, out PROPVARIANT pValue);
        void Add(ref PROPVARIANT pValue);
        void GetType(out ushort pvt);
        void ChangeType(ushort vt);
        void Clear();
        void RemoveAt(uint dwIndex);
    }

    [ComImport, Guid("10ece955-cf41-4728-bfa0-41eedf1bbf19"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IEnumPortableDeviceObjectIDs {
        [PreserveSig]
        int Next(uint cObjects, [Out, MarshalAs(UnmanagedType.LPArray, ArraySubType = UnmanagedType.LPWStr, SizeParamIndex = 0)] string[] pObjIDs, out uint pcFetched);
        void Skip(uint cObjects);
        void Reset();
        void Clone(out IEnumPortableDeviceObjectIDs ppEnum);
        void Cancel();
    }

    [ComImport, Guid("dada2357-e0ad-492e-98db-dd61c53ba353"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IPortableDeviceKeyCollection {
        void GetCount(out uint pcElems);
        void GetAt(uint dwIndex, out PROPERTYKEY pKey);
        void Add(ref PROPERTYKEY Key);
        void Clear();
        void RemoveAt(uint dwIndex);
    }

    [ComImport, Guid("7f6d695c-03df-4439-a809-59266beee3a6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IPortableDeviceProperties {
        void GetSupportedProperties([MarshalAs(UnmanagedType.LPWStr)] string pszObjectID, out IntPtr ppKeys);
        void GetPropertyAttributes([MarshalAs(UnmanagedType.LPWStr)] string pszObjectID, ref PROPERTYKEY Key, out IPortableDeviceValues ppAttributes);
        void GetValues([MarshalAs(UnmanagedType.LPWStr)] string pszObjectID, IPortableDeviceKeyCollection pKeys, out IPortableDeviceValues ppValues);
    }

    [ComImport, Guid("6a96ed84-7c73-4480-9938-bf5af477d426"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IPortableDeviceContent {
        void EnumObjects(uint dwFlags, [MarshalAs(UnmanagedType.LPWStr)] string pszParentObjectID, IPortableDeviceValues pFilter, out IEnumPortableDeviceObjectIDs ppEnum);
        void Properties(out IPortableDeviceProperties ppProperties);
        void Transfer(out IntPtr ppResources);
        void CreateObjectWithPropertiesOnly(IPortableDeviceValues pValues, [MarshalAs(UnmanagedType.LPWStr)] out string ppszObjectID);
        void CreateObjectWithPropertiesAndData(IPortableDeviceValues pValues, out IStream ppData, ref uint pdwOptimalWriteBufferSize, [MarshalAs(UnmanagedType.LPWStr)] ref string ppszCookie);
        void Delete(uint dwOptions, IPortableDevicePropVariantCollection pObjectIDs, out IPortableDevicePropVariantCollection ppResults);
    }

    [ComImport, Guid("625e2df8-6392-4cf0-9ad1-3cfa5f17775c"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IPortableDevice {
        void Open([MarshalAs(UnmanagedType.LPWStr)] string pszPnPDeviceID, IPortableDeviceValues pClientInfo);
        void SendCommand(uint dwFlags, IPortableDeviceValues pParameters, out IPortableDeviceValues ppResults);
        void Content(out IPortableDeviceContent ppContent);
    }

    [ComImport, Guid("a1567595-4c2f-4574-a6fa-ecef917b9a40"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IPortableDeviceManager {
        void GetDevices([In, Out, MarshalAs(UnmanagedType.LPArray, ArraySubType = UnmanagedType.LPWStr)] string[] pPnPDeviceIDs, ref uint pcPnPDeviceIDs);
    }

    static readonly PROPERTYKEY WPD_OBJECT_PARENT_ID = new PROPERTYKEY("EF6B490D-5CD8-437A-AFFC-DA8B60EE4A3C", 3);
    static readonly PROPERTYKEY WPD_OBJECT_NAME = new PROPERTYKEY("EF6B490D-5CD8-437A-AFFC-DA8B60EE4A3C", 4);
    static readonly PROPERTYKEY WPD_OBJECT_FORMAT = new PROPERTYKEY("EF6B490D-5CD8-437A-AFFC-DA8B60EE4A3C", 6);
    static readonly PROPERTYKEY WPD_OBJECT_CONTENT_TYPE = new PROPERTYKEY("EF6B490D-5CD8-437A-AFFC-DA8B60EE4A3C", 7);
    static readonly PROPERTYKEY WPD_OBJECT_SIZE = new PROPERTYKEY("EF6B490D-5CD8-437A-AFFC-DA8B60EE4A3C", 11);
    static readonly PROPERTYKEY WPD_OBJECT_ORIGINAL_FILE_NAME = new PROPERTYKEY("EF6B490D-5CD8-437A-AFFC-DA8B60EE4A3C", 12);
    static readonly Guid WPD_CONTENT_TYPE_FOLDER = new Guid("27E2E392-A111-48E0-AB0C-E17709705F83");
    static readonly Guid WPD_CONTENT_TYPE_GENERIC_FILE = new Guid("0085E0A6-8D34-45D7-BC5C-447E59C73D48");
    static readonly Guid WPD_OBJECT_FORMAT_UNSPECIFIED = new Guid("30000000-AE6C-4804-98BA-C57B46965FE7");
    static readonly Guid WPD_OBJECT_FORMAT_ASSOCIATION = new Guid("30010000-AE6C-4804-98BA-C57B46965FE7");
    static readonly Type CLSID_PortableDeviceValues = Type.GetTypeFromCLSID(new Guid("0c15d503-d017-47ce-9016-7b3f978721cc"));
    static readonly Type CLSID_PortableDevicePropVariantCollection = Type.GetTypeFromCLSID(new Guid("08a99e2f-6d6d-4b80-af5a-baf2bcbe4cb9"));
    static readonly Type CLSID_PortableDeviceKeyCollection = Type.GetTypeFromCLSID(new Guid("de2d022d-2480-43be-97f0-d1fa2cf98f4f"));
    static readonly Type CLSID_PortableDeviceManager = Type.GetTypeFromCLSID(new Guid("0af10cec-2ecd-4b92-9581-34f6ae0637f3"));
    static readonly Type CLSID_PortableDeviceFTM = Type.GetTypeFromCLSID(new Guid("f7c0039a-4762-488a-b4b3-760ef9a1ba9b"));
    public static long LastTransferredBytes = 0;
    public static bool UsedTurbo = false;

    sealed class ChildEntry {
        public string Id;
        public bool IsFolder;
    }

    sealed class PinnedIoBuffers : IDisposable {
        public readonly byte[] BufA;
        public readonly byte[] BufB;
        public readonly IntPtr PtrA;
        public readonly IntPtr PtrB;
        GCHandle _pinA;
        GCHandle _pinB;

        public PinnedIoBuffers(int size) {
            BufA = new byte[size];
            BufB = new byte[size];
            _pinA = GCHandle.Alloc(BufA, GCHandleType.Pinned);
            try {
                _pinB = GCHandle.Alloc(BufB, GCHandleType.Pinned);
            } catch {
                _pinA.Free();
                throw;
            }
            PtrA = _pinA.AddrOfPinnedObject();
            PtrB = _pinB.AddrOfPinnedObject();
        }

        public void Dispose() {
            if (_pinA.IsAllocated) _pinA.Free();
            if (_pinB.IsAllocated) _pinB.Free();
        }
    }

    static void SafeRelease(object comObj) {
        if (comObj != null && Marshal.IsComObject(comObj)) {
            try { Marshal.ReleaseComObject(comObj); } catch {}
        }
    }

    static IPortableDeviceValues NewValues() {
        return (IPortableDeviceValues)Activator.CreateInstance(CLSID_PortableDeviceValues);
    }

    static IPortableDeviceKeyCollection BuildChildKeys() {
        var keys = (IPortableDeviceKeyCollection)Activator.CreateInstance(CLSID_PortableDeviceKeyCollection);
        var k1 = WPD_OBJECT_ORIGINAL_FILE_NAME; keys.Add(ref k1);
        var k2 = WPD_OBJECT_NAME; keys.Add(ref k2);
        var k3 = WPD_OBJECT_CONTENT_TYPE; keys.Add(ref k3);
        var k4 = WPD_OBJECT_FORMAT; keys.Add(ref k4);
        return keys;
    }

    static int CountChar(string s, char c) {
        int n = 0;
        if (s != null) {
            for (int i = 0; i < s.Length; i++) {
                if (s[i] == c) n++;
            }
        }
        return n;
    }

    static string PickDeviceId(string shellStoragePath) {
        var mgr = (IPortableDeviceManager)Activator.CreateInstance(CLSID_PortableDeviceManager);
        try {
            uint count = 0;
            mgr.GetDevices(null, ref count);
            if (count == 0) throw new Exception("No WPD/MTP device connected.");
            string[] devs = new string[count];
            mgr.GetDevices(devs, ref count);
            if (count == 1) return devs[0];
            string lowerHint = (shellStoragePath ?? "").ToLowerInvariant();
            // Exact PnP device ID match from shellStoragePath when available
            foreach (string d in devs) {
                string ld = (d ?? "").ToLowerInvariant();
                if (!string.IsNullOrEmpty(ld) && lowerHint.Contains(ld)) return d;
            }
            foreach (string d in devs) {
                string ld = (d ?? "").ToLowerInvariant();
                if (ld.Contains("vid_057e") && lowerHint.Contains("vid_057e")) return d;
                if (ld.Contains("kaimtp") || ld.Contains("kai-mtp") || ld.Contains("ounce-mtp") || ld.Contains("ouncemtp")) return d;
            }
            foreach (string d in devs) {
                string ld = (d ?? "").ToLowerInvariant();
                if (ld.Contains("vid_057e")) return d;
            }
            if (!string.IsNullOrEmpty(lowerHint)) {
                throw new Exception("Could not match selected MTP device among " + count + " connected WPD devices. Disconnect other MTP devices or re-select Switch 2.");
            }
            return devs[0];
        } finally {
            SafeRelease(mgr);
        }
    }

    static string OpenStorage(string shellStoragePath, out IPortableDevice dev, out IPortableDeviceContent content, out IPortableDeviceProperties props) {
        string pnpId = PickDeviceId(shellStoragePath);
        dev = (IPortableDevice)Activator.CreateInstance(CLSID_PortableDeviceFTM);
        var clientInfo = NewValues();
        try { dev.Open(pnpId, clientInfo); } finally { SafeRelease(clientInfo); }
        dev.Content(out content);
        content.Properties(out props);

        IEnumPortableDeviceObjectIDs stEn = null;
        try {
            content.EnumObjects(0, "DEVICE", null, out stEn);
            string[] stIds = new string[16];
            uint stFetched = 0;
            stEn.Next(16, stIds, out stFetched);
            if (stFetched == 0) throw new Exception("No WPD storage found on MTP device.");
            string curId = stIds[0];
            // Match the exact storage ID from shellStoragePath (e.g. "SID-{10001,,...}" -> "s10001")
            // so multi-storage MTP servers (e.g. OunceMTP exposing SD + virtual/NAND) never target the wrong store!
            string wantedSid = null;
            if (!string.IsNullOrEmpty(shellStoragePath)) {
                int sidIdx = shellStoragePath.IndexOf("SID-{", StringComparison.OrdinalIgnoreCase);
                if (sidIdx >= 0) {
                    int commaIdx = shellStoragePath.IndexOf(',', sidIdx + 5);
                    if (commaIdx > sidIdx + 5) {
                        wantedSid = shellStoragePath.Substring(sidIdx + 5, commaIdx - (sidIdx + 5)).Trim();
                    }
                }
            }
            if (!string.IsNullOrEmpty(wantedSid)) {
                for (int i = 0; i < stFetched; i++) {
                    if (stIds[i] != null && stIds[i].IndexOf(wantedSid, StringComparison.OrdinalIgnoreCase) >= 0) {
                        curId = stIds[i];
                        break;
                    }
                }
            }
            return curId;
        } finally {
            SafeRelease(stEn);
        }
    }

    static void DeleteObjectById(IPortableDeviceContent content, string objId, bool recursive) {
        var col = (IPortableDevicePropVariantCollection)Activator.CreateInstance(CLSID_PortableDevicePropVariantCollection);
        IPortableDevicePropVariantCollection res = null;
        try {
            PROPVARIANT pv = new PROPVARIANT();
            pv.vt = 31; // VT_LPWSTR
            pv.ptrVal = Marshal.StringToCoTaskMemUni(objId);
            try { col.Add(ref pv); } finally { Marshal.FreeCoTaskMem(pv.ptrVal); }
            content.Delete(recursive ? 1u : 0u, col, out res);
        } finally {
            SafeRelease(res);
            SafeRelease(col);
        }
    }

    static Dictionary<string, ChildEntry> GetChildrenMap(
        IPortableDeviceContent content,
        IPortableDeviceProperties props,
        IPortableDeviceKeyCollection childKeys,
        string parentId,
        Dictionary<string, Dictionary<string, ChildEntry>> cache
    ) {
        Dictionary<string, ChildEntry> map;
        if (cache.TryGetValue(parentId, out map)) return map;
        map = new Dictionary<string, ChildEntry>(StringComparer.OrdinalIgnoreCase);
        IEnumPortableDeviceObjectIDs en = null;
        try {
            content.EnumObjects(0, parentId, null, out en);
            string[] ids = new string[64];
            while (true) {
                uint fetched = 0;
                int hr = en.Next(64, ids, out fetched);
                if (fetched == 0) break;
                for (int i = 0; i < fetched; i++) {
                    IPortableDeviceValues vals = null;
                    try {
                        props.GetValues(ids[i], childKeys, out vals);
                        string nm = null;
                        try { var k = WPD_OBJECT_ORIGINAL_FILE_NAME; vals.GetStringValue(ref k, out nm); } catch {}
                        if (string.IsNullOrEmpty(nm)) {
                            try { var k = WPD_OBJECT_NAME; vals.GetStringValue(ref k, out nm); } catch {}
                        }
                        if (!string.IsNullOrEmpty(nm) && !map.ContainsKey(nm)) {
                            bool isFolder = false;
                            try {
                                Guid ct;
                                var kc = WPD_OBJECT_CONTENT_TYPE;
                                vals.GetGuidValue(ref kc, out ct);
                                if (ct == WPD_CONTENT_TYPE_FOLDER) isFolder = true;
                            } catch {}
                            if (!isFolder) {
                                try {
                                    Guid fmt;
                                    var kf = WPD_OBJECT_FORMAT;
                                    vals.GetGuidValue(ref kf, out fmt);
                                    if (fmt == WPD_OBJECT_FORMAT_ASSOCIATION) isFolder = true;
                                } catch {}
                            }
                            map[nm] = new ChildEntry { Id = ids[i], IsFolder = isFolder };
                        }
                    } catch {
                    } finally {
                        SafeRelease(vals);
                    }
                }
                if (hr != 0) break;
            }
        } finally {
            SafeRelease(en);
        }
        cache[parentId] = map;
        return map;
    }

    static string EnsureFolderPath(
        IPortableDeviceContent content,
        IPortableDeviceProperties props,
        IPortableDeviceKeyCollection childKeys,
        string storageId,
        string relPath,
        Dictionary<string, Dictionary<string, ChildEntry>> childCache,
        Dictionary<string, string> dirIdCache
    ) {
        string norm = (relPath ?? "").Replace('\\', '/').Trim('/');
        if (string.IsNullOrEmpty(norm)) return storageId;
        string cachedDirId;
        if (dirIdCache.TryGetValue(norm, out cachedDirId)) return cachedDirId;

        string curId = storageId;
        string acc = "";
        foreach (string seg in norm.Split(new[] {'/'}, StringSplitOptions.RemoveEmptyEntries)) {
            acc = acc.Length == 0 ? seg : (acc + "/" + seg);
            string knownId;
            if (dirIdCache.TryGetValue(acc, out knownId)) {
                curId = knownId;
                continue;
            }
            var children = GetChildrenMap(content, props, childKeys, curId, childCache);
            ChildEntry entry = null;
            children.TryGetValue(seg, out entry);
            string nextId = entry != null ? entry.Id : null;
            if (entry != null && !entry.IsFolder) {
                DeleteObjectById(content, entry.Id, false);
                children.Remove(seg);
                nextId = null;
            }
            if (nextId == null) {
                IPortableDeviceValues fvals = NewValues();
                try {
                    var kp = WPD_OBJECT_PARENT_ID; fvals.SetStringValue(ref kp, curId);
                    var kn = WPD_OBJECT_NAME; fvals.SetStringValue(ref kn, seg);
                    var ko = WPD_OBJECT_ORIGINAL_FILE_NAME; fvals.SetStringValue(ref ko, seg);
                    var kc = WPD_OBJECT_CONTENT_TYPE; Guid g = WPD_CONTENT_TYPE_FOLDER; fvals.SetGuidValue(ref kc, ref g);
                    var kf = WPD_OBJECT_FORMAT; Guid gf = WPD_OBJECT_FORMAT_ASSOCIATION; fvals.SetGuidValue(ref kf, ref gf);
                    content.CreateObjectWithPropertiesOnly(fvals, out nextId);
                } finally {
                    SafeRelease(fvals);
                }
                if (string.IsNullOrEmpty(nextId)) {
                    childCache.Remove(curId);
                    children = GetChildrenMap(content, props, childKeys, curId, childCache);
                    ChildEntry resolved = null;
                    children.TryGetValue(seg, out resolved);
                    nextId = resolved != null ? resolved.Id : null;
                    if (string.IsNullOrEmpty(nextId)) throw new Exception("Failed to resolve created MTP folder: " + seg);
                } else {
                    children[seg] = new ChildEntry { Id = nextId, IsFolder = true };
                    // Newly created directory starts empty -- skip EnumObjects on it!
                    if (!childCache.ContainsKey(nextId)) {
                        childCache[nextId] = new Dictionary<string, ChildEntry>(StringComparer.OrdinalIgnoreCase);
                    }
                }
            }
            dirIdCache[acc] = nextId;
            curId = nextId;
        }
        return curId;
    }

    class ProgressState {
        public long TotalBytes;
        public long DoneBytes;
        public Stopwatch Watch = Stopwatch.StartNew();
        public long LastReportMs = -2000;
        public int LastPct = -1;
        public string Label;
        public bool Enabled;

        public void Report(string curName, bool force) {
            if (!Enabled || TotalBytes <= 0) return;
            long nowMs = Watch.ElapsedMilliseconds;
            int pct = (int)Math.Min(100, (DoneBytes * 100L) / TotalBytes);
            if (!force && pct < LastPct + 2 && (nowMs - LastReportMs) < 900) return;
            double elapsed = Math.Max(0.1, nowMs / 1000.0);
            double mbps = (DoneBytes / (1024.0 * 1024.0)) / elapsed;
            long remSec = mbps > 0.05 ? (long)Math.Max(0, Math.Round(((TotalBytes - DoneBytes) / (1024.0 * 1024.0)) / mbps)) : 0;
            string eta = remSec >= 60 ? string.Format(CultureInfo.InvariantCulture, "{0}m {1}s", remSec / 60, remSec % 60) : string.Format(CultureInfo.InvariantCulture, "{0}s", remSec);
            string szStr = TotalBytes >= (512L * 1024 * 1024)
                ? string.Format(CultureInfo.InvariantCulture, "{0:0.00} / {1:0.00} GB", DoneBytes / 1073741824.0, TotalBytes / 1073741824.0)
                : string.Format(CultureInfo.InvariantCulture, "{0:0.0} / {1:0.0} MB", DoneBytes / 1048576.0, TotalBytes / 1048576.0);
            string tag = string.IsNullOrEmpty(Label) ? "MTP upload" : Label;
            string suffix = string.IsNullOrEmpty(curName) ? "" : (" [" + curName + "]");
            Console.WriteLine(string.Format(CultureInfo.InvariantCulture, "[KV_PROG] {0}|{1}{2}: {3} \u00B7 {4:0.0} MB/s \u00B7 ETA {5}", pct, tag, suffix, szStr, mbps, eta));
            Console.Out.Flush();
            LastReportMs = nowMs;
            LastPct = pct;
        }
    }

    static void UploadOneFile(
        IPortableDeviceContent content,
        IPortableDeviceProperties props,
        IPortableDeviceKeyCollection childKeys,
        string parentId,
        string localFile,
        string destFileName,
        Dictionary<string, Dictionary<string, ChildEntry>> childCache,
        ProgressState prog,
        string displayRelName
    ) {
        string fileName = string.IsNullOrEmpty(destFileName) ? Path.GetFileName(localFile) : destFileName;
        var children = GetChildrenMap(content, props, childKeys, parentId, childCache);
        ChildEntry existing;
        if (children.TryGetValue(fileName, out existing) && existing != null && !string.IsNullOrEmpty(existing.Id)) {
            DeleteObjectById(content, existing.Id, existing.IsFolder);
            children.Remove(fileName);
            if (existing.IsFolder) childCache.Remove(existing.Id);
        }

        FileInfo fi = new FileInfo(localFile);
        IPortableDeviceValues vals = NewValues();
        IStream outStream = null;
        IntPtr writtenPtr = IntPtr.Zero;
        try {
            var kParent = WPD_OBJECT_PARENT_ID; vals.SetStringValue(ref kParent, parentId);
            var kSize = WPD_OBJECT_SIZE; vals.SetUnsignedLargeIntegerValue(ref kSize, (ulong)fi.Length);
            var kOrig = WPD_OBJECT_ORIGINAL_FILE_NAME; vals.SetStringValue(ref kOrig, fileName);
            var kName = WPD_OBJECT_NAME; vals.SetStringValue(ref kName, fileName);
            var kType = WPD_OBJECT_CONTENT_TYPE; Guid gFile = WPD_CONTENT_TYPE_GENERIC_FILE; vals.SetGuidValue(ref kType, ref gFile);
            var kFmt = WPD_OBJECT_FORMAT; Guid gFmt = WPD_OBJECT_FORMAT_UNSPECIFIED; vals.SetGuidValue(ref kFmt, ref gFmt);

            uint bufSize = 0;
            string cookie = null;
            content.CreateObjectWithPropertiesAndData(vals, out outStream, ref bufSize, ref cookie);
            int chunkSz = (bufSize > 0 && bufSize <= 4 * 1024 * 1024) ? (int)bufSize : 262144;
            byte[] buf = new byte[chunkSz];
            writtenPtr = Marshal.AllocCoTaskMem(4);
            long total = 0;

            using (FileStream fs = File.OpenRead(localFile)) {
                int n;
                while ((n = fs.Read(buf, 0, buf.Length)) > 0) {
                    int off = 0;
                    while (off < n) {
                        int toWrite = n - off;
                        byte[] slice = (off == 0) ? buf : SliceBytes(buf, off, toWrite);
                        outStream.Write(slice, toWrite, writtenPtr);
                        int w = Marshal.ReadInt32(writtenPtr);
                        if (w <= 0) throw new Exception("Zero-byte MTP stream write for " + fileName);
                        off += w;
                        total += w;
                        LastTransferredBytes += w;
                        if (prog != null) {
                            prog.DoneBytes += w;
                            prog.Report(displayRelName, false);
                        }
                    }
                }
            }
            outStream.Commit(0);
            if (total != fi.Length) {
                throw new Exception(string.Format(CultureInfo.InvariantCulture, "Short MTP write for {0}: wrote {1} / {2} bytes", fileName, total, fi.Length));
            }
        } finally {
            if (writtenPtr != IntPtr.Zero) Marshal.FreeCoTaskMem(writtenPtr);
            SafeRelease(outStream);
            SafeRelease(vals);
        }
    }

    static byte[] SliceBytes(byte[] src, int offset, int count) {
        byte[] dst = new byte[count];
        Buffer.BlockCopy(src, offset, dst, 0, count);
        return dst;
    }

    // =========================================================================
    // Kai-MTP v3.0 Native USB 3.0 SuperSpeed Turbo WPD Engine (OP 0x9F01..0x9F0A)
    // Auto-detected via OP_TurboInfo (0x9F07); falls back to standard WPD IStream
    // transparently on stock OunceMTP or other MTP servers.
    // =========================================================================
    [ComImport, Guid("625e2df8-6392-4cf0-9ad1-3cfa5f17775c"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface ITurboPortableDevice {
        [PreserveSig] int Open([MarshalAs(UnmanagedType.LPWStr)] string id, ITurboPortableDeviceValues clientInfo);
        [PreserveSig] int SendCommand(uint flags, ITurboPortableDeviceValues parameters, out ITurboPortableDeviceValues results);
        [PreserveSig] int Content(out IntPtr content);
        [PreserveSig] int Capabilities(out IntPtr caps);
        [PreserveSig] int Cancel();
        [PreserveSig] int Close();
    }

    [ComImport, Guid("89b2e422-4f1b-4316-bcef-a44afea83eb3"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface ITurboPropVariantCollection {
        [PreserveSig] int GetCount(ref uint count);
        [PreserveSig] int GetAt(uint idx, ref PROPVARIANT val);
        [PreserveSig] int Add(ref PROPVARIANT val);
        [PreserveSig] int GetType(out ushort vt);
        [PreserveSig] int ChangeType(ushort vt);
        [PreserveSig] int Clear();
        [PreserveSig] int RemoveAt(uint idx);
    }

    [ComImport, Guid("6848f6f2-3155-4f86-b6f5-263eeeab3143"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface ITurboPortableDeviceValues {
        [PreserveSig] int GetCount(ref uint pcelt);
        [PreserveSig] int GetAt(uint idx, ref PROPERTYKEY key, ref PROPVARIANT val);
        [PreserveSig] int SetValue(ref PROPERTYKEY key, ref PROPVARIANT val);
        [PreserveSig] int GetValue(ref PROPERTYKEY key, out PROPVARIANT val);
        [PreserveSig] int SetStringValue(ref PROPERTYKEY key, [MarshalAs(UnmanagedType.LPWStr)] string val);
        [PreserveSig] int GetStringValue(ref PROPERTYKEY key, [MarshalAs(UnmanagedType.LPWStr)] out string val);
        [PreserveSig] int SetUnsignedIntegerValue(ref PROPERTYKEY key, uint val);
        [PreserveSig] int GetUnsignedIntegerValue(ref PROPERTYKEY key, out uint val);
        [PreserveSig] int SetSignedIntegerValue(ref PROPERTYKEY key, int val);
        [PreserveSig] int GetSignedIntegerValue(ref PROPERTYKEY key, out int val);
        [PreserveSig] int SetUnsignedLargeIntegerValue(ref PROPERTYKEY key, ulong val);
        [PreserveSig] int GetUnsignedLargeIntegerValue(ref PROPERTYKEY key, out ulong val);
        [PreserveSig] int SetSignedLargeIntegerValue(ref PROPERTYKEY key, long val);
        [PreserveSig] int GetSignedLargeIntegerValue(ref PROPERTYKEY key, out long val);
        [PreserveSig] int SetFloatValue(ref PROPERTYKEY key, float val);
        [PreserveSig] int GetFloatValue(ref PROPERTYKEY key, out float val);
        [PreserveSig] int SetErrorValue(ref PROPERTYKEY key, int val);
        [PreserveSig] int GetErrorValue(ref PROPERTYKEY key, out int val);
        [PreserveSig] int SetKeyValue(ref PROPERTYKEY key, ref PROPERTYKEY val);
        [PreserveSig] int GetKeyValue(ref PROPERTYKEY key, out PROPERTYKEY val);
        [PreserveSig] int SetBoolValue(ref PROPERTYKEY key, int val);
        [PreserveSig] int GetBoolValue(ref PROPERTYKEY key, out int val);
        [PreserveSig] int SetIUnknownValue(ref PROPERTYKEY key, [MarshalAs(UnmanagedType.IUnknown)] object val);
        [PreserveSig] int GetIUnknownValue(ref PROPERTYKEY key, [MarshalAs(UnmanagedType.IUnknown)] out object val);
        [PreserveSig] int SetGuidValue(ref PROPERTYKEY key, ref Guid val);
        [PreserveSig] int GetGuidValue(ref PROPERTYKEY key, out Guid val);
        [PreserveSig] int SetBufferValue(ref PROPERTYKEY key, IntPtr val, uint cb);
        [PreserveSig] int GetBufferValue(ref PROPERTYKEY key, out IntPtr val, out uint cb);
        [PreserveSig] int SetIPortableDeviceValuesValue(ref PROPERTYKEY key, ITurboPortableDeviceValues val);
        [PreserveSig] int GetIPortableDeviceValuesValue(ref PROPERTYKEY key, out ITurboPortableDeviceValues val);
        [PreserveSig] int SetIPortableDevicePropVariantCollectionValue(ref PROPERTYKEY key, ITurboPropVariantCollection val);
        [PreserveSig] int GetIPortableDevicePropVariantCollectionValue(ref PROPERTYKEY key, out ITurboPropVariantCollection val);
    }

    sealed class KaiMtpTurboSession : IDisposable {
        const string GUID_COMMON = "F0422A9C-5DC8-4440-B5BD-5DF28835658A";
        const string GUID_MTPEXT = "4D545058-1A2E-4106-A357-771E0819FC56";
        const string GUID_CLIENT = "204D9F0C-2292-4080-9F42-40664E70F859";

        static Guid CAT_MTPEXT = new Guid(GUID_MTPEXT);
        static PROPERTYKEY PK_CMD_CAT       = new PROPERTYKEY(GUID_COMMON, 1001);
        static PROPERTYKEY PK_CMD_ID        = new PROPERTYKEY(GUID_COMMON, 1002);
        static PROPERTYKEY PK_HRESULT       = new PROPERTYKEY(GUID_COMMON, 1003);
        static PROPERTYKEY PK_CLI_NAME      = new PROPERTYKEY(GUID_CLIENT, 2);
        static PROPERTYKEY PK_CLI_MAJ       = new PROPERTYKEY(GUID_CLIENT, 3);
        static PROPERTYKEY PK_CLI_MIN       = new PROPERTYKEY(GUID_CLIENT, 4);
        static PROPERTYKEY PK_CLI_REV       = new PROPERTYKEY(GUID_CLIENT, 5);
        static PROPERTYKEY PK_OP_CODE       = new PROPERTYKEY(GUID_MTPEXT, 1001);
        static PROPERTYKEY PK_OP_PARAMS     = new PROPERTYKEY(GUID_MTPEXT, 1002);
        static PROPERTYKEY PK_RESP_CODE     = new PROPERTYKEY(GUID_MTPEXT, 1003);
        static PROPERTYKEY PK_RESP_PARAMS   = new PROPERTYKEY(GUID_MTPEXT, 1004);
        static PROPERTYKEY PK_XFER_CTX      = new PROPERTYKEY(GUID_MTPEXT, 1006);
        static PROPERTYKEY PK_TOTAL_SIZE    = new PROPERTYKEY(GUID_MTPEXT, 1007);
        static PROPERTYKEY PK_TO_READ       = new PROPERTYKEY(GUID_MTPEXT, 1008);
        static PROPERTYKEY PK_BYTES_READ    = new PROPERTYKEY(GUID_MTPEXT, 1009);
        static PROPERTYKEY PK_TO_WRITE      = new PROPERTYKEY(GUID_MTPEXT, 1010);
        static PROPERTYKEY PK_BYTES_WRITTEN = new PROPERTYKEY(GUID_MTPEXT, 1011);
        static PROPERTYKEY PK_XFER_DATA     = new PROPERTYKEY(GUID_MTPEXT, 1012);

        const uint CMD_EXEC_NODATA = 12;
        const uint CMD_EXEC_READ   = 13;
        const uint CMD_EXEC_WRITE  = 14;
        const uint CMD_READ_DATA   = 15;
        const uint CMD_WRITE_DATA  = 16;
        const uint CMD_END_XFER    = 17;

        const uint OP_WRITE_CHUNK = 0x9F01u;
        const uint OP_SET_PATH    = 0x9F03u;
        const uint OP_OPEN        = 0x9F04u;
        const uint OP_COMMIT      = 0x9F05u;
        const uint OP_INFO        = 0x9F07u;
        const uint OP_MKDIR       = 0x9F08u;
        const uint OP_DELETE      = 0x9F09u;
        const uint OP_ABORT       = 0x9F0Au;
        const uint RC_OK          = 0x2001u;

        ITurboPortableDevice _dev;
        IntPtr _nativeBuf = IntPtr.Zero;
        int _nativeCap = 0;
        uint _maxSliceSz = 4u * 1024u * 1024u; // 4 MiB WPD slices (auto-steps down to 2 MiB if needed)

        public string Version = "3.0";
        public int UsbMps = 512;
        public long SdFree = -1;
        public bool IsUsb3 { get { return UsbMps >= 1024; } }

        static ITurboPortableDeviceValues NewTurboVals() {
            return (ITurboPortableDeviceValues)Activator.CreateInstance(CLSID_PortableDeviceValues);
        }

        static ITurboPropVariantCollection MakeParams(params uint[] ps) {
            var col = (ITurboPropVariantCollection)Activator.CreateInstance(CLSID_PortableDevicePropVariantCollection);
            foreach (uint v in ps) {
                var pv = new PROPVARIANT();
                pv.vt = 19; // VT_UI4
                pv.ulVal = v;
                col.Add(ref pv);
            }
            return col;
        }

        static int CheckHr(int hr, ITurboPortableDeviceValues res) {
            if (hr < 0) return hr;
            if (res != null) {
                int rhr;
                if (res.GetErrorValue(ref PK_HRESULT, out rhr) == 0 && rhr < 0) return rhr;
            }
            return 0;
        }

        static string DescribeRc(uint rc) {
            if (rc == 0x200Cu) return "SD card is full (0x200C)";
            if (rc == 0xA809u) return "File exceeds 4 GiB FAT32 limit (0xA809)";
            if (rc == 0x200Fu) return "Access denied on SD card (0x200F)";
            return "rc=0x" + rc.ToString("X4");
        }

        IntPtr EnsureNativeBuf(int size) {
            if (_nativeCap < size) {
                if (_nativeBuf != IntPtr.Zero) Marshal.FreeHGlobal(_nativeBuf);
                _nativeBuf = Marshal.AllocHGlobal(size);
                _nativeCap = size;
            }
            return _nativeBuf;
        }

        public static KaiMtpTurboSession TryOpen(string shellStoragePath) {
            KaiMtpTurboSession s = null;
            try {
                string pnpId = PickDeviceId(shellStoragePath);
                var dev = (ITurboPortableDevice)Activator.CreateInstance(CLSID_PortableDeviceFTM);
                var info = NewTurboVals();
                try {
                    info.SetStringValue(ref PK_CLI_NAME, "KaiVesper Prep");
                    info.SetUnsignedIntegerValue(ref PK_CLI_MAJ, 1);
                    info.SetUnsignedIntegerValue(ref PK_CLI_MIN, 0);
                    info.SetUnsignedIntegerValue(ref PK_CLI_REV, 0);
                    if (dev.Open(pnpId, info) < 0) {
                        SafeRelease(dev);
                        return null;
                    }
                } finally {
                    SafeRelease(info);
                }
                s = new KaiMtpTurboSession { _dev = dev };
                string json = Encoding.UTF8.GetString(s.ExecRead(OP_INFO));
                if (string.IsNullOrEmpty(json) || !json.Contains("usb_mps")) {
                    s.Dispose();
                    return null;
                }
                Match mv = Regex.Match(json, "\"version\"\\s*:\\s*\"([^\"]+)\"");
                if (mv.Success) s.Version = mv.Groups[1].Value;
                Match mm = Regex.Match(json, "\"usb_mps\"\\s*:\\s*(\\d+)");
                if (mm.Success) int.TryParse(mm.Groups[1].Value, NumberStyles.Integer, CultureInfo.InvariantCulture, out s.UsbMps);
                Match mf = Regex.Match(json, "\"sd_free\"\\s*:\\s*(\\d+)");
                if (mf.Success) long.TryParse(mf.Groups[1].Value, NumberStyles.Integer, CultureInfo.InvariantCulture, out s.SdFree);
                return s;
            } catch {
                if (s != null) s.Dispose();
                return null;
            }
        }

        uint[] ExecNoData(uint opcode, params uint[] ps) {
            ITurboPortableDeviceValues p = null, res = null;
            ITurboPropVariantCollection opParams = null, rcol = null;
            try {
                p = NewTurboVals();
                opParams = MakeParams(ps);
                p.SetGuidValue(ref PK_CMD_CAT, ref CAT_MTPEXT);
                p.SetUnsignedIntegerValue(ref PK_CMD_ID, CMD_EXEC_NODATA);
                p.SetUnsignedIntegerValue(ref PK_OP_CODE, opcode);
                p.SetIPortableDevicePropVariantCollectionValue(ref PK_OP_PARAMS, opParams);
                int hr = CheckHr(_dev.SendCommand(0, p, out res), res);
                if (hr < 0) throw new IOException("Kai-MTP cmd 0x" + opcode.ToString("X4") + " hr=0x" + hr.ToString("X8"));
                uint rc = 0;
                res.GetUnsignedIntegerValue(ref PK_RESP_CODE, out rc);
                if (rc != RC_OK) throw new IOException("Kai-MTP cmd 0x" + opcode.ToString("X4") + ": " + DescribeRc(rc));

                var outList = new List<uint>();
                if (res.GetIPortableDevicePropVariantCollectionValue(ref PK_RESP_PARAMS, out rcol) == 0 && rcol != null) {
                    uint n = 0;
                    rcol.GetCount(ref n);
                    for (uint i = 0; i < n; i++) {
                        var pv = new PROPVARIANT();
                        if (rcol.GetAt(i, ref pv) == 0) outList.Add(pv.ulVal);
                    }
                }
                return outList.ToArray();
            } finally {
                SafeRelease(rcol);
                SafeRelease(res);
                SafeRelease(opParams);
                SafeRelease(p);
            }
        }

        byte[] ExecRead(uint opcode, params uint[] ps) {
            ITurboPortableDeviceValues p = null, res = null, ep = null, eres = null;
            ITurboPropVariantCollection opParams = null;
            try {
                p = NewTurboVals();
                opParams = MakeParams(ps);
                p.SetGuidValue(ref PK_CMD_CAT, ref CAT_MTPEXT);
                p.SetUnsignedIntegerValue(ref PK_CMD_ID, CMD_EXEC_READ);
                p.SetUnsignedIntegerValue(ref PK_OP_CODE, opcode);
                p.SetIPortableDevicePropVariantCollectionValue(ref PK_OP_PARAMS, opParams);
                int hr = CheckHr(_dev.SendCommand(0, p, out res), res);
                if (hr < 0) throw new IOException("Kai-MTP read init hr=0x" + hr.ToString("X8"));
                string ctx;
                if (res.GetStringValue(ref PK_XFER_CTX, out ctx) < 0 || string.IsNullOrEmpty(ctx))
                    throw new IOException("Kai-MTP missing read context");
                ulong total = 0;
                res.GetUnsignedLargeIntegerValue(ref PK_TOTAL_SIZE, out total);
                int cap = (int)Math.Min(total, 16UL * 1024UL * 1024UL);
                byte[] outBuf = new byte[cap];
                int outPos = 0;
                IntPtr dummy = EnsureNativeBuf(Math.Max(cap, 4096));
                ulong rem = total;
                while (rem > 0) {
                    uint ask = (uint)Math.Min(rem, (ulong)Math.Max(cap, 4096));
                    ITurboPortableDeviceValues rp = null, rres = null;
                    uint got = 0;
                    try {
                        rp = NewTurboVals();
                        rp.SetGuidValue(ref PK_CMD_CAT, ref CAT_MTPEXT);
                        rp.SetUnsignedIntegerValue(ref PK_CMD_ID, CMD_READ_DATA);
                        rp.SetStringValue(ref PK_XFER_CTX, ctx);
                        rp.SetUnsignedIntegerValue(ref PK_TO_READ, ask);
                        rp.SetBufferValue(ref PK_XFER_DATA, dummy, ask);
                        hr = CheckHr(_dev.SendCommand(0, rp, out rres), rres);
                        if (hr < 0) throw new IOException("Kai-MTP read data hr=0x" + hr.ToString("X8"));
                        IntPtr ptr;
                        uint cb;
                        if (rres.GetBufferValue(ref PK_XFER_DATA, out ptr, out cb) < 0)
                            throw new IOException("Kai-MTP read buffer missing");
                        got = cb;
                        rres.GetUnsignedIntegerValue(ref PK_BYTES_READ, out got);
                        if (got > cb) got = cb;
                        if (outPos + (int)got > outBuf.Length) got = (uint)(outBuf.Length - outPos);
                        try {
                            if (got > 0) {
                                Marshal.Copy(ptr, outBuf, outPos, (int)got);
                                outPos += (int)got;
                            }
                        } finally {
                            if (ptr != IntPtr.Zero) Marshal.FreeCoTaskMem(ptr);
                        }
                    } finally {
                        SafeRelease(rres);
                        SafeRelease(rp);
                    }
                    if (got == 0) break;
                    rem -= got;
                }
                ep = NewTurboVals();
                ep.SetGuidValue(ref PK_CMD_CAT, ref CAT_MTPEXT);
                ep.SetUnsignedIntegerValue(ref PK_CMD_ID, CMD_END_XFER);
                ep.SetStringValue(ref PK_XFER_CTX, ctx);
                hr = CheckHr(_dev.SendCommand(0, ep, out eres), eres);
                if (hr < 0) throw new IOException("Kai-MTP read end hr=0x" + hr.ToString("X8"));
                uint rc = 0;
                eres.GetUnsignedIntegerValue(ref PK_RESP_CODE, out rc);
                if (rc != RC_OK) throw new IOException("Kai-MTP read failed: " + DescribeRc(rc));
                if (outPos < outBuf.Length) Array.Resize(ref outBuf, outPos);
                return outBuf;
            } finally {
                SafeRelease(eres);
                SafeRelease(ep);
                SafeRelease(res);
                SafeRelease(opParams);
                SafeRelease(p);
            }
        }

        void ExecWriteBytes(uint opcode, byte[] data, params uint[] ps) {
            ITurboPortableDeviceValues p = null, res = null, ep = null, eres = null;
            ITurboPropVariantCollection opParams = null;
            try {
                p = NewTurboVals();
                opParams = MakeParams(ps);
                p.SetGuidValue(ref PK_CMD_CAT, ref CAT_MTPEXT);
                p.SetUnsignedIntegerValue(ref PK_CMD_ID, CMD_EXEC_WRITE);
                p.SetUnsignedIntegerValue(ref PK_OP_CODE, opcode);
                p.SetIPortableDevicePropVariantCollectionValue(ref PK_OP_PARAMS, opParams);
                p.SetUnsignedLargeIntegerValue(ref PK_TOTAL_SIZE, (ulong)data.Length);
                int hr = CheckHr(_dev.SendCommand(0, p, out res), res);
                if (hr < 0) throw new IOException("Kai-MTP write init hr=0x" + hr.ToString("X8"));
                string ctx;
                if (res.GetStringValue(ref PK_XFER_CTX, out ctx) < 0 || string.IsNullOrEmpty(ctx))
                    throw new IOException("Kai-MTP missing write context");
                GCHandle dataPin = new GCHandle();
                try {
                    IntPtr dataPtr = IntPtr.Zero;
                    if (data.Length > 0) {
                        dataPin = GCHandle.Alloc(data, GCHandleType.Pinned);
                        dataPtr = dataPin.AddrOfPinnedObject();
                    }
                    int pos = 0;
                    while (pos < data.Length) {
                        int n = Math.Min((int)_maxSliceSz, data.Length - pos);
                        IntPtr slicePtr = new IntPtr(dataPtr.ToInt64() + pos);
                        ITurboPortableDeviceValues wp = null, wres = null;
                        try {
                            wp = NewTurboVals();
                            wp.SetGuidValue(ref PK_CMD_CAT, ref CAT_MTPEXT);
                            wp.SetUnsignedIntegerValue(ref PK_CMD_ID, CMD_WRITE_DATA);
                            wp.SetStringValue(ref PK_XFER_CTX, ctx);
                            wp.SetBufferValue(ref PK_XFER_DATA, slicePtr, (uint)n);
                            wp.SetUnsignedIntegerValue(ref PK_TO_WRITE, (uint)n);
                            hr = CheckHr(_dev.SendCommand(0, wp, out wres), wres);
                            if (hr < 0) throw new IOException("Kai-MTP write data hr=0x" + hr.ToString("X8"));
                            uint written = (uint)n;
                            wres.GetUnsignedIntegerValue(ref PK_BYTES_WRITTEN, out written);
                            if (written == 0) throw new IOException("Kai-MTP zero bytes written");
                            pos += (int)written;
                        } finally {
                            SafeRelease(wres);
                            SafeRelease(wp);
                        }
                    }
                } finally {
                    if (dataPin.IsAllocated) dataPin.Free();
                }
                ep = NewTurboVals();
                ep.SetGuidValue(ref PK_CMD_CAT, ref CAT_MTPEXT);
                ep.SetUnsignedIntegerValue(ref PK_CMD_ID, CMD_END_XFER);
                ep.SetStringValue(ref PK_XFER_CTX, ctx);
                hr = CheckHr(_dev.SendCommand(0, ep, out eres), eres);
                if (hr < 0) throw new IOException("Kai-MTP write end hr=0x" + hr.ToString("X8"));
                uint rc = 0;
                eres.GetUnsignedIntegerValue(ref PK_RESP_CODE, out rc);
                if (rc != RC_OK) throw new IOException("Kai-MTP write failed: " + DescribeRc(rc));
            } finally {
                SafeRelease(eres);
                SafeRelease(ep);
                SafeRelease(res);
                SafeRelease(opParams);
                SafeRelease(p);
            }
        }

        void WriteChunkStream(int slot, long fileOffset, FileStream fs, int len,
                              PinnedIoBuffers io, ProgressState prog, string displayRelName) {
            ulong o = (ulong)fileOffset;
            ITurboPortableDeviceValues p = null, res = null, ep = null, eres = null;
            ITurboPropVariantCollection opParams = null;
            try {
                p = NewTurboVals();
                opParams = MakeParams((uint)slot, (uint)(o & 0xFFFFFFFFUL), (uint)(o >> 32), (uint)len);
                p.SetGuidValue(ref PK_CMD_CAT, ref CAT_MTPEXT);
                p.SetUnsignedIntegerValue(ref PK_CMD_ID, CMD_EXEC_WRITE);
                p.SetUnsignedIntegerValue(ref PK_OP_CODE, OP_WRITE_CHUNK);
                p.SetIPortableDevicePropVariantCollectionValue(ref PK_OP_PARAMS, opParams);
                p.SetUnsignedLargeIntegerValue(ref PK_TOTAL_SIZE, (ulong)len);

                int hr = CheckHr(_dev.SendCommand(0, p, out res), res);
                if (hr < 0) throw new IOException("Kai-MTP USB write init hr=0x" + hr.ToString("X8"));

                string ctx;
                if (res.GetStringValue(ref PK_XFER_CTX, out ctx) < 0 || string.IsNullOrEmpty(ctx))
                    throw new IOException("Kai-MTP missing transfer context");

                int sliceSz = (int)Math.Min((ulong)_maxSliceSz, (ulong)Math.Min(io.BufA.Length, len));
                if (sliceSz < 1) sliceSz = 1;

                fs.Seek(fileOffset, SeekOrigin.Begin);
                Func<byte[], int, int> readExact = (dst, want) => {
                    int g = 0;
                    while (g < want) {
                        int r = fs.Read(dst, g, want - g);
                        if (r <= 0) throw new EndOfStreamException();
                        g += r;
                    }
                    return g;
                };

                int pos = 0;
                byte[] curBuf = io.BufA, nextBuf = io.BufB;
                IntPtr curPtr = io.PtrA, nextPtr = io.PtrB;
                int curN = Math.Min(sliceSz, len);
                readExact(curBuf, curN);

                while (pos < len) {
                    int nextPos = pos + curN;
                    int nextN = nextPos < len ? Math.Min(sliceSz, len - nextPos) : 0;
                    Task<int> prefetch = nextN > 0 ? Task.Run(() => readExact(nextBuf, nextN)) : null;

                    int sentInSlice = 0;
                    try {
                        while (sentInSlice < curN) {
                            int n = Math.Min(sliceSz, curN - sentInSlice);
                            IntPtr slicePtr = new IntPtr(curPtr.ToInt64() + sentInSlice);
                            ITurboPortableDeviceValues wp = null, wres = null;
                            try {
                                wp = NewTurboVals();
                                wp.SetGuidValue(ref PK_CMD_CAT, ref CAT_MTPEXT);
                                wp.SetUnsignedIntegerValue(ref PK_CMD_ID, CMD_WRITE_DATA);
                                wp.SetStringValue(ref PK_XFER_CTX, ctx);
                                wp.SetBufferValue(ref PK_XFER_DATA, slicePtr, (uint)n);
                                wp.SetUnsignedIntegerValue(ref PK_TO_WRITE, (uint)n);

                                hr = CheckHr(_dev.SendCommand(0, wp, out wres), wres);
                                if (hr < 0 && sliceSz > 2 * 1024 * 1024 && pos == 0 && sentInSlice == 0) {
                                    _maxSliceSz = 2u * 1024u * 1024u;
                                    sliceSz = (int)_maxSliceSz;
                                    continue;
                                }
                                if (hr < 0) throw new IOException("Kai-MTP USB write data hr=0x" + hr.ToString("X8"));
                                uint written = (uint)n;
                                wres.GetUnsignedIntegerValue(ref PK_BYTES_WRITTEN, out written);
                                if (written == 0) throw new IOException("Kai-MTP zero bytes written");
                                sentInSlice += (int)written;
                                LastTransferredBytes += written;
                                if (prog != null) {
                                    prog.DoneBytes += written;
                                    prog.Report(displayRelName, false);
                                }
                            } finally {
                                SafeRelease(wres);
                                SafeRelease(wp);
                            }
                        }
                    } finally {
                        if (prefetch != null) { try { prefetch.Wait(); } catch {} }
                    }

                    pos = nextPos;
                    if (prefetch != null) {
                        curN = prefetch.Result;
                        byte[] tmp = curBuf; curBuf = nextBuf; nextBuf = tmp;
                        IntPtr tmpPtr = curPtr; curPtr = nextPtr; nextPtr = tmpPtr;
                    }
                }

                ep = NewTurboVals();
                ep.SetGuidValue(ref PK_CMD_CAT, ref CAT_MTPEXT);
                ep.SetUnsignedIntegerValue(ref PK_CMD_ID, CMD_END_XFER);
                ep.SetStringValue(ref PK_XFER_CTX, ctx);
                hr = CheckHr(_dev.SendCommand(0, ep, out eres), eres);
                if (hr < 0) throw new IOException("Kai-MTP USB write end hr=0x" + hr.ToString("X8"));
                uint rc = 0;
                eres.GetUnsignedIntegerValue(ref PK_RESP_CODE, out rc);
                if (rc != RC_OK) throw new IOException("Kai-MTP USB write failed: " + DescribeRc(rc));
            } finally {
                SafeRelease(eres);
                SafeRelease(ep);
                SafeRelease(res);
                SafeRelease(opParams);
                SafeRelease(p);
            }
        }

        public void SetPath(string remotePath) {
            string p = "/" + (remotePath ?? "").Replace('\\', '/').Trim('/');
            ExecWriteBytes(OP_SET_PATH, Encoding.UTF8.GetBytes(p));
        }

        public void Mkdir(string remoteDir) {
            SetPath(remoteDir);
            ExecNoData(OP_MKDIR);
        }

        public void Delete(string remotePath) {
            SetPath(remotePath);
            ExecNoData(OP_DELETE);
        }

        public int OpenWriteSlot(string remoteFile, long totalSize) {
            SetPath(remoteFile);
            ulong t = (ulong)Math.Max(0L, totalSize);
            try {
                uint[] r = ExecNoData(OP_OPEN, 0u, (uint)(t & 0xFFFFFFFFUL), (uint)(t >> 32));
                return r.Length >= 1 ? (int)r[0] : -1;
            } catch (IOException ex) {
                // If an old directory (e.g. FAT32 split romfs.bin/) occupies the file path, remove it and retry once
                if (ex.Message.Contains("0x200F")) {
                    try { Delete(remoteFile); } catch {}
                    SetPath(remoteFile);
                    uint[] r = ExecNoData(OP_OPEN, 0u, (uint)(t & 0xFFFFFFFFUL), (uint)(t >> 32));
                    return r.Length >= 1 ? (int)r[0] : -1;
                }
                throw;
            }
        }

        public void CommitSlot(int slot) { ExecNoData(OP_COMMIT, (uint)slot); }
        public void AbortSlot(int slot)  { try { ExecNoData(OP_ABORT, (uint)slot); } catch {} }

        public void UploadFile(string remoteFile, string localFile, PinnedIoBuffers io, ProgressState prog, string displayRelName) {
            FileInfo fi = new FileInfo(localFile);
            long total = fi.Length;
            int chunkSz = IsUsb3 ? (64 * 1024 * 1024) : (8 * 1024 * 1024);
            int slot = OpenWriteSlot(remoteFile, total);
            if (slot < 0) throw new IOException("Kai-MTP failed to open write slot for " + remoteFile);
            bool committed = false;
            try {
                if (total > 0) {
                    using (var fs = new FileStream(localFile, FileMode.Open, FileAccess.Read, FileShare.Read, 1024 * 1024, FileOptions.SequentialScan)) {
                        long off = 0;
                        while (off < total) {
                            int take = (int)Math.Min((long)chunkSz, total - off);
                            WriteChunkStream(slot, off, fs, take, io, prog, displayRelName);
                            off += take;
                        }
                    }
                }
                CommitSlot(slot);
                committed = true;
            } finally {
                if (!committed) AbortSlot(slot);
            }
        }

        public void Dispose() {
            if (_dev != null) {
                try { _dev.Close(); } catch {}
                SafeRelease(_dev);
                _dev = null;
            }
            if (_nativeBuf != IntPtr.Zero) {
                Marshal.FreeHGlobal(_nativeBuf);
                _nativeBuf = IntPtr.Zero;
                _nativeCap = 0;
            }
        }
    }

    public static void Upload(string shellStoragePath, string relPath, string localFile, string destName, string progressLabel) {
        LastTransferredBytes = 0;
        UsedTurbo = false;
        FileInfo fi = new FileInfo(localFile);
        string name = string.IsNullOrEmpty(destName) ? Path.GetFileName(localFile) : destName;
        string baseRel = (relPath ?? "").Replace('\\', '/').Trim('/');
        string remoteFile = string.IsNullOrEmpty(baseRel) ? ("/" + name) : ("/" + baseRel + "/" + name);

        using (var turbo = KaiMtpTurboSession.TryOpen(shellStoragePath)) {
            if (turbo != null) {
                UsedTurbo = true;
                if (turbo.SdFree >= 0 && fi.Length > turbo.SdFree) {
                    throw new IOException(string.Format(CultureInfo.InvariantCulture,
                        "Not enough free space on Switch 2 SD card (need {0:0.00} GB, free {1:0.00} GB).",
                        fi.Length / 1073741824.0, turbo.SdFree / 1073741824.0));
                }
                var prog = new ProgressState {
                    TotalBytes = fi.Length,
                    DoneBytes = 0,
                    Label = string.IsNullOrEmpty(progressLabel) ? ("Kai-MTP " + name) : progressLabel,
                    Enabled = fi.Length >= (8L * 1024 * 1024) || (!string.IsNullOrEmpty(progressLabel) && fi.Length >= (1024L * 1024))
                };
                if (prog.Enabled) {
                    Console.WriteLine(string.Format(CultureInfo.InvariantCulture,
                        "      [MTP] Kai-MTP v{0} Turbo active ({1}, {2} MiB chunks / 4 MiB DMA) \u2014 uploading {3} ({4:0.00} GB)...",
                        turbo.Version, turbo.IsUsb3 ? "USB 3.0 SuperSpeed" : "USB 2.0 High-Speed",
                        turbo.IsUsb3 ? 64 : 8, name, fi.Length / 1073741824.0));
                    Console.Out.Flush();
                    prog.Report(name, true);
                }
                if (!string.IsNullOrEmpty(baseRel)) turbo.Mkdir("/" + baseRel);
                using (var io = new PinnedIoBuffers(4 * 1024 * 1024)) {
                    turbo.UploadFile(remoteFile, localFile, io, prog, name);
                }
                if (prog.Enabled) prog.Report(name, true);
                return;
            }
        }

        IPortableDevice dev = null;
        IPortableDeviceContent content = null;
        IPortableDeviceProperties props = null;
        IPortableDeviceKeyCollection childKeys = null;
        try {
            string storageId = OpenStorage(shellStoragePath, out dev, out content, out props);
            childKeys = BuildChildKeys();
            var childCache = new Dictionary<string, Dictionary<string, ChildEntry>>(StringComparer.OrdinalIgnoreCase);
            var dirIdCache = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            string targetDirId = EnsureFolderPath(content, props, childKeys, storageId, relPath, childCache, dirIdCache);
            var prog = new ProgressState {
                TotalBytes = fi.Length,
                DoneBytes = 0,
                Label = string.IsNullOrEmpty(progressLabel) ? ("MTP upload " + name) : progressLabel,
                Enabled = fi.Length >= (8L * 1024 * 1024) || (!string.IsNullOrEmpty(progressLabel) && fi.Length >= (1024L * 1024))
            };
            if (prog.Enabled) {
                Console.WriteLine(string.Format(CultureInfo.InvariantCulture, "      [MTP] Uploading {0} ({1:0.00} GB)...", name, fi.Length / 1073741824.0));
                Console.Out.Flush();
                prog.Report(name, true);
            }
            UploadOneFile(content, props, childKeys, targetDirId, localFile, name, childCache, prog, name);
            if (prog.Enabled) prog.Report(name, true);
        } finally {
            SafeRelease(childKeys);
            SafeRelease(props);
            SafeRelease(content);
            SafeRelease(dev);
        }
    }

    class TreeFileItem {
        public string FullPath;
        public string RelDir;
        public string RelDisplay;
        public long Size;
    }

    public static void UploadTree(string shellStoragePath, string relPath, string localDir, string progressLabel) {
        LastTransferredBytes = 0;
        UsedTurbo = false;
        string rootFull = Path.GetFullPath(localDir).TrimEnd('\\', '/');
        var files = new List<TreeFileItem>();
        var dirs = new List<string>();
        long totalBytes = 0;

        foreach (string d in Directory.GetDirectories(rootFull, "*", SearchOption.AllDirectories)) {
            string rel = d.Substring(rootFull.Length).TrimStart('\\', '/').Replace('\\', '/');
            if (!string.IsNullOrEmpty(rel)) dirs.Add(rel);
        }
        dirs.Sort((a, b) => {
            int da = CountChar(a, '/');
            int db = CountChar(b, '/');
            if (da != db) return da.CompareTo(db);
            return StringComparer.OrdinalIgnoreCase.Compare(a, b);
        });
        foreach (string f in Directory.GetFiles(rootFull, "*", SearchOption.AllDirectories)) {
            FileInfo fi = new FileInfo(f);
            string rel = f.Substring(rootFull.Length).TrimStart('\\', '/').Replace('\\', '/');
            int slash = rel.LastIndexOf('/');
            string relDir = slash >= 0 ? rel.Substring(0, slash) : "";
            files.Add(new TreeFileItem {
                FullPath = f,
                RelDir = relDir,
                RelDisplay = rel,
                Size = fi.Length
            });
            totalBytes += fi.Length;
        }
        // Upload small metadata/ExeFS files first, huge RomFS/AOC images last
        files.Sort((a, b) => {
            bool aBig = a.Size >= (64L * 1024 * 1024);
            bool bBig = b.Size >= (64L * 1024 * 1024);
            if (aBig != bBig) return aBig ? 1 : -1;
            return StringComparer.OrdinalIgnoreCase.Compare(a.RelDisplay, b.RelDisplay);
        });

        string baseRel = (relPath ?? "").Replace('\\', '/').Trim('/');

        using (var turbo = KaiMtpTurboSession.TryOpen(shellStoragePath)) {
            if (turbo != null) {
                UsedTurbo = true;
                if (turbo.SdFree >= 0 && totalBytes > turbo.SdFree) {
                    throw new IOException(string.Format(CultureInfo.InvariantCulture,
                        "Not enough free space on Switch 2 SD card (need {0:0.00} GB, free {1:0.00} GB).",
                        totalBytes / 1073741824.0, turbo.SdFree / 1073741824.0));
                }
                Console.WriteLine(string.Format(CultureInfo.InvariantCulture,
                    "      [MTP] Kai-MTP v{0} Turbo active! Link: {1} ({2} MiB chunks / 4 MiB double-buffered WPD DMA)",
                    turbo.Version, turbo.IsUsb3 ? "USB 3.0 SuperSpeed" : "USB 2.0 High-Speed", turbo.IsUsb3 ? 64 : 8));
                Console.Out.Flush();

                if (!string.IsNullOrEmpty(baseRel)) turbo.Mkdir("/" + baseRel);
                foreach (string d in dirs) {
                    string fullRel = string.IsNullOrEmpty(baseRel) ? d : (baseRel + "/" + d);
                    turbo.Mkdir("/" + fullRel);
                }

                var prog = new ProgressState {
                    TotalBytes = totalBytes,
                    DoneBytes = 0,
                    Label = string.IsNullOrEmpty(progressLabel) ? "Kai-MTP upload" : progressLabel,
                    Enabled = totalBytes >= (1024L * 1024)
                };
                if (prog.Enabled) prog.Report("", true);

                using (var io = new PinnedIoBuffers(4 * 1024 * 1024)) {
                    for (int i = 0; i < files.Count; i++) {
                        var item = files[i];
                        string remoteFile = string.IsNullOrEmpty(baseRel)
                            ? ("/" + item.RelDisplay)
                            : ("/" + baseRel + "/" + item.RelDisplay);
                        if (item.Size >= (32L * 1024 * 1024)) {
                            Console.WriteLine(string.Format(CultureInfo.InvariantCulture, "      [MTP] Uploading {0} ({1:0.00} GB)...", item.RelDisplay, item.Size / 1073741824.0));
                            Console.Out.Flush();
                        }
                        turbo.UploadFile(remoteFile, item.FullPath, io, prog, item.RelDisplay);
                        if (prog.Enabled && (i == files.Count - 1 || item.Size >= (32L * 1024 * 1024))) {
                            prog.Report(item.RelDisplay, true);
                        }
                    }
                }
                Console.WriteLine(string.Format(CultureInfo.InvariantCulture, "      [MTP] Uploaded {0} file(s) ({1:0.00} GB) to /{2} via Kai-MTP Turbo", files.Count, totalBytes / 1073741824.0, baseRel));
                Console.Out.Flush();
                return;
            }
        }

        IPortableDevice dev = null;
        IPortableDeviceContent content = null;
        IPortableDeviceProperties props = null;
        IPortableDeviceKeyCollection childKeys = null;
        try {
            string storageId = OpenStorage(shellStoragePath, out dev, out content, out props);
            childKeys = BuildChildKeys();
            var childCache = new Dictionary<string, Dictionary<string, ChildEntry>>(StringComparer.OrdinalIgnoreCase);
            var dirIdCache = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            string baseDirId = EnsureFolderPath(content, props, childKeys, storageId, baseRel, childCache, dirIdCache);

            foreach (string d in dirs) {
                string fullRel = string.IsNullOrEmpty(baseRel) ? d : (baseRel + "/" + d);
                EnsureFolderPath(content, props, childKeys, storageId, fullRel, childCache, dirIdCache);
            }

            var prog = new ProgressState {
                TotalBytes = totalBytes,
                DoneBytes = 0,
                Label = string.IsNullOrEmpty(progressLabel) ? "MTP upload" : progressLabel,
                Enabled = totalBytes >= (1024L * 1024)
            };
            if (prog.Enabled) prog.Report("", true);

            for (int i = 0; i < files.Count; i++) {
                var item = files[i];
                string fullRelDir = string.IsNullOrEmpty(item.RelDir)
                    ? baseRel
                    : (string.IsNullOrEmpty(baseRel) ? item.RelDir : (baseRel + "/" + item.RelDir));
                string parentId = string.IsNullOrEmpty(item.RelDir)
                    ? baseDirId
                    : EnsureFolderPath(content, props, childKeys, storageId, fullRelDir, childCache, dirIdCache);
                if (item.Size >= (32L * 1024 * 1024)) {
                    Console.WriteLine(string.Format(CultureInfo.InvariantCulture, "      [MTP] Uploading {0} ({1:0.00} GB)...", item.RelDisplay, item.Size / 1073741824.0));
                    Console.Out.Flush();
                }
                UploadOneFile(content, props, childKeys, parentId, item.FullPath, null, childCache, prog, item.RelDisplay);
                if (prog.Enabled && (i == files.Count - 1 || item.Size >= (32L * 1024 * 1024))) {
                    prog.Report(item.RelDisplay, true);
                }
            }
            Console.WriteLine(string.Format(CultureInfo.InvariantCulture, "      [MTP] Uploaded {0} file(s) ({1:0.00} GB) to /{2}", files.Count, totalBytes / 1073741824.0, baseRel));
            Console.Out.Flush();
        } finally {
            SafeRelease(childKeys);
            SafeRelease(props);
            SafeRelease(content);
            SafeRelease(dev);
        }
    }
}
'@
  if (-not ([System.Management.Automation.PSTypeName]'MtpWpdPush').Type) {
    $loaded = $false
    try {
      $sha = [System.Security.Cryptography.SHA256]::Create()
      try {
        $hashBytes = $sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($csCode))
      } finally {
        $sha.Dispose()
      }
      $hash12 = ([System.BitConverter]::ToString($hashBytes).Replace('-', '').ToLowerInvariant()).Substring(0, 12)
      $userHome = if ($env:USERPROFILE) { $env:USERPROFILE } else { [Environment]::GetFolderPath('UserProfile') }
      $cacheDir = Join-Path $userHome '.kaivesper-prep'
      $dllPath = Join-Path $cacheDir ("mtp-wpd-" + $hash12 + ".dll")
      if (-not (Test-Path -LiteralPath $dllPath -PathType Leaf)) {
        New-Item -ItemType Directory -Force -Path $cacheDir | Out-Null
        $tmpDll = Join-Path $cacheDir ("mtp-wpd-" + $hash12 + "." + $PID + ".tmp.dll")
        try {
          Add-Type -TypeDefinition $csCode -Language CSharp -OutputAssembly $tmpDll
          if (-not (Test-Path -LiteralPath $dllPath -PathType Leaf)) {
            Move-Item -LiteralPath $tmpDll -Destination $dllPath -Force
          }
        } finally {
          if (Test-Path -LiteralPath $tmpDll) {
            Remove-Item -LiteralPath $tmpDll -Force -ErrorAction SilentlyContinue
          }
        }
      }
      if (Test-Path -LiteralPath $dllPath -PathType Leaf) {
        Add-Type -Path $dllPath
        $loaded = ($null -ne ([System.Management.Automation.PSTypeName]'MtpWpdPush').Type)
      }
    } catch {
      $loaded = $false
    }
    if (-not $loaded) {
      Add-Type -TypeDefinition $csCode -Language CSharp
    }
  }
  if ($Action -eq 'push') {
    try {
      [MtpWpdPush]::Upload($StoragePath, $RelPath, $SrcFile, $DestName, $ProgressLabel)
    } catch {
      if ([MtpWpdPush]::LastTransferredBytes -gt 0 -or [MtpWpdPush]::UsedTurbo) { throw }
      # Fallback: ensure parent folder exists via Shell NewFolder (handles MTP servers rejecting WPD mkdir), then retry upload
      Navigate-RelFolder $storageFolder $RelPath $true | Out-Null
      [MtpWpdPush]::Upload($StoragePath, $RelPath, $SrcFile, $DestName, $ProgressLabel)
    }
  } else {
    try {
      [MtpWpdPush]::UploadTree($StoragePath, $RelPath, $SrcDir, $ProgressLabel)
    } catch {
      if ([MtpWpdPush]::LastTransferredBytes -gt 0 -or [MtpWpdPush]::UsedTurbo) { throw }
      Navigate-RelFolder $storageFolder $RelPath $true | Out-Null
      [MtpWpdPush]::UploadTree($StoragePath, $RelPath, $SrcDir, $ProgressLabel)
    }
  }
  Write-Output 'OK'
  exit 0
}
