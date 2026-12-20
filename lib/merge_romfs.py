#!/usr/bin/env python3
"""Build and verify a Switch RomFS from an update tree plus base-only files.

Requires Python 3.9+. Never modifies either input tree or an existing output.
"""
import argparse
import hashlib
import os
import struct
import time
from pathlib import Path

EMPTY = 0xFFFFFFFF
SKIP_NAMES = frozenset((".listing", ".DS_Store", "Thumbs.db"))
ZERO16 = bytes(16)


def align(n, a):
    return (n + a - 1) & -a


def bucket_count(n):
    if n < 3:
        return 3
    if n < 19:
        return n | 1
    while any(n % p == 0 for p in (2, 3, 5, 7, 11, 13, 17)):
        n += 1
    return n


def name_hash(parent_offset, name):
    h = parent_offset ^ 123456789
    for b in name.encode("utf-8"):
        h = ((h >> 5) | (h << 27)) & 0xFFFFFFFF
        h ^= b
    return h


def _scan(root):
    if not root.is_dir():
        raise ValueError(f"Input directory absent: {root}")
    dirs = {""}
    files = {}
    sizes = {}
    stack = [(os.fspath(root), "")]
    while stack:
        cur_path, rel_dir = stack.pop()
        with os.scandir(cur_path) as it:
            for entry in it:
                name = entry.name
                if entry.is_symlink():
                    raise ValueError(f"Symlink entry: {entry.path}")
                rel = f"{rel_dir}/{name}" if rel_dir else name
                if entry.is_dir(follow_symlinks=False):
                    dirs.add(rel)
                    stack.append((entry.path, rel))
                elif entry.is_file(follow_symlinks=False):
                    if name in SKIP_NAMES:
                        continue
                    files[rel] = Path(entry.path)
                    sizes[rel] = entry.stat(follow_symlinks=False).st_size
                else:
                    raise ValueError(f"Unsupported file: {entry.path}")
    return dirs, files, sizes


def scan(root):
    dirs, files, _ = _scan(root)
    return dirs, files


def _make_plan_with_sizes(update, base, allow_overlap=False):
    ud, uf, us = _scan(update)
    bd, bf, bs = _scan(base)
    overlap = uf.keys() & bf.keys()
    if overlap and not allow_overlap:
        raise ValueError(f"Base-only tree overlaps update: {len(overlap)} paths")
    dirs = sorted(ud | bd)
    merged_files = bf | uf
    merged_sizes = bs | us
    files = dict(sorted(merged_files.items()))
    sizes = {p: merged_sizes[p] for p in files}
    if any(len(p.encode("utf-8")) > 4096 for p in files):
        raise ValueError("Path exceeds 4096 bytes")
    return dirs, files, sizes


def make_plan(update, base, allow_overlap=False):
    dirs, files, _ = _make_plan_with_sizes(update, base, allow_overlap=allow_overlap)
    return dirs, files


def parent_and_name(path):
    a, _, b = path.rpartition("/")
    return a, b


def tables(dirs, files, sizes, offsets):
    dir_offsets, file_offsets = {}, {}
    dsize = fsize = 0
    for path in dirs:
        name = "" if not path else parent_and_name(path)[1]
        dir_offsets[path] = dsize
        dsize += 24 + align(len(name.encode("utf-8")), 4)
    for path in files:
        file_offsets[path] = fsize
        fsize += 32 + align(
            len(parent_and_name(path)[1].encode("utf-8")), 4
        )
    if dsize >= 2**32 or fsize >= 2**32:
        raise ValueError("RomFS metadata table exceeds 32-bit offset range")

    children, members = {}, {}
    for path in dirs[1:]:
        parent, _ = parent_and_name(path)
        children.setdefault(parent, []).append(path)
    for path in files:
        parent, _ = parent_and_name(path)
        members.setdefault(parent, []).append(path)
    dsib = {
        p: group[i + 1] if i + 1 < len(group) else None
        for group in children.values()
        for i, p in enumerate(group)
    }
    fsib = {
        p: group[i + 1] if i + 1 < len(group) else None
        for group in members.values()
        for i, p in enumerate(group)
    }

    dh = [EMPTY] * bucket_count(len(dirs))
    fh = [EMPTY] * bucket_count(len(files))
    dt = bytearray(dsize)
    ft = bytearray(fsize)
    for path in dirs:
        parent, name = ("", "") if not path else parent_and_name(path)
        po = dir_offsets[parent]
        off = dir_offsets[path]
        b = name.encode("utf-8")
        slot = name_hash(po, name) % len(dh)
        struct.pack_into(
            "<6I", dt, off,
            po,
            dir_offsets[dsib[path]] if dsib.get(path) else EMPTY,
            dir_offsets[children[path][0]] if children.get(path) else EMPTY,
            file_offsets[members[path][0]] if members.get(path) else EMPTY,
            dh[slot],
            len(b),
        )
        dt[off + 24:off + 24 + len(b)] = b
        dh[slot] = off
    for path in files:
        parent, name = parent_and_name(path)
        po = dir_offsets[parent]
        off = file_offsets[path]
        b = name.encode("utf-8")
        slot = name_hash(po, name) % len(fh)
        struct.pack_into(
            "<IIQQII", ft, off,
            po,
            file_offsets[fsib[path]] if fsib.get(path) else EMPTY,
            offsets[path],
            sizes[path],
            fh[slot],
            len(b),
        )
        ft[off + 32:off + 32 + len(b)] = b
        fh[slot] = off
    return (
        struct.pack(f"<{len(dh)}I", *dh),
        dt,
        struct.pack(f"<{len(fh)}I", *fh),
        ft,
    )


