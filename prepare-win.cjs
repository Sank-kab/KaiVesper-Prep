#!/usr/bin/env node
/* SPDX-License-Identifier: GPL-2.0-only */
/* KaiVesper Prep (Native Windows — ZERO WSL required!)
 * 1) Extracts .nup -> exefs/ (NSOs without main.npdm) + romfs.bin + optional MountTemporaryStorage .ips32
 *    directly into <SD>:\ns2jb-modloader\sw2\<name>\ (or sw1\<name>\ for 01... packages).
 * 2) Installs unencrypted Switch 1 exefs/ + romfs/ (or romfs.bin) directly into <SD>:\ns2jb-modloader\sw1\<name>\
 *    (optionally packing romfs/ -> romfs.bin on PC for instant loading on Switch 2).
 * Host selection is handled directly on-console inside KaiVesper's Hosts tab! */
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const {execFileSync} = require('node:child_process');
const {decodeZbic} = require('./lib/zbic.cjs');
const {scanMtpGames, pullMtpGameExefs, pullMtpTree, pushMtpFile, pushMtpFileStream, pushMtpTreeStream} = require('./lib/win-mtp.cjs');

const ROOT = __dirname;
const LIB_DIR = path.join(ROOT, 'lib');
const MERGE_ROMFS = path.join(LIB_DIR, 'merge_romfs.py');
const VENV_DIR = path.join(os.homedir(), '.kaivesper-prep', 'nup-venv');
const DEFAULT_OUT_BASE = path.join(os.homedir(), '.kaivesper-prep', 'ready');

