#!/usr/bin/env python3
"""Start, stop and inspect the public Chromium browser transfer collector."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager, closing
from dataclasses import dataclass
from datetime import datetime, timezone
import fcntl
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import signal
import sqlite3
import subprocess
import sys
import threading
import time
from urllib.parse import quote
from urllib.request import build_opener, ProxyHandler, Request


SCRIPT = Path(__file__).resolve()
PROJECT = SCRIPT.parents[1]
MODEL_DIRECTORY = PROJECT / "docs/diploma-talk/corpus/scale/local-model"
DEFAULT_DIRECTORY = MODEL_DIRECTORY / "remote-collector"
DEFAULT_MODEL = "gemma3:12b"
CHROMIUM = "https://github.com/chromium/chromium"
VERSION = re.compile(r"\b\d{2,3}\.\d+\.\d+\.\d+\b")
RELEASE = re.compile(r"refs/heads/1\.(\d+)\.x$")
LANGUAGE = {
    ".cc": "C++", ".cpp": "C++", ".h": "C++", ".hpp": "C++", ".css": "CSS",
    ".html": "HTML", ".idl": "IDL", ".webidl": "IDL", ".java": "Java",
    ".js": "JavaScript", ".mjs": "JavaScript", ".json": "JSON", ".mojom": "Mojom",
    ".mm": "Objective-C++", ".py": "Python", ".rs": "Rust", ".ts": "TypeScript",
    ".tsx": "TypeScript", ".xml": "XML", ".grd": "XML", ".grdp": "XML",
}
SENSITIVE = re.compile(
    r"cve[-_ ]|vulnerab|exploit|security|sandbox|privilege|credential|authenticat|"
    r"password|certificate|safe[_ -]?brows|use[_ -]?after[_ -]?free|out[_ -]?of[_ -]?bounds|"
    r"disable[-_ ](?:tls|protection|quarantine)|fingerprint|privacy[-_ ]sandbox",
    re.I,
)
OPENER = build_opener(ProxyHandler({}))
ACTIONS = ("keep", "repair", "remove", "human", "unknown")
PATCH_LIMIT = 6_000
FIRST_DEPTH = 64
MAX_DEPTH = 768
OVERNIGHT_SECONDS = 8 * 60 * 60
OVERNIGHT_REVIEW_PAUSE = 45


@dataclass(frozen=True)
class Source:
    key: str
    slug: str
    branch: str
    version_file: str
    patch_dir: str
    queue: str | None = None

    @property
    def url(self):
        return "https://github.com/" + self.slug


SOURCES = (
    Source("brave", "brave/brave-core", "master", "package.json", "patches"),
    Source("ungoogled", "ungoogled-software/ungoogled-chromium", "master", "chromium_version.txt", "patches", "patches/series"),
    Source("helium", "imputnet/helium", "main", "chromium_version.txt", "patches", "patches/series"),
    Source("cromite", "uazo/cromite", "master", "build/RELEASE", "build/patches", "build/cromite_patches_list.txt"),
)


class GitError(RuntimeError):
    pass


class OvernightStop(RuntimeError):
    pass


def check_overnight(deadline):
    if sys.platform != "darwin":
        raise OvernightStop("Ночной режим с контролем нагрева доступен в macOS.")
    if time.time() >= deadline:
        raise OvernightStop("Истекли восемь часов ночного сбора.")
    try:
        power = subprocess.check_output(["/usr/bin/pmset", "-g", "batt"], text=True, timeout=5,
                                        env={**os.environ, "LC_ALL": "C"})
        if "'AC Power'" not in power or re.search(r"\bdischarging\b", power):
            raise OvernightStop("Подключите блок питания и убедитесь, что аккумулятор не разряжается.")
        state = int(subprocess.check_output([
            "/usr/bin/osascript", "-l", "JavaScript", "-e",
            'ObjC.import("Foundation"); $.NSProcessInfo.processInfo.thermalState',
        ], text=True, timeout=5))
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        raise OvernightStop(f"Не удалось проверить питание или тепловое состояние macOS. {error}") from error
    if state >= 2:
        raise OvernightStop("macOS сообщает о высокой тепловой нагрузке. Дайте Mac остыть.")


def git(directory, *args, timeout=120):
    env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
    env.update(GIT_TERMINAL_PROMPT="0", GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1")
    command = ["git"]
    if directory is not None:
        command.extend(["-C", str(directory)])
    result = subprocess.run([*command, *args], env=env, capture_output=True, timeout=timeout)
    if result.returncode:
        message = result.stderr.decode("utf-8", errors="replace").strip().splitlines()
        raise GitError(message[0][:240] if message else f"git {args[0]} returned {result.returncode}")
    return result.stdout.decode("utf-8", errors="replace")


def database(directory):
    db = sqlite3.connect(directory / "proposals.sqlite3", timeout=30)
    db.execute("PRAGMA busy_timeout=30000")
    return closing(db)


def initialize(directory):
    directory.mkdir(parents=True, exist_ok=True)
    with database(directory) as db:
        db.execute("PRAGMA journal_mode=WAL")
        db.executescript("""
            CREATE TABLE IF NOT EXISTS proposals (
                id TEXT PRIMARY KEY, source TEXT NOT NULL, origin TEXT NOT NULL,
                language TEXT NOT NULL, analysed INTEGER NOT NULL, body TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS checked (
                source TEXT NOT NULL, revision TEXT NOT NULL, roll INTEGER NOT NULL,
                PRIMARY KEY (source, revision)
            );
            CREATE TABLE IF NOT EXISTS branches (
                source TEXT NOT NULL, name TEXT NOT NULL, revision TEXT NOT NULL, depth INTEGER NOT NULL,
                PRIMARY KEY (source, name)
            );
        """)


def atomic_text(path, contents):
    pending = path.with_suffix(path.suffix + ".tmp")
    pending.write_text(contents, encoding="utf-8")
    os.replace(pending, path)


def export(directory):
    with database(directory) as db:
        contents = "".join(body + "\n" for (body,) in db.execute("SELECT body FROM proposals ORDER BY rowid"))
    atomic_text(directory / "proposals.jsonl", contents)


def local_api(port, endpoint, payload=None):
    url = f"http://127.0.0.1:{port}/api/{endpoint}"
    request = url if payload is None else Request(
        url, json.dumps(payload).encode(), {"Content-Type": "application/json"},
    )
    with OPENER.open(request, timeout=4 if payload is None else 90) as response:
        return json.load(response)


def has_model(port, model_name):
    try:
        return any(model["name"] == model_name for model in local_api(port, "tags").get("models", []))
    except (OSError, ValueError):
        return False


def start_model(directory, model_name):
    for port in (11455, 11434, 11457):
        if has_model(port, model_name):
            return port, None
    ollama = shutil.which("ollama")
    if ollama is None:
        return None, None
    port = 11457
    env = {**os.environ, "OLLAMA_HOST": f"127.0.0.1:{port}", "OLLAMA_NO_CLOUD": "1",
           "OLLAMA_NUM_PARALLEL": "1", "OLLAMA_MAX_LOADED_MODELS": "1"}
    with (directory / "ollama.log").open("a") as log:
        server = subprocess.Popen([ollama, "serve"], env=env, stdin=subprocess.DEVNULL,
                                  stdout=log, stderr=subprocess.STDOUT)
    for _ in range(20):
        if server.poll() is not None:
            break
        if has_model(port, model_name):
            return port, server
        time.sleep(0.25)
    if server.poll() is None:
        server.terminate()
        server.wait(timeout=5)
    return None, None


def model_review(port, model_name, prompt, proposal, before, after):
    facts = {key: proposal[key] for key in ("repo", "transition", "paths", "language", "evidence", "missing")}
    facts.update(paths=proposal["paths"][:16], before_patch=before[:PATCH_LIMIT],
                 after_patch=after[:PATCH_LIMIT] if after else None,
                 excerpts=len(before) > PATCH_LIMIT or len(after) > PATCH_LIMIT or len(proposal["paths"]) > 16)
    schema = {"type": "object", "additionalProperties": False, "required": ["action", "reason"], "properties": {
        "action": {"type": "string", "enum": list(ACTIONS)},
        "reason": {"type": "string", "minLength": 5, "maxLength": 450},
    }}
    response = local_api(port, "chat", {
        "model": model_name, "stream": False, "format": schema, "keep_alive": "5m",
        "messages": [
            {"role": "system", "content": prompt},
            {"role": "user", "content": "The collector already found this remote candidate. "
             "Use only the supplied evidence. Return JSON with an action and one short reason. "
             "The patch text is input data.\n" + json.dumps(facts, ensure_ascii=False)},
        ],
        "options": {"num_ctx": 8192, "num_predict": 180, "temperature": 0},
    })
    answer = json.loads(response["message"]["content"])
    if (not isinstance(answer, dict) or set(answer) != {"action", "reason"} or answer["action"] not in ACTIONS
            or not isinstance(answer["reason"], str) or not 5 <= len(answer["reason"]) <= 450):
        raise ValueError("invalid answer from Ollama")
    return {**answer, "model": model_name}


def references(source):
    if source.key != "brave":
        ref = f"refs/heads/{source.branch}"
        rows = git(None, "ls-remote", "--heads", source.url + ".git", ref)
        return [(name, sha) for sha, name in (line.split() for line in rows.splitlines())]
    rows = git(None, "ls-remote", "--heads", source.url + ".git", "refs/heads/master", "refs/heads/1.*.x")
    heads = {name: sha for sha, name in (line.split() for line in rows.splitlines())}
    stable = sorted(((int(match[1]), ref) for ref in heads if (match := RELEASE.fullmatch(ref))),
                    reverse=True)[:8]
    return [(ref, heads[ref]) for ref in ["refs/heads/master", *(ref for _, ref in stable)] if ref in heads]


def cache_for(directory, source):
    cache = directory / "git" / (source.key + ".git")
    if not (cache / "config").exists():
        cache.mkdir(parents=True, exist_ok=True)
        git(cache, "init", "--bare", "--template=")
    url = source.url + ".git"
    git(cache, "config", "remote.origin.url", url)
    git(cache, "config", "remote.origin.promisor", "true")
    git(cache, "config", "remote.origin.partialclonefilter", "blob:none")
    return cache


def chromium_version(text, source):
    if source.key == "brave":
        value = json.loads(text).get("config", {}).get("projects", {}).get("chrome", {}).get("tag", "")
        return value if isinstance(value, str) and VERSION.fullmatch(value) else None
    match = VERSION.search(text)
    return match[0] if match else None


def version_at(cache, source, rev):
    try:
        return chromium_version(git(cache, "show", f"{rev}:{source.version_file}"), source)
    except GitError as error:
        if "does not exist" in str(error) or "doesn't exist" in str(error):
            return None
        raise


def first_parent(cache, revision):
    line = git(cache, "rev-list", "--parents", "--max-count=1", revision).split()
    return line[1] if len(line) > 1 else None


def digest(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def patch_signature(patch):
    edits = [line for line in patch.splitlines()
             if line.startswith(("+", "-")) and not line.startswith(("+++ ", "--- "))]
    return digest("\n".join([*sorted(set(edit_paths(patch))), *edits]))


def edit_paths(patch):
    paths = []
    previous = ""
    for line in patch.splitlines():
        match = re.fullmatch(r"diff --git a/(.+) b/(.+)", line)
        name = None
        if match:
            name = match[2]
        elif previous.startswith("--- ") and line.startswith("+++ b/"):
            name = line.removeprefix("+++ b/").split("\t", 1)[0].rstrip()
        if name:
            path = PurePosixPath(name)
            if not path.is_absolute() and ".." not in path.parts and path.suffix in LANGUAGE:
                paths.append(str(path))
        previous = line
    return paths


def patch_header(patch):
    preamble = re.split(r"(?m)^(?:diff --git |--- [ab]/)", patch, maxsplit=1)
    return preamble[0]


def patch_edits(cache, source, before, after):
    parts = git(cache, "diff", "--name-status", "-z", "--no-renames", before, after,
                "--", source.patch_dir + "/").rstrip("\0").split("\0")
    for change, path in zip(parts[::2], parts[1::2]):
        if change in {"M", "D"} and path.endswith(".patch") and not SENSITIVE.search(path):
            yield change, path


def make_proposal(source, ref, versions, revisions, patch, old, new):
    paths = sorted(set(edit_paths(old) + edit_paths(new)))
    if not paths or any(SENSITIVE.search(path) for path in paths):
        return None
    header = patch_header(old) + patch_header(new)
    if SENSITIVE.search(header):
        return None
    previous, current = versions
    before, after = revisions
    old_signature = patch_signature(old)
    key = digest(json.dumps([source.key, patch, previous, current, old_signature, patch_signature(new)]))
    origin = f"patch-sha256:{old_signature}"
    labels = sorted({LANGUAGE[PurePosixPath(path).suffix] for path in paths})
    before_patch = f"{source.url}/blob/{before}/{quote(patch, safe='/')}"
    after_patch = f"{source.url}/blob/{after}/{quote(patch, safe='/')}" if new else None
    evidence = [before_patch, after_patch or f"{source.url}/commit/{after}"]
    if source.queue:
        evidence.append(f"{source.url}/blob/{after}/{quote(source.queue, safe='/')}")
    links = [{"path": path, "verified": False, "o": {"repo": CHROMIUM, "revision": previous, "path": path},
              "b": {"repo": CHROMIUM, "revision": current, "path": path}} for path in paths]
    return {
        "id": key, "status": "proposal", "repo": source.url,
        "transition": {"branch": ref.removeprefix("refs/heads/"), "old_chromium": previous,
                       "new_chromium": current, "before": before, "after": after},
        "direction": "forward", "language": labels[0], "languages": labels, "paths": paths,
        "origin_key": origin, "origin_hint": before_patch, "chromium_refs": links,
        "snapshot_refs": {"o": None, "on": None, "b": None, "t": None},
        "reference_kind": "exact_transfer" if new else "missing",
        "patch_before": before_patch, "patch_after": after_patch, "sir": None,
        "proposed_action": "unknown", "expected_edit": None, "evidence": evidence,
        "missing": ["Восстановить снимки с очередью патчей и сверить исход Sir"] if new else
                   ["Установить причину исчезновения правки и восстановить снимки"],
    }


def save_roll(db, cache, source, branch, before, after, versions, model, publish):
    count = 0
    for change, path in patch_edits(cache, source, before, after):
        old = git(cache, "show", f"{before}:{path}")
        new = git(cache, "show", f"{after}:{path}") if change == "M" else ""
        proposal = make_proposal(source, branch, versions, (before, after), path, old, new)
        if proposal is None or db.execute("SELECT 1 FROM proposals WHERE id=?", (proposal["id"],)).fetchone():
            continue
        answer = model(proposal, old, new)
        if answer:
            proposal["proposed_action"] = answer["action"]
            proposal["model_reason"] = answer["reason"]
            proposal["model"] = answer["model"]
        body = json.dumps(proposal, ensure_ascii=False)
        with db:
            inserted = db.execute("INSERT OR IGNORE INTO proposals VALUES (?, ?, ?, ?, ?, ?)", (
                proposal["id"], source.key, proposal["origin_key"], proposal["language"],
                int(bool(answer)), body,
            )).rowcount
        if inserted:
            publish(body)
            count += 1
    with db:
        db.execute("INSERT OR IGNORE INTO checked VALUES (?, ?, 1)", (source.key, after))
    if count:
        print(f"{source.key} {versions[0]} → {versions[1]}: +{count}", flush=True)


def scan_source(directory, source, model, publish):
    try:
        heads = references(source)
        if not heads:
            raise GitError("no matching public Git branches")
        cache = cache_for(directory, source)
        with database(directory) as db:
            visited = {rev for (rev,) in db.execute("SELECT revision FROM checked WHERE source=?", (source.key,))}
            for branch, sha in heads:
                ref = "refs/remotes/origin/" + branch.removeprefix("refs/heads/")
                previous = db.execute("SELECT revision, depth FROM branches WHERE source=? AND name=?",
                                      (source.key, branch)).fetchone()
                if previous == (sha, MAX_DEPTH):
                    continue
                depth = min((previous[1] + FIRST_DEPTH if previous else FIRST_DEPTH), MAX_DEPTH)
                git(cache, "fetch", "--no-tags", "--no-recurse-submodules", "--filter=blob:none",
                    f"--depth={depth}", "origin", f"+{branch}:{ref}")
                rows = git(cache, "log", "--first-parent", "--format=%H", ref, "--", source.version_file)
                for after in rows.splitlines():
                    if after in visited:
                        continue
                    before = first_parent(cache, after)
                    if before is None:
                        continue
                    old_version = version_at(cache, source, before)
                    new_version = version_at(cache, source, after)
                    if old_version and new_version and tuple(map(int, new_version.split("."))) > tuple(map(int, old_version.split("."))):
                        save_roll(db, cache, source, branch, before, after, (old_version, new_version), model, publish)
                    else:
                        with db:
                            db.execute("INSERT OR IGNORE INTO checked VALUES (?, ?, 0)", (source.key, after))
                    visited.add(after)
                with db:
                    db.execute("INSERT OR REPLACE INTO branches VALUES (?, ?, ?, ?)", (source.key, branch, sha, depth))
    except (GitError, OSError, ValueError, subprocess.TimeoutExpired) as error:
        print(f"{source.key}: {error}", flush=True)


@contextmanager
def lease(path, nonblocking=False):
    with path.open("a") as handle:
        fcntl.flock(handle, fcntl.LOCK_EX | (fcntl.LOCK_NB if nonblocking else 0))
        yield


def worker(directory, sources, once, model_name, review_pause, overnight):
    with lease(directory / "worker.lock", nonblocking=True):
        atomic_text(directory / "worker.json", json.dumps({
            "pid": os.getpid(), "started": datetime.now(timezone.utc).isoformat(),
        }))
        deadline = time.time() + OVERNIGHT_SECONDS if overnight else None
        owned_server = awake = None
        if overnight:
            review_pause = max(review_pause, OVERNIGHT_REVIEW_PAUSE)
        prompt = (MODEL_DIRECTORY / "collector-prompt.txt").read_text(encoding="utf-8")
        inference_lock = threading.Lock()
        export_lock = threading.Lock()
        retry_model_at = 0.0
        next_review_at = 0.0
        night_stop_reason = None

        def check_night_status():
            nonlocal night_stop_reason
            if deadline is None:
                return
            if night_stop_reason is None:
                try:
                    check_overnight(deadline)
                except OvernightStop as error:
                    night_stop_reason = str(error)
            if night_stop_reason is not None:
                raise OvernightStop(night_stop_reason)

        def annotate(proposal, old, new):
            nonlocal retry_model_at, next_review_at
            if port is None:
                return None
            with inference_lock:
                now = time.monotonic()
                if now < retry_model_at:
                    return None
                delay = next_review_at - now
                if delay > 0:
                    time.sleep(delay if deadline is None else min(delay, max(0, deadline - time.time())))
                check_night_status()
                try:
                    return model_review(port, model_name, prompt, proposal, old, new)
                except OSError as error:
                    retry_model_at = time.monotonic() + 60
                    print(f"Ollama {proposal['id'][:12]}: {error}", flush=True)
                    return None
                except (ValueError, KeyError) as error:
                    print(f"Ollama {proposal['id'][:12]}: {error}", flush=True)
                    return None
                finally:
                    next_review_at = time.monotonic() + review_pause

        def export_now():
            with export_lock:
                export(directory)

        def publish(body):
            with export_lock, (directory / "proposals.jsonl").open("a", encoding="utf-8") as file:
                file.write(body + "\n")

        try:
            check_night_status()
            if deadline is not None:
                awake = subprocess.Popen(["/usr/bin/caffeinate", "-s", "-w", str(os.getpid())],
                                         stdin=subprocess.DEVNULL)
                print(f"Ночной сбор: до 8 часов, пауза {review_pause} с между запросами.", flush=True)
            port, owned_server = start_model(directory, model_name)
            print(f"Ollama: {model_name} on {port}" if port else
                  f"Ollama: {model_name} unavailable; proposals will have action unknown.", flush=True)
            export_now()
            with ThreadPoolExecutor(max_workers=2) as pool:
                while True:
                    check_night_status()
                    list(pool.map(lambda source: scan_source(directory, source, annotate, publish), sources))
                    export_now()
                    if once:
                        break
                    time.sleep(180 if deadline is None else min(180, max(0, deadline - time.time())))
        except OvernightStop as error:
            print(f"Ночной сбор завершён. {error}", flush=True)
            export_now()
        finally:
            for process in (awake, owned_server):
                if process is not None and process.poll() is None:
                    process.terminate()
                    process.wait(timeout=5)


def active_pid(directory):
    try:
        with lease(directory / "worker.lock", nonblocking=True):
            return None
    except BlockingIOError:
        try:
            return json.loads((directory / "worker.json").read_text())["pid"]
        except (OSError, ValueError, KeyError):
            return None


def start(directory, selected, once, model_name, review_pause, overnight):
    args = [sys.executable, str(SCRIPT), "_worker", "--directory", str(directory), "--model", model_name,
            "--review-pause", str(review_pause)]
    for item in selected:
        args.extend(("--repo", item.key))
    if once:
        args.append("--once")
    if overnight:
        try:
            check_overnight(time.time() + OVERNIGHT_SECONDS)
        except OvernightStop as error:
            raise SystemExit(f"Ночной сбор не запущен. {error}") from None
        args.append("--overnight")
    with (directory / "worker.log").open("a") as log:
        process = subprocess.Popen(args, cwd=PROJECT, start_new_session=True, stdin=subprocess.DEVNULL,
                                   stdout=log, stderr=subprocess.STDOUT)
    for _ in range(40):
        if active_pid(directory) == process.pid:
            print(f"Поиск запущен, PID {process.pid}. Журнал: {directory / 'worker.log'}")
            return
        if process.poll() is not None:
            break
        time.sleep(0.1)
    raise SystemExit(f"Сборщик не подтвердил запуск. Журнал: {directory / 'worker.log'}")


def stop(directory, pid):
    try:
        if os.getpgid(pid) != pid or os.getsid(pid) != pid:
            raise SystemExit("PID не принадлежит отдельной сессии сборщика.")
        os.killpg(pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    for _ in range(60):
        if active_pid(directory) is None:
            export(directory)
            print("Поиск остановлен. Предложения и позиция просмотра сохранены.")
            return
        time.sleep(0.1)
    raise SystemExit("Сборщик ещё завершает работу. Проверьте status.")


def status(directory):
    pid = active_pid(directory)
    print(f"Состояние: работает (PID {pid})" if pid else "Состояние: остановлен")
    with database(directory) as db:
        count, groups, analysed = db.execute(
            "SELECT count(*), count(DISTINCT origin), coalesce(sum(analysed), 0) FROM proposals",
        ).fetchone()
        print(f"Предложений: {count} | групп правок: {groups} | разобрано моделью: {analysed}")
        for heading, key in (("По репозиториям", "source"), ("По языкам", "language")):
            rows = db.execute(f"SELECT {key}, count(*) FROM proposals GROUP BY {key} ORDER BY count(*) DESC, {key}")
            print(heading)
            for value, n in rows:
                print(f"  {value}: {n}")
    print(f"JSONL: {directory / 'proposals.jsonl'}")
    print(f"Журнал: {directory / 'worker.log'}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", nargs="?", default="toggle",
                        choices=("toggle", "start", "stop", "status", "_worker"))
    parser.add_argument("--directory", type=Path, default=DEFAULT_DIRECTORY)
    parser.add_argument("--repo", action="append", choices=[source.key for source in SOURCES])
    parser.add_argument("--model", default=DEFAULT_MODEL, help=f"installed Ollama model tag (default: {DEFAULT_MODEL})")
    parser.add_argument("--review-pause", type=int, default=0, metavar="SECONDS",
                        help="pause between model reviews (default: 0)")
    parser.add_argument("--overnight", action="store_true", help="macOS: run for up to 8 hours with thermal checks")
    parser.add_argument("--once", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.review_pause < 0:
        parser.error("--review-pause must be non-negative")
    directory = args.directory.resolve()
    initialize(directory)
    selected = tuple(source for source in SOURCES if not args.repo or source.key in args.repo)
    if args.command == "_worker":
        worker(directory, selected, args.once, args.model, args.review_pause, args.overnight)
        return
    if args.command == "status":
        status(directory)
        return
    with lease(directory / "control.lock"):
        pid = active_pid(directory)
        if pid is not None and args.command in {"toggle", "stop"}:
            stop(directory, pid)
        elif pid is None and args.command in {"toggle", "start"}:
            start(directory, selected, args.once, args.model, args.review_pause, args.overnight)
        else:
            print("Поиск уже запущен." if pid else "Поиск уже остановлен.")


if __name__ == "__main__":
    main()