def build(update, base, output, expect_files, allow_overlap=False, label="Packing romfs.bin"):
    print(f"[KV_PROG] 0|{label}: Scanning files...", flush=True)
    dirs, files, sizes = _make_plan_with_sizes(update, base, allow_overlap=allow_overlap)
    if expect_files is not None and len(files) != expect_files:
        raise ValueError(f"Expected {expect_files} files, found {len(files)}")
    total_bytes = sum(sizes.values())
    total_files = len(files)
    offsets = {}
    end = 0
    for path in files:
        end = align(end, 16)
        offsets[path] = end
        end += sizes[path]
    parts = tables(dirs, files, sizes, offsets)
    meta = align(0x200 + end, 4)
    dh, dt, fh, ft = parts
    header = struct.pack(
        "<10Q",
        0x50,
        meta,
        len(dh),
        meta + len(dh),
        len(dt),
        meta + len(dh) + len(dt),
        len(fh),
        meta + len(dh) + len(dt) + len(fh),
        len(ft),
        0x200,
    )
    print(
        f"Planned: {len(dirs)} dirs, {total_files} files, "
        f"{meta + sum(map(len, parts))} image bytes",
        flush=True,
    )
    t0 = time.monotonic()
    last_report = 0.0
    last_pct = -1
    done_bytes = 0

    def emit_prog(file_idx, force=False):
        nonlocal last_report, last_pct
        now = time.monotonic()
        if total_bytes > 0:
            pct = min(99, int((done_bytes * 99) // total_bytes))
        elif total_files > 0:
            pct = min(99, int((file_idx * 99) // total_files))
        else:
            pct = 99
        if not force and pct < last_pct + 2 and (now - last_report) < 0.7:
            return
        elapsed = max(0.1, now - t0)
        mbps = (done_bytes / 1048576.0) / elapsed
        rem = max(0, int(((total_bytes - done_bytes) / 1048576.0) / mbps)) if (mbps > 0.1 and total_bytes > done_bytes) else 0
        eta = f"{rem // 60}m {rem % 60}s" if rem >= 60 else f"{rem}s"
        if total_bytes >= 512 * 1024 * 1024:
            sz = f"{done_bytes / 1073741824.0:.2f} / {total_bytes / 1073741824.0:.2f} GB"
        else:
            sz = f"{done_bytes / 1048576.0:.1f} / {total_bytes / 1048576.0:.1f} MB"
        print(
            f"[KV_PROG] {pct}|{label}: {sz} ({file_idx}/{total_files} files) · {mbps:.0f} MB/s · ETA {eta}",
            flush=True,
        )
        last_report = now
        last_pct = pct

    emit_prog(0, force=True)
    with output.open("xb", buffering=4 * 1024 * 1024) as dst:
        dst.write(header)
        dst.write(bytes(0x200 - len(header)))
        written = 0x200
        for i, (path, src) in enumerate(files.items(), 1):
            target = 0x200 + offsets[path]
            pad = target - written
            if pad:
                dst.write(ZERO16[:pad] if pad <= 16 else bytes(pad))
                written += pad
            file_written = 0
            with src.open("rb") as inp:
                while True:
                    chunk = inp.read(4 * 1024 * 1024)
                    if not chunk:
                        break
                    dst.write(chunk)
                    n = len(chunk)
                    file_written += n
                    written += n
                    done_bytes += n
                    emit_prog(i, force=False)
            if file_written != sizes[path]:
                raise ValueError(f"Input file changed while reading: {src}")
            if i % 500 == 0:
                emit_prog(i, force=False)
            if i % 10000 == 0:
                print(f"Wrote {i}/{total_files} files", flush=True)
        print(f"[KV_PROG] 99|{label}: Finalizing RomFS metadata tables...", flush=True)
        pad = meta - written
        if pad:
            dst.write(ZERO16[:pad] if pad <= 16 else bytes(pad))
            written += pad
        for part in parts:
            dst.write(part)
            written += len(part)
    print(f"Built: {output} ({written} bytes)", flush=True)


def image_files(image):
    with image.open("rb") as f:
        h = struct.unpack("<10Q", f.read(80))
        if h[0] != 80 or h[9] < 80:
            raise ValueError("Invalid RomFS header")
        total = image.stat().st_size
        for start, size in (
            (h[1], h[2]), (h[3], h[4]),
            (h[5], h[6]), (h[7], h[8]),
        ):
            if start + size > total:
                raise ValueError("RomFS table out of image bounds")
        f.seek(h[3])
        dt = f.read(h[4])
        f.seek(h[7])
        ft = f.read(h[8])

    found = {}
    seen_d, seen_f = set(), set()
    stack = [("", 0)]
    while stack:
        parent_path, d = stack.pop()
        if d in seen_d or d + 24 > len(dt):
            raise ValueError("Bad or cyclic directory table")
        seen_d.add(d)
        _, _, child, first_file, _, _ = struct.unpack_from("<6I", dt, d)
        child_list = []
        while child != EMPTY:
            if child + 24 > len(dt):
                raise ValueError("Bad child directory offset")
            _, sibling, _, _, _, n = struct.unpack_from("<6I", dt, child)
            name = dt[child + 24:child + 24 + n].decode("utf-8")
            child_list.append((f"{parent_path}/{name}".lstrip("/"), child))
            child = sibling
            if len(child_list) > len(dt) // 24:
                raise ValueError("Cyclic directory siblings")
        stack.extend(child_list)
        item = first_file
        while item != EMPTY:
            if item in seen_f or item + 32 > len(ft):
                raise ValueError("Bad or cyclic file table")
            seen_f.add(item)
            _, sibling, off, size, _, n = struct.unpack_from(
                "<IIQQII", ft, item
            )
            name = ft[item + 32:item + 32 + n].decode("utf-8")
            path = f"{parent_path}/{name}".lstrip("/")
            if h[9] + off + size > total:
                raise ValueError(f"File out of image bounds: {path}")
            found[path] = (h[9] + off, size)
            item = sibling
    return found


def sha_range(f, size):
    h = hashlib.sha256()
    while size:
        chunk = f.read(min(size, 4 * 1024 * 1024))
        if not chunk:
            raise ValueError("Unexpected end of file")
        h.update(chunk)
        size -= len(chunk)
    return h.digest()


def verify(update, base, image, allow_overlap=False):
    _, source = make_plan(update, base, allow_overlap=allow_overlap)
    entries = image_files(image)
    if source.keys() != entries.keys():
        raise ValueError(
            f"Path mismatch: missing={len(source.keys() - entries.keys())}, "
            f"extra={len(entries.keys() - source.keys())}"
        )
    with image.open("rb") as inp:
        for i, (path, src) in enumerate(source.items(), 1):
            off, size = entries[path]
            if src.stat().st_size != size:
                raise ValueError(f"Size mismatch: {path}")
            inp.seek(off)
            a = sha_range(inp, size)
            with src.open("rb") as sf:
                b = sha_range(sf, size)
            if a != b:
                raise ValueError(f"Content mismatch: {path}")
            if i % 10000 == 0:
                print(f"Verified {i}/{len(source)} files", flush=True)
    print(
        f"PASS: {len(source)} paths and all file bytes match",
        flush=True,
    )


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("action", choices=("build", "verify"))
    ap.add_argument("--update", type=Path, required=True)
    ap.add_argument("--base-only", type=Path, required=True)
    ap.add_argument("--image", type=Path, required=True)
    ap.add_argument("--expect-files", type=int)
    ap.add_argument("--exact-update", action="store_true",
                    help="Treat --update as the exact RomFS root (do not descend into a child 'romfs' subdir)")
    ap.add_argument("--allow-overlap", action="store_true",
                    help="Allow --update files to override overlapping --base-only files (base+update merge)")
    ap.add_argument("--label", default="Packing romfs.bin",
                    help="Progress bar label for build output")
    a = ap.parse_args()
    update = a.update.expanduser()
    if not a.exact_update and (update / "romfs").is_dir():
        update /= "romfs"
    base = a.base_only.expanduser()
    image = a.image.expanduser()
    if a.action == "build":
        build(update, base, image, a.expect_files, allow_overlap=a.allow_overlap, label=a.label)
    else:
        verify(update, base, image, allow_overlap=a.allow_overlap)


if __name__ == "__main__":
    main()