function fail(msg) { throw new Error(msg); }
function stripQuotes(s) { return String(s || '').trim().replace(/^["']+|["']+$/g, '').trim(); }

function nupEnv() {
  return {
    ...process.env,
    PYTHONUTF8: '1',
    PYTHONIOENCODING: 'utf-8',
    PYTHONDONTWRITEBYTECODE: '1',
    KV_PREP_PROGRESS: '1',
    PYTHONPATH: LIB_DIR + (process.env.PYTHONPATH ? path.delimiter + process.env.PYTHONPATH : '')
  };
}

function validateGameName(gameName) {
  if (!gameName) fail('Enter a profile folder name.');
  if (!/^[A-Za-z0-9._-]+$/.test(gameName) || gameName === '.' || gameName === '..' || gameName.includes('..')) {
    fail('Profile name may only contain letters, digits, dots, hyphens, and underscores (no ".." or ".").');
  }
}

function validateSdDriveLetter(sdDrive) {
  const letter = String(sdDrive || '').replace(/[^A-Za-z]/g, '').toUpperCase();
  if (letter === 'C') fail('Refusing to target system drive C:. Select your MicroSD drive letter.');
  return letter;
}

function resolveWindowsNup() {
  const pyExe = path.join(VENV_DIR, 'Scripts', 'python.exe');
  if (fs.existsSync(pyExe)) {
    return {pyBin: pyExe, pyArgs: [], fromVenv: true};
  }
  try {
    execFileSync('python', ['--version'], {stdio: 'ignore', windowsHide: true, timeout: 4000});
    return {pyBin: 'python', pyArgs: [], fromVenv: false};
  } catch {}
  return {pyBin: 'py', pyArgs: ['-3'], fromVenv: false};
}

const MAX_LZ4_OUTPUT = 256 * 1024 * 1024;

function decompressLz4Block(src, expectedSize) {
  if (!Number.isInteger(expectedSize) || expectedSize < 0 || expectedSize > MAX_LZ4_OUTPUT) {
    fail(`Invalid LZ4 expected output size: ${expectedSize}`);
  }
  const out = Buffer.alloc(expectedSize);
  let i = 0, o = 0, n = src.length;
  while (i < n) {
    const tok = src[i++];
    let ll = tok >> 4;
    if (ll === 15) {
      let b = 255;
      while (b === 255) {
        if (i >= n) fail('Truncated LZ4 literal length');
        b = src[i++];
        ll += b;
        if (o + ll > expectedSize) fail('LZ4 output overflow (literal length)');
      }
    }
    if (i + ll > n) fail('Truncated LZ4 literal data');
    if (o + ll > expectedSize) fail('LZ4 output overflow (literals)');
    src.copy(out, o, i, i + ll); i += ll; o += ll;
    if (i >= n) break;
    if (i + 2 > n) fail('Truncated LZ4 match offset');
    const off = src[i] | (src[i + 1] << 8); i += 2;
    if (off === 0 || off > o) fail(`Invalid LZ4 match offset: ${off} (output pos ${o})`);
    let ml = (tok & 15) + 4;
    if (ml === 19) {
      let b = 255;
      while (b === 255) {
        if (i >= n) fail('Truncated LZ4 match length');
        b = src[i++];
        ml += b;
        if (o + ml > expectedSize) fail('LZ4 output overflow (match length)');
      }
    }
    if (o + ml > expectedSize) fail('LZ4 output overflow (match)');
    for (let k = 0; k < ml; k++) { out[o] = out[o - off]; o++; }
  }
  return out.subarray(0, o);
}

function readNsoSegment(d, segIdx) {
  const flags = d.readUInt32LE(12);
  const foff = d.readUInt32LE(0x10 + segIdx * 16);
  const vaddr = d.readUInt32LE(0x14 + segIdx * 16);
  const usize = d.readUInt32LE(0x18 + segIdx * 16);
  const csize = d.readUInt32LE(0x60 + segIdx * 4);
  let data;
  if (flags & (1 << segIdx)) {
    const rawSeg = d.subarray(foff, foff + csize);
    const isZstd = Boolean((flags & 0x80) || ((flags & 0x40) && rawSeg.length >= 4 && rawSeg.readUInt32LE(0) === 0xfd2fb528));
    if (isZstd) data = decodeZbic(rawSeg, usize);
    else data = decompressLz4Block(rawSeg, usize);
  } else {
    data = d.subarray(foff, foff + usize);
  }
  return {vaddr, usize, data};
}

function readNsoRodata(file) {
  const d = fs.readFileSync(file);
  if (d.length < 0x100 || d.toString('ascii', 0, 4) !== 'NSO0') fail('Invalid NSO file: ' + file);
  const buildId = d.subarray(0x40, 0x60).toString('hex');
  const dynstrOff = d.readUInt32LE(0x90), dynstrSize = d.readUInt32LE(0x94);
  const dynsymOff = d.readUInt32LE(0x98), dynsymSize = d.readUInt32LE(0x9c);
  const roSeg = readNsoSegment(d, 1);
  return {raw: d, buildId, ro: roSeg.data, dynstrOff, dynstrSize, dynsymOff, dynsymSize};
}

function findSdkSymbols(sdkInfo, wantedSet) {
  const found = new Map();
  for (let off = sdkInfo.dynsymOff; off + 24 <= sdkInfo.dynsymOff + sdkInfo.dynsymSize; off += 24) {
    const nameIdx = sdkInfo.ro.readUInt32LE(off);
    const val = Number(sdkInfo.ro.readBigUInt64LE(off + 8));
    const size = Number(sdkInfo.ro.readBigUInt64LE(off + 16));
    if (val <= 0) continue;
    const start = sdkInfo.dynstrOff + nameIdx;
    const end = sdkInfo.ro.indexOf(0, start);
    if (end < 0) continue;
    const name = sdkInfo.ro.subarray(start, end).toString('utf8');
    if (wantedSet.has(name)) {
      found.set(name, {vaddr: val, size});
      if (found.size === wantedSet.size) break;
    }
  }
  return found;
}

function encodeArm64Branch(fromVa, toVa) {
  const diff = toVa - fromVa;
  if ((diff & 3) !== 0 || Math.abs(diff) >= 0x08000000) return null;
  return (0x14000000 | (((diff / 4) & 0x03ffffff) >>> 0)) >>> 0;
}

function encodeArm64Bl(fromVa, toVa) {
  const diff = toVa - fromVa;
  if ((diff & 3) !== 0 || Math.abs(diff) >= 0x08000000) return null;
  return (0x94000000 | (((diff / 4) & 0x03ffffff) >>> 0)) >>> 0;
}

/* Finds the PLT stub VA for an imported symbol (e.g. "malloc") inside an NSO (e.g. sdk). */
function findNsoPltSymbol(rawNso, textSeg, roSeg, targetName) {
  try {
    const dataSeg = readNsoSegment(rawNso, 2);
    const segs = [textSeg, roSeg, dataSeg];
    const r32 = va => {
      for (const s of segs) if (va >= s.vaddr && va + 4 <= s.vaddr + s.data.length) return s.data.readUInt32LE(va - s.vaddr);
      return 0;
    };
    const r64 = va => {
      for (const s of segs) if (va >= s.vaddr && va + 8 <= s.vaddr + s.data.length) return Number(s.data.readBigUInt64LE(va - s.vaddr));
      return 0;
    };
    const rcs = va => {
      for (const s of segs) if (va >= s.vaddr && va < s.vaddr + s.data.length) {
        const st = va - s.vaddr, en = s.data.indexOf(0, st);
        return s.data.subarray(st, en < 0 ? st + 64 : en).toString('utf8');
      }
      return '';
    };
    const modOff = textSeg.data.readUInt32LE(4);
    const dynVa = modOff + (r32(modOff + 4) | 0);
    let strtab = 0, symtab = 0, jmprel = 0, pltrelsz = 0;
    for (let o = 0; o < 0x1000; o += 16) {
      const tag = r64(dynVa + o), val = r64(dynVa + o + 8);
      if (tag === 0) break;
      if (tag === 5) strtab = val;
      else if (tag === 6) symtab = val;
      else if (tag === 23) jmprel = val;
      else if (tag === 2) pltrelsz = val;
    }
    if (!strtab || !symtab || !jmprel || !pltrelsz) return 0;
    let targetGot = 0;
    for (let o = 0; o < pltrelsz; o += 24) {
      const rOff = r64(jmprel + o), rInfo = r64(jmprel + o + 8);
      const symIdx = Math.floor(rInfo / 0x100000000);
      if (rcs(strtab + r32(symtab + symIdx * 24)) === targetName) {
        targetGot = rOff;
        break;
      }
    }
    if (!targetGot) return 0;
    for (let o = 0; o + 16 <= textSeg.data.length; o += 4) {
      const i0 = textSeg.data.readUInt32LE(o), i1 = textSeg.data.readUInt32LE(o + 4);
      if (((i0 & 0x9f00001f) >>> 0) === 0x90000010 && ((i1 & 0xffc003ff) >>> 0) === 0xf9400211) {
        const pc = textSeg.vaddr + o;
        const immlo = (i0 >>> 29) & 3, immhi = (i0 >>> 5) & 0x7ffff;
        let imm = (immhi << 2) | immlo;
        if (imm & 0x100000) imm -= 0x200000;
        const got = (pc & ~0xfff) + imm * 4096 + ((i1 >>> 10) & 0xfff) * 8;
        if (got === targetGot) return pc;
      }
    }
  } catch {}
  return 0;
}

/* Builds a PAC/BTI-aware AArch64 trampoline inside MountTemporaryStorage(const char* name)
 * that redirects it to nn::fs::MountRamDisk(name, buf, size) using a 16 MiB (fallback 4 MiB)
 * userland RAM buffer — 0 FS IPC, 0 NACP TemporaryStorageSize required, works on EVERY Host!
 * pacMode: 'pacib' (pacibsp/retab), 'pacia' (paciasp/retaa), 'bti' (bti c/ret), or 'none' (nop/ret). */
function buildTempStorageRamDiskTrampoline(tempSym, ramDiskVa, allocMemVa, mallocVa, pacMode) {
  if (!tempSym || (tempSym.size && tempSym.size < 128)) return null;
  const base = tempSym.vaddr;
  const blAlloc1 = encodeArm64Bl(base + 0x24, allocMemVa);
  const blAlloc2 = encodeArm64Bl(base + 0x40, allocMemVa);
  const blMalloc = mallocVa ? encodeArm64Bl(base + 0x54, mallocVa) : 0xaa1f03e0; // mov x0, xzr if unavailable
  const blMount  = encodeArm64Bl(base + 0x68, ramDiskVa);
  if (blAlloc1 === null || blAlloc2 === null || blMalloc === null || blMount === null) return null;

  const entryInsn = pacMode === 'pacib' ? 0xd503237f
                  : pacMode === 'pacia' ? 0xd503233f
                  : pacMode === 'bti'   ? 0xd503245f
                  : 0xd503201f;
  const retInsn   = pacMode === 'pacib' ? 0xd65f0fff
                  : pacMode === 'pacia' ? 0xd65f0bff
                  : 0xd65f03c0;

  const insns = [
    entryInsn,                       // +0x00: pacibsp / paciasp / bti c / nop
    0xa9bd7bfd,                      // +0x04: stp x29, x30, [sp, #-0x30]!
    0xa90153f3,                      // +0x08: stp x19, x20, [sp, #0x10]
    0x910003fd,                      // +0x0c: mov x29, sp
    0xaa0003f3,                      // +0x10: mov x19, x0              (mountName)
    0xd2a02014,                      // +0x14: movz x20, #0x100, lsl #16 (16 MiB)
    0xf90013ff,                      // +0x18: str xzr, [sp, #0x20]
    0x910083e0,                      // +0x1c: add x0, sp, #0x20        (&outAddr)
    0xaa1403e1,                      // +0x20: mov x1, x20              (16 MiB)
    blAlloc1,                        // +0x24: bl nn::os::AllocateMemoryBlock
    0x35000060,                      // +0x28: cbnz w0, +0x0c (+0x34)
    0xf94013e1,                      // +0x2c: ldr x1, [sp, #0x20]
    0xb5000181,                      // +0x30: cbnz x1, +0x30 (+0x60 do_mount)
    0xd2a00814,                      // +0x34: movz x20, #0x40, lsl #16 (4 MiB fallback)
    0x910083e0,                      // +0x38: add x0, sp, #0x20
    0xaa1403e1,                      // +0x3c: mov x1, x20
    blAlloc2,                        // +0x40: bl nn::os::AllocateMemoryBlock
    0x35000060,                      // +0x44: cbnz w0, +0x0c (+0x50)
    0xf94013e1,                      // +0x48: ldr x1, [sp, #0x20]
    0xb50000a1,                      // +0x4c: cbnz x1, +0x14 (+0x60 do_mount)
    0xaa1403e0,                      // +0x50: mov x0, x20              (4 MiB)
    blMalloc,                        // +0x54: bl PLT:malloc
    0xaa0003e1,                      // +0x58: mov x1, x0
    0xb40000a1,                      // +0x5c: cbz x1, +0x14 (+0x70 fail_ret0)
    0xaa1303e0,                      // +0x60: mov x0, x19              (do_mount: mountName)
    0xaa1403e2,                      // +0x64: mov x2, x20              (bufferSize)
    blMount,                         // +0x68: bl nn::fs::MountRamDisk
    0x14000002,                      // +0x6c: b +0x08 (+0x74 done)
    0x2a1f03e0,                      // +0x70: mov w0, wzr              (fail_ret0: return 0)
    0xa94153f3,                      // +0x74: ldp x19, x20, [sp, #0x10] (done)
    0xa8c37bfd,                      // +0x78: ldp x29, x30, [sp], #0x30
    retInsn                          // +0x7c: retab / retaa / ret
  ];
  const code = Buffer.alloc(insns.length * 4);
  for (let i = 0; i < insns.length; i++) code.writeUInt32LE(insns[i] >>> 0, i * 4);
  return code;
}

function buildIps32(records) {
  const sorted = [...records].sort((a, b) => a.ipsOffset - b.ipsOffset);
  const parts = [Buffer.from('IPS32', 'ascii')];
  for (const r of sorted) {
    const hdr = Buffer.alloc(6);
    hdr.writeUInt32BE(r.ipsOffset >>> 0, 0);
    hdr.writeUInt16BE(r.code.length, 4);
    parts.push(hdr, r.code);
  }
  parts.push(Buffer.from('EEOF', 'ascii'));
  return Buffer.concat(parts);
}

/* Scans exefs/ (main, subsdk0..9, sdk) and generates a combined IPS32 micro-patch for sdk when needed:
 *  1) Redirects nn::fs::MountTemporaryStorage -> 16 MiB RamDisk (avoids crash on Hosts without temp storage).
 *  2) Optionally redirects nn::fs::MountCacheStorage -> 16 MiB RamDisk (opt-in; off by default because
 *     Stand-in SD Direct Saves persists Cache storage directly to microSD without wasting 16 MiB RAM).
 *  3) Bypasses nn::ngc::ProfanityFilter (BTI-safe) when main/subsdk imports ngc (avoids crash without ngc:u).
 *  4) Tail-calls nn::oe::FinishStartupLogo from an imported nn::oe init hook when the game itself does not
 *     call FinishStartupLogo (dismisses startup logos cleanly on Manual-Logo Hosts, incl. retab/retaa). */
function detectAutoSdkPatches(exefsDir, opts = {}) {
  const mainFile = path.join(exefsDir, 'main'), sdkFile = path.join(exefsDir, 'sdk');
  if (!fs.existsSync(mainFile) || !fs.existsSync(sdkFile)) return null;

  const mainInfo = readNsoRodata(mainFile);
  const modStrs = [mainInfo.ro.toString('latin1')];
  for (const f of fs.readdirSync(exefsDir)) {
    if (!/^subsdk\d+$/i.test(f)) continue;
    try {
      modStrs.push(readNsoRodata(path.join(exefsDir, f)).ro.toString('latin1'));
    } catch {}
  }
  const hasSym = (sym) => modStrs.some(s => s.includes(sym));

  const TEMP_SYM = '_ZN2nn2fs21MountTemporaryStorageEPKc';
  const CACHE_SYM1 = '_ZN2nn2fs17MountCacheStorageEPKc';
  const CACHE_SYM2 = '_ZN2nn2fs17MountCacheStorageEPKci';
  const RAMDISK_SYM = '_ZN2nn2fs12MountRamDiskEPKcPvm';
  const ALLOC_MEM_SYM = '_ZN2nn2os19AllocateMemoryBlockEPmm';
  const LOGO_SYM = '_ZN2nn2oe17FinishStartupLogoEv';
  const NGC_INIT1 = '_ZN2nn3ngc15ProfanityFilter10InitializeEPvm';
  const NGC_INIT2 = '_ZN2nn3ngc15ProfanityFilter10InitializeEPvmb';
  const NGC_STUBS = [
    [NGC_INIT1, [0x52800000, 0xd65f03c0]],
    [NGC_INIT2, [0x52800000, 0xd65f03c0]],
    ['_ZN2nn3ngc15ProfanityFilter17GetContentVersionEv', [0x52800000, 0xd65f03c0]],
    ['_ZN2nn3ngc15ProfanityFilter19CheckProfanityWordsEPjjPPKcm', [0xb4000084, 0xb800443f, 0xf1000484, 0x54ffffc1, 0x52800000, 0xd65f03c0]],
    ['_ZN2nn3ngc15ProfanityFilter19CheckProfanityWordsEPjjPPKDsm', [0xb4000084, 0xb800443f, 0xf1000484, 0x54ffffc1, 0x52800000, 0xd65f03c0]],
    ['_ZN2nn3ngc15ProfanityFilter24MaskProfanityWordsInTextEPiPcj', [0xb4000041, 0xb900003f, 0x52800000, 0xd65f03c0]],
    ['_ZN2nn3ngc15ProfanityFilter24MaskProfanityWordsInTextEPiPDsj', [0xb4000041, 0xb900003f, 0x52800000, 0xd65f03c0]]
  ];
  const OE_HOOK_CANDIDATES = [
    '_ZN2nn2oe42SetOperationModeChangedNotificationEnabledEb',
    '_ZN2nn2oe28SetResumeNotificationEnabledEb',
    '_ZN2nn2oe44SetPerformanceModeChangedNotificationEnabledEb',
    '_ZN2nn2oe42SetGraphicsScaleChangedNotificationEnabledEb'
  ];

  const needsTempPatch = hasSym(TEMP_SYM);
  const needsCache1 = Boolean(opts && opts.patchCacheRamDisk) && hasSym(CACHE_SYM1);
  const needsCache2 = Boolean(opts && opts.patchCacheRamDisk) && hasSym(CACHE_SYM2);
  const needsNgcPatch = hasSym(NGC_INIT1) || hasSym(NGC_INIT2);

  // Check if main or any subsdk already imports FinishStartupLogo
  const hasFinishLogo = hasSym(LOGO_SYM);
  let oeHooksToPatch = [];
  if (!hasFinishLogo) {
    const matched = OE_HOOK_CANDIDATES.find(s => hasSym(s)) || null;
    if (matched) {
      oeHooksToPatch = [matched];
    } else if (hasSym('_ZN2nn2ro10LoadModule')) {
      // Dynamic NRO-bootstrapping titles import nn::oe hooks from the loaded module
      // rather than exefs/main; patch the two universal nn::oe init hooks directly inside sdk.
      oeHooksToPatch = [
        '_ZN2nn2oe42SetOperationModeChangedNotificationEnabledEb',
        '_ZN2nn2oe28SetResumeNotificationEnabledEb'
      ];
    }
  }

  if (!needsTempPatch && !needsCache1 && !needsCache2 && !needsNgcPatch && !oeHooksToPatch.length) return null;

  const sdkInfo = readNsoRodata(sdkFile);
  const textSeg = readNsoSegment(sdkInfo.raw, 0);
  // Skip 32-bit ARM32 NSOs (Switch 1 32-bit titles start with ARM32 branch 0xEAxxxxxx)
  if (textSeg.data.length >= 4 && ((textSeg.data.readUInt32LE(0) >>> 24) === 0xea)) return null;

  const wanted = new Set();
  if (needsTempPatch || needsCache1 || needsCache2) {
    if (needsTempPatch) wanted.add(TEMP_SYM);
    if (needsCache1) wanted.add(CACHE_SYM1);
    if (needsCache2) wanted.add(CACHE_SYM2);
    wanted.add(RAMDISK_SYM); wanted.add(ALLOC_MEM_SYM); wanted.add('malloc');
  }
  if (needsNgcPatch) { for (const [sym] of NGC_STUBS) wanted.add(sym); }
  if (oeHooksToPatch.length) {
    wanted.add(LOGO_SYM);
    for (const h of oeHooksToPatch) wanted.add(h);
  }
  const syms = findSdkSymbols(sdkInfo, wanted);
  const roSeg = {vaddr: sdkInfo.raw.readUInt32LE(0x24), data: sdkInfo.ro};

  const records = [];
  const applied = [];
  const mallocVa = (syms.has(RAMDISK_SYM) && syms.has(ALLOC_MEM_SYM))
    ? (syms.has('malloc') ? syms.get('malloc').vaddr : findNsoPltSymbol(sdkInfo.raw, textSeg, roSeg, 'malloc'))
    : 0;

  const patchRamDiskMount = (symName, label) => {
    if (!syms.has(symName)) return;
    const sym = syms.get(symName);
    const rel = sym.vaddr - textSeg.vaddr;
    const firstInsn = (rel >= 0 && rel + 4 <= textSeg.data.length) ? textSeg.data.readUInt32LE(rel) : 0;
    const pacMode = firstInsn === 0xd503237f ? 'pacib'
                  : firstInsn === 0xd503233f ? 'pacia'
                  : (firstInsn & 0xffffff3f) === 0xd503241f ? 'bti'
                  : 'none';
    let code = null;
    if (syms.has(RAMDISK_SYM) && syms.has(ALLOC_MEM_SYM)) {
      code = buildTempStorageRamDiskTrampoline(sym, syms.get(RAMDISK_SYM).vaddr, syms.get(ALLOC_MEM_SYM).vaddr, mallocVa, pacMode);
    }
    if (code) {
      records.push({ipsOffset: sym.vaddr + 0x100, code});
      applied.push(label + '->RamDisk');
    } else {
      const words = pacMode !== 'none' ? [0xd503245f, 0x52800000, 0xd65f03c0] : [0x52800000, 0xd65f03c0];
      const stub = Buffer.alloc(words.length * 4);
      words.forEach((w, i) => stub.writeUInt32LE(w >>> 0, i * 4));
      records.push({ipsOffset: sym.vaddr + 0x100, code: stub});
      applied.push(label + '(stub)');
    }
  };

  if (needsTempPatch) patchRamDiskMount(TEMP_SYM, 'MountTemporaryStorage');
  if (needsCache1) patchRamDiskMount(CACHE_SYM1, 'MountCacheStorage');
  if (needsCache2) patchRamDiskMount(CACHE_SYM2, 'MountCacheStorage(idx)');

  if (needsNgcPatch) {
    let ngcCount = 0;
    for (const [symName, baseWords] of NGC_STUBS) {
      if (!syms.has(symName)) continue;
      const sym = syms.get(symName);
      const rel = sym.vaddr - textSeg.vaddr;
      const firstInsn = (rel >= 0 && rel + 4 <= textSeg.data.length) ? textSeg.data.readUInt32LE(rel) : 0;
      const needsBti = firstInsn === 0xd503233f || firstInsn === 0xd503237f || (firstInsn & 0xffffff3f) === 0xd503241f;
      // Prefix BTI c (0xd503245f) on Switch 2 PAC/BTI functions (paciasp/pacibsp/bti) so indirect PLT calls never fault!
      const words = needsBti ? [0xd503245f, ...baseWords] : baseWords;
      const byteLen = words.length * 4;
      if (sym.size && byteLen > sym.size) continue;
      const code = Buffer.alloc(byteLen);
      words.forEach((w, i) => code.writeUInt32LE(w >>> 0, i * 4));
      records.push({ipsOffset: sym.vaddr + 0x100, code});
      ngcCount++;
    }
    if (ngcCount > 0) applied.push('ProfanityFilter(ngc-bypass)');
  }

  if (oeHooksToPatch.length && syms.has(LOGO_SYM)) {
    const finishSym = syms.get(LOGO_SYM);
    let logoPatched = false;
    for (const hookName of oeHooksToPatch) {
      if (!syms.has(hookName)) continue;
      const hookSym = syms.get(hookName);
      const relStart = hookSym.vaddr - textSeg.vaddr;
      const fnLen = hookSym.size || 0x50;
      if (relStart >= 0 && relStart + fnLen <= textSeg.data.length) {
        let retOff = -1, pacAutInsn = 0;
        for (let off = 4; off + 4 <= fnLen; off += 4) {
          const insn = textSeg.data.readUInt32LE(relStart + off);
          if (insn === 0xd65f0fff) { retOff = off; pacAutInsn = 0xd50323ff; break; } // retab -> autibsp
          if (insn === 0xd65f0bff) { retOff = off; pacAutInsn = 0xd50323bf; break; } // retaa -> autiasp
          if (insn === 0xd65f03c0) { retOff = off; pacAutInsn = 0; break; }          // ret
          // Idempotent detection when sdk was already pre-baked with FinishStartupLogo:
          if ((insn === 0xd50323ff || insn === 0xd50323bf) && relStart + off + 8 <= textSeg.data.length) {
            const expectedB = encodeArm64Branch(hookSym.vaddr + off + 4, finishSym.vaddr);
            if (expectedB !== null && textSeg.data.readUInt32LE(relStart + off + 4) === expectedB) {
              retOff = off;
              pacAutInsn = insn;
              break;
            }
          } else {
            const expectedB = encodeArm64Branch(hookSym.vaddr + off, finishSym.vaddr);
            if (expectedB !== null && insn === expectedB) {
              retOff = off;
              pacAutInsn = 0;
              break;
            }
          }
        }
        if (retOff >= 0) {
          const retVa = hookSym.vaddr + retOff;
          let hasPacRoom = retOff + 8 <= fnLen;
          if (!hasPacRoom && pacAutInsn && relStart + retOff + 8 <= textSeg.data.length) {
            const nextInsn = textSeg.data.readUInt32LE(relStart + retOff + 4);
            const expectedB = encodeArm64Branch(retVa + 4, finishSym.vaddr);
            // Allow spilling into inter-function alignment padding (nop / zero) or already-patched branch
            if (nextInsn === 0x00000000 || nextInsn === 0xd503201f || (expectedB !== null && nextInsn === expectedB)) {
              hasPacRoom = true;
            }
          }
          if (pacAutInsn && hasPacRoom) {
            const bInsn = encodeArm64Branch(retVa + 4, finishSym.vaddr);
            if (bInsn !== null) {
              const code = Buffer.alloc(8);
              code.writeUInt32LE(pacAutInsn, 0); // autibsp / autiasp
              code.writeUInt32LE(bInsn, 4);      // b FinishStartupLogo
              records.push({ipsOffset: retVa + 0x100, code});
              logoPatched = true;
            }
          } else if (!pacAutInsn) {
            const bInsn = encodeArm64Branch(retVa, finishSym.vaddr);
            if (bInsn !== null) {
              const code = Buffer.alloc(4);
              code.writeUInt32LE(bInsn, 0);      // b FinishStartupLogo
              records.push({ipsOffset: retVa + 0x100, code});
              logoPatched = true;
            }
          }
        }
      }
    }
    if (logoPatched) applied.push('FinishStartupLogo');
  }

  if (!records.length) return null;
  return {buildId: sdkInfo.buildId, applied, bytes: buildIps32(records)};
}

/* Pre-bakes an IPS32 patch directly into an uncompressed NSO0 file on disk (flags &= ~0xBF).
 * Works natively on BOTH stock kaiHEN 20261128.1+ (which skips ZBIC IPS patching on loose exefs/)
 * AND patched kaiHEN 20261117.1 (NS2LFS02)! Returns true if the NSO was modified. */
function bakeIps32IntoNso(nsoPath, ips32Bytes) {
  if (!nsoPath || !fs.existsSync(nsoPath) || !ips32Bytes || ips32Bytes.length < 9) return false;
  if (ips32Bytes.toString('ascii', 0, 5) !== 'IPS32') return false;
  const d = fs.readFileSync(nsoPath);
  if (d.length < 0x100 || d.toString('ascii', 0, 4) !== 'NSO0') return false;

  const segs = [readNsoSegment(d, 0), readNsoSegment(d, 1), readNsoSegment(d, 2)].map(s => ({
    vaddr: s.vaddr,
    usize: s.usize,
    data: Buffer.from(s.data)
  }));

  let pos = 5;
  let anyDiff = false;
  while (pos + 4 <= ips32Bytes.length) {
    if (ips32Bytes.toString('ascii', pos, pos + 4) === 'EEOF') break;
    const offset = ips32Bytes.readUInt32BE(pos); pos += 4;
    if (pos + 2 > ips32Bytes.length) return false;
    const len = ips32Bytes.readUInt16BE(pos); pos += 2;
    if (len === 0) {
      if (pos + 3 > ips32Bytes.length) return false;
      const rleLen = ips32Bytes.readUInt16BE(pos);
      const val = ips32Bytes[pos + 2];
      pos += 3;
      if (offset < 0x100) continue;
      const va = offset - 0x100;
      for (const s of segs) {
        if (va >= s.vaddr && va + rleLen <= s.vaddr + s.data.length) {
          const rel = va - s.vaddr;
          for (let i = 0; i < rleLen; i++) {
            if (s.data[rel + i] !== val) { s.data[rel + i] = val; anyDiff = true; }
          }
          break;
        }
      }
    } else {
      if (pos + len > ips32Bytes.length) return false;
      const payload = ips32Bytes.subarray(pos, pos + len);
      pos += len;
      if (offset < 0x100) continue;
      const va = offset - 0x100;
      for (const s of segs) {
        if (va >= s.vaddr && va + len <= s.vaddr + s.data.length) {
          const rel = va - s.vaddr;
          if (!s.data.subarray(rel, rel + len).equals(payload)) {
            payload.copy(s.data, rel);
            anyDiff = true;
          }
          break;
        }
      }
    }
  }
  if (!anyDiff) return false;

  const hdr = Buffer.from(d.subarray(0, 0x100));
  const origFlags = hdr.readUInt32LE(0x0c);
  // Clear compression (bits 0..2, 6, 7) and hash check flags (bits 3..5) -> clean uncompressed NSO0
  hdr.writeUInt32LE((origFlags & ~0xbf) >>> 0, 0x0c);

  const nameOff = hdr.readUInt32LE(0x1c);
  const nameSize = hdr.readUInt32LE(0x2c);
  const nameBuf = (nameSize > 0 && nameOff >= 0x100 && nameOff + nameSize <= d.length)
    ? d.subarray(nameOff, nameOff + nameSize)
    : Buffer.alloc(0);

  const align16 = v => (v + 15) & ~15;
  const parts = [hdr];
  let cursor = 0x100;
  for (let i = 0; i < 3; i++) {
    const aligned = align16(cursor);
    if (aligned > cursor) parts.push(Buffer.alloc(aligned - cursor));
    cursor = aligned;
    hdr.writeUInt32LE(cursor >>> 0, 0x10 + i * 0x10);       // file_offset
    hdr.writeUInt32LE(segs[i].data.length >>> 0, 0x18 + i * 0x10); // size
    hdr.writeUInt32LE(segs[i].data.length >>> 0, 0x60 + i * 4);    // packed_size = size
    parts.push(segs[i].data);
    cursor += segs[i].data.length;
  }
  if (nameBuf.length > 0) {
    hdr.writeUInt32LE(cursor >>> 0, 0x1c);
    parts.push(nameBuf);
  } else {
    hdr.writeUInt32LE(0, 0x1c);
  }

  const outBuf = Buffer.concat(parts);
  const tmpOut = nsoPath + '.kvtmp';
  fs.writeFileSync(tmpOut, outBuf);
  fs.renameSync(tmpOut, nsoPath);
  return true;
}

function copyFileStream(src, dst, label = null, enableProgress = true) {
  fs.mkdirSync(path.dirname(dst), {recursive: true});
  const totalBytes = fs.statSync(src).size;
  const trackProg = enableProgress && totalBytes >= 32 * 1024 * 1024;
  const rfd = fs.openSync(src, 'r');
  let wfd = -1;
  try {
    wfd = fs.openSync(dst, 'w');
    const buf = Buffer.alloc(4 * 1024 * 1024);
    let n;
    let copied = 0;
    let lastReportAt = Date.now();
    let lastPct = -1;
    const t0 = lastReportAt;
    const tag = label || `Copying ${path.basename(dst)}`;
    if (trackProg) {
      console.log(`[KV_PROG] 0|${tag}: 0.00 / ${(totalBytes / 1073741824).toFixed(2)} GB`);
    }
    while ((n = fs.readSync(rfd, buf, 0, buf.length, null)) > 0) {
      fs.writeSync(wfd, buf, 0, n);
      copied += n;
      if (trackProg) {
        const now = Date.now();
        const pct = Math.min(99, Math.floor((copied / totalBytes) * 100));
        if (pct >= lastPct + 2 || now - lastReportAt >= 1000 || copied === totalBytes) {
          const elapsed = Math.max(0.1, (now - t0) / 1000);
          const mbps = (copied / (1024 * 1024)) / elapsed;
          const remSec = mbps > 0.1 ? Math.max(0, Math.round(((totalBytes - copied) / (1024 * 1024)) / mbps)) : 0;
          const eta = remSec >= 60 ? `${Math.floor(remSec / 60)}m ${remSec % 60}s` : `${remSec}s`;
          console.log(`[KV_PROG] ${pct}|${tag}: ${(copied / 1073741824).toFixed(2)} / ${(totalBytes / 1073741824).toFixed(2)} GB · ${mbps.toFixed(0)} MB/s · ETA ${eta}`);
          lastReportAt = now;
          lastPct = pct;
        }
      }
    }
  } finally {
    try { fs.closeSync(rfd); } catch {}
    if (wfd >= 0) { try { fs.closeSync(wfd); } catch {} }
  }
}

const FAT32_SPLIT_PART_SIZE = 0xffff0000; // 4 GiB - 64 KiB (FAT32 max file size safe, 64 KiB aligned)

/* Splits a large romfs.bin (> 4 GiB) into kaiHEN 20261201+ FAT32 split format:
 * a directory named `romfs.bin` containing parts `00`, `01`, ..., `NN`. */
function copyFileSplitFat32(src, dstDir, label = 'Splitting romfs.bin (FAT32)', partSize = FAT32_SPLIT_PART_SIZE) {
  const totalBytes = fs.statSync(src).size;
  if (totalBytes <= partSize) {
    copyFileStream(src, dstDir, label);
    return 1;
  }
  fs.rmSync(dstDir, {recursive: true, force: true});
  fs.mkdirSync(dstDir, {recursive: true});
  const totalParts = Math.ceil(totalBytes / partSize);
  if (totalParts > 64) fail(`romfs.bin too large for FAT32 64-part split (${totalParts} parts needed).`);

  const rfd = fs.openSync(src, 'r');
  const buf = Buffer.alloc(4 * 1024 * 1024);
  let copied = 0;
  let lastReportAt = Date.now();
  let lastPct = -1;
  const t0 = lastReportAt;
  console.log(`[KV_PROG] 0|${label}: 0.00 / ${(totalBytes / 1073741824).toFixed(2)} GB (${totalParts} parts)`);
  try {
    for (let part = 0; part < totalParts; part++) {
      const partPath = path.join(dstDir, String(part).padStart(2, '0'));
      const partLimit = Math.min(partSize, totalBytes - copied);
      const wfd = fs.openSync(partPath, 'w');
      let partWritten = 0;
      try {
        while (partWritten < partLimit) {
          const toRead = Math.min(buf.length, partLimit - partWritten);
          const n = fs.readSync(rfd, buf, 0, toRead, null);
          if (n <= 0) break;
          fs.writeSync(wfd, buf, 0, n);
          partWritten += n;
          copied += n;
          const now = Date.now();
          const pct = Math.min(100, Math.floor((copied / totalBytes) * 100));
          if (pct >= lastPct + 2 || now - lastReportAt >= 1000 || copied === totalBytes) {
            const elapsed = Math.max(0.1, (now - t0) / 1000);
            const mbps = (copied / (1024 * 1024)) / elapsed;
            const remSec = mbps > 0.1 ? Math.max(0, Math.round(((totalBytes - copied) / (1024 * 1024)) / mbps)) : 0;
            const eta = remSec >= 60 ? `${Math.floor(remSec / 60)}m ${remSec % 60}s` : `${remSec}s`;
            console.log(`[KV_PROG] ${pct}|${label} (${part + 1}/${totalParts}): ${(copied / 1073741824).toFixed(2)} / ${(totalBytes / 1073741824).toFixed(2)} GB · ${mbps.toFixed(0)} MB/s · ETA ${eta}`);
            lastReportAt = now;
            lastPct = pct;
          }
        }
      } finally {
        fs.closeSync(wfd);
      }
    }
  } finally {
    fs.closeSync(rfd);
  }
  return totalParts;
}

function copyDirRecursive(srcDir, dstDir) {
  fs.mkdirSync(dstDir, {recursive: true});
  for (const ent of fs.readdirSync(srcDir, {withFileTypes: true})) {
    const s = path.join(srcDir, ent.name);
    const d = path.join(dstDir, ent.name);
    if (ent.isDirectory()) copyDirRecursive(s, d);
    else if (ent.isFile()) copyFileStream(s, d);
  }
}

function exportMetaBinFromNpdm(npdmPath, dstMetaPath) {
  if (!fs.existsSync(npdmPath)) return false;
  let fd = -1;
  try {
    fd = fs.openSync(npdmPath, 'r');
    const meta = Buffer.alloc(128);
    const n = fs.readSync(fd, meta, 0, 128, 0);
    if (n === 128 && meta.toString('ascii', 0, 4) === 'META') {
      fs.writeFileSync(dstMetaPath, meta);
      return true;
    }
  } catch {
    return false;
  } finally {
    if (fd >= 0) { try { fs.closeSync(fd); } catch {} }
  }
  return false;
}

/* Copies all valid NSO0 executables from srcExefsDir into dstExefsDir,
 * intentionally skipping main.npdm so the Host chosen inside KaiVesper on Switch 2 keeps its signed policy. */
function copyCleanExefsDir(srcExefsDir, dstExefsDir) {
  if (!fs.existsSync(srcExefsDir) || !fs.statSync(srcExefsDir).isDirectory()) {
    fail('ExeFS folder not found: ' + srcExefsDir);
  }
  const files = fs.readdirSync(srcExefsDir).filter(f => {
    if (f.toLowerCase() === 'main.npdm') return false;
    const full = path.join(srcExefsDir, f);
    return fs.statSync(full).isFile();
  });
  const nsoList = [];
  let totalBytes = 0;
  for (const name of files) {
    const full = path.join(srcExefsDir, name);
    const st = fs.statSync(full);
    if (st.size < 0x100) continue;
    const fd = fs.openSync(full, 'r');
    const magic = Buffer.alloc(4);
    try { fs.readSync(fd, magic, 0, 4, 0); } finally { fs.closeSync(fd); }
    if (magic.toString('ascii') !== 'NSO0') continue;
    nsoList.push({name, full, size: st.size});
    totalBytes += st.size;
  }
  if (!nsoList.length) {
    fail('No valid unencrypted NSO0 executables found inside: ' + srcExefsDir);
  }
  fs.mkdirSync(dstExefsDir, {recursive: true});
  console.log(`[KV_PROG] 2|Copying ExeFS modules (${nsoList.length} NSO)...`);
  for (const f of nsoList) {
    copyFileStream(f.full, path.join(dstExefsDir, f.name), null, false);
  }
  // Export ONLY the 128-byte unsigned META header (SystemResourceSize / MainThreadStackSize)
  // so KaiVesper can auto-merge resource limits into any Host's signed main.npdm on console!
  const srcNpdm = path.join(srcExefsDir, 'main.npdm');
  const srcMeta = path.join(srcExefsDir, 'meta.bin');
  const dstMeta = path.join(dstExefsDir, 'meta.bin');
  if (fs.existsSync(srcNpdm)) {
    exportMetaBinFromNpdm(srcNpdm, dstMeta);
  } else if (fs.existsSync(srcMeta)) {
    try {
      const mb = fs.readFileSync(srcMeta);
      if (mb.length >= 128 && mb.toString('ascii', 0, 4) === 'META') {
        fs.writeFileSync(dstMeta, mb.subarray(0, 128));
      }
    } catch {}
  }
  return {modules: nsoList.map(f => f.name), totalBytes};
}

function writeSyntheticSw2MetaBin(exefsDir) {
  const metaPath = path.join(exefsDir, 'meta.bin');
  if (fs.existsSync(metaPath)) return false;
  const meta = Buffer.alloc(128);
  meta.write('META', 0, 'ascii');
  meta[0x0c] = 0x51; // Is64Bit | OptimizeMemoryAllocation | EnableAliasRegionExtraSize
  meta.writeUInt32LE(0x3000000, 0x14); // 48 MB SystemResourceSize floor
  meta.writeUInt32LE(0x200000, 0x1c);  // 2 MB MainThreadStackSize floor
  fs.writeFileSync(metaPath, meta);
  return true;
}

/* --- Profile Metadata (icon.jpg + vesper.info + SAC/NACP Host Compatibility) --- */
const NOTABLE_SAC_SERVICES = new Set([
  'nfc:user', 'nfp:user', 'ldn:u', 'bcat:u', 'friend:u', 'irs', 'mii:u', 'pctl', 'caps:su'
]);

function parseNpdmCompat(buf) {
  const out = {sys_res_mb: 0, rem_mem_mb: 0, ldn: 0, nfc: 0, sac_special: []};
  if (!buf || buf.length < 0x80 || buf.toString('ascii', 0, 4) !== 'META') return out;
  const remBytes = buf.readUInt32LE(0x10);
  if (remBytes > 0 && remBytes <= 0x40000000) out.rem_mem_mb = Math.ceil(remBytes / (1024 * 1024));
  const sysResBytes = buf.readUInt32LE(0x14);
  if (sysResBytes > 0) out.sys_res_mb = Math.ceil(sysResBytes / (1024 * 1024));
  const aci0Off = buf.readUInt32LE(0x70);
  const aci0Sz = buf.readUInt32LE(0x74);
  if (aci0Off >= 0x80 && aci0Sz >= 0x40 && aci0Off + aci0Sz <= buf.length &&
      buf.toString('ascii', aci0Off, aci0Off + 4) === 'ACI0') {
    const sacRel = buf.readUInt32LE(aci0Off + 0x28);
    const sacSz = buf.readUInt32LE(aci0Off + 0x2c);
    let p = aci0Off + sacRel;
    const end = Math.min(buf.length, p + sacSz);
    const seen = new Set();
    while (p < end) {
      const ctrl = buf[p++];
      const len = (ctrl & 0x0f) + 1;
      if (p + len > end) break;
      const isServer = Boolean(ctrl & 0x80);
      const svc = buf.toString('ascii', p, p + len).replace(/\0+$/, '');
      p += len;
      if (isServer || !svc) continue;
      if (svc.startsWith('ldn')) out.ldn = 1;
      if (svc.startsWith('nfc') || svc.startsWith('nfp')) out.nfc = 1;
      if (NOTABLE_SAC_SERVICES.has(svc) && !seen.has(svc)) {
        seen.add(svc);
        out.sac_special.push(svc);
      }
    }
  }
  return out;
}

function parseNacpCompat(buf) {
  const out = {title: '', version: '', save_mb: 0, cache_mb: 0, bcat_mb: 0, ldn: 0};
  if (!buf || buf.length < 0x3200) return out;
  const readCstr = (b, off, maxLen) => {
    const slice = b.subarray(off, Math.min(b.length, off + maxLen));
    const nul = slice.indexOf(0);
    return (nul >= 0 ? slice.subarray(0, nul) : slice).toString('utf8').trim();
  };
  const fmt = buf.length > 0x3444 ? buf[0x3444] : 0;
  let langBuf = buf;
  let langCount = 16;
  if (fmt === 1) {
    try {
      const csz = buf.readUInt16LE(0);
      if (csz > 0 && 2 + csz <= 0x3000) {
        langBuf = zlib.inflateRawSync(buf.subarray(2, 2 + csz));
        langCount = Math.min(32, Math.floor(langBuf.length / 0x300));
      }
    } catch { langCount = 0; }
  }
  for (const idx of [0, 1, 5, 2, 3, 4, 7, 9, 13, 12]) {
    if (idx < langCount) {
      const t = readCstr(langBuf, idx * 0x300, 0x200);
      if (t) { out.title = t; break; }
    }
  }
  if (!out.title) {
    for (let i = 0; i < langCount; i++) {
      const t = readCstr(langBuf, i * 0x300, 0x200);
      if (t) { out.title = t; break; }
    }
  }
  out.version = readCstr(buf, 0x3060, 0x10);
  const saveBytes = Number(buf.readBigUInt64LE(0x3080));
  const saveMaxBytes = Number(buf.readBigUInt64LE(0x3148));
  const effSave = Math.max(saveBytes, saveMaxBytes);
  if (effSave > 0) out.save_mb = Math.ceil(effSave / (1024 * 1024));
  const bcatBytes = Number(buf.readBigUInt64LE(0x30a0));
  if (bcatBytes > 0) out.bcat_mb = Math.ceil(bcatBytes / (1024 * 1024));
  const cacheBytes = Number(buf.readBigUInt64LE(0x3170));
  if (cacheBytes > 0) out.cache_mb = Math.ceil(cacheBytes / (1024 * 1024));
  if (buf.readBigUInt64LE(0x30b0) !== 0n) out.ldn = 1;
  return out;
}

function writeVesperInfo(outProfileDir, updates) {
  const infoPath = path.join(outProfileDir, 'vesper.info');
  const existing = {};
  if (fs.existsSync(infoPath)) {
    try {
      for (const line of fs.readFileSync(infoPath, 'utf8').split(/\r?\n/)) {
        const eq = line.indexOf('=');
        if (eq > 0) existing[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
      }
    } catch {}
  }
  const merged = {...existing};
  for (const [k, v] of Object.entries(updates || {})) {
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v)) {
      if (v.length) merged[k] = v.join(',');
    } else {
      merged[k] = String(v).replace(/[\r\n]+/g, ' ').trim();
    }
  }
  const order = ['title', 'version', 'title_id', 'is_s2e', 'save_mb', 'cache_mb', 'bcat_mb', 'sys_res_mb', 'rem_mem_mb', 'device_save', 'aoc_count', 'ldn', 'nfc', 'sac_special'];
  const lines = [];
  for (const k of order) {
    if (merged[k] !== undefined && merged[k] !== '') lines.push(`${k}=${merged[k]}`);
  }
  if (!lines.length) return false;
  const content = lines.join('\n') + '\n';
  if (fs.existsSync(infoPath) && fs.readFileSync(infoPath, 'utf8') === content) return false;
  fs.writeFileSync(infoPath, content, 'utf8');
  return true;
}

function extractNupMetaAndIcon(nupFile, baseIdx, codeIdx, outProfileDir) {
  const {pyBin, pyArgs} = resolveWindowsNup();
  const py = `
import json, pathlib, sys
from nup.read import NupReader
from nup import format as F, meta as M

nup_file, base_idx, code_idx, out_dir = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), pathlib.Path(sys.argv[4])
info = {}
with NupReader(nup_file) as r:
    def get_recs(idx):
        p = r.packages[idx]
        if p.meta_size <= 0:
            return {}
        return M.parse_block(bytes(r._mm[p.meta_offset:p.meta_offset + p.meta_size]))
    brecs = get_recs(base_idx)
    crecs = get_recs(code_idx) if code_idx != base_idx else brecs
    recs = dict(brecs)
    recs.update(crecs)

    title = ""
    if F.TLV_TITLE_NAME in recs:
        title = recs[F.TLV_TITLE_NAME].decode("utf-8", errors="ignore").strip()
    if not title and F.TLV_LOCALIZED_TITLES in recs:
        loc = M.decode_localized(recs[F.TLV_LOCALIZED_TITLES])
        for lang in (b"en-us", b"en-gb", b"it", b"en"):
            if lang in loc:
                title = loc[lang].decode("utf-8", errors="ignore").strip()
                break
        if not title and loc:
            title = next(iter(loc.values())).decode("utf-8", errors="ignore").strip()
    if title:
        info["title"] = title
    if F.TLV_DISPLAY_VERSION in recs:
        ver = recs[F.TLV_DISPLAY_VERSION].decode("utf-8", errors="ignore").strip()
        if ver:
            info["version"] = ver

    icon_bytes = recs.get(F.TLV_ICON)
    if not icon_bytes and F.TLV_LOCALIZED_ICONS in recs:
        loc_i = M.decode_localized(recs[F.TLV_LOCALIZED_ICONS])
        for lang in (b"en-us", b"en-gb", b"it", b"en"):
            if lang in loc_i:
                icon_bytes = loc_i[lang]
                break
        if not icon_bytes and loc_i:
            icon_bytes = next(iter(loc_i.values()))
    if icon_bytes and len(icon_bytes) > 16 and icon_bytes[:2] == b"\\xff\\xd8":
        (out_dir / "icon.jpg").write_bytes(icon_bytes)
        info["has_icon"] = True

    npdm = crecs.get(F.TLV_NPDM) or brecs.get(F.TLV_NPDM)
    if npdm:
        info["npdm_hex"] = npdm.hex()
print(json.dumps(info))
`;
  try {
    const raw = execFileSync(pyBin, [...pyArgs, '-c', py, nupFile, String(baseIdx), String(codeIdx), outProfileDir], {
      encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, windowsHide: true, env: nupEnv()
    });
    const parsed = JSON.parse(String(raw || '{}').trim() || '{}');
    const updates = {};
    if (parsed.title) updates.title = parsed.title;
    if (parsed.version) updates.version = parsed.version;
    if (parsed.npdm_hex) {
      const npdmBuf = Buffer.from(parsed.npdm_hex, 'hex');
      const nc = parseNpdmCompat(npdmBuf);
      if (nc.sys_res_mb) updates.sys_res_mb = nc.sys_res_mb;
      if (nc.rem_mem_mb) updates.rem_mem_mb = nc.rem_mem_mb;
      if (nc.ldn) updates.ldn = 1;
      if (nc.nfc) updates.nfc = 1;
      if (nc.sac_special.length) updates.sac_special = nc.sac_special;
      // Fallback: write real 128-byte META header from TLV_NPDM into exefs/meta.bin if missing
      const exefsMeta = path.join(outProfileDir, 'exefs', 'meta.bin');
      if (npdmBuf.length >= 128 && npdmBuf.toString('ascii', 0, 4) === 'META' &&
          fs.existsSync(path.join(outProfileDir, 'exefs')) && !fs.existsSync(exefsMeta)) {
        try { fs.writeFileSync(exefsMeta, npdmBuf.subarray(0, 128)); } catch {}
      }
    }
    writeVesperInfo(outProfileDir, updates);
    return {title: parsed.title || null, hasIcon: Boolean(parsed.has_icon), sac: updates.sac_special || []};
  } catch {
    return {title: null, hasIcon: false, sac: []};
  }
}

function extractFolderMetaAndIcon(srcExefsDir, outProfileDir) {
  const candidates = [];
  if (srcExefsDir) {
    candidates.push(srcExefsDir);
    const parent = path.dirname(srcExefsDir);
    candidates.push(parent, path.join(parent, 'control'), path.join(parent, 'Control'));
  }
  const updates = {};
  let hasIcon = fs.existsSync(path.join(outProfileDir, 'icon.jpg'));

  if (srcExefsDir && fs.existsSync(path.join(srcExefsDir, 'main.npdm'))) {
    try {
      const nc = parseNpdmCompat(fs.readFileSync(path.join(srcExefsDir, 'main.npdm')));
      if (nc.sys_res_mb) updates.sys_res_mb = nc.sys_res_mb;
      if (nc.rem_mem_mb) updates.rem_mem_mb = nc.rem_mem_mb;
      if (nc.ldn) updates.ldn = 1;
      if (nc.nfc) updates.nfc = 1;
      if (nc.sac_special.length) updates.sac_special = nc.sac_special;
    } catch {}
  }
  if (srcExefsDir) {
    const sc = scanExefsStaticCompat(srcExefsDir);
    if (sc.ldn) updates.ldn = 1;
    if (sc.nfc) updates.nfc = 1;
    if (sc.device_save) updates.device_save = 1;
    if (sc.sac_special.length) {
      const set = new Set([...(updates.sac_special || []), ...sc.sac_special]);
      updates.sac_special = [...set];
    }
  }

  for (const dir of candidates) {
    if (!dir || !fs.existsSync(dir)) continue;
    let ents;
    try { ents = fs.readdirSync(dir); } catch { continue; }
    for (const f of ents) {
      const low = f.toLowerCase();
      const full = path.join(dir, f);
      if (!updates.title && low === 'control.nacp') {
        try {
          const nc = parseNacpCompat(fs.readFileSync(full));
          if (nc.title) updates.title = nc.title;
          if (nc.version) updates.version = nc.version;
          if (nc.save_mb) updates.save_mb = nc.save_mb;
          if (nc.cache_mb) updates.cache_mb = nc.cache_mb;
          if (nc.bcat_mb) updates.bcat_mb = nc.bcat_mb;
          if (nc.ldn) updates.ldn = 1;
        } catch {}
      }
      if (!hasIcon && (low === 'icon.jpg' || low === 'icon_americanenglish.dat' || low === 'icon_britishenglish.dat' || (low.startsWith('icon_') && low.endsWith('.dat')))) {
        try {
          const b = fs.readFileSync(full);
          if (b.length > 16 && b[0] === 0xff && b[1] === 0xd8) {
            fs.writeFileSync(path.join(outProfileDir, 'icon.jpg'), b);
            hasIcon = true;
          }
        } catch {}
      }
    }
  }
  const wrote = writeVesperInfo(outProfileDir, updates);
  return {title: updates.title || null, hasIcon, wrote};
}

function scanExefsStaticCompat(exefsDir) {
  const out = {ldn: 0, nfc: 0, device_save: 0, sac_special: []};
  try {
    if (!exefsDir || !fs.existsSync(exefsDir)) return out;
    const modNames = fs.readdirSync(exefsDir).filter(f => f === 'main' || /^subsdk\d+$/i.test(f));
    const checks = [
      ['_ZN2nn3ldn', 'ldn:u', 'ldn'],
      ['_ZN2nn3nfp', 'nfp:user', 'nfc'],
      ['_ZN2nn3nfc', 'nfc:user', 'nfc'],
      ['_ZN2nn4bcat', 'bcat:u', null],
      ['_ZN2nn7friends', 'friend:u', null],
      ['_ZN2nn3ngc15ProfanityFilter', 'ngc:u', null],
      ['_ZN2nn2fs19MountDeviceSaveData', 'device_save', 'device_save'],
      ['_ZN2nn2fs17MountCacheStorage', 'cache', null]
    ];
    for (const modName of modNames) {
      try {
        const raw = fs.readFileSync(path.join(exefsDir, modName));
        if (raw.length < 0x100 || raw.toString('ascii', 0, 4) !== 'NSO0') continue;
        const ro = readNsoSegment(raw, 1).data;
        for (const [sym, label, flag] of checks) {
          if (ro.indexOf(sym) >= 0) {
            if (flag === 'ldn') out.ldn = 1;
            if (flag === 'nfc') out.nfc = 1;
            if (flag === 'device_save') out.device_save = 1;
            if (label !== 'cache' && label !== 'device_save' && !out.sac_special.includes(label)) {
              out.sac_special.push(label);
            }
          }
        }
      } catch {}
    }
  } catch {}
  return out;
}

function parseNupPackages(nupFile) {
  const {pyBin, pyArgs} = resolveWindowsNup();
  let info;
  try {
    info = execFileSync(pyBin, [...pyArgs, '-m', 'nup.cli', 'info', nupFile], {
      encoding: 'latin1', maxBuffer: 32 * 1024 * 1024, windowsHide: true, env: nupEnv()
    });
  } catch (err) {
    const msg = String(err && (err.stderr || err.message) || '');
    if (msg.includes('zstandard') || (err && err.code === 'ENOENT')) {
      fail('NUP runtime (zstandard) is not installed yet! Click "1-Click Install nup" at the top.');
    }
    throw err;
  }
  const pkgs = [];
  for (const line of info.split(/\r?\n/)) {
    const m = line.match(/^\s*\[(\d+)\]\s+(\S+)\s+([0-9A-Fa-f]{16})/);
    if (m) pkgs.push({index: Number(m[1]), kind: m[2].toLowerCase(), titleId: m[3].toLowerCase()});
  }
  if (!pkgs.length) fail('No packages found inside ' + nupFile);
  return pkgs;
}

function extractBaseOnlyRomfs(nupFile, baseIdx, updateIdx, destDir) {
  const {pyBin, pyArgs} = resolveWindowsNup();
  const py = `
import os, sys, pathlib
from nup import format as F
from nup.read import NupReader
from nup.access import iter_children, safe_node_name
nup_file, base_idx, upd_idx, dest = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), pathlib.Path(sys.argv[4])
dest_abs = os.path.abspath(str(dest))
os.makedirs(dest_abs, exist_ok=True)
def walk_romfs(r, dir_idx, prefix="", visited=None):
    out = {}
    if dir_idx == 0xFFFFFFFF:
        return out
    if visited is None:
        visited = set()
    if dir_idx in visited:
        raise F.NupError(f"cyclic directory reference in NUP TOC: dir {dir_idx}")
    visited.add(dir_idx)
    for node in iter_children(r, dir_idx):
        name = safe_node_name(node.name)
        rel = f"{prefix}/{name}" if prefix else name
        if node.is_dir:
            out.update(walk_romfs(r, node.index, rel, visited))
        else:
            out[rel] = node.index
    return out
with NupReader(nup_file) as r:
    upd_files = walk_romfs(r, r.packages[upd_idx].romfs_dir)
    base_files = walk_romfs(r, r.packages[base_idx].romfs_dir)
    base_only = [(rel, fi) for rel, fi in base_files.items() if rel not in upd_files]
    print(f'Base-only files to merge: {len(base_only)}', flush=True)
    dctx = None
    for rel, fi in base_only:
        out_abs = os.path.abspath(os.path.join(dest_abs, rel))
        if os.path.commonpath([dest_abs, out_abs]) != dest_abs or out_abs == dest_abs:
            raise F.NupError(f'NUP entry escapes destination directory: {rel!r}')
        out = pathlib.Path(out_abs)
        out.parent.mkdir(parents=True, exist_ok=True)
        _, size, _, eoff, esz, codec = r.files[fi]
        with out.open('wb') as f:
            if size == 0:
                pass
            elif codec == F.CODEC_RAW:
                pos = 0
                while pos < esz:
                    chunk = min(4 * 1024 * 1024, esz - pos)
                    f.write(r._mm[eoff + pos:eoff + pos + chunk])
                    pos += chunk
            elif codec == F.CODEC_ZSTD:
                if dctx is None:
                    import zstandard
                    dctx = zstandard.ZstdDecompressor()
                mv = memoryview(r._mm)[eoff:eoff + esz]
                try:
                    with dctx.stream_reader(mv) as reader:
                        while True:
                            buf = reader.read(4 * 1024 * 1024)
                            if not buf:
                                break
                            f.write(buf)
                finally:
                    mv.release()
            else:
                raise F.NupError(f'unknown codec {codec}')
`;
  execFileSync(pyBin, [...pyArgs, '-c', py, nupFile, String(baseIdx), String(updateIdx), destDir], {
    stdio: 'inherit', windowsHide: true, env: nupEnv()
  });
}

function resolveDestination({gameName, genFolder, outDir, sdDrive}) {
  if (outDir && outDir.trim()) {
    return path.join(path.resolve(outDir.trim()), gameName);
  }
  if (sdDrive && /^[A-Za-z]/.test(sdDrive.trim())) {
    const letter = validateSdDriveLetter(sdDrive);
    return path.join(`${letter}:\\`, 'ns2jb-modloader', genFolder, gameName);
  }
  return path.join(DEFAULT_OUT_BASE, genFolder, gameName);
}

/* Mode 1: Extract .nup -> exefs/ + romfs.bin + optional .ips32 patch
 * Automatically placed in <SD>:\ns2jb-modloader\sw2\<gameName>\ (or sw1\<gameName>\ for 01... packages),
 * OR uploaded directly over USB MTP (OunceMTP) when mtpPath is specified. */
async function prepareNup({nupPath, gameName, outDir = null, sdDrive = null, mtpPath = null, autoPatch = true, splitFat32 = false}) {
  const {pyBin, pyArgs} = resolveWindowsNup();
  nupPath = stripQuotes(nupPath);
  outDir = stripQuotes(outDir);
  const mtpStorage = String(mtpPath || '').trim();
  const isMtp = Boolean(mtpStorage && !outDir);
  if (!nupPath || !gameName) fail('Specify both a .nup file and a profile name.');
  validateGameName(gameName);
  if (!isMtp && !outDir && sdDrive) validateSdDriveLetter(sdDrive);
  const nupFile = path.resolve(nupPath);
  if (!fs.existsSync(nupFile)) fail('NUP file not found: ' + nupFile);

  const pkgs = parseNupPackages(nupFile);
  // Multi-program Switch 2 Edition .nup containers may include both program0 (01...) and
  // native Switch 2 program1 (04...); prefer native 04... base/update packages when present.
  const sw2CodePkgs = pkgs.filter(p => (p.kind === 'base' || p.kind === 'update') && p.titleId.startsWith('04'));
  const sw1BasePkg = pkgs.find(p => p.kind === 'base' && p.titleId.startsWith('01')) || null;
  const pool = sw2CodePkgs.length ? sw2CodePkgs : pkgs;
  const basePkg = pool.find(p => p.kind === 'base') || pkgs.find(p => p.kind === 'base') || pool[0];
  const updatePkg = pool.find(p => p.kind === 'update') || null;
  const codePkg = updatePkg || basePkg;
  const aocPkgs = pkgs.filter(p => p.kind === 'dlc' || p.kind === 'addon' || p.kind === 'aoc');
  const isSw1 = codePkg.titleId.startsWith('01');
  const genFolder = isSw1 ? 'sw1' : 'sw2';
  const mtpRelRoot = `ns2jb-modloader/${genFolder}/${gameName}`;
  const totalSteps = isMtp ? 4 : 3;

  const tmpBase = path.join(os.homedir(), '.kaivesper-prep', 'tmp');
  fs.mkdirSync(tmpBase, {recursive: true});
  const tmpDir = fs.mkdtempSync(path.join(tmpBase, 'prep-'));

  const finalOut = isMtp ? path.join(tmpDir, 'mtp-stage') : resolveDestination({gameName, genFolder, outDir, sdDrive});
  if (!isMtp && fs.existsSync(finalOut)) {
    try { fs.rmSync(tmpDir, {recursive: true, force: true}); } catch {}
    fail('Destination folder already exists: ' + finalOut);
  }

  console.log(`Detected package type: ${isSw1 ? 'Switch 1 (01...)' : 'Switch 2 (04...)'}${aocPkgs.length ? ` + ${aocPkgs.length} AOC/DLC package(s)` : ''}`);
  console.log(`NUP packages found:    ${pkgs.map(p => `[${p.index}] ${p.kind} (${p.titleId})`).join(', ')}`);
  if (isSw1 && /switch.?2.?edition|s2e/i.test(path.basename(nupFile) + ' ' + gameName)) {
    console.log('[WARN] This .nup only contains the Switch 1 program (01...) without a native Switch 2 program1 (04...)!');
    console.log('       To run the true Switch 2 Edition, dump as Extracted/TAR with game_switch1/ + game_switch2/ + dlc/.');
  }
  console.log(`Destination:           ${isMtp ? `Switch 2 (MTP) -> SD:/${mtpRelRoot}` : finalOut}`);
  console.log('(Host title will be chosen directly on-console in KaiVesper -> Hosts tab)');

  try {
    // 1) Extract ExeFS
    const exefsTmp = path.join(tmpDir, 'exefs-extract');
    console.log(`\n[1/${totalSteps}] Extracting ExeFS from package [${codePkg.index}] ${codePkg.kind}...`);
    execFileSync(pyBin, [...pyArgs, '-m', 'nup.cli', 'extract', '--package-index', String(codePkg.index), '--subtree', 'exefs', nupFile, exefsTmp], {
      stdio: 'inherit', windowsHide: true, env: nupEnv()
    });
    const exefsSrc = fs.existsSync(path.join(exefsTmp, 'main')) ? exefsTmp : path.join(exefsTmp, 'exefs');

    // 2) Copy clean ExeFS NSOs (skipping main.npdm so ANY Host chosen on console works!) + auto-patch
    fs.mkdirSync(finalOut, {recursive: true});
    console.log(`\n[2/${totalSteps}] Copying clean ExeFS modules (main.npdm skipped for universal Host support)...`);
    const exefsOut = path.join(finalOut, 'exefs');
    const copied = copyCleanExefsDir(exefsSrc, exefsOut);
    console.log(`      Modules copied: ${copied.modules.join(', ')} (${(copied.totalBytes / 1024 / 1024).toFixed(1)} MB)`);

    if (autoPatch) {
      const patch = detectAutoSdkPatches(exefsSrc);
      if (patch) {
        const patchDir = path.join(finalOut, 'exefs_patches');
        fs.mkdirSync(patchDir, {recursive: true});
        fs.writeFileSync(path.join(patchDir, patch.buildId + '.ips32'), patch.bytes);
        const baked = bakeIps32IntoNso(path.join(exefsOut, 'sdk'), patch.bytes);
        console.log(`      [AUTO-PATCH] Applied ${patch.applied.join(' + ')}: exefs_patches/${patch.buildId}.ips32${baked ? ' + pre-baked into exefs/sdk (kaiHEN 20261128+ compatible!)' : ''}`);
      } else {
        console.log('      No SDK auto-patches needed (FinishStartupLogo present, no MountTemporaryStorage).');
      }
    }

    // Export icon.jpg + vesper.info (clean title, version, and NPDM/SAC Host compatibility info)
    const metaOut = extractNupMetaAndIcon(nupFile, basePkg.index, codePkg.index, finalOut);
    if (!isSw1 && writeSyntheticSw2MetaBin(exefsOut)) {
      console.log('      [META] Created fallback exefs/meta.bin (48 MB SystemResourceSize / 2 MB Stack / AliasExtra)');
    }
    const staticCompat = scanExefsStaticCompat(exefsSrc);
    const extraMeta = {title_id: codePkg.titleId};
    if (!isSw1 && !codePkg.titleId.endsWith('000')) extraMeta.is_s2e = 1;
    if (staticCompat.ldn) extraMeta.ldn = 1;
    if (staticCompat.nfc) extraMeta.nfc = 1;
    if (staticCompat.device_save) extraMeta.device_save = 1;
    if (staticCompat.sac_special.length) {
      extraMeta.sac_special = [...new Set([...(metaOut.sac || []), ...staticCompat.sac_special])];
    }
    writeVesperInfo(finalOut, extraMeta);
    if (metaOut.title || metaOut.hasIcon) {
      console.log(`      [META] Exported ${metaOut.hasIcon ? 'icon.jpg + ' : ''}vesper.info${metaOut.title ? ` ("${metaOut.title}")` : ''}`);
    }

    // 3) Extract & build romfs.bin
    console.log(`\n[3/${totalSteps}] Extracting and building romfs.bin (this may take a few minutes)...`);
    const mainRomfsTmp = path.join(tmpDir, 'romfs-main');
    const baseOnlyTmp = path.join(tmpDir, 'romfs-base-only');
    fs.mkdirSync(baseOnlyTmp, {recursive: true});
    execFileSync(pyBin, [...pyArgs, '-m', 'nup.cli', 'extract', '--package-index', String(codePkg.index), '--subtree', 'romfs', nupFile, mainRomfsTmp], {
      stdio: 'inherit', windowsHide: true, env: nupEnv()
    });
    const mainRomfsDir = fs.existsSync(path.join(mainRomfsTmp, 'romfs')) ? path.join(mainRomfsTmp, 'romfs') : mainRomfsTmp;
    if (updatePkg && basePkg && updatePkg.index !== basePkg.index) {
      console.log('      Base + Update detected: merging base-only files...');
      extractBaseOnlyRomfs(nupFile, basePkg.index, updatePkg.index, baseOnlyTmp);
    } else if (!isSw1 && sw1BasePkg && sw1BasePkg.index !== codePkg.index) {
      console.log('      Switch 2 Edition multi-program detected: merging Switch 1 base-only RomFS...');
      extractBaseOnlyRomfs(nupFile, sw1BasePkg.index, codePkg.index, baseOnlyTmp);
    }
    const romfsOut = path.join(finalOut, 'romfs.bin');
    const buildImgPath = splitFat32 ? path.join(tmpDir, 'romfs_full.bin') : romfsOut;
    execFileSync(pyBin, [...pyArgs, MERGE_ROMFS, '--exact-update', '--allow-overlap', '--update', mainRomfsDir, '--base-only', baseOnlyTmp, '--image', buildImgPath, 'build'], {stdio: 'inherit', windowsHide: true, env: nupEnv()});
    // Free extracted loose RomFS trees immediately to halve peak temp disk usage
    try { fs.rmSync(mainRomfsTmp, {recursive: true, force: true}); } catch {}
    try { fs.rmSync(baseOnlyTmp, {recursive: true, force: true}); } catch {}

    // Extract any AOC / Switch 2 Edition Upgrade Pack RomFS images as aoc_<idx>.romfs.bin!
    let aocBuilt = 0;
    if (aocPkgs.length) {
      const emptyAocBase = path.join(tmpDir, 'aoc-empty');
      fs.mkdirSync(emptyAocBase, {recursive: true});
      for (const ap of aocPkgs) {
        const aocIdx = parseInt(ap.titleId.slice(-3), 16);
        if (!aocIdx || aocIdx > 0xfff) continue;
        const aocTag = aocIdx.toString(16).padStart(3, '0');
        const aocTmp = path.join(tmpDir, 'aoc-' + aocTag);
        console.log(`      Extracting AOC/Upgrade Pack [${ap.index}] (${ap.titleId}, idx=${aocIdx}) -> aoc_${aocTag}.romfs.bin...`);
        try {
          execFileSync(pyBin, [...pyArgs, '-m', 'nup.cli', 'extract', '--package-index', String(ap.index), '--subtree', 'romfs', nupFile, aocTmp], {
            stdio: 'inherit', windowsHide: true, env: nupEnv()
          });
          const aocRomDir = fs.existsSync(path.join(aocTmp, 'romfs')) ? path.join(aocTmp, 'romfs') : aocTmp;
          if (fs.existsSync(aocRomDir) && fs.readdirSync(aocRomDir).length > 0) {
            const aocOut = path.join(finalOut, `aoc_${aocTag}.romfs.bin`);
            execFileSync(pyBin, [...pyArgs, MERGE_ROMFS, '--exact-update', '--label', `Packing aoc_${aocTag}.romfs.bin`, '--update', aocRomDir, '--base-only', emptyAocBase, '--image', aocOut, 'build'], {stdio: 'inherit', windowsHide: true, env: nupEnv()});
            aocBuilt++;
          }
        } catch (e) {
          console.log(`      [WARN] Skipped AOC [${ap.index}]: ${e.message}`);
        } finally {
          try { fs.rmSync(aocTmp, {recursive: true, force: true}); } catch {}
        }
      }
      if (aocBuilt > 0) writeVesperInfo(finalOut, {aoc_count: aocBuilt});
    }

    const romSize = fs.statSync(buildImgPath).size;
    let romLabel = `${(romSize / 1024 / 1024 / 1024).toFixed(2)} GB`;
    if (splitFat32) {
      if (romSize > FAT32_SPLIT_PART_SIZE) {
        const parts = copyFileSplitFat32(buildImgPath, romfsOut, 'Splitting romfs.bin for FAT32');
        romLabel += ` (${parts} FAT32 parts)`;
      } else {
        copyFileStream(buildImgPath, romfsOut, 'Copying romfs.bin');
      }
    }

    if (isMtp) {
      console.log(`\n[4/4] Uploading prepared profile to Switch 2 over MTP (/${mtpRelRoot})...`);
      await pushMtpTreeStream(mtpStorage, mtpRelRoot, finalOut, `MTP upload (${gameName})`);
      console.log(`\nREADY! Profile installed to Switch 2 via MTP:\n  SD:/${mtpRelRoot}`);
      console.log(`  exefs/: ${(copied.totalBytes / 1024 / 1024).toFixed(1)} MB (${copied.modules.length} NSO)  |  romfs.bin: ${romLabel}`);
      return `SD:/${mtpRelRoot}`;
    }

    console.log(`\nREADY! Profile installed to:\n  ${finalOut}`);
    console.log(`  exefs/: ${(copied.totalBytes / 1024 / 1024).toFixed(1)} MB (${copied.modules.length} NSO)  |  romfs.bin: ${romLabel}`);
    return finalOut;
  } catch (err) {
    if (!isMtp) {
      try { fs.rmSync(finalOut, {recursive: true, force: true}); } catch {}
    }
    throw err;
  } finally {
    try { fs.rmSync(tmpDir, {recursive: true, force: true}); } catch {}
  }
}

/* Auto-detects Switch 1 (sw1) vs Switch 2 (sw2) from exefs/main.npdm (ACI0 Program ID)
 * or fallback to exefs/main NSO0 compression flags (ZBIC = sw2, LZ4 = sw1). */
function detectExefsGen(exefsDir) {
  if (!exefsDir || !fs.existsSync(exefsDir)) return {gen: null, titleId: null, source: null};
  const npdmPath = path.join(exefsDir, 'main.npdm');
  if (fs.existsSync(npdmPath)) {
    try {
      const npdm = fs.readFileSync(npdmPath);
      if (npdm.length >= 0x78 && npdm.toString('ascii', 0, 4) === 'META') {
        const aci0Off = npdm.readUInt32LE(0x70);
        if (aci0Off + 0x18 <= npdm.length && npdm.toString('ascii', aci0Off, aci0Off + 4) === 'ACI0') {
          const tid = npdm.readBigUInt64LE(aci0Off + 0x10).toString(16).padStart(16, '0');
          if (tid.startsWith('01')) return {gen: 'sw1', titleId: tid, source: 'npdm'};
          if (tid.startsWith('04')) return {gen: 'sw2', titleId: tid, source: 'npdm'};
        }
      }
    } catch {}
  }
  const mainPath = path.join(exefsDir, 'main');
  if (fs.existsSync(mainPath)) {
    try {
      const fd = fs.openSync(mainPath, 'r');
      const hdr = Buffer.alloc(0x10);
      try { fs.readSync(fd, hdr, 0, 0x10, 0); } finally { fs.closeSync(fd); }
      if (hdr.toString('ascii', 0, 4) === 'NSO0') {
        const flags = hdr.readUInt32LE(0x0c);
        if (flags & 0x40) return {gen: 'sw2', titleId: null, source: 'nso-zbic'};
        if (flags & 0x07) return {gen: 'sw1', titleId: null, source: 'nso-lz4'};
      }
    } catch {}
  }
  return {gen: null, titleId: null, source: null};
}

/* Inspects an unencrypted game folder to auto-detect:
 *  - Standard layout: exefs/ + romfs/ (or romfs.bin)
 *  - Switch 2 Edition dual-folder dump: game_switch1/ + game_switch2/ (+ optional dlc/)
 *  - Base + Updates dump: base/{exefs,romfs} + updates/<ver>/{exefs,romfs} */
function inspectSw1Folder(folderPath) {
  const dir = path.resolve(stripQuotes(folderPath));
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    fail('Folder not found: ' + dir);
  }
  const findChildIn = (parent, names, wantDir) => {
    if (!parent || !fs.existsSync(parent)) return null;
    const entries = fs.readdirSync(parent, {withFileTypes: true});
    for (const target of names) {
      const hit = entries.find(e => e.name.toLowerCase() === target && (wantDir ? e.isDirectory() : e.isFile()));
      if (hit) return path.join(parent, hit.name);
    }
    return null;
  };
  let exefsPath = null, romfsPath = null, romfsIsFile = false, baseRomfsPath = null, dlcDir = null, layout = 'standard';

  // Layout A: Switch 2 Edition dual dump (game_switch2/ + game_switch1/ + optional dlc/)
  const gSw2 = findChildIn(dir, ['game_switch2'], true);
  const gSw1 = findChildIn(dir, ['game_switch1'], true);
  if (gSw2 && findChildIn(gSw2, ['exefs'], true)) {
    layout = 'switch2-edition';
    exefsPath = findChildIn(gSw2, ['exefs'], true);
    const sw2Rom = findChildIn(gSw2, ['romfs'], true);
    const sw1Rom = gSw1 ? findChildIn(gSw1, ['romfs'], true) : null;
    romfsPath = sw2Rom || sw1Rom || null;
    if (sw2Rom && sw1Rom) baseRomfsPath = sw1Rom;
    dlcDir = findChildIn(dir, ['dlc', 'aoc'], true);
  }

  // Layout B: base/ + updates/<ver>/ dump
  if (!exefsPath) {
    const baseSub = findChildIn(dir, ['base'], true);
    const updsSub = findChildIn(dir, ['updates', 'update'], true);
    if (baseSub && (findChildIn(baseSub, ['exefs'], true) || findChildIn(baseSub, ['romfs'], true))) {
      layout = 'base-updates';
      let latestUpd = null;
      if (updsSub) {
        if (findChildIn(updsSub, ['exefs'], true) || findChildIn(updsSub, ['romfs'], true)) {
          latestUpd = updsSub;
        } else {
          const vers = fs.readdirSync(updsSub, {withFileTypes: true})
            .filter(e => e.isDirectory())
            .sort((a, b) => (Number(b.name) || 0) - (Number(a.name) || 0) || b.name.localeCompare(a.name));
          if (vers.length) latestUpd = path.join(updsSub, vers[0].name);
        }
      }
      exefsPath = (latestUpd && findChildIn(latestUpd, ['exefs'], true)) || findChildIn(baseSub, ['exefs'], true);
      const bRom = findChildIn(baseSub, ['romfs'], true);
      const uRom = latestUpd ? findChildIn(latestUpd, ['romfs'], true) : null;
      romfsPath = uRom || bRom || null;
      if (uRom && bRom) baseRomfsPath = bRom;
      dlcDir = findChildIn(dir, ['dlc', 'aoc'], true);
    }
  }

  // Layout C: Standard loose folder
  if (!exefsPath) {
    exefsPath = findChildIn(dir, ['exefs'], true);
    if (!exefsPath && fs.existsSync(path.join(dir, 'main'))) exefsPath = dir;
    const romfsBin = findChildIn(dir, ['romfs.bin'], false);
    const romfsDir = findChildIn(dir, ['romfs'], true);
    romfsPath = romfsBin || romfsDir || null;
    romfsIsFile = Boolean(romfsBin);
    dlcDir = findChildIn(dir, ['dlc', 'aoc'], true);
  }

  const patchesDir = findChildIn(dir, ['exefs_patches'], true);
  const det = detectExefsGen(exefsPath);
  return {
    folder: dir,
    layout,
    suggestedName: path.basename(dir).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, ''),
    exefsPath,
    romfsPath,
    baseRomfsPath,
    dlcDir,
    romfsIsFile,
    patchesDir,
    detectedGen: det.gen || (layout === 'switch2-edition' ? 'sw2' : null),
    detectedTitleId: det.titleId,
    detectedSource: det.source
  };
}

