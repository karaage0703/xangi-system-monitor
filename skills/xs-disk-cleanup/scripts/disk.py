"""Linux用の読み取り調査、確認票の発行、個別承認の実行。"""

import argparse
import datetime as dt
import hashlib
import json
import os
import re
import secrets
import shutil
import stat
import subprocess
import sys
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
STATE = (
    Path(os.environ.get("WORKSPACE_PATH") or Path.home()) / ".xangi" / "disk-cleanup"
)
G = 2**30
TTL = 86400


def run(*cmd):
    return subprocess.check_output(
        cmd, text=True, timeout=180, stderr=subprocess.PIPE
    ).strip()


def progress(stage, **fields):
    print(json.dumps({"stage": stage, **fields}), file=sys.stderr, flush=True)


def scan(roots, docker, events=False):
    roots = [Path(p).expanduser().resolve(strict=True) for p in roots]
    if any(p.stat().st_dev != ROOT.stat().st_dev for p in roots):
        raise ValueError("対象を同じファイルシステムに限定してください")
    command = [
        "du",
        "-ax",
        "-B1",
        "--max-depth=3" if events else "--max-depth=2",
        "--threshold=104857600",
        "--null",
        "--",
        *roots,
    ]
    sizes = {}
    # Keep diagnostics separate from progress, even if a path contains newlines.
    import tempfile

    with (
        tempfile.TemporaryFile() as errors,
        subprocess.Popen(command, stdout=subprocess.PIPE, stderr=errors) as du,
    ):
        pending = b""
        invalid = 0
        last = 0
        while chunk := du.stdout.read1(65536):
            *records, pending = (pending + chunk).split(b"\0")
            for line in records:
                size, path = line.split(b"\t", 1)
                try:
                    sizes[path.decode("utf-8")] = int(size)
                except UnicodeDecodeError:
                    invalid += 1
            if events and time.monotonic() - last >= 1:
                progress("disk", count=len(sizes))
                last = time.monotonic()
        errors.seek(0)
        warnings = errors.read().decode(errors="replace").splitlines()
        if invalid:
            warnings.append(f"UTF-8以外のパス{invalid}件を除外しました。")
        if du.wait() not in (0, 1) or pending:
            raise ValueError("ディスクの集計を中断しました")
    if events:
        progress("docker", count=len(sizes), warnings=len(warnings))
    if not sizes:
        raise ValueError("100 MiB以上の項目なし")
    out = {
        "measured": time.time(),
        "sizes": sizes,
        "errors": warnings,
        "images": {},
    }
    if docker:
        try:
            if (
                Path(run("docker", "info", "--format", "{{.DockerRootDir}}"))
                .stat()
                .st_dev
                != ROOT.stat().st_dev
            ):
                raise OSError("別ディスク")
            table = run("docker", "system", "df", "-v").split("Containers space usage")[
                0
            ]
        except (OSError, subprocess.SubprocessError):
            if not events:
                raise
            warnings.append("Dockerの情報を取得できません。イメージは対象外です。")
            progress("docker-skip")
            return out
        for line in table.splitlines():
            f = line.split()
            if len(f) < 8 or f[-1] != "0" or f[0] == "<none>":
                continue
            m = re.fullmatch(r"([0-9.]+)(GB|MB|TB)", f[-2])
            if m:
                size = int(float(m[1]) * {"GB": 10**9, "MB": 10**6, "TB": 10**12}[m[2]])
                out["images"][f[0] + ":" + f[1]] = {"size": size, "short": f[2]}
    return out


def image(tag):
    if not re.fullmatch(r"[a-z0-9][a-zA-Z0-9./_:-]*:[\w.-]+", tag) or re.search(
        "rollback|backup|before-", tag, re.IGNORECASE
    ):
        raise ValueError("保護タグまたは不正な名前")
    (info,) = json.loads(run("docker", "image", "inspect", tag))
    if (
        info["RepoTags"] != [tag]
        or not info["RepoDigests"]
        or run("docker", "ps", "-aq", "--filter", "ancestor=" + info["Id"])
    ):
        raise ValueError("使用中・複数タグ・配布元未確定")
    return {"id": info["Id"], "digest": info["RepoDigests"][0]}


def file_info(path):
    p = Path(path)
    if (
        not p.is_absolute()
        or not p.is_relative_to(ROOT / "tmp")
        or p.resolve(strict=True) != p
        or any(x.startswith(".") for x in p.relative_to(ROOT).parts)
        or p.stat().st_dev != ROOT.stat().st_dev
    ):
        raise ValueError("許可範囲外")
    st = p.lstat()
    if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
        raise ValueError("通常ファイル以外または共有中")
    if run("git", "-C", p.parent, "check-ignore", "--", p.name) != p.name:
        raise ValueError("Git管理対象")
    check = subprocess.run(
        ["lsof", "-nP", "-w", "--", p], check=False, capture_output=True
    )
    if check.returncode != 1 or check.stdout or check.stderr:
        raise ValueError("使用中または利用状況不明")
    with p.open("rb") as f:
        digest = hashlib.file_digest(f, "sha256").hexdigest()
    end = p.lstat()
    if (end.st_ino, end.st_ctime_ns, end.st_size) != (
        st.st_ino,
        st.st_ctime_ns,
        st.st_size,
    ):
        raise ValueError("読込中に変更")
    return {
        "inode": st.st_ino,
        "ctime": st.st_ctime_ns,
        "hash": digest,
        "size": st.st_blocks * 512,
    }


