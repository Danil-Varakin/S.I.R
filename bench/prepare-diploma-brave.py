"""Reconstruct selected, single-file Brave rebase cases from pinned public revisions."""

import argparse
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
from tempfile import NamedTemporaryFile, TemporaryDirectory
from urllib.error import HTTPError, URLError
from urllib.parse import quote
from urllib.request import urlopen


ORIGIN = "https://raw.githubusercontent.com"


def source_url(project, revision, path):
    return f"{ORIGIN}/{project}/{revision}/{quote(path, safe='/')}"


def fetch(url, cache):
    cached = cache / hashlib.sha256(url.encode()).hexdigest()
    if cached.is_file():
        return cached.read_bytes()
    with urlopen(url, timeout=15) as response:
        body = response.read(8 * 1024 * 1024 + 1)
    if len(body) > 8 * 1024 * 1024:
        raise ValueError(f"source exceeds 8 MiB: {url}")
    with NamedTemporaryFile(dir=cache, delete=False) as pending:
        pending.write(body)
    os.replace(pending.name, cached)
    return body


def chromium_tag(revision, cache):
    if not re.fullmatch(r"[a-f0-9]{40}", revision):
        raise ValueError("expected a full Brave revision")
    package_url = source_url("brave/brave-core", revision, "package.json")
    version = json.loads(fetch(package_url, cache))["config"]["projects"]["chrome"]["tag"]
    if not re.fullmatch(r"\d+(\.\d+){3}", version):
        raise ValueError(f"expected a Chromium version tag at {package_url}")
    return version


def patched(source, path, patch):
    # A patch can only change its stated, existing source file in the scratch directory.
    expected_header = f"diff --git a/{path} b/{path}".encode()
    if [line for line in patch.splitlines() if line.startswith(b"diff --git ")] != [expected_header]:
        raise ValueError("expected a single-file patch without a rename")
    with TemporaryDirectory() as working:
        target = Path(working) / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(source)
        result = subprocess.run(
            ["git", "-c", "core.autocrlf=false", "apply", "--whitespace=nowarn", "-"],
            cwd=working, input=patch, capture_output=True, check=False,
        )
        if result.returncode:
            raise ValueError(result.stderr.decode(errors="replace").strip())
        return target.read_bytes()


def same_content_family(before, after):
    if after is None:
        return "removed-in-Brave"
    payload = lambda patch: [line for line in patch.splitlines() if
                              line.startswith((b"+", b"-")) and
                              not line.startswith((b"+++ ", b"--- "))]
    return "same-changed-lines" if payload(before) == payload(after) else "changed-lines-differ"


def prepare_case(case, transition, root, cache):
    patch_path = case["patch"]
    if not re.fullmatch(r"patches/[\w.-]+\.patch", patch_path):
        raise ValueError("invalid Brave patch path")
    before_url = source_url("brave/brave-core", transition["before"], patch_path)
    after_url = source_url("brave/brave-core", transition["after"], patch_path)
    patch_before = fetch(before_url, cache)
    try:
        patch_after = fetch(after_url, cache)
    except HTTPError as error:
        if error.code != 404 or case.get("removed") is not True:
            raise
        patch_after = None

    match = re.search(rb"(?m)^diff --git a/([^\r\n ]+) b/[^\r\n ]+\r?$", patch_before)
    if match is None:
        raise ValueError("patch has no ordinary file path")
    path = match[1].decode("utf-8")
    path_parts = PurePosixPath(path)
    if path_parts.is_absolute() or ".." in path_parts.parts or "\\" in path:
        raise ValueError("unsafe source path")
    old_url = source_url("chromium/chromium", transition["oldChromium"], path)
    current_url = source_url("chromium/chromium", transition["newChromium"], path)
    old = fetch(old_url, cache)
    current = fetch(current_url, cache)
    old_patched = patched(old, path, patch_before)
    reference = current if patch_after is None else patched(current, path, patch_after)
    for source in (old, current, old_patched, reference):
        source.decode("utf-8", errors="strict")
        if b"\0" in source:
            raise ValueError("binary source")

    key = hashlib.sha256(f"{transition['id']}\0{path}".encode()).hexdigest()[:20]
    directory = root / "files" / key
    directory.mkdir(parents=True, exist_ok=True)
    for name, source in {"o": old, "on": old_patched, "b": current, "t": reference}.items():
        tmp = directory / f".{name}.tmp"
        tmp.write_bytes(source)
        os.replace(tmp, directory / name)
    return {
        "id": key, "transition": transition["id"], "path": path, "dir": f"files/{key}",
        "patchPath": patch_path, "braveChange": same_content_family(patch_before, patch_after),
        "source": {"old": old_url, "current": current_url, "beforePatch": before_url,
                   "afterPatch": after_url if patch_after is not None else None},
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("selection", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--cache", type=Path)
    args = parser.parse_args()
    data = json.loads(args.selection.read_text())
    cache = args.cache or args.output / ".cache"
    cache.mkdir(parents=True, exist_ok=True)
    transitions = {}
    for transition in data["transitions"]:
        actual = {
            **transition,
            "oldChromium": chromium_tag(transition["before"], cache),
            "newChromium": chromium_tag(transition["after"], cache),
        }
        transitions[transition["id"]] = actual
        print(actual["id"], actual["oldChromium"], actual["newChromium"], flush=True)

    def try_case(case):
        try:
            return prepare_case(case, transitions[case["transition"]], args.output, cache), None
        except (OSError, ValueError, URLError) as error:
            return None, {**case, "error": str(error)}

    with ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(try_case, data["cases"]))
    (args.output / "transitions.json").write_text(json.dumps(list(transitions.values()), indent=2) + "\n")
    for file, index in (("cases.jsonl", 0), ("rejected.jsonl", 1)):
        rows = [pair[index] for pair in results if pair[index] is not None]
        (args.output / file).write_text("".join(json.dumps(row) + "\n" for row in rows))
        print(file, len(rows), flush=True)


if __name__ == "__main__":
    main()