/* Mode 2: Install unencrypted Switch 1, Switch 2, or Switch 2 Edition exefs/ + romfs/ (+ baseRomfs/ + dlc/)
 * directly to <SD>:\ns2jb-modloader\sw1\<gameName>\ or <SD>:\ns2jb-modloader\sw2\<gameName>\
 * OR directly onto Switch 2 over USB MTP (OunceMTP) when mtpPath is specified. */
async function prepareSw1({exefsPath = null, romfsPath = null, baseRomfsPath = null, dlcDir = null, patchesDir = null, gameName, targetGen = 'sw1', outDir = null, sdDrive = null, mtpPath = null, packRomfs = true, splitFat32 = false}) {
  const {pyBin, pyArgs} = resolveWindowsNup();
  exefsPath = stripQuotes(exefsPath);
  romfsPath = stripQuotes(romfsPath);
  baseRomfsPath = stripQuotes(baseRomfsPath);
  dlcDir = stripQuotes(dlcDir);
  patchesDir = stripQuotes(patchesDir);
  outDir = stripQuotes(outDir);
  const mtpStorage = String(mtpPath || '').trim();
  const isMtp = Boolean(mtpStorage && !outDir);
  const genFolder = (String(targetGen || 'sw1').toLowerCase() === 'sw2') ? 'sw2' : 'sw1';
  const genLabel = genFolder === 'sw2' ? 'Switch 2' : 'Switch 1';
  const mtpRelRoot = `ns2jb-modloader/${genFolder}/${gameName}`;
  const totalSteps = isMtp ? 3 : 2;

  validateGameName(gameName);
  if (!isMtp && !outDir && sdDrive) validateSdDriveLetter(sdDrive);
  if (!exefsPath && !romfsPath) fail('Select at least an exefs/ folder or a romfs/ folder (or romfs.bin).');

  // Auto-discover sibling baseRomfsPath / dlcDir if user dropped a parent S2E or base/updates folder!
  if (exefsPath && !baseRomfsPath) {
    const parent = path.dirname(path.resolve(exefsPath));
    const grand = path.dirname(parent);
    if (path.basename(parent).toLowerCase() === 'game_switch2' && fs.existsSync(path.join(grand, 'game_switch1', 'romfs'))) {
      baseRomfsPath = path.join(grand, 'game_switch1', 'romfs');
      if (!dlcDir && fs.existsSync(path.join(grand, 'dlc'))) dlcDir = path.join(grand, 'dlc');
    } else if (path.basename(grand).toLowerCase() === 'updates' && fs.existsSync(path.join(path.dirname(grand), 'base', 'romfs'))) {
      baseRomfsPath = path.join(path.dirname(grand), 'base', 'romfs');
      if (!dlcDir && fs.existsSync(path.join(path.dirname(grand), 'dlc'))) dlcDir = path.join(path.dirname(grand), 'dlc');
    }
  }

  const tmpBase = path.join(os.homedir(), '.kaivesper-prep', 'tmp');
  fs.mkdirSync(tmpBase, {recursive: true});
  const tmpDir = fs.mkdtempSync(path.join(tmpBase, 'raw-prep-'));
  const emptyBase = path.join(tmpDir, 'empty');
  fs.mkdirSync(emptyBase, {recursive: true});

  const finalOut = isMtp ? path.join(tmpDir, 'mtp-stage') : resolveDestination({gameName, genFolder, outDir, sdDrive});
  if (!isMtp && fs.existsSync(finalOut)) {
    try { fs.rmSync(tmpDir, {recursive: true, force: true}); } catch {}
    fail('Destination folder already exists: ' + finalOut);
  }

  console.log(`${genLabel} Unencrypted Installer -> ${isMtp ? `Switch 2 (MTP) -> SD:/${mtpRelRoot}` : finalOut}`);
  if (baseRomfsPath) console.log(`Base RomFS merge enabled: ${baseRomfsPath}`);
  if (dlcDir) console.log(`AOC/Upgrade Pack dir:     ${dlcDir}`);
  console.log(`(Choose your ${genLabel} Host directly inside KaiVesper -> Hosts tab on Switch 2!)`);

  const directMtpFiles = [];
  let directMtpRomfsDir = null;

  try {
    fs.mkdirSync(finalOut, {recursive: true});

    if (exefsPath) {
      const resolvedExe = path.resolve(exefsPath);
      console.log(`\n[1/${totalSteps}] Copying unencrypted ${genLabel} ExeFS from ${resolvedExe}...`);
      let is64Bit = true;
      const srcNpdm = path.join(resolvedExe, 'main.npdm');
      if (fs.existsSync(srcNpdm)) {
        try {
          const npdm = fs.readFileSync(srcNpdm);
          if (npdm.length >= 0x30 && npdm.toString('ascii', 0, 4) === 'META') {
            const flags = npdm[0x0c];
            is64Bit = Boolean(flags & 1);
            const remMb = (npdm.readUInt32LE(0x10) / (1024 * 1024)).toFixed(0);
            const sysResMb = (npdm.readUInt32LE(0x14) / (1024 * 1024)).toFixed(0);
            console.log(`      Target NPDM info: ${is64Bit ? '64-bit (AArch64)' : '32-bit (ARM32!)'} | SystemResourceSize: ${sysResMb} MB | RemoteMemory: ${remMb} MB`);
            if (!is64Bit && genFolder === 'sw1') {
              console.log('      [NOTE] This Switch 1 game is 32-bit! Patched kaiHEN meta.bin merge enables 32-bit on 64-bit SW1 Hosts.');
            }
          }
        } catch {}
      }
      const exefsOut = path.join(finalOut, 'exefs');
      const copied = copyCleanExefsDir(resolvedExe, exefsOut);
      console.log(`      Modules copied: ${copied.modules.join(', ')} (${(copied.totalBytes / 1024 / 1024).toFixed(1)} MB) — main.npdm skipped cleanly.`);

      if (genFolder === 'sw2' && writeSyntheticSw2MetaBin(exefsOut)) {
        console.log('      [META] Created fallback exefs/meta.bin (48 MB SystemResourceSize / 2 MB Stack / AliasExtra)');
      }

      // Copy existing user patchesDir BEFORE auto-patching so freshly generated v0.7.0 SDK patches always win!
      if (patchesDir && fs.existsSync(path.resolve(patchesDir))) {
        console.log('      Copying exefs_patches/...');
        copyDirRecursive(path.resolve(patchesDir), path.join(finalOut, 'exefs_patches'));
      }

      if (is64Bit) {
        try {
          const patch = detectAutoSdkPatches(resolvedExe);
          if (patch) {
            const patchDir = path.join(finalOut, 'exefs_patches');
            fs.mkdirSync(patchDir, {recursive: true});
            fs.writeFileSync(path.join(patchDir, patch.buildId + '.ips32'), patch.bytes);
            const baked = bakeIps32IntoNso(path.join(exefsOut, 'sdk'), patch.bytes);
            console.log(`      [AUTO-PATCH] Applied ${patch.applied.join(' + ')}: exefs_patches/${patch.buildId}.ips32${baked ? ' + pre-baked into exefs/sdk (kaiHEN 20261128+ compatible!)' : ''}`);
          } else {
            console.log('      No SDK auto-patches needed (FinishStartupLogo present, no MountTemporaryStorage/ProfanityFilter).');
          }
        } catch (e) {
          console.log('      [WARN] Skipped SDK auto-patch check: ' + e.message);
        }
      }
      const metaOut = extractFolderMetaAndIcon(resolvedExe, finalOut);
      const detExe = detectExefsGen(resolvedExe);
      const extraMeta = {};
      if (detExe.titleId) extraMeta.title_id = detExe.titleId;
      const isS2eDir = (genFolder === 'sw2') && (
        path.basename(path.dirname(resolvedExe)).toLowerCase() === 'game_switch2' ||
        (detExe.titleId && detExe.titleId.startsWith('04') && !detExe.titleId.endsWith('000'))
      );
      if (isS2eDir) extraMeta.is_s2e = 1;
      if (Object.keys(extraMeta).length) writeVesperInfo(finalOut, extraMeta);
      if (metaOut.title || metaOut.hasIcon || metaOut.wrote) {
        console.log(`      [META] Exported ${metaOut.hasIcon ? 'icon.jpg + ' : ''}vesper.info${metaOut.title ? ` ("${metaOut.title}")` : ''}`);
      }
    } else {
      console.log(`\n[1/${totalSteps}] No exefs/ folder specified (RomFS-only install).`);
      if (patchesDir && fs.existsSync(path.resolve(patchesDir))) {
        console.log('      Copying exefs_patches/...');
        copyDirRecursive(path.resolve(patchesDir), path.join(finalOut, 'exefs_patches'));
      }
    }

    if (romfsPath) {
      const resolvedRom = path.resolve(romfsPath);
      if (!fs.existsSync(resolvedRom)) fail('RomFS path not found: ' + resolvedRom);
      const st = fs.statSync(resolvedRom);
      if (st.isFile()) {
        if (splitFat32 && st.size > FAT32_SPLIT_PART_SIZE) {
          console.log(`\n[2/${totalSteps}] Splitting romfs.bin (${(st.size / 1024 / 1024 / 1024).toFixed(2)} GB) for FAT32...`);
          const parts = copyFileSplitFat32(resolvedRom, path.join(finalOut, 'romfs.bin'), 'Splitting romfs.bin (FAT32)');
          console.log(`      Split into ${parts} FAT32 parts inside romfs.bin/`);
        } else if (isMtp) {
          console.log(`\n[2/${totalSteps}] Queueing romfs.bin (${(st.size / 1024 / 1024 / 1024).toFixed(2)} GB) for direct MTP upload (zero local duplicate copy)...`);
          directMtpFiles.push({src: resolvedRom, destName: 'romfs.bin', size: st.size});
        } else {
          console.log(`\n[2/${totalSteps}] Copying romfs.bin (${(st.size / 1024 / 1024 / 1024).toFixed(2)} GB) to SD...`);
          copyFileStream(resolvedRom, path.join(finalOut, 'romfs.bin'), 'Copying romfs.bin');
        }
      } else if (st.isDirectory()) {
        if (packRomfs) {
          const baseArg = (baseRomfsPath && fs.existsSync(path.resolve(baseRomfsPath))) ? path.resolve(baseRomfsPath) : emptyBase;
          console.log(`\n[2/${totalSteps}] Packing loose romfs/${baseArg !== emptyBase ? ' (+ Base RomFS merge)' : ''} into romfs.bin on PC...`);
          const romfsOut = path.join(finalOut, 'romfs.bin');
          const buildImgPath = splitFat32 ? path.join(tmpDir, 'romfs_full.bin') : romfsOut;
          try {
            execFileSync(pyBin, [...pyArgs, MERGE_ROMFS, '--exact-update', '--allow-overlap', '--update', resolvedRom, '--base-only', baseArg, '--image', buildImgPath, 'build'], {stdio: 'inherit', windowsHide: true, env: nupEnv()});
          } catch (err) {
            if (err && err.code === 'ENOENT') {
              fail('Python 3.9+ is required to pack romfs/ on PC (install Python from python.org, or uncheck "Pack romfs/ on PC" to let KaiVesper pack it on Switch 2).');
            }
            throw err;
          }
          const romSize = fs.statSync(buildImgPath).size;
          if (splitFat32) {
            if (romSize > FAT32_SPLIT_PART_SIZE) {
              const parts = copyFileSplitFat32(buildImgPath, romfsOut, 'Splitting romfs.bin (FAT32)');
              console.log(`      Built & split romfs.bin (${(romSize / 1024 / 1024 / 1024).toFixed(2)} GB, ${parts} FAT32 parts)`);
            } else {
              copyFileStream(buildImgPath, romfsOut, 'Copying romfs.bin');
              console.log(`      Built romfs.bin (${(romSize / 1024 / 1024 / 1024).toFixed(2)} GB)`);
            }
          } else {
            console.log(`      Built romfs.bin (${(romSize / 1024 / 1024 / 1024).toFixed(2)} GB)`);
          }
        } else if (isMtp) {
          console.log(`\n[2/${totalSteps}] Queueing loose romfs/ folder for direct MTP upload (KaiVesper will auto-pack on first launch if needed)...`);
          directMtpRomfsDir = resolvedRom;
        } else {
          console.log(`\n[2/${totalSteps}] Copying loose romfs/ folder to SD (KaiVesper will auto-pack on first launch if needed)...`);
          copyDirRecursive(resolvedRom, path.join(finalOut, 'romfs'));
        }
      }
    } else {
      console.log(`\n[2/${totalSteps}] No romfs/ specified (ExeFS-only install).`);
    }

    // Pack optional DLC / Switch 2 Edition Upgrade Pack folders into aoc_<3-digit-idx>.romfs.bin
    if (dlcDir && fs.existsSync(path.resolve(dlcDir)) && fs.statSync(path.resolve(dlcDir)).isDirectory()) {
      const resolvedDlc = path.resolve(dlcDir);
      const aocJobs = [];
      const parseAocIdx = (name, fallbackIdx) => {
        const mTid = name.match(/([0-9a-f]{16})/i);
        if (mTid) {
          const idx = parseInt(mTid[1].slice(-3), 16);
          if (idx >= 1 && idx <= 0xfff) return idx;
        }
        const mNum = name.match(/(?:^|[^0-9])(\d{1,3})$/);
        if (mNum) {
          const idx = parseInt(mNum[1], 10);
          if (idx >= 1 && idx <= 0xfff) return idx;
        }
        return fallbackIdx;
      };
      const directRom = path.join(resolvedDlc, 'romfs');
      const directBin = path.join(resolvedDlc, 'romfs.bin');
      if (fs.existsSync(directBin) && fs.statSync(directBin).isFile()) {
        aocJobs.push({idx: 1, src: directBin, isFile: true, name: path.basename(resolvedDlc)});
      } else if (fs.existsSync(directRom) && fs.statSync(directRom).isDirectory()) {
        aocJobs.push({idx: 1, src: directRom, isFile: false, name: path.basename(resolvedDlc)});
      } else {
        let nextFallback = 1;
        for (const ent of fs.readdirSync(resolvedDlc, {withFileTypes: true})) {
          const full = path.join(resolvedDlc, ent.name);
          if (ent.isFile() && /\.romfs\.bin$/i.test(ent.name)) {
            const idx = parseAocIdx(ent.name.replace(/\.romfs\.bin$/i, ''), nextFallback++);
            aocJobs.push({idx, src: full, isFile: true, name: ent.name});
          } else if (ent.isDirectory() && !ent.name.startsWith('.')) {
            const subBin = path.join(full, 'romfs.bin');
            const subRom = path.join(full, 'romfs');
            const idx = parseAocIdx(ent.name, nextFallback++);
            if (fs.existsSync(subBin) && fs.statSync(subBin).isFile()) {
              aocJobs.push({idx, src: subBin, isFile: true, name: ent.name});
            } else if (fs.existsSync(subRom) && fs.statSync(subRom).isDirectory()) {
              aocJobs.push({idx, src: subRom, isFile: false, name: ent.name});
            } else if (fs.readdirSync(full).length > 0) {
              aocJobs.push({idx, src: full, isFile: false, name: ent.name});
            }
          }
        }
      }
      let aocBuilt = 0;
      const usedIdx = new Set();
      for (const job of aocJobs) {
        let idx = job.idx;
        while (usedIdx.has(idx) && idx < 0xfff) idx++;
        usedIdx.add(idx);
        const tag = idx.toString(16).padStart(3, '0');
        const dstAoc = path.join(finalOut, `aoc_${tag}.romfs.bin`);
        try {
          if (job.isFile) {
            if (isMtp) {
              const aocSz = fs.statSync(job.src).size;
              console.log(`      Queueing AOC/Upgrade Pack "${job.name}" -> aoc_${tag}.romfs.bin (direct MTP stream)...`);
              directMtpFiles.push({src: job.src, destName: `aoc_${tag}.romfs.bin`, size: aocSz});
            } else {
              console.log(`      Copying AOC/Upgrade Pack "${job.name}" -> aoc_${tag}.romfs.bin...`);
              copyFileStream(job.src, dstAoc, `Copying aoc_${tag}.romfs.bin`);
            }
            aocBuilt++;
          } else {
            console.log(`      Packing AOC/Upgrade Pack "${job.name}" -> aoc_${tag}.romfs.bin...`);
            execFileSync(pyBin, [...pyArgs, MERGE_ROMFS, '--exact-update', '--label', `Packing aoc_${tag}.romfs.bin`, '--update', job.src, '--base-only', emptyBase, '--image', dstAoc, 'build'], {stdio: 'inherit', windowsHide: true, env: nupEnv()});
            aocBuilt++;
          }
        } catch (e) {
          console.log(`      [WARN] Skipped AOC "${job.name}": ${e.message}`);
        }
      }
      if (aocBuilt > 0) {
        writeVesperInfo(finalOut, {aoc_count: aocBuilt});
        console.log(`      [AOC] Bundled ${aocBuilt} AOC/Upgrade Pack image(s) for Stand-in mounting!`);
      }
    }

    if (isMtp) {
      console.log(`\n[3/3] Uploading ${genLabel} profile to Switch 2 over MTP (/${mtpRelRoot})...`);
      if (fs.existsSync(finalOut) && fs.readdirSync(finalOut).length > 0) {
        await pushMtpTreeStream(mtpStorage, mtpRelRoot, finalOut, `MTP upload (${gameName})`);
      }
      for (const df of directMtpFiles) {
        await pushMtpFileStream(mtpStorage, mtpRelRoot, df.src, df.destName, `MTP upload (${df.destName})`);
      }
      if (directMtpRomfsDir) {
        await pushMtpTreeStream(mtpStorage, `${mtpRelRoot}/romfs`, directMtpRomfsDir, `MTP upload (${gameName}/romfs)`);
      }
      console.log(`\nREADY! ${genLabel} profile installed to Switch 2 via MTP:\n  SD:/${mtpRelRoot}`);
      return `SD:/${mtpRelRoot}`;
    }

    console.log(`\nREADY! ${genLabel} profile installed to:\n  ${finalOut}`);
    return finalOut;
  } catch (err) {
    if (!isMtp) {
      try { fs.rmSync(finalOut, {recursive: true, force: true}); } catch {}
    }
    throw err;
  } finally {
    try { fs.rmSync(tmpDir, {recursive: true, force: true}); } catch {}
  }
}

