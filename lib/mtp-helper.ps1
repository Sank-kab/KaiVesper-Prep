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

  # Windows Shell CopyHere/IFileOperation silently aborts on MTP/WPD for non-media files (.nro, sdk, .ips32)
  # and skips overwriting existing files when FOF_SILENT is set.
  # Use native Windows Portable Devices (WPD) COM API (IPortableDeviceContent) directly!
  $csCode = @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;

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

    [ComImport, Guid("7f6d695c-03df-4439-a809-59266beee3a6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IPortableDeviceProperties {
        void GetSupportedProperties([MarshalAs(UnmanagedType.LPWStr)] string pszObjectID, out IntPtr ppKeys);
        void GetPropertyAttributes([MarshalAs(UnmanagedType.LPWStr)] string pszObjectID, ref PROPERTYKEY Key, out IPortableDeviceValues ppAttributes);
        void GetValues([MarshalAs(UnmanagedType.LPWStr)] string pszObjectID, IntPtr pKeys, out IPortableDeviceValues ppValues);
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

    static IPortableDeviceValues NewValues() {
        return (IPortableDeviceValues)Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("0c15d503-d017-47ce-9016-7b3f978721cc")));
    }

    static string PickDeviceId(string shellStoragePath) {
        var mgr = (IPortableDeviceManager)Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("0af10cec-2ecd-4b92-9581-34f6ae0637f3")));
        uint count = 0;
        mgr.GetDevices(null, ref count);
        if (count == 0) throw new Exception("No WPD/MTP device connected.");
        string[] devs = new string[count];
        mgr.GetDevices(devs, ref count);
        if (count == 1) return devs[0];
        string lowerHint = (shellStoragePath ?? "").ToLowerInvariant();
        foreach (string d in devs) {
            string ld = (d ?? "").ToLowerInvariant();
            if (ld.Contains("vid_057e") && lowerHint.Contains("vid_057e")) return d;
            if (ld.Contains("ounce-mtp")) return d;
        }
        return devs[0];
    }

    static bool IsFolderObject(IPortableDeviceProperties props, string objId) {
        try {
            IPortableDeviceValues vals;
            props.GetValues(objId, IntPtr.Zero, out vals);
            Guid ct;
            var kc = WPD_OBJECT_CONTENT_TYPE;
            vals.GetGuidValue(ref kc, out ct);
            if (ct == WPD_CONTENT_TYPE_FOLDER) return true;
        } catch {}
        try {
            IPortableDeviceValues vals;
            props.GetValues(objId, IntPtr.Zero, out vals);
            Guid fmt;
            var kf = WPD_OBJECT_FORMAT;
            vals.GetGuidValue(ref kf, out fmt);
            if (fmt == WPD_OBJECT_FORMAT_ASSOCIATION) return true;
        } catch {}
        return false;
    }

    static void DeleteObjectById(IPortableDeviceContent content, string objId) {
        var col = (IPortableDevicePropVariantCollection)Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("08a99e2f-6d6d-4b80-af5a-baf2bcbe4cb9")));
        PROPVARIANT pv = new PROPVARIANT();
        pv.vt = 31; // VT_LPWSTR
        pv.ptrVal = Marshal.StringToCoTaskMemUni(objId);
        col.Add(ref pv);
        Marshal.FreeCoTaskMem(pv.ptrVal);
        IPortableDevicePropVariantCollection res;
        content.Delete(0, col, out res);
    }

    static string FindChildByName(IPortableDeviceContent content, IPortableDeviceProperties props, string parentId, string wantedName) {
        IEnumPortableDeviceObjectIDs en;
        content.EnumObjects(0, parentId, null, out en);
        string[] ids = new string[64];
        while (true) {
            uint fetched = 0;
            int hr = en.Next(64, ids, out fetched);
            if (fetched == 0) break;
            for (int i = 0; i < fetched; i++) {
                IPortableDeviceValues vals;
                props.GetValues(ids[i], IntPtr.Zero, out vals);
                string nm = null;
                try { var k = WPD_OBJECT_ORIGINAL_FILE_NAME; vals.GetStringValue(ref k, out nm); } catch {}
                if (string.IsNullOrEmpty(nm)) {
                    try { var k = WPD_OBJECT_NAME; vals.GetStringValue(ref k, out nm); } catch {}
                }
                if (nm != null && nm.Equals(wantedName, StringComparison.OrdinalIgnoreCase)) return ids[i];
            }
            if (hr != 0) break;
        }
        return null;
    }

    public static void Upload(string shellStoragePath, string relPath, string localFile) {
        string pnpId = PickDeviceId(shellStoragePath);
        IPortableDevice dev = (IPortableDevice)Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("f7c0039a-4762-488a-b4b3-760ef9a1ba9b")));
        dev.Open(pnpId, NewValues());
        IPortableDeviceContent content;
        dev.Content(out content);
        IPortableDeviceProperties props;
        content.Properties(out props);

        IEnumPortableDeviceObjectIDs stEn;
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

        foreach (string seg in (relPath ?? "").Split(new[] {'/', '\\'}, StringSplitOptions.RemoveEmptyEntries)) {
            string nextId = FindChildByName(content, props, curId, seg);
            if (nextId != null && !IsFolderObject(props, nextId)) {
                // Clean up bogus non-folder object with same name (e.g. from older WPD mkdir without ASSOCIATION format)
                DeleteObjectById(content, nextId);
                nextId = null;
            }
            if (nextId == null) {
                IPortableDeviceValues fvals = NewValues();
                var kp = WPD_OBJECT_PARENT_ID; fvals.SetStringValue(ref kp, curId);
                var kn = WPD_OBJECT_NAME; fvals.SetStringValue(ref kn, seg);
                var ko = WPD_OBJECT_ORIGINAL_FILE_NAME; fvals.SetStringValue(ref ko, seg);
                var kc = WPD_OBJECT_CONTENT_TYPE; Guid g = WPD_CONTENT_TYPE_FOLDER; fvals.SetGuidValue(ref kc, ref g);
                var kf = WPD_OBJECT_FORMAT; Guid gf = WPD_OBJECT_FORMAT_ASSOCIATION; fvals.SetGuidValue(ref kf, ref gf);
                content.CreateObjectWithPropertiesOnly(fvals, out nextId);
                string resolved = FindChildByName(content, props, curId, seg);
                if (!string.IsNullOrEmpty(resolved)) nextId = resolved;
            }
            curId = nextId;
        }

        string fileName = Path.GetFileName(localFile);
        string existingId = FindChildByName(content, props, curId, fileName);
        if (existingId != null) {
            DeleteObjectById(content, existingId);
        }

        FileInfo fi = new FileInfo(localFile);
        IPortableDeviceValues vals = NewValues();
        var kParent = WPD_OBJECT_PARENT_ID; vals.SetStringValue(ref kParent, curId);
        var kSize = WPD_OBJECT_SIZE; vals.SetUnsignedLargeIntegerValue(ref kSize, (ulong)fi.Length);
        var kOrig = WPD_OBJECT_ORIGINAL_FILE_NAME; vals.SetStringValue(ref kOrig, fileName);
        var kName = WPD_OBJECT_NAME; vals.SetStringValue(ref kName, fileName);
        var kType = WPD_OBJECT_CONTENT_TYPE; Guid gFile = WPD_CONTENT_TYPE_GENERIC_FILE; vals.SetGuidValue(ref kType, ref gFile);
        var kFmt = WPD_OBJECT_FORMAT; Guid gFmt = WPD_OBJECT_FORMAT_UNSPECIFIED; vals.SetGuidValue(ref kFmt, ref gFmt);

        IStream outStream;
        uint bufSize = 0;
        string cookie = null;
        content.CreateObjectWithPropertiesAndData(vals, out outStream, ref bufSize, ref cookie);
        int chunkSz = (bufSize > 0 && bufSize <= 4 * 1024 * 1024) ? (int)bufSize : 262144;
        byte[] buf = new byte[chunkSz];
        long total = 0;
        using (FileStream fs = File.OpenRead(localFile)) {
            int n;
            while ((n = fs.Read(buf, 0, buf.Length)) > 0) {
                IntPtr written = Marshal.AllocCoTaskMem(4);
                try {
                    outStream.Write(buf, n, written);
                    total += Marshal.ReadInt32(written);
                } finally {
                    Marshal.FreeCoTaskMem(written);
                }
            }
        }
        outStream.Commit(0);
        Marshal.ReleaseComObject(outStream);
        if (total != fi.Length) {
            throw new Exception(string.Format("Short MTP write for {0}: wrote {1} / {2} bytes", fileName, total, fi.Length));
        }
    }
}
'@
  Add-Type -TypeDefinition $csCode -Language CSharp
  try {
    [MtpWpdPush]::Upload($StoragePath, $RelPath, $SrcFile)
  } catch {
    # Fallback: ensure parent folder exists via Shell NewFolder (handles MTP servers rejecting WPD mkdir), then retry upload
    Navigate-RelFolder $storageFolder $RelPath $true | Out-Null
    [MtpWpdPush]::Upload($StoragePath, $RelPath, $SrcFile)
  }
  Write-Output 'OK'
  exit 0
}
