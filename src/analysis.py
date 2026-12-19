"""Read-only, local ext4-style allocation report. Never accept paths from HTTP."""

import collections
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path

M = 1024**2
MIN = 8 * M
HASH_MIN = 256 * M


def progress(index, note):
    print(json.dumps({"index": index, "note": note}), file=sys.stderr, flush=True)


def mount(path):
    p = Path(path).resolve()
    while p.parent != p and p.parent.stat().st_dev == p.stat().st_dev:
        p = p.parent
    return p


def records(root):
    # Only emit block counts for the many small dependency files.
    args = [
        "find",
        str(root),
        "-xdev",
        "-type",
        "f",
        "(",
        "-size",
        f"+{MIN - 1}c",
        "-printf",
        r"%b\t%i\t%n\t%s\t%p\0",
        "-o",
        "-links",
        "1",
        "-path",
        "*/node_modules/*",
        "-printf",
        r"%b\0",
        ")",
    ]
    files = {}
    deps = 0
    last = 0
    with (
        tempfile.TemporaryFile() as err,
        subprocess.Popen(args, stdout=subprocess.PIPE, stderr=err) as proc,
    ):
        tail = b""
        while buf := proc.stdout.read1(131072):
            *lines, tail = (tail + buf).split(b"\0")
            for line in lines:
                if b"\t" not in line:
                    deps += int(line) * 512
                    continue
                blocks, ino, links, length, raw = line.split(b"\t", 4)
                size = int(blocks) * 512
                if int(links) == 1 and b"/node_modules/" in raw:
                    deps += size
                if size >= MIN:
                    files.setdefault(
                        int(ino), (size, int(links), int(length), os.fsdecode(raw))
                    )
            if time.monotonic() - last >= 2:
                progress(0, f"8 MiB以上 {len(files):,} 件")
                last = time.monotonic()
        if proc.wait() not in (0, 1) or tail:
            raise RuntimeError("scan incomplete")
        err.seek(0)
        warnings = sum(1 for line in err)
    return sorted(files.items(), key=lambda x: -x[1][0]), deps, warnings


def digest(ino, entry, dev):
    size, links, length, path = entry
    with open(
        path, "rb", opener=lambda p, f: os.open(p, f | os.O_NOFOLLOW | os.O_NONBLOCK)
    ) as stream:
        st = os.fstat(stream.fileno())
        if not stat.S_ISREG(st.st_mode) or (
            st.st_dev,
            st.st_ino,
            st.st_size,
            st.st_nlink,
            st.st_blocks * 512,
        ) != (dev, ino, length, links, size):
            raise ValueError
        sha = hashlib.file_digest(stream, "sha256").hexdigest()
        if os.fstat(stream.fileno()).st_ctime_ns != st.st_ctime_ns:
            raise ValueError
        return sha


def docker_usage(dev):
    def run(*args):
        return subprocess.check_output(
            ["docker", *args], text=True, stderr=subprocess.DEVNULL, timeout=40
        ).strip()

    if os.environ.get("DOCKER_HOST") or not run(
        "context", "inspect", "--format", '{{(index .Endpoints "docker").Host}}'
    ).startswith("unix:///"):
        raise ValueError
    if os.stat(run("info", "--format", "{{.DockerRootDir}}")).st_dev != dev:
        raise ValueError
    result = {}
    for line in run("system", "df", "--format", "{{json .}}").splitlines():
        item = json.loads(line)
        if item["Type"] in ("Images", "Build Cache"):
            value, unit = re.match(r"([\d.]+)([kMGT]?)B", item["Reclaimable"]).groups()
            result[item["Type"]] = round(
                float(value) * 1000 ** (" kMGT".index(unit) if unit else 0)
            )
    return result


def report(root, home, docker=True):
    start = time.time()
    dev = root.stat().st_dev
    files, deps, warnings = records(root)
    if not files and warnings:
        raise RuntimeError("no readable inventory")
    progress(0, f"{len(files):,} 件 ・ 警告 {warnings} 件")

    def display(path):
        return (
            "~" + path[len(str(home)) :] if path.startswith(str(home) + "/") else path
        )

    top = []
    curve = []
    lengths = collections.defaultdict(list)
    groups = collections.Counter()
    total = 0
    for rank, (ino, entry) in enumerate(files, 1):
        size, n, length, path = entry
        total += size
        name = display(path)
        if rank <= 100:
            top.append({"name": name, "size": size, "links": n, "cumulative": total})
        if rank in (5, 10, 20, 50, 100, 200, 500, 1000, len(files)):
            curve.append([rank, total])
        if not name.startswith("~/") or n != 1 or "/node_modules/" in path:
            continue
        if size >= HASH_MIN and length >= HASH_MIN and os.access(path, os.R_OK):
            lengths[length].append((ino, entry))
        if "/.cache/huggingface/" in path:
            groups["Hugging Face キャッシュ"] += size
        elif "/.cache/uv/" in path:
            groups["uv キャッシュ"] += size
        elif "/.venv/" in path or "/venv/" in path:
            groups["Python 仮想環境"] += size
        elif path.lower().endswith((".zip", ".tar.gz", ".tar.xz", ".tar.zst", ".7z")):
            groups["圧縮ファイル"] += size
        elif path.lower().endswith((".safetensors", ".gguf", ".ckpt")):
            groups["その他のモデル"] += size
    groups["node_modules"] = deps
    progress(1, f"上位 {len(top)} 件")
    pairs = [item for group in lengths.values() if len(group) > 1 for item in group]
    same = collections.defaultdict(list)
    skipped = 0
    for i, (ino, entry) in enumerate(pairs):
        progress(2, f"SHA-256 照合 {i} / {len(pairs)}")
        try:
            same[digest(ino, entry, dev)].append(entry)
        except (OSError, ValueError):
            skipped += 1
    dup = []
    for group in same.values():
        if len(group) > 1:
            dup.append(
                {
                    "names": [display(e[3]) for e in group],
                    "extra": sum(e[0] for e in group[1:]),
                }
            )
    dup.sort(key=lambda x: -x["extra"])
    progress(2, f"{len(dup)} 組一致")
    progress(3, "共有状況を確認中")
    engine = None
    if docker:
        try:
            engine = docker_usage(dev)
        except (
            OSError,
            ValueError,
            KeyError,
            AttributeError,
            subprocess.SubprocessError,
        ):
            pass
    progress(3, "集計済み" if engine else "対象外・取得不可")
    disk = shutil.disk_usage(root)
    return {
        "version": 1,
        "start": start,
        "at": time.time(),
        "root": str(root),
        "total": disk.total,
        "used": disk.used,
        "free": disk.free,
        "warnings": warnings,
        "skipped": skipped,
        "curve": curve,
        "top": top,
        "groups": groups,
        "docker": engine,
        "duplicateCount": len(dup),
        "extra": sum(x["extra"] for x in dup),
        "duplicates": dup[:100],
    }


if __name__ == "__main__":
    print(json.dumps(report(mount(Path.cwd()), Path.home())))