/* Mode 3: Scan existing games on MicroSD (/ns2jb-modloader/sw1, /sw2, /s2e, /contents/.../games)
 * OR in any local PC folder (e.g. copied over OunceMTP: exefs/, single game profile, sw2/, or ns2jb-modloader/)
 * and apply universal compatibility patches (FinishStartupLogo, MountTemporaryStorage->RamDisk, meta.bin)
 * in-place without re-extracting or re-copying romfs.bin! */
function collectModloaderTargets(modloaderRoot, targets) {
  for (const folder of ['sw2', 's2e', 'sw1']) {
    const dir = path.join(modloaderRoot, folder);
    if (!fs.existsSync(dir)) continue;
    const gen = folder === 'sw1' ? 'sw1' : 'sw2';
    for (const ent of fs.readdirSync(dir, {withFileTypes: true})) {
      if (ent.isDirectory() && !ent.name.startsWith('.')) {
        const profileDir = path.join(dir, ent.name);
        targets.push({label: `${folder}/${ent.name}`, dir: profileDir, exefsDir: path.join(profileDir, 'exefs'), gen});
      }
    }
  }
  const contentsDir = path.join(modloaderRoot, 'contents');
  if (fs.existsSync(contentsDir)) {
    for (const tidEnt of fs.readdirSync(contentsDir, {withFileTypes: true})) {
      if (!tidEnt.isDirectory() || !/^0[14][0-9a-f]{14}$/i.test(tidEnt.name)) continue;
      const gen = tidEnt.name.startsWith('01') ? 'sw1' : 'sw2';
      const gamesDir = path.join(contentsDir, tidEnt.name, 'games');
      if (!fs.existsSync(gamesDir)) continue;
      for (const ent of fs.readdirSync(gamesDir, {withFileTypes: true})) {
        if (ent.isDirectory() && !ent.name.startsWith('.')) {
          const profileDir = path.join(gamesDir, ent.name);
          targets.push({label: `contents/${tidEnt.name}/${ent.name}`, dir: profileDir, exefsDir: path.join(profileDir, 'exefs'), gen});
        }
      }
    }
  }
}