def inspect_target(kind, name):
    if kind == "image":
        return image(name)
    if kind == "file":
        return file_info(name)
    raise ValueError("対象種別不正")


def prepare(inventory, review):
    if not 0 <= time.time() - inventory["measured"] < TTL:
        raise ValueError("再測定してください")
    now = dt.datetime.now().astimezone()
    total, used, free = shutil.disk_usage(ROOT)
    warnings = list(review.get("warnings", []))
    if inventory["errors"]:
        warnings.append(
            f"調査時に警告が{len(inventory['errors'])}件あり、読めた範囲を表示しています。"
        )
    groups = []
    for name in review["groups"]:
        p = Path(name).expanduser()
        if any(p == q or p in q.parents or q in p.parents for q in groups):
            raise ValueError("内訳の対象が重複")
        groups.append(p)
    dist = [
        {
            "name": str(p).replace(str(Path.home()) + "/", "~/", 1),
            "size": inventory["sizes"][str(p)],
        }
        for p in groups
    ]
    rest = used - sum(x["size"] for x in dist)
    if rest < 0:
        raise ValueError("容量が変動しています。再測定してください")
    dist.append({"name": "その他の使用領域", "size": rest})
    rows = []
    targets = {}
    seen = set()
    for i, r in enumerate(review["items"], 1):
        kind = r["kind"]
        name = r["name"]
        if kind != "image":
            name = str(Path(name).expanduser())
        if name in seen or not all(
            r[k].strip() for k in ("summary", "risk", "restore")
        ):
            raise ValueError("重複または説明漏れ")
        seen.add(name)
        key = f"D{i}"
        if kind == "info":
            size = inventory["sizes"][name]
        else:
            identity = inspect_target(kind, name)
            if kind == "image":
                meta = inventory["images"][name]
                if (
                    not identity["id"].startswith("sha256:" + meta["short"])
                    or identity["digest"] != r["digest"]
                ):
                    raise ValueError("イメージ変更")
                size = meta["size"]
            else:
                if identity["hash"] != r["sha256"]:
                    raise ValueError("ファイル変更")
                size = identity["size"]
            targets[key] = {"kind": kind, "name": name, "identity": identity}
        rows.append(
            dict(
                id=key,
                name=name.replace(str(Path.home()) + "/", "~/", 1),
                size=size,
                enabled=key in targets,
                **{k: r[k] for k in ("summary", "risk", "restore")},
            )
        )
    goal = review.get("goal", 70)
    if not 0 < goal <= 100:
        raise ValueError("目標は0より大きく100以下")
    key = secrets.token_hex(8)
    data = {
        "key": key,
        "date": now.strftime("%Y/%m/%d %H:%M %Z"),
        "total": total,
        "used": used,
        "free": free,
        "groups": dist,
        "items": rows,
        "warnings": warnings,
        "goal": goal,
    }
    folder = STATE / key
    folder.mkdir(mode=0o700, parents=True)
    (folder / "plan.json").write_text(
        json.dumps(
            {"created": time.time(), "targets": targets, "data": data},
            ensure_ascii=False,
        )
    )
    return key


def load(key, expected=None):
    if not re.fullmatch("[a-f0-9]{16}", key):
        raise ValueError("確認票ID不正")
    folder = STATE / key
    raw = (folder / "plan.json").read_bytes()
    if expected is not None:
        pointer = json.loads((STATE / "monitor.json").read_text())
        if (
            pointer != {"key": key, "hash": expected}
            or hashlib.sha256(raw).hexdigest() != expected
        ):
            raise ValueError("画面で確認した候補から変更されています")
    plan = json.loads(raw)
    if (
        plan["data"]["key"] != key
        or not 0 <= time.time() - plan["created"] < TTL
        or (folder / "result").exists()
    ):
        raise ValueError("期限切れ・処理済みのため再測定してください")
    return folder, plan


def render(key, local=False):
    _, plan = load(key)
    payload = json.dumps(dict(plan["data"], local=local), ensure_ascii=False).replace(
        "<", "\\u003c"
    )
    template = (HERE / "view.html").read_text()
    if template.count("__DATA__") != 1:
        raise ValueError("テンプレート異常")
    return template.replace("__DATA__", payload)


def publish(key):
    folder, _ = load(key)
    digest = hashlib.sha256((folder / "plan.json").read_bytes()).hexdigest()
    temp = STATE / ("monitor-" + secrets.token_hex(8))
    with temp.open("x") as stream:
        json.dump({"key": key, "hash": digest}, stream)
    temp.replace(STATE / "monitor.json")
    return key


