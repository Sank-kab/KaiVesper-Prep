# KaiVesper Prep

**Windows Native `.nup`, Unencrypted `ExeFS / RomFS` & `kaiHEN` Patch/Launch Tool** — by **sank-kab** *(v0.7.2-beta)*

> [!TIP]
> ### New to KaiVesper? Start Here — Complete Step-by-Step Beginner's Guide!
> First time setting up **KaiVesper-Prep**, `kaiHEN`, Switch 2 Hosts (`SW1` / `SW2` / `S2E`), **SD Direct Saves**, Mods, or USB MTP?
> 👉 **[Read GUIDE.md — Complete Beginner's Tutorial](GUIDE.md)**

---

> [!CAUTION]
> ### Anti-Piracy & Legal Disclaimer
> **KaiVesper Prep does NOT support, facilitate, or condone software piracy.**
> - This project contains **zero** Nintendo proprietary code, encryption keys, firmware, signed binaries, or copyrighted game assets.
> - KaiVesper Prep **only** operates on **unencrypted** packages/directories (`.nup`, `exefs/`, `romfs/`, `romfs.bin`) and open-source homebrew (`kaiHEN`, `ns2jb`). It does **not** decrypt `.nsp`, `.xci`, `.nca`, or DRM-protected files and includes **no** key-derivation or DRM-bypass functionality.
> - Use this tool strictly with **homebrew or legally obtained unencrypted backups of software you personally own**.
> - "Nintendo" and "Nintendo Switch" are registered trademarks of Nintendo Co., Ltd. This project is an independent open-source effort and is not affiliated with or endorsed by Nintendo.

> [!WARNING]
> ### Console Safety, Data Loss & No-Warranty Disclaimer
> **USE ENTIRELY AT YOUR OWN RISK.**
> - Preparing modified game profiles and running homebrew (`kaiHEN`) on a Nintendo Switch 2 carries inherent risks, including **application crashes, save-data corruption, microSD filesystem errors, account/console bans if used online, or potential console instability/bricking**.
> - Always back up your microSD card and important save data before writing files or launching homebrew on your console.
> - This software is provided **"AS IS"**, without warranty of any kind, express or implied, under the GPL-2.0 license. The author (`sank-kab`) assumes **zero liability** for any damage, bricking, ban, or data loss.

---

## Overview

**KaiVesper Prep** is a lightweight Windows companion app for **[KaiVesper](https://github.com/Sank-kab/KaiVesper)** (`kaivesper.nro`):
- **Zero WSL required** for `.nup` extraction and `ExeFS / RomFS` installation (WSL2 is only used by **`Launch kaiHEN`**)
- **Zero `npm install` / zero external Node dependencies**
- **1-Click Patched `kaiHEN` Builder & WSL2-based Launcher** built right in
- **Zero Host setup on PC** — profiles are automatically placed into `/ns2jb-modloader/sw2/` or `/sw1/` on your MicroSD with `main.npdm` cleanly skipped, so you choose your Host title directly on Switch 2 inside **KaiVesper → Hosts**!

---

> [!IMPORTANT]
> ### Upgrading to `v0.7.2-beta` (Redesigned Desktop UI + Security Hardening + `.nup` `--package-index` AOC Fix + MTP & `kaiHEN` Polish)
> Coming from **`v0.7.1-beta`**, `v0.7.0-beta`, `v0.6.x`, or older? Your existing games and saves are preserved — follow **[How to Upgrade from Older Versions](#how-to-upgrade-from-older-versions-v071--v070--v06x--v05x--v04x--v03x)** below. **Highlights in `v0.7.2-beta`:**
> - **Redesigned Desktop Sidebar UI:** unified Obsidian + Switch 2 dual-accent design matching `KaiVesper v0.7.1-beta`, persistent synced **Target Switch 2 / MicroSD** sidebar card (with 1-click `Update kaivesper.nro` & `Backup Saves`), step-by-step guided cards with custom toggle switches, collapsible advanced/manual panels, and color-coded Activity Log with 1-click Copy.
> - **Localhost Security Hardening:** per-session CSRF token (`X-KV-Token`), strict `Host` / `Origin` / `Sec-Fetch-Site` / CSP checks, PowerShell env-var passing (zero string interpolation), UNC/path-traversal & Zip-Slip guards, and safe output-directory checks.
> - **`.nup` `--package-index` & Staging Fixes:** fixes `.nup` extraction of bundled **AOC / Upgrade Pack** (`[1] addon`), standalone update (`[0] update`), and multi-AOC packages; fixes `prepareSw1()` `emptyBase` isolation over MTP; eliminates 120s MTP hangs on 0-byte files and caches the compiled C# WPD DLL on disk.
> - **Optimized `kaiHEN 20261208-v14` Patch:** synthetic fallback `meta.bin` safety guard + **416 B reclaimed** in `builtin-resident.bin` (`31,888 / 32,768 B`, **880 B headroom**). Rebuild patched `kaiHEN 20261208-v14` in Tab 3 and **reboot your Switch 2 once**!

---

## Features

1. **Tab 1 — Extract `.nup` to MicroSD (`ExeFS + RomFS + AOC`):**
   - Automatically detects **Switch 2 (`04...`)**, **Switch 2 Edition (`04...001`, writing `is_s2e=1` to `vesper.info`)**, and **Switch 1 (`01...`)** packages from Title ID, and extracts any bundled **AOC / Upgrade Pack** packages into `aoc_XXX.romfs.bin`.
   - Full Unicode / UTF-8 filename support in native Windows pickers (handles special characters like en-dashes `–` cleanly).
   - **Automatic `.nup` TOC gap recovery:** transparently recovers uncorrupted `.nup` containers produced by third-party packers that left a directory's `child_count = 0` while all child slots remain intact (exact SHA-256 verified TOC).
   - Extracts clean unencrypted `NSO0` executables into `exefs/` (skipping `main.npdm` while preserving any existing `exefs/meta.bin` or exporting the 128-byte unsigned `META` header from `main.npdm` / `.nup` `TLV_NPDM`, with a synthetic `0x51` Switch 2 fallback when absent).
   - **Universal SDK Auto-Patcher (`exefs_patches/<sdkBuildId>.ips32` + Pre-Baked `exefs/sdk` — unified across all modes):**
     - Scans **`main` + `subsdk0..9`** (catching Unity/`il2cpp` and multi-module titles) and automatically skips 32-bit ARM32 Switch 1 NSOs.
     - **`FinishStartupLogo` micro-patch:** detects games that never call `nn::oe::FinishStartupLogo()` — **including dynamic `nn::ro::LoadModule` titles** — and injects a PAC-safe tail-call (`ret`, `retab`, and `retaa`, including leaf functions) so startup logos dismiss cleanly even on `Manual Logo` Hosts.
     - **`MountTemporaryStorage -> RamDisk` trampoline (PAC/BTI-safe for `pacibsp`/`paciasp`/`bti`):** redirects temporary storage mounts to a userland `nn::fs::MountRamDisk` buffer (zero NACP quota required). `MountCacheStorage -> RamDisk` is opt-in (off by default) so KaiVesper's SD Direct Saves keeps Cache storage persistent on microSD without wasting 16 MiB RAM.
     - **`ProfanityFilter(ngc-bypass)` (BTI-safe for `paciasp`/`pacibsp`/`bti`):** prevents crashes on Switch 2 BTI pages when a Host lacks `ngc:u`.
     - **Direct `exefs/sdk` Baking (`bakeIps32IntoNso`):** decompresses ZBIC/LZ4 `exefs/sdk` and bakes all SDK compatibility patches straight into an uncompressed `NSO0`, guaranteeing full compatibility on **both** `kaiHEN 20261128.1+` / `20261208-v14` Built-in LayeredFS and legacy `kaiHEN 20261117.1`.
   - Merges Base + Update (or Switch 1 + Switch 2 Edition) RomFS and packs a ready-to-load `romfs.bin` directly onto your MicroSD **or connected Switch 2 via USB MTP / `Kai-MTP` USB 3.0** (`<SD>:\ns2jb-modloader\sw2\<name>\` or `sw1\<name>\`), with an optional **FAT32 4 GB split (`romfs.bin/00`, `01`, …)** checkbox *(experimental — not yet tested on physical FAT32 microSD hardware)*.
2. **Tab 2 — Install Unencrypted `ExeFS + RomFS` (`Switch 1`, `Switch 2` & `Switch 2 Edition` → MicroSD or USB MTP):**
   - Supports **Switch 2 (`/sw2/`)**, **Switch 2 Edition dual-folder dumps (`game_switch1/` + `game_switch2/` + `dlc/`)**, **`base/` + `updates/<ver>/` dumps**, and **Switch 1 (`/sw1/`)** unencrypted folders.
   - **Quick-Pick Auto-Detect:** select a parent game folder to auto-fill `exefs/`, `romfs/` (or `romfs.bin`), base RomFS merge, `dlc/` → `aoc_XXX.romfs.bin`, `exefs_patches/`, `sw1`/`sw2`/`is_s2e` metadata, and profile name.
   - Copies any user `exefs_patches/` **before** generating and pre-baking the universal v0.7.0+ SDK auto-patches so freshly generated patches always take precedence without losing custom mods.
   - **Zero-Duplicate Direct MTP Streaming:** when uploading directly to Switch 2 over USB MTP, pre-built `romfs.bin` / `aoc_*.romfs.bin` files and loose `romfs/` folders stream straight from their original PC path without creating redundant multi-GB temporary copies.
3. **1-Click `Patch Existing SD Games`, Native `Kai-MTP` USB 3.0 Turbo Engine & Honest Live Progress Bar:**
   - **MicroSD Card Reader:** scans every game profile already on `<SD>:\ns2jb-modloader\` (`sw2/`, `s2e/`, `sw1/`, `contents/`) **and** any currently `ACTIVE` game staged inside `<SD>:\kaihen\contents\<TID>\`, baking all SDK compatibility patches into `exefs/sdk` and updating `exefs/meta.bin` / `vesper.info` (including `subsdk0..9` static scan, `rem_mem_mb`, and `device_save`) **in place** — without re-extracting or re-copying multi-gigabyte `romfs.bin` images!
   - **Full Direct Switch 2 USB MTP + Native [`Kai-MTP`](https://github.com/Sank-kab/Kai-MTP) USB 3.0 Turbo Engine:**
     - Works across **every tab** — **Tab 1 (`.nup` extract & upload)**, **Tab 2 (`ExeFS + RomFS` direct upload)**, **Tab 3 (`Install kaiHEN to SD`)**, **`Patch Existing SD Games`**, **`Update kaivesper.nro`**, and **`Backup Saves`** — **zero microSD removal & zero Zadig/drivers required**!
     - Auto-detects **`Kai-MTP` v3.0** via `OP_TurboInfo` (`0x9F07`): checks free SD space up front, pre-allocates files natively via Horizon OS `FsFile` (> 4 GiB exFAT native), and streams **64 MiB chunks with 4 MiB double-buffered WPD DMA** over **USB 3.0 SuperSpeed** (up to **~200 MiB/s** on cable) or 8 MiB chunks on USB 2.0.
     - Automatically falls back to native 64-bit Windows WPD `IStream` (`pushtree` / `push`, cached folder enumeration, `WPD_OBJECT_FORMAT_ASSOCIATION`) on stock **`OunceMTP`** or other MTP servers.
   - **`Patch Local Folder...`:** also lets you patch any local PC folder (`exefs/`, a single game profile, `sw2/`, or `ns2jb-modloader/`).
   - **1-Click `Update kaivesper.nro` & `Backup Saves` (left sidebar):** downloads the latest official `kaivesper.nro` release from GitHub directly to `/switch/kaivesper.nro` (SD or USB MTP), and backs up `/vesper/sd_saves/`, legacy `/vesper/saves/`, `hosts.cfg`, and `options.cfg` to `%USERPROFILE%\.kaivesper-prep\save-backups\` with one click.
   - **Byte-Accurate Live Progress Bar & Color-Coded Activity Log:** tracks real-time `%`, GB/MB transferred, file count, `MB/s` speed, and `ETA` across `.nup` RomFS extraction, `romfs.bin` / AOC packing, FAT32 splitting, and USB MTP uploads — capped at `99%` while running and reaching `100%` only when the entire operation truly finishes.
4. **Tab 3 — `kaiHEN Setup`:**
   - **1-Click `Patch & Build kaiHEN 20261208-v14` *(Recommended)*:** automatically downloads `ouncebrew/kaihen` commit `75b2ab1c` (protocol **v14**) + official `20261201.1` runtime base (`hbmenu.nro`, `OunceShell`, shared libs), applies KaiVesper's bundled patch (`patches/kaivesper-20261208-v14-meta-merge.patch`, `builtin-resident.bin` `31,888 / 32,768 B` with **880 B headroom**), compiles all 5 coordinated components (**`libkaihen` + `ro/main` + `hen/main` + `bootstrap.bin` + `attach/subsdk`**) inside Docker (`ounce-devkit:latest`, auto-built on first run if missing), sets `"hen_reload": 1` in `system.json`, and assembles `%USERPROFILE%\.kaivesper-prep\kaiHEN-20261208-v14-kaivesper-patched` with:
     - **Upstream PR #63 (`feature/plugin-reload`, protocol v14)** — start, stop, and restart plugins without rebooting the console,
     - **Upstream PR #65 (`feature/hen-hot-reload`) & PR #70 (`fix/reload-audit` + R-launch fix)** — reload `kaiHEN` without rebooting + clean R-hold detection,
     - **`exefs/meta.bin` Bidirectional Dynamic `main.npdm` Auto-Merge** (grows **and** shrinks `RemoteMemorySize` (`0x10`) and `SystemResourceSize` (`0x14`) to match the target title's exact budget, clears `OptimizeMemoryAllocation` (`0x10`) when `0x14 == 0`, decouples `DisableDeviceAddressSpaceMerge` (`0x20`), clears XOM `PreventCodeReads` (`0x0C & 0x80`) and FW 23 `EnableShadowStack` (`0x0D & 0x01`), merges `MainThreadStackSize`, `EnableAliasRegionExtraSize`, and SW1 `32↔64-bit` / `36→39-bit` flags — while strictly preserving the Host's signed `ACID`/`ACI0`),
     - **PR #47 Switch 1 / Switch 2 Edition R-launch fix** (recommended for Civ VII Semi-Untethered),
     - **Loose-`exefs/` IPS Patch Support** (`.ips` / `.ips32` / `.pchtxt` mods apply to loose `exefs/` files as well),
     - Plus native **`romfs.replace`**, **`kaihen.ini`**, and **FAT32 split `romfs.bin/`**!
   - **1-Click `Download Stock kaiHEN 20261201.1 (No Docker)`:** downloads official stock `ouncebrew/kaihen` (`20261201.1+`) with zero Docker required (already supports native `romfs.replace` & FAT32 split).
   - **Dedicated Exploit Switcher — `SmileBASIC (PC / WSL2)` vs `Civilization VII (Semi-Untethered / SD)`:**
     - **`SmileBASIC (PC / WSL2)`:** auto-downloads/updates `ns2jb` (`hen.cjs` / `run.cjs`) and runs it via **WSL2 + Node.js** with a **PC LAN IP selector**, live **`V=START(...)` command banner** (+ Copy), interactive **stdin**, and automatic **`kaiHEN Active!`** indicator.
     - **`Civilization VII (Semi-Untethered / SD)`:** 1-click **`Install kaiHEN to SD`** (works on **both MicroSD drive letters and Switch 2 USB MTP**) copies `/kaihen/bootstrap.bin` (`Civ-Autoloader`), `/kaihen/bin/bootstrap.bin` (`CivSwitchFS-kaiHEN` v1.1/v4/v5/v6), `/kaihen/bin/*`, `/kaihen/lib/*`, `system.json`, `/hbmenu.nro`, and creates `/kaihen/civswitchfs-skipcheck` while safely preserving existing `kaihen.ini`, `plugins/`, and `contents/`. Zero PC/WSL2 required at boot!
5. **6-Language Interface (English default):**
   - English, Italiano, Español, Français, Deutsch, 日本語 (persisted in browser storage).
6. **Native Windows Ergonomics:**
   - Native Windows file/folder pickers, automatic MicroSD drive detection, 1-click native Windows `nup` installer (isolated Python venv in `%USERPROFILE%\.kaivesper-prep\nup-venv`), stale-server auto-restart, and safe process-tree cancellation (`taskkill /T /F`).

---

## Prerequisites (Windows 10 / 11)

1. **Node.js 18 or newer (LTS)** — https://nodejs.org
2. **Python 3.9 or newer** — https://www.python.org/downloads/ *(required for `.nup` extraction and PC-side `romfs.bin` packing; check **"Add python.exe to PATH"** during installation)*
3. **WSL2 + Node.js inside WSL** *(only required for **`Launch kaiHEN`**)*
4. **Docker** *(only required if you use **`Patch & Build kaiHEN`**; NOT required for `.nup`, `ExeFS + RomFS`, or **`Launch kaiHEN`**)* — either **Docker Desktop for Windows** (https://www.docker.com/products/docker-desktop/) or Docker running inside WSL2.

> **Note:** An **exFAT-formatted microSD card** is strongly recommended for games whose `romfs.bin` exceeds 4 GiB. An optional **FAT32 4 GB split (`romfs.bin/00`, `01`, …)** mode for `kaiHEN 20261201+` is included as an **experimental** feature (not yet tested on physical FAT32 microSD hardware).

---

## How to Upgrade from Older Versions (`v0.7.1` / `v0.7.0` / `v0.6.x` / `v0.5.x` / `v0.4.x` / `v0.3.x`)

Follow these steps in order for a smooth upgrade (your existing games and saves are preserved):

1. **(Optional safety step) Back up your saves:**
   - Click **`Backup Saves`** in the left sidebar of **KaiVesper-Prep** (works over MicroSD reader or USB MTP) to keep a copy of `sdmc:/vesper/sd_saves/`, `sdmc:/vesper/saves/`, `hosts.cfg`, and `options.cfg` on your PC.
2. **Update KaiVesper-Prep (Windows) & `kaivesper.nro`:**
   - Download the latest **[KaiVesper-Prep](../../releases)** release (`v0.7.2-beta`) and extract it (or `git pull` if cloned).
   - Click 1-click **`Update kaivesper.nro`** in the left sidebar (works over MicroSD reader or USB MTP), or manually copy `kaivesper.nro` from **[KaiVesper Releases](https://github.com/Sank-kab/KaiVesper/releases)** (`v0.7.1-beta`) to `SD:/switch/kaivesper.nro`.
3. **Rebuild patched `kaiHEN 20261208-v14` *(recommended for PR #63/#65/#70 + `meta.bin` auto-merge!)*:**
   - Open the **`kaiHEN Setup`** tab and click **`Patch & Build kaiHEN 20261208-v14`** to compile protocol v14 (plugin reload + HEN hot-reload + R-launch fix) together with bidirectional `RemoteMemorySize` / `SystemResourceSize` (with synthetic fallback guard), XOM/ShadowStack cleanup, and unified SW1 address-space auto-merge.
   - If you use **Civ VII (Semi-Untethered)**, select your MicroSD drive **or Switch 2 over USB MTP** and click **`Install kaiHEN to SD`** to update the files on your console.
   - **Reboot your Switch 2 completely once** before launching the new `kaiHEN` if an older `kaiHEN` was running since last boot.
4. **(Recommended) Re-patch existing SD games & re-activate active games:**
   - Select your **MicroSD drive** (or your Switch 2 connected over USB **`Kai-MTP` / `OunceMTP`**) and click **`Patch Existing SD Games`** (never touches `romfs.bin`). This applies the `paciasp` BTI fix, scans `subsdk0..9` (including `s2e/`), fixes leaf `retab`/`retaa` hooks, and refreshes `meta.bin` / `vesper.info`.
   - *(Note for `v0.6.0-beta` upgraders: if a Switch 2 game already had an older non-BTI `ProfanityFilter` patch pre-baked into `exefs/sdk` or in `exefs_patches/` and still closes on launch, either disable that `.ips32` in KaiVesper's `[>]` Patch Manager — `v0.7.0-beta+`'s Stand-in handles `ngc:u` automatically — or restore a clean `exefs/sdk` and re-patch.)*
   - On Switch 2 in **KaiVesper**, re-activate any currently active game so the new `v0.7.1-beta` low-overhead Stand-in `subsdk` is injected.
5. **Check your Hosts in KaiVesper (`SW1` / `SW2` / `S2E`):**
   - Open **KaiVesper** on Switch 2 → **`Hosts`** tab (`[R]`).
   - Confirm your `SW1`, native `SW2`, and `S2E` Hosts. With `v0.7.1-beta` + patched `kaiHEN`, previously incompatible Hosts (`Manual Logo`, `StartupUserAccount=0`, `VideoCapture=0`, mismatched `RemoteMemorySize`/`SystemResourceSize`, or Hosts with their own DLCs) are now handled automatically!
6. **Launch your games — legacy saves migrate automatically:**
   - With **SD Direct Saves** enabled (default), the first time you load an existing game KaiVesper automatically copies your old save from `sdmc:/vesper/saves/` into `sdmc:/vesper/sd_saves/<game>/<uid>/` and safely restores `_stock` on your Host's NAND if an older swap was active.
   - If you prefer the old NAND save-swap behavior, you can toggle **SD Direct Saves** OFF anytime in **Saves & System**.

---

## Quick Start

1. Download or clone this repository and double-click **`Launch KaiVesper Prep.vbs`** (or `launch.bat`).
   - The launcher starts a local server on `127.0.0.1`, selects an available port, and opens the app window (Microsoft Edge app mode, or your default browser).
2. **Prepare `kaiHEN 20261208-v14` (Tab 3 — `kaiHEN Setup`):**
   - Click **`Patch & Build kaiHEN 20261208-v14`** *(recommended — requires Docker)* to build protocol v14 (`75b2ab1c` with PR #63/#65/#70) + KaiVesper's `meta.bin` auto-merge patch. Or click **`Download Stock kaiHEN 20261201.1 (No Docker)`** if you don't have Docker.
   - Then choose your exploit below:
     - **SmileBASIC:** select your **PC LAN IP**, open **SmileBASIC** in Direct mode on Switch 2, click **`Launch kaiHEN (SmileBASIC)`**, and type the highlighted `V=START(...)` command.
     - **Civilization VII (Semi-Untethered):** select your MicroSD drive **or Switch 2 over USB MTP** and click **`Install kaiHEN to SD (Civ VII / Semi-Untethered)`** *(make sure the `Civ-Autoloader` / `CivSwitchFS-kaiHEN` exploit save is installed in Civ VII on your console; click **`Update kaivesper.nro`** in the left sidebar if KaiVesper is not on your SD yet)*.
3. **Prepare or Re-Patch Games (Tab 1 or Tab 2 — via MicroSD Reader or Direct USB MTP / `Kai-MTP` USB 3.0):**
   - **Upgrading existing SD games:** select your MicroSD drive (or Switch 2 via `Kai-MTP` / `OunceMTP`) and click **`Patch Existing SD Games`** once so `FinishStartupLogo`, PAC/BTI-safe `MountTemporaryStorage -> RamDisk`, and `ProfanityFilter` bypass are cleanly applied (leaving Cache storage persistent on microSD via SD Direct Saves).
   - **Extract `.nup`:** *(first time only)* click **`1-Click Install nup`** in the sidebar footer (~30s), then pick a `.nup` file, confirm the profile name and MicroSD drive (or connected Switch 2 `MTP:` device), and click **`Extract & Place on SD`**.
   - **ExeFS + RomFS:** click **`Pick Folder...`** on your unencrypted game folder (auto-fills `exefs/`, `romfs/`, generation, and detection badges — or expand *Manual paths* to pick individually), confirm your MicroSD or Switch 2 `MTP:` device, and click **`Install ExeFS + RomFS to SD`**.
4. Safely eject your MicroSD card, insert it into your Switch 2, open **KaiVesper** in hbmenu, pick your Host in the **Hosts** tab (**`Auto Logo (Best)`** recommended), and load your game from **Games**!

---

## Troubleshooting

- **"Node.js 18+ is required" popup on launch:** Install Node.js LTS from https://nodejs.org, then reopen `Launch KaiVesper Prep.vbs`.
- **"Python missing" pill in sidebar:** Install Python 3.9+ from https://www.python.org/downloads/ (checking *Add to PATH*). For Mode 2 (`ExeFS + RomFS`), you can also toggle off *"Pack loose `romfs/` into `romfs.bin` on PC"* to copy `romfs/` directly and let KaiVesper pack it on-console.
- **"Docker missing" pill in sidebar:** Install and start Docker Desktop (or start Docker in WSL2) before clicking **`Patch & Build kaiHEN`**. If you already have a patched kaiHEN folder, **`Launch kaiHEN`** works without Docker.
- **`Launch kaiHEN` needs WSL2 + Node.js inside WSL** (ns2jb uses Linux Unix sockets, unsupported by Node on Windows). Install with `wsl --install`, then Node.js 18+ in your distro. If the Switch 2 cannot reach the PC, enable WSL *mirrored networking* (`networkingMode=mirrored` in `%USERPROFILE%\.wslconfig`, then `wsl --shutdown`).
- **Switch 2 cannot connect during `Launch kaiHEN`:** Ensure your Switch 2 and PC are on the same local Wi-Fi/LAN, select your real LAN IP (e.g. `192.168.x.x`) in the **PC LAN IP** dropdown (not a virtual WSL/VPN adapter), and allow Node.js on Private networks in Windows Firewall if prompted.
- **Cancelling a running job:** Click **`Cancel`** or **`Stop kaiHEN`** — KaiVesper Prep terminates the entire process tree cleanly.

---

## Credits & Third-Party Software

- Bundles **[`a55uka/nup`](https://github.com/a55uka/nup)** (MIT) for unencrypted `.nup` extraction (with `zstandard` installed on demand in an isolated Python venv).
- Bundles a WebAssembly ZBIC decoder (`lib/zbic.wasm`) built with **Zstandard (`zstd`, BSD-3-Clause / GPL-2.0)** and **WASI libc (MIT / Apache-2.0)**.
- Downloads & patches **[`ouncebrew/kaihen`](https://github.com/ouncebrew/kaihen)** (GPL-2.0, commit `75b2ab1c` protocol v14) using **[`ouncebrew/ounce-devkit`](https://github.com/ouncebrew/ounce-devkit)** and KaiVesper's bundled LayeredFS compatibility patch (`patches/kaivesper-20261208-v14-meta-merge.patch`).
- Supports native USB 3.0 Turbo transfers with **[`Sank-kab/Kai-MTP`](https://github.com/Sank-kab/Kai-MTP)** (WPD `OP_Turbo*` `0x9F01`–`0x9F0A`) with automatic fallback to standard Windows WPD MTP (`OunceMTP`).
- Launches patched `kaiHEN` (through WSL2) using **[`kurumuz/ns2jb`](https://gitlab.com/kurumuz/ns2jb)** (`hen.cjs` / `run.cjs`).

## License

Licensed under the **GNU General Public License v2.0 only (`GPL-2.0-only`)**. See [LICENSE](LICENSE) for full terms.