function patchExistingMtpGames({mtpPath}) {
  const storagePath = String(mtpPath || '').trim();
  if (!storagePath) fail('Select a Switch 2 MTP device first.');

  console.log('Scanning Switch 2 over MTP (OunceMTP)...');
  const games = scanMtpGames(storagePath);
  if (!games.length) {
    console.log('No game profiles found inside /ns2jb-modloader/ on this MTP device.');
    return storagePath;
  }

  console.log(`Found ${games.length} profile(s) on Switch 2 (MTP). Only exefs/ modules are read — romfs.bin is never touched!\n`);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kvp-mtp-'));
  let updated = 0;

  try {
    for (let i = 0; i < games.length; i++) {
      const item = games[i];
      if (!item.hasExefs) {
        if (item.hasExefsNsp) {
          console.log(`[SKIP] ${item.label}: uses legacy exefs.nsp`);
        } else {
          console.log(`[SKIP] ${item.label}: RomFS-only profile (no exefs/ folder)`);
        }
        continue;
      }

      console.log(`[${i + 1}/${games.length}] Reading exefs/ for ${item.label} over MTP...`);
      const workDir = path.join(tmpRoot, `g${i}`);
      fs.mkdirSync(workDir, {recursive: true});
      const exefsRel = item.exefsRelPath || item.relPath;
      pullMtpGameExefs(storagePath, item.relPath, workDir, exefsRel);

      const exefsDir = path.join(workDir, 'exefs');
      const patchDir = path.join(workDir, 'exefs_patches');
      let changed = false;

      try {
        const patch = detectAutoSdkPatches(exefsDir);
        if (patch) {
          const outFile = path.join(patchDir, patch.buildId + '.ips32');
          const prev = fs.existsSync(outFile) ? fs.readFileSync(outFile) : null;
          if (!prev || !prev.equals(patch.bytes)) {
            fs.mkdirSync(patchDir, {recursive: true});
            fs.writeFileSync(outFile, patch.bytes);
            pushMtpFile(storagePath, `${item.relPath}/exefs_patches`, outFile);
            console.log(`[PATCHED] ${item.label}: uploaded exefs_patches/${patch.buildId}.ips32 (${patch.applied.join(' + ')})`);
            changed = true;
          }
          const sdkPath = path.join(exefsDir, 'sdk');
          if (bakeIps32IntoNso(sdkPath, patch.bytes)) {
            pushMtpFile(storagePath, `${exefsRel}/exefs`, sdkPath);
            console.log(`[BAKED]   ${item.label}: uploaded pre-patched exefs/sdk (kaiHEN 20261128+ compatible!)`);
            changed = true;
          } else if (!changed) {
            console.log(`[OK]      ${item.label}: SDK patch already baked & up to date (${patch.applied.join(' + ')})`);
          }
        } else {
          console.log(`[OK]      ${item.label}: no SDK IPS patch needed`);
        }
      } catch (e) {
        console.log(`[WARN]    ${item.label}: skipped SDK patch check (${e.message})`);
      }

      const metaPath = path.join(exefsDir, 'meta.bin');
      if (!item.hasMeta && !fs.existsSync(metaPath)) {
        const npdmPath = path.join(exefsDir, 'main.npdm');
        let wroteMeta = false;
        let metaDesc = '';
        if (fs.existsSync(npdmPath)) {
          if (exportMetaBinFromNpdm(npdmPath, metaPath)) {
            wroteMeta = true;
            metaDesc = 'exported from main.npdm';
          }
        } else if (item.gen === 'sw2' || item.gen === 's2e') {
          if (writeSyntheticSw2MetaBin(exefsDir)) {
            wroteMeta = true;
            metaDesc = '48 MB SystemResourceSize / 2 MB Stack / AliasExtra';
          }
        }
        if (wroteMeta) {
          pushMtpFile(storagePath, `${exefsRel}/exefs`, metaPath);
          console.log(`[META]    ${item.label}: uploaded exefs/meta.bin (${metaDesc})`);
          changed = true;
        }
      }

      // Generate/upload vesper.info (SAC / Host compatibility hints) if missing or outdated
      const staticCompat = scanExefsStaticCompat(exefsDir);
      const npdmPath2 = path.join(exefsDir, 'main.npdm');
      const compatUpdates = {};
      if (fs.existsSync(npdmPath2)) {
        const nc = parseNpdmCompat(fs.readFileSync(npdmPath2));
        if (nc.sys_res_mb) compatUpdates.sys_res_mb = nc.sys_res_mb;
        if (nc.rem_mem_mb) compatUpdates.rem_mem_mb = nc.rem_mem_mb;
        if (nc.ldn) compatUpdates.ldn = 1;
        if (nc.nfc) compatUpdates.nfc = 1;
        if (nc.sac_special.length) compatUpdates.sac_special = nc.sac_special;
      }
      if (staticCompat.ldn) compatUpdates.ldn = 1;
      if (staticCompat.nfc) compatUpdates.nfc = 1;
      if (staticCompat.device_save) compatUpdates.device_save = 1;
      if (staticCompat.sac_special.length) {
        compatUpdates.sac_special = [...new Set([...(compatUpdates.sac_special || []), ...staticCompat.sac_special])];
      }
      if (Object.keys(compatUpdates).length && writeVesperInfo(workDir, compatUpdates)) {
        pushMtpFile(storagePath, item.relPath, path.join(workDir, 'vesper.info'));
        console.log(`[COMPAT]  ${item.label}: uploaded vesper.info (${(compatUpdates.sac_special || []).join(', ') || 'checked'})`);
        changed = true;
      }

      if (changed) updated++;
    }
  } finally {
    try { fs.rmSync(tmpRoot, {recursive: true, force: true}); } catch {}
  }

  console.log(`\nDONE! Scanned ${games.length} profile(s) over MTP — updated ${updated}.`);
  return storagePath;
}