def apply(key, ids, execute=False, expected=None):
    folder, plan = load(key, expected)
    if not ids or len(set(ids)) != len(ids) or not set(ids) <= plan["targets"].keys():
        raise ValueError("選択ID不正")

    def verify(t):
        if inspect_target(t["kind"], t["name"]) != t["identity"]:
            raise ValueError("確認後に対象が変更されました")

    for i in ids:
        verify(plan["targets"][i])
    if not execute:
        return {i: plan["targets"][i]["name"] for i in ids}
    if expected is not None:
        load(key, expected)
    before = shutil.disk_usage(ROOT).free
    result = {}
    with (folder / "result").open("x") as log:
        print(json.dumps({"ids": ids, "before": before}), file=log, flush=True)
        for i in ids:
            t = plan["targets"][i]
            name = t["name"]
            try:
                verify(t)
                if t["kind"] == "image":
                    run("docker", "image", "rm", "--no-prune", name)
                    if (
                        t["identity"]["id"]
                        in run(
                            "docker", "image", "ls", "-aq", "--no-trunc"
                        ).splitlines()
                    ):
                        raise ValueError("イメージが残存")
                else:
                    p = Path(name)
                    if p.lstat().st_ino != t["identity"]["inode"]:
                        raise ValueError("対象差し替え")
                    p.unlink()
                    if os.path.lexists(name):
                        raise ValueError("ファイルが残存")
                result[i] = "削除確認済み"
            except (ValueError, OSError, subprocess.SubprocessError) as exc:
                result[i] = "処理中断・要確認 " + str(exc)
                break
            finally:
                print(json.dumps(result, ensure_ascii=False), file=log, flush=True)
    total, _, free = shutil.disk_usage(ROOT)
    return {
        "result": result,
        "unprocessed": [i for i in ids if i not in result],
        "deltaGiB": round((free - before) / G, 2),
        "freePercent": round(100 * free / total, 2),
    }


def serve(key):
    token = "/" + secrets.token_urlsafe(32)
    page = render(key, True).encode()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def send(self, body, mime):
            self.send_response(200)
            self.send_header("Content-Type", mime + "; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Frame-Options", "DENY")
            self.send_header("Referrer-Policy", "no-referrer")
            self.send_header(
                "Content-Security-Policy",
                "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'",
            )
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            if self.path != token or self.headers.get("Host") != host:
                return self.send_error(404)
            self.send(page, "text/html")

        def do_POST(self):
            if (
                self.path != token
                or self.headers.get("Host") != host
                or self.headers.get("Origin") != "http://" + host
                or self.headers.get("Content-Type") != "application/json"
                or self.headers.get("X-Confirm") != key
            ):
                return self.send_error(403)
            try:
                n = int(self.headers.get("Content-Length", "0"))
                if not 0 < n < 4096:
                    raise ValueError
                ids = json.loads(self.rfile.read(n))
                if not isinstance(ids, list) or not all(
                    isinstance(i, str) for i in ids
                ):
                    raise ValueError
                result = apply(key, ids, True)
            except (ValueError, OSError, subprocess.SubprocessError) as exc:
                result = {"error": "再確認が必要です。" + str(exc)}
            self.send(
                json.dumps(result, ensure_ascii=False).encode(), "application/json"
            )

    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        host = "127.0.0.1:" + str(server.server_port)
        print("http://" + host + token, flush=True)
        server.timeout = 1
        end = time.monotonic() + 900
        while time.monotonic() < end and not (STATE / key / "result").exists():
            server.handle_request()


def main():
    os.umask(0o077)
    cli = argparse.ArgumentParser(description=__doc__)
    cmds = cli.add_subparsers(dest="command", required=True)
    a = cmds.add_parser("scan", help="指定場所の上位2階層を測る")
    a.add_argument("roots", nargs="+")
    a.add_argument("--docker", action="store_true")
    a.add_argument("--events", action="store_true")
    a = cmds.add_parser("prepare", help="AIの評価を照合して確認票を作成")
    a.add_argument("inventory", type=Path)
    a.add_argument("review", type=Path)
    for verb in ("html", "serve", "monitor", "apply"):
        a = cmds.add_parser(verb)
        a.add_argument("key")
    a.add_argument("ids", nargs="+")
    a.add_argument("--execute", action="store_true")
    a.add_argument("--expected")
    args = cli.parse_args()
    if args.command == "scan":
        print(
            json.dumps(
                scan(args.roots, args.docker, args.events), ensure_ascii=False, indent=2
            )
        )
    elif args.command == "prepare":
        print(
            prepare(
                json.loads(args.inventory.read_text()),
                json.loads(args.review.read_text()),
            )
        )
    elif args.command == "monitor":
        print(publish(args.key))
    elif args.command == "html":
        print(render(args.key))
    elif args.command == "serve":
        serve(args.key)
    else:
        print(
            json.dumps(
                apply(args.key, args.ids, args.execute, args.expected),
                ensure_ascii=False,
                indent=2,
            )
        )


if __name__ == "__main__":
    main()
