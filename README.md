# KaiVesper Prep

**Windows Native `.nup`, Unencrypted `ExeFS / RomFS` & `kaiHEN` Patch/Launch Tool** — by **sank-kab** *(v0.7.0-beta)*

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
> ### Upgrading to `v0.7.0-beta` (`kaiHEN 20261201.1` Bidirectional `meta.bin` Merge + `KaiVesper v0.7.0-beta`)
> Coming from **`v0.6.x`**, `v0.5.x`, `v0.4.x`, or `v0.3.x`? Your existing games and saves are preserved — follow the steps in **[How to Upgrade from Older Versions](#how-to-upgrade-from-older-versions-v06x--v05x--v04x--v03x)** below. **Important:** rebuild patched `kaiHEN 20261201.1` in Tab 3 and **reboot your Switch 2 once** so the new bidirectional `RemoteMemorySize` / `SystemResourceSize` & XOM/ShadowStack merge takes effect!

---

## Features

1. **Tab 1 — Extract `.nup` to MicroSD (`ExeFS + RomFS + AOC`):**
   - Automatically detects **Switch 2 (`04...`)**, **Switch 2 Edition (`04...001`, writing `is_s2e=1` to `vesper.info`)**, and **Switch 1 (`01...`)** packages from Title ID, and extracts any bundled **AOC / Upgrade Pack** packages into `aoc_XXX.romfs.bin`.
   - Full Unicode / UTF-8 filename support in native Windows pickers (handles special characters like en-dashes `–` cleanly).
   - Extracts clean unencrypted `NSO0` executables into `exefs/` (skipping `main.npdm` while exporting only its 128-byte unsigned `META` header to `exefs/meta.bin` so patched `kaiHEN 20261201.1` automatically merges `RemoteMemorySize`, `SystemResourceSize`, `MainThreadStackSize`, `EnableAliasRegionExtraSize`, and 32-bit flags into any Host's signed `main.npdm`).
   - **Universal SDK Auto-Patcher (`exefs_patches/<sdkBuildId>.ips32` + Pre-Baked `exefs/sdk`):**
     - Scans **`main` + `subsdk0..9`** (properly catching Unity/`il2cpp` and multi-module titles).
     - **`FinishStartupLogo` micro-patch:** detects games that never call `nn::oe::FinishStartupLogo()` — **including dynamic `nn::ro::LoadModule` titles** — and injects a PAC-safe tail-call (`ret`, `retab`, and `retaa`, including leaf functions) so startup logos dismiss cleanly even on `Manual Logo` Hosts.
     - **`MountTemporaryStorage -> RamDisk` trampoline:** redirects temporary storage mounts to a userland `nn::fs::MountRamDisk` buffer (zero NACP quota required). `MountCacheStorage -> RamDisk` is now opt-in (off by default) so KaiVesper's SD Direct Saves keeps Cache storage persistent on microSD without wasting 16 MiB RAM.
     - **`ProfanityFilter(ngc-bypass)` (BTI-safe for `paciasp`/`pacibsp`/`bti`):** prevents crashes on Switch 2 BTI pages when a Host lacks `ngc:u`.
     - **Complete `meta.bin` export:** exports real 128-byte `META` headers from `main.npdm` or `.nup` `TLV_NPDM`, and generates complete `0x51` synthetic Switch 2 `meta.bin` headers when absent.
     - **Direct `exefs/sdk` Baking (`bakeIps32IntoNso`):** decompresses ZBIC/LZ4 `exefs/sdk` and bakes all SDK compatibility patches straight into an uncompressed `NSO0`, guaranteeing full compatibility on **both** `kaiHEN 20261128.1+` / `20261201.1+` Built-in LayeredFS and legacy `kaiHEN 20261117.1`.
   - Merges Base + Update (or Switch 1 + Switch 2 Edition) RomFS and packs a ready-to-load `romfs.bin` directly onto your MicroSD (`<SD>:\ns2jb-modloader\sw2\<name>\` or `sw1\<name>\`), with an optional **FAT32 4 GB split (`romfs.bin/00`, `01`, …)** checkbox for `kaiHEN 20261201+` *(experimental — not yet tested on physical FAT32 microSD hardware)*.
2. **Tab 2 — Install Unencrypted `ExeFS + RomFS` (`Switch 1`, `Switch 2` & `Switch 2 Edition` → MicroSD):**
   - Supports **Switch 2 (`/sw2/`)**, **Switch 2 Edition dual-folder dumps (`game_switch1/` + `game_switch2/` + `dlc/`)**, **`base/` + `updates/<ver>/` dumps**, and **Switch 1 (`/sw1/`)** unencrypted folders.
   - **Quick-Pick Auto-Detect:** select a parent game folder to auto-fill `exefs/`, `romfs/` (or `romfs.bin`), base RomFS merge, `dlc/` → `aoc_XXX.romfs.bin`, `exefs_patches/`, `sw1`/`sw2`/`is_s2e` metadata, and profile name.
   - Exports `exefs/meta.bin`, `icon.jpg`, and `vesper.info`, applies and pre-bakes the universal SDK auto-patches, optionally packs loose `romfs/` into `romfs.bin` on PC, and optionally splits >4 GB images for FAT32 *(experimental — untested on physical FAT32)*.
3. **1-Click `Patch Existing SD Games`, Direct USB / OunceMTP Tools & Live Progress Bar:**
   - **MicroSD Card Reader:** scans every game profile already on `<SD>:\ns2jb-modloader\` (`sw2/`, `sw1/`, `contents/`) **and** any currently `ACTIVE` game staged inside `<SD>:\kaihen\contents\<TID>\`, baking all SDK compatibility patches into `exefs/sdk` and updating `exefs/meta.bin` / `vesper.info` **in place** — without re-extracting or re-copying multi-gigabyte `romfs.bin` images!
   - **Direct Switch 2 USB / OunceMTP (`kai-mtp`):** uses native Windows WPD COM API with proper `WPD_OBJECT_FORMAT_ASSOCIATION` folder creation and automatic self-healing for `exefs_patches/`. Supports 1-click **`Patch Existing SD Games`**, **`Update kaivesper.nro`**, and **`Backup Saves`** directly over USB — **zero microSD removal required**!
   - **`Patch Local Folder...`:** also lets you patch any local PC folder (`exefs/`, a single game profile, `sw2/`, or `ns2jb-modloader/`).
   - **1-Click `Update kaivesper.nro` & `Backup Saves` (top bar):** downloads the latest official `kaivesper.nro` release from GitHub directly to `/switch/kaivesper.nro` (SD or OunceMTP), and backs up both `/vesper/sd_saves/` and legacy `/vesper/saves/` to `%USERPROFILE%\.kaivesper-prep\save-backups\` with one click.
   - **Live Progress Bar:** displays real-time `%`, GB transferred, MB/s speed, and ETA during `romfs.bin` copy, RomFS packing, and MTP scanning.
4. **Tab 3 — `kaiHEN (Patch & Launch)`:**
   - **1-Click `Patch & Build kaiHEN 20261201.1 (LFS + meta.bin + Civ)` *(Recommended)*:** automatically downloads official `ouncebrew/kaihen` (`20261201.1`), applies KaiVesper's bundled patch (`patches/kaivesper-20261201.1-meta-merge.patch`), compiles `hen/main` inside Docker (`ounce-devkit:latest`, auto-built on first run if missing), and assembles `%USERPROFILE%\.kaivesper-prep\kaiHEN-20261201.1-kaivesper-patched` with:
     - **`exefs/meta.bin` Bidirectional Dynamic `main.npdm` Auto-Merge** (grows **and** shrinks `RemoteMemorySize` (`0x10`) and `SystemResourceSize` (`0x14`) to match the target title's exact budget, clears `OptimizeMemoryAllocation` (`0x10`) when `0x14 == 0`, decouples `DisableDeviceAddressSpaceMerge` (`0x20`), clears XOM `PreventCodeReads` (`0x0C & 0x80`) and FW 23 `EnableShadowStack` (`0x0D & 0x01`), merges `MainThreadStackSize`, `EnableAliasRegionExtraSize`, and SW1 `32↔64-bit` / `36→39-bit` flags — while strictly preserving the Host's signed `ACID`/`ACI0`),
     - **PR #47 Switch 1 / Switch 2 Edition R-launch fix** (recommended for Civ VII Semi-Untethered),
     - **Loose-`exefs/` IPS Patch Support** (`.ips` / `.ips32` / `.pchtxt` mods apply to loose `exefs/` files as well),
     - Plus `20261201.1`'s native **`romfs.replace`**, **`kaihen.ini`**, and **FAT32 split `romfs.bin/`**!
   - **1-Click `Download Stock kaiHEN 20261201.1 (No Docker)`:** downloads official stock `ouncebrew/kaihen` (`20261201.1+`) with zero Docker required (already supports native `romfs.replace` & FAT32 split).
   - **Dedicated Exploit Switcher — `SmileBASIC (PC / WSL2)` vs `Civilization VII (Semi-Untethered / SD)`:**
     - **`SmileBASIC (PC / WSL2)`:** auto-downloads/updates `ns2jb` (`hen.cjs` / `run.cjs`) and runs it via **WSL2 + Node.js** with a **PC LAN IP selector**, live **`V=START(...)` command banner** (+ Copy), interactive **stdin**, and automatic **`kaiHEN Active!`** indicator.
     - **`Civilization VII (Semi-Untethered / SD)`:** 1-click **`Install kaiHEN to SD`** copies `/kaihen/bootstrap.bin` (`Civ-Autoloader`), `/kaihen/bin/bootstrap.bin` (`CivSwitchFS-kaiHEN` v1.1/v4/v5/v6), `/kaihen/bin/*`, `/kaihen/lib/*`, `system.json`, `/hbmenu.nro`, and creates `/kaihen/civswitchfs-skipcheck` (and standard `/ns2jb-modloader/sw2/`, `/sw1/` folders on blank SDs) while safely preserving existing `kaihen.ini`, `plugins/`, and `contents/`. Zero PC/WSL2 required at boot!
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

## How to Upgrade from Older Versions (`v0.6.x` / `v0.5.x` / `v0.4.x` / `v0.3.x`)

Follow these steps in order for a smooth upgrade (your existing games and saves are preserved):

1. **(Optional safety step) Back up your saves:**
   - Click **`Backup Saves`** in the top bar of **KaiVesper-Prep** (works over MicroSD reader or USB MTP) to keep a copy of `sdmc:/vesper/sd_saves/` and `sdmc:/vesper/saves/` on your PC.
2. **Update KaiVesper-Prep (Windows) & `kaivesper.nro`:**
   - Download the latest **[KaiVesper-Prep](../../releases)** release (`v0.7.0-beta`) and extract it (or `git pull` if cloned).
   - Click 1-click **`Update kaivesper.nro`** in the top bar (works over MicroSD reader or USB MTP), or manually copy `kaivesper.nro` from **[KaiVesper Releases](https://github.com/Sank-kab/KaiVesper/releases)** to `SD:/switch/kaivesper.nro`.
3. **Rebuild patched `kaiHEN 20261201.1` *(strongly recommended even if coming from `v0.6.x`!)*:**
   - Open the **`kaiHEN (Patch & Launch)`** tab and click **`Patch & Build kaiHEN 20261201.1 (LFS + meta.bin + Civ)`** so you get the new **bidirectional `RemoteMemorySize` & `SystemResourceSize`**, **XOM/ShadowStack cleanup**, and unified SW1 address-space auto-merge.
   - If you use **Civ VII (Semi-Untethered)**, click **`Install kaiHEN to SD`** to update the files on your microSD.
   - **Reboot your Switch 2 completely once** before launching the new `kaiHEN` if an older `kaiHEN` was running since last boot.
4. **(Recommended) Re-patch existing SD games & re-activate active games:**
   - Select your **MicroSD drive** (or your Switch 2 connected over USB **OunceMTP / `kai-mtp`**) and click **`Patch Existing SD Games`** (never touches `romfs.bin`). This applies the `paciasp` BTI fix, scans `subsdk0..9`, fixes leaf `retab`/`retaa` hooks, and refreshes `meta.bin` / `vesper.info`.
   - *(Note for `v0.6.0-beta` upgraders: if a Switch 2 game already had an older non-BTI `ProfanityFilter` patch pre-baked into `exefs/sdk` or in `exefs_patches/` and still closes on launch, either disable that `.ips32` in KaiVesper's `[>]` Patch Manager — `v0.7.0-beta`'s Stand-in handles `ngc:u` automatically — or restore a clean `exefs/sdk` and re-patch.)*
   - On Switch 2 in **KaiVesper**, re-activate any currently active game so the new `v0.7.0-beta` Stand-in `subsdk` is injected.
5. **Check your Hosts in KaiVesper (`SW1` / `SW2` / `S2E`):**
   - Open **KaiVesper** on Switch 2 → **`Hosts`** tab (`[R]`).
   - Confirm your `SW1`, native `SW2`, and `S2E` Hosts. With `v0.7.0-beta` + patched `kaiHEN`, previously incompatible Hosts (`Manual Logo`, `StartupUserAccount=0`, `VideoCapture=0`, mismatched `RemoteMemorySize`/`SystemResourceSize`, or Hosts with their own DLCs) are now handled automatically!
6. **Launch your games — legacy saves migrate automatically:**
   - With **SD Direct Saves** enabled (default), the first time you load an existing game KaiVesper automatically copies your old save from `sdmc:/vesper/saves/` into `sdmc:/vesper/sd_saves/<game>/<uid>/` and safely restores `_stock` on your Host's NAND if an older swap was active.
   - If you prefer the old NAND save-swap behavior, you can toggle **SD Direct Saves** OFF anytime in **Saves & System**.

---

## Quick Start

1. Download or clone this repository and double-click **`Launch KaiVesper Prep.vbs`** (or `launch.bat`).
   - The launcher starts a local server on `127.0.0.1`, selects an available port, and opens the app window (Microsoft Edge app mode, or your default browser).
2. **Prepare `kaiHEN 20261201.1` (Tab 3 — `kaiHEN (Patch & Launch)`):**
   - Click **`Patch & Build kaiHEN 20261201.1 (LFS + meta.bin + Civ)`** *(recommended — requires Docker)* to auto-download official `kaiHEN-20261201.1.zip` and build the KaiVesper-enhanced `kaiHEN`. Or click **`Download Stock kaiHEN 20261201.1 (No Docker)`** if you don't have Docker.
   - Then choose your exploit below:
     - **SmileBASIC:** select your **PC LAN IP**, open **SmileBASIC** in Direct mode on Switch 2, click **`Launch kaiHEN (SmileBASIC)`**, and type the highlighted `V=START(...)` command.
     - **Civilization VII (Semi-Untethered):** select your MicroSD drive and click **`Install kaiHEN to SD (Civ VII / Semi-Untethered)`** *(make sure the `Civ-Autoloader` / `CivSwitchFS-kaiHEN` exploit save is installed in Civ VII on your console; click **`Update kaivesper.nro`** in the top bar if KaiVesper is not on your SD yet)*.
3. **Prepare or Re-Patch Games (Tab 1 or Tab 2):**
   - **Upgrading existing SD games:** select your MicroSD drive (or Switch 2 via OunceMTP / `kai-mtp`) and click **`Patch Existing SD Games`** once so `FinishStartupLogo`, `MountTemporaryStorage -> RamDisk`, and BTI-safe `ProfanityFilter` bypass are cleanly applied (leaving Cache storage persistent on microSD via SD Direct Saves).
   - **Extract `.nup`:** *(first time only)* click **`1-Click Install nup`** in the top bar (~30s), then pick a `.nup` file, confirm the profile name and MicroSD drive, and click **`Extract & Place on SD`**.
   - **ExeFS + RomFS (SW1 / SW2):** choose **Switch 2** or **Switch 1**, click **`Pick Folder...`** on your unencrypted game folder (or pick `exefs/` and `romfs/` individually), and click **`Install ExeFS + RomFS to SD`**.
4. Safely eject your MicroSD card, insert it into your Switch 2, open **KaiVesper** in hbmenu, pick your Host in the **Hosts** tab (**`Auto Logo (Best)`** recommended), and load your game from **Games**!

---

## Troubleshooting

- **"Node.js 18+ is required" popup on launch:** Install Node.js LTS from https://nodejs.org, then reopen `Launch KaiVesper Prep.vbs`.
- **"Python missing" pill in top bar:** Install Python 3.9+ from https://www.python.org/downloads/ (checking *Add to PATH*). For Mode 2 (`ExeFS + RomFS`), you can also uncheck *"Pack loose `romfs/` into `romfs.bin` on PC"* to copy `romfs/` directly and let KaiVesper pack it on-console.
- **"Docker missing" pill in the `kaiHEN` tab:** Install and start Docker Desktop (or start Docker in WSL2) before clicking **`Patch & Build kaiHEN`**. If you already have a patched kaiHEN folder, **`Launch kaiHEN`** works without Docker.
- **`Launch kaiHEN` needs WSL2 + Node.js inside WSL** (ns2jb uses Linux Unix sockets, unsupported by Node on Windows). Install with `wsl --install`, then Node.js 18+ in your distro. If the Switch 2 cannot reach the PC, enable WSL *mirrored networking* (`networkingMode=mirrored` in `%USERPROFILE%\.wslconfig`, then `wsl --shutdown`).
- **Switch 2 cannot connect during `Launch kaiHEN`:** Ensure your Switch 2 and PC are on the same local Wi-Fi/LAN, select your real LAN IP (e.g. `192.168.x.x`) in the **PC LAN IP** dropdown (not a virtual WSL/VPN adapter), and allow Node.js on Private networks in Windows Firewall if prompted.
- **Cancelling a running job:** Click **`Cancel`** or **`Stop kaiHEN`** — KaiVesper Prep terminates the entire process tree cleanly.

---

## Credits & Third-Party Software

- Bundles **[`a55uka/nup`](https://github.com/a55uka/nup)** (MIT) for unencrypted `.nup` extraction (with `zstandard` installed on demand in an isolated Python venv).
- Bundles a WebAssembly ZBIC decoder (`lib/zbic.wasm`) built with **Zstandard (`zstd`, BSD-3-Clause / GPL-2.0)** and **WASI libc (MIT / Apache-2.0)**.
- Downloads & patches **[`ouncebrew/kaihen`](https://github.com/ouncebrew/kaihen)** (GPL-2.0) using **[`ouncebrew/ounce-devkit`](https://github.com/ouncebrew/ounce-devkit)** and KaiVesper's bundled `20261201.1` LayeredFS compatibility patch (`patches/kaivesper-20261201.1-meta-merge.patch`).
- Launches patched `kaiHEN` (through WSL2) using **[`kurumuz/ns2jb`](https://gitlab.com/kurumuz/ns2jb)** (`hen.cjs` / `run.cjs`).

## License

Licensed under the **GNU General Public License v2.0 only (`GPL-2.0-only`)**. See [LICENSE](LICENSE) for full terms.