function patchExistingSdGames({sdDrive = null, targetDir = null, mtpPath = null}) {
  if (mtpPath && String(mtpPath).trim()) {
    return patchExistingMtpGames({mtpPath});
  }
  const targets = [];
  let baseRoot = null;
  const isLocalFolder = Boolean(targetDir && String(targetDir).trim());

  if (isLocalFolder) {
    const resolved = path.resolve(String(targetDir).trim());
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      fail(`Folder not found: ${resolved}`);
    }
    baseRoot = resolved;

    const nestedModloader = path.join(resolved, 'ns2jb-modloader');
    const directExefs = path.join(resolved, 'exefs');
    const hasDirectExefs = fs.existsSync(directExefs) && fs.statSync(directExefs).isDirectory();
    const hasDirectExefsNsp = fs.existsSync(path.join(resolved, 'exefs.nsp'));
    const isRawExefsDir = !hasDirectExefs && (fs.existsSync(path.join(resolved, 'main')) || fs.existsSync(path.join(resolved, 'sdk')));

    if (fs.existsSync(nestedModloader) && fs.statSync(nestedModloader).isDirectory()) {
      baseRoot = nestedModloader;
      collectModloaderTargets(nestedModloader, targets);
    } else if (
      fs.existsSync(path.join(resolved, 'sw2')) ||
      fs.existsSync(path.join(resolved, 's2e')) ||
      fs.existsSync(path.join(resolved, 'sw1')) ||
      fs.existsSync(path.join(resolved, 'contents'))
    ) {
      collectModloaderTargets(resolved, targets);
    } else if (hasDirectExefs || hasDirectExefsNsp) {
      const detected = hasDirectExefs ? detectExefsGen(directExefs).gen : null;
      targets.push({
        label: path.basename(resolved),
        dir: resolved,
        exefsDir: directExefs,
        gen: detected || 'sw2'
      });
    } else if (isRawExefsDir) {
      const namedExefs = path.basename(resolved).toLowerCase() === 'exefs';
      const profileDir = namedExefs ? path.dirname(resolved) : resolved;
      const detected = detectExefsGen(resolved).gen;
      baseRoot = profileDir;
      targets.push({
        label: namedExefs ? path.basename(profileDir) : path.basename(resolved),
        dir: profileDir,
        exefsDir: resolved,
        gen: detected || 'sw2'
      });
    } else {
      const fallbackGen = path.basename(resolved).toLowerCase() === 'sw1' ? 'sw1' : 'sw2';
      for (const ent of fs.readdirSync(resolved, {withFileTypes: true})) {
        if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
        const sub = path.join(resolved, ent.name);
        const subExefs = path.join(sub, 'exefs');
        const subHasExefs = fs.existsSync(subExefs) && fs.statSync(subExefs).isDirectory();
        const subHasNsp = fs.existsSync(path.join(sub, 'exefs.nsp'));
        if (subHasExefs || subHasNsp) {
          const detected = subHasExefs ? detectExefsGen(subExefs).gen : null;
          targets.push({
            label: ent.name,
            dir: sub,
            exefsDir: subExefs,
            gen: detected || fallbackGen
          });
        }
      }
    }
  } else {
    const letter = validateSdDriveLetter(sdDrive);
    if (!letter) fail('Select a MicroSD drive letter first.');
    baseRoot = `${letter}:\\ns2jb-modloader`;
    if (!fs.existsSync(baseRoot)) fail(`Folder not found on MicroSD: ${baseRoot}`);
    collectModloaderTargets(baseRoot, targets);

    // Also include currently ACTIVE games staged in /kaihen/contents/<TID>/ by KaiVesper v0.4.0+!
    const vesperDir = `${letter}:\\vesper`;
    const khContentsDir = `${letter}:\\kaihen\\contents`;
    if (fs.existsSync(vesperDir) && fs.existsSync(khContentsDir)) {
      for (const ent of fs.readdirSync(vesperDir, {withFileTypes: true})) {
        const m = ent.isFile() && ent.name.match(/^kaihen_lfs_([0-9a-fA-F]{16})\.cfg$/);
        if (!m) continue;
        const tid = m[1].toLowerCase();
        const stagedExefs = path.join(khContentsDir, tid, 'exefs');
        if (!fs.existsSync(stagedExefs) || !fs.statSync(stagedExefs).isDirectory()) continue;
        try {
          const cfgText = fs.readFileSync(path.join(vesperDir, ent.name), 'utf8');
          const srcM = cfgText.match(/^src_dir=(.+)$/m);
          const nameM = cfgText.match(/^name=(.+)$/m);
          if (!srcM) continue;
          const relSrc = srcM[1].trim().replace(/^sdmc:\//i, '').replace(/\//g, '\\');
          const profileDir = path.join(`${letter}:\\`, relSrc);
          const existing = targets.find(t => path.resolve(t.dir).toLowerCase() === path.resolve(profileDir).toLowerCase());
          if (existing) {
            existing.exefsDir = stagedExefs;
            existing.label = `${existing.label} [ACTIVE in kaihen/contents]`;
          } else {
            targets.push({
              label: `${nameM ? nameM[1].trim() : tid} [ACTIVE in kaihen/contents]`,
              dir: profileDir,
              exefsDir: stagedExefs,
              gen: tid.startsWith('01') ? 'sw1' : 'sw2'
            });
          }
        } catch {}
      }
    }
  }

  if (!targets.length) {
    console.log(`No game profiles found inside ${baseRoot}.`);
    console.log('Tip: pick a folder containing exefs/, a game profile folder, sw2/, or ns2jb-modloader/.');
    return baseRoot;
  }

  console.log(`Scanning ${targets.length} existing profile(s) in ${baseRoot}...\n`);
  let updated = 0;

  for (const item of targets) {
    const exefsDir = item.exefsDir || path.join(item.dir, 'exefs');
    const hasExefsDir = fs.existsSync(exefsDir) && fs.statSync(exefsDir).isDirectory();
    const hasExefsNsp = fs.existsSync(path.join(item.dir, 'exefs.nsp'));

    if (!hasExefsDir) {
      if (hasExefsNsp) {
        console.log(`[SKIP] ${item.label}: uses legacy exefs.nsp (re-prepare or unpack to exefs/ for universal Host support)`);
      } else {
        console.log(`[SKIP] ${item.label}: RomFS-only profile (no exefs/ folder)`);
      }
      continue;
    }

    let changed = false;
    try {
      const patch = detectAutoSdkPatches(exefsDir);
      if (patch) {
        const patchDir = path.join(item.dir, 'exefs_patches');
        fs.mkdirSync(patchDir, {recursive: true});
        const outFile = path.join(patchDir, patch.buildId + '.ips32');
        const prev = fs.existsSync(outFile) ? fs.readFileSync(outFile) : null;
        if (!prev || !prev.equals(patch.bytes)) {
          fs.writeFileSync(outFile, patch.bytes);
          console.log(`[PATCHED] ${item.label}: exefs_patches/${patch.buildId}.ips32 (${patch.applied.join(' + ')})`);
          changed = true;
        }
        if (bakeIps32IntoNso(path.join(exefsDir, 'sdk'), patch.bytes)) {
          console.log(`[BAKED]   ${item.label}: pre-patched exefs/sdk (kaiHEN 20261128+ compatible!)`);
          changed = true;
        } else if (!changed) {
          console.log(`[OK]      ${item.label}: SDK patch already baked & up to date (${patch.applied.join(' + ')})`);
        }
      } else {
        console.log(`[OK]      ${item.label}: no SDK IPS patch needed`);
      }
    } catch (e) {
      console.log(`[WARN]    ${item.label}: skipped SDK patch check (${e.message})`);
    }

    const metaPath = path.join(exefsDir, 'meta.bin');
    if (!fs.existsSync(metaPath)) {
      const npdmPath = path.join(exefsDir, 'main.npdm');
      if (fs.existsSync(npdmPath)) {
        if (exportMetaBinFromNpdm(npdmPath, metaPath)) {
          console.log(`[META]    ${item.label}: exported exefs/meta.bin from main.npdm`);
          changed = true;
        }
      } else if (item.gen === 'sw2') {
        if (writeSyntheticSw2MetaBin(exefsDir)) {
          console.log(`[META]    ${item.label}: created exefs/meta.bin (48 MB SystemResourceSize / 2 MB Stack / AliasExtra)`);
          changed = true;
        }
      }
    }

    const staticCompat = scanExefsStaticCompat(exefsDir);
    const compatUpdates = {};
    if (fs.existsSync(path.join(exefsDir, 'main.npdm'))) {
      const nc = parseNpdmCompat(fs.readFileSync(path.join(exefsDir, 'main.npdm')));
      if (nc.sys_res_mb) compatUpdates.sys_res_mb = nc.sys_res_mb;
      if (nc.rem_mem_mb) compatUpdates.rem_mem_mb = nc.rem_mem_mb;
      if (nc.ldn) compatUpdates.ldn = 1;
      if (nc.nfc) compatUpdates.nfc = 1;
      if (nc.sac_special.length) compatUpdates.sac_special = nc.sac_special;
    }
    if (staticCompat.ldn) compatUpdates.ldn = 1;
    if (staticCompat.nfc) compatUpdates.nfc = 1;
    if (staticCompat.device_save) compatUpdates.device_save = 1;
    if (staticCompat.sac_special.length) {
      compatUpdates.sac_special = [...new Set([...(compatUpdates.sac_special || []), ...staticCompat.sac_special])];
    }
    if (Object.keys(compatUpdates).length && writeVesperInfo(item.dir, compatUpdates)) {
      console.log(`[COMPAT]  ${item.label}: updated vesper.info (${(compatUpdates.sac_special || []).join(', ') || 'checked'})`);
      changed = true;
    }

    if (changed) updated++;
  }

  console.log(`\nDONE! Scanned ${targets.length} profile(s) — updated ${updated}.`);
  console.log(`  ${baseRoot}`);
  if (isLocalFolder && updated > 0) {
    console.log('Tip (OunceMTP): copy the generated exefs_patches/ folder and exefs/meta.bin back to your game folder on Switch 2.');
  }
  return baseRoot;
}

async function updateKaivesperNro({sdDrive = null, mtpPath = null, localFile = null}) {
  const hasMtp = Boolean(mtpPath && String(mtpPath).trim());
  const letter = hasMtp ? '' : validateSdDriveLetter(sdDrive);
  if (!hasMtp && !letter) fail('Select a MicroSD drive or connected Switch 2 (MTP) first.');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kvp-nro-'));
  const tmpNro = path.join(tmpDir, 'kaivesper.nro');

  try {
    let sourceDesc = '';
    if (localFile && fs.existsSync(path.resolve(localFile))) {
      fs.copyFileSync(path.resolve(localFile), tmpNro);
      sourceDesc = path.basename(localFile);
      console.log(`Using local build: ${path.resolve(localFile)}`);
    } else {
      console.log('Checking latest KaiVesper release on GitHub (Sank-kab/KaiVesper)...');
      let downloadUrl = null;
      let tag = '';
      let expectedSize = 0;

      // Primary: releases.atom (instant, zero REST /releases indexing lag & zero 60/hr API rate limit)
      try {
        const atomRes = await fetch('https://github.com/Sank-kab/KaiVesper/releases.atom', {
          headers: {'User-Agent': 'KaiVesper-Prep'}
        });
        if (atomRes.ok) {
          const xml = await atomRes.text();
          const m = xml.match(/<link[^>]+href="https:\/\/github\.com\/Sank-kab\/KaiVesper\/releases\/tag\/([^"]+)"/);
          if (m && m[1]) {
            const candidateTag = decodeURIComponent(m[1].trim());
            const candidateUrl = `https://github.com/Sank-kab/KaiVesper/releases/download/${encodeURIComponent(candidateTag)}/kaivesper.nro`;
            const head = await fetch(candidateUrl, {method: 'HEAD', headers: {'User-Agent': 'KaiVesper-Prep'}});
            if (head.ok) {
              tag = candidateTag;
              downloadUrl = candidateUrl;
              expectedSize = Number(head.headers.get('content-length') || 0);
            }
          }
        }
      } catch {}

      // Fallback: GitHub REST API
      if (!downloadUrl) {
        const res = await fetch('https://api.github.com/repos/Sank-kab/KaiVesper/releases', {
          headers: {'User-Agent': 'KaiVesper-Prep', Accept: 'application/vnd.github+json'}
        });
        if (!res.ok) fail(`GitHub API error: HTTP ${res.status}`);
        const releases = await res.json();
        for (const rel of (Array.isArray(releases) ? releases : [])) {
          if (rel.draft) continue;
          const found = (rel.assets || []).find(a => a.name && a.name.toLowerCase() === 'kaivesper.nro');
          if (found && found.browser_download_url) {
            downloadUrl = found.browser_download_url;
            tag = rel.tag_name || 'latest';
            expectedSize = Number(found.size || 0);
            break;
          }
        }
      }
      if (!downloadUrl) fail('Could not find a kaivesper.nro release asset on GitHub.');
      console.log(`Downloading KaiVesper ${tag}${expectedSize ? ` (${(expectedSize / 1024).toFixed(0)} KB)` : ''}...`);
      const dl = await fetch(downloadUrl, {headers: {'User-Agent': 'KaiVesper-Prep'}});
      if (!dl.ok) fail(`Download failed: HTTP ${dl.status}`);
      const buf = Buffer.from(await dl.arrayBuffer());
      fs.writeFileSync(tmpNro, buf);
      sourceDesc = tag;
    }

    const hdr = fs.readFileSync(tmpNro);
    if (hdr.length < 0x80 || hdr.toString('ascii', 0x10, 0x14) !== 'NRO0') {
      fail('Downloaded file is not a valid Switch NRO binary (missing NRO0 header).');
    }

    if (hasMtp) {
      console.log('Uploading kaivesper.nro to Switch 2 (/switch/kaivesper.nro) over MTP...');
      pushMtpFile(String(mtpPath).trim(), 'switch', tmpNro);
      console.log(`\nDONE! KaiVesper (${sourceDesc}) updated on Switch 2 via MTP (/switch/kaivesper.nro)!`);
      console.log('Reopen hbmenu -> KaiVesper on your Switch 2 to use the new version.');
    } else {
      const switchDir = `${letter}:\\switch`;
      fs.mkdirSync(switchDir, {recursive: true});
      const dst = path.join(switchDir, 'kaivesper.nro');
      fs.copyFileSync(tmpNro, dst);
      console.log(`\nDONE! KaiVesper (${sourceDesc}) installed to:\n  ${switchDir}`);
    }
  } finally {
    try { fs.rmSync(tmpDir, {recursive: true, force: true}); } catch {}
  }
}

function countDirStats(dir) {
  let files = 0;
  let bytes = 0;
  if (!fs.existsSync(dir)) return {files, bytes};
  for (const ent of fs.readdirSync(dir, {withFileTypes: true})) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      const sub = countDirStats(full);
      files += sub.files;
      bytes += sub.bytes;
    } else if (ent.isFile()) {
      files++;
      bytes += fs.statSync(full).size;
    }
  }
  return {files, bytes};
}

function backupVesperSaves({sdDrive = null, mtpPath = null, outDir = null}) {
  const hasMtp = Boolean(mtpPath && String(mtpPath).trim());
  const letter = hasMtp ? '' : validateSdDriveLetter(sdDrive);
  if (!hasMtp && !letter) fail('Select a MicroSD drive or connected Switch 2 (MTP) first.');

  const now = new Date();
  const stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const baseOut = (outDir && String(outDir).trim())
    ? path.resolve(String(outDir).trim())
    : path.join(os.homedir(), '.kaivesper-prep', 'save-backups');
  const destDir = path.join(baseOut, `vesper-saves-${stamp}`);

  if (hasMtp) {
    console.log('Backing up KaiVesper saves (/vesper/sd_saves, /vesper/saves, hosts.cfg, options.cfg) from Switch 2 over MTP...');
    fs.mkdirSync(destDir, {recursive: true});
    const tmpVesper = path.join(destDir, '.mtp-vesper-tmp');
    fs.mkdirSync(tmpVesper, {recursive: true});
    try {
      const resVesper = pullMtpTree(String(mtpPath).trim(), 'vesper', tmpVesper);
      if (resVesper === 'MISSING') {
        try { fs.rmSync(destDir, {recursive: true, force: true}); } catch {}
        fail('No /vesper/sd_saves/ or /vesper/saves/ folder found on Switch 2 yet.');
      }
      const srcSd = path.join(tmpVesper, 'sd_saves');
      const srcLg = path.join(tmpVesper, 'saves');
      const hasSd = fs.existsSync(srcSd) && fs.statSync(srcSd).isDirectory();
      const hasLg = fs.existsSync(srcLg) && fs.statSync(srcLg).isDirectory();
      if (!hasSd && !hasLg) {
        try { fs.rmSync(destDir, {recursive: true, force: true}); } catch {}
        fail('No /vesper/sd_saves/ or /vesper/saves/ folder found on Switch 2 yet.');
      }
      if (hasSd) fs.renameSync(srcSd, path.join(destDir, 'sd_saves'));
      if (hasLg) fs.renameSync(srcLg, path.join(destDir, 'saves'));
      for (const cfg of ['hosts.cfg', 'options.cfg']) {
        const cfgPath = path.join(tmpVesper, cfg);
        if (fs.existsSync(cfgPath) && fs.statSync(cfgPath).isFile()) {
          fs.renameSync(cfgPath, path.join(destDir, cfg));
        }
      }
    } finally {
      try { fs.rmSync(tmpVesper, {recursive: true, force: true}); } catch {}
    }
  } else {
    const srcSd = `${letter}:\\vesper\\sd_saves`;
    const srcSaves = `${letter}:\\vesper\\saves`;
    const hasSd = fs.existsSync(srcSd);
    const hasLg = fs.existsSync(srcSaves);
    if (!hasSd && !hasLg) {
      fail(`No save folders found on MicroSD (${srcSd} or ${srcSaves}).`);
    }
    fs.mkdirSync(destDir, {recursive: true});
    if (hasSd) {
      console.log(`Backing up SD Direct Saves from ${srcSd}...`);
      copyDirRecursive(srcSd, path.join(destDir, 'sd_saves'));
    }
    if (hasLg) {
      console.log(`Backing up legacy isolated saves from ${srcSaves}...`);
      copyDirRecursive(srcSaves, path.join(destDir, 'saves'));
    }
    for (const cfg of ['hosts.cfg', 'options.cfg']) {
      const cfgPath = `${letter}:\\vesper\\${cfg}`;
      if (fs.existsSync(cfgPath)) fs.copyFileSync(cfgPath, path.join(destDir, cfg));
    }
  }

  const stats = countDirStats(destDir);
  console.log(`\nDONE! Backed up ${stats.files} save file(s) (${(stats.bytes / 1024 / 1024).toFixed(2)} MB) to:`);
  console.log(`  ${destDir}`);
  return destDir;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  (async () => {
    if (args[0] === '--prepare-json') {
      await prepareNup(JSON.parse(args[1]));
    } else if (args[0] === '--prepare-sw1-json') {
      await prepareSw1(JSON.parse(args[1]));
    } else if (args[0] === '--patch-sd-json') {
      patchExistingSdGames(JSON.parse(args[1]));
    } else if (args[0] === '--update-nro-json') {
      await updateKaivesperNro(JSON.parse(args[1]));
    } else if (args[0] === '--backup-saves-json') {
      backupVesperSaves(JSON.parse(args[1]));
    } else {
      console.log('Usage: node prepare-win.cjs --prepare-json \'{"nupPath":"...","gameName":"..."}\'');
      console.log('   or: node prepare-win.cjs --prepare-sw1-json \'{"exefsPath":"...","romfsPath":"...","gameName":"..."}\'');
      console.log('   or: node prepare-win.cjs --patch-sd-json \'{"sdDrive":"D"}\'');
      console.log('   or: node prepare-win.cjs --update-nro-json \'{"sdDrive":"D"}\'');
      console.log('   or: node prepare-win.cjs --backup-saves-json \'{"sdDrive":"D"}\'');
    }
  })().catch(err => {
    console.error('ERROR: ' + (err.message || err));
    process.exit(1);
  });
}

module.exports = {resolveWindowsNup, nupEnv, prepareNup, prepareSw1, patchExistingSdGames, updateKaivesperNro, backupVesperSaves, inspectSw1Folder, detectAutoSdkPatches, bakeIps32IntoNso, copyFileSplitFat32, VENV_DIR, DEFAULT_OUT_BASE};
