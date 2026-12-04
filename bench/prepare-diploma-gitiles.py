"""Reconstruct documented Chromium cherry-picks as a separate transfer cohort."""

import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
from pathlib import Path
import re
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlencode
from urllib.request import urlopen


ORIGIN = "https://chromium.googlesource.com/chromium/src/"
CHERRY_PICK = re.compile(r"cherry picked from commit ([a-f0-9]{40})", re.I)
ORDINARY = re.compile(
    r"colou?r|theme|layout|toolbar|tab strip|tabs|menu|localiz|translation|tooltip|"
    r"documentat|bookmark|accessibility|font|icon|button|style|empty state|format|unit test",
    re.I,
)
EXCLUDE = re.compile(
    r"cve[- ]|vulnerab|exploit|secur|sandbox|privilege|credential|permission|crash|"
    r"password|privacy|wallet|authentication|redirect|incognito|"
    r"use.after.free|heap|out.of.bounds|origin.trial|cross.origin|network|"
    r"fingerprint|tracking|certificate|safe.brows|cookie",
    re.I,
)
PATH = re.compile(
    r"^(?:ui/(?:views|color|base/l10n)/|chrome/(?:app/|browser/(?:resources/|ui/(?:views|tabs|bookmarks|color)/))|"
    r"components/(?:bookmarks|strings)/|tools/(?:grit|typescript|crates)/|"
    r"third_party/blink/(?:web_tests/fast/(?:css|forms|text)|renderer/core/css)/)"
)
LANGUAGE = {
    ".cc": "cpp", ".h": "cpp", ".css": "css", ".html": "html", ".idl": "idl",
    ".java": "java", ".js": "javascript", ".json": "json", ".mojom": "mojom",
    ".mm": "objcpp", ".py": "python", ".rs": "rust", ".ts": "typescript",
    ".xml": "xml", ".grd": "xml", ".grdp": "xml",
}


def get(url):
    limit = 8 * 1024 * 1024
    for attempt in range(2):
        try:
            with urlopen(ORIGIN + url, timeout=15) as response:
                body = response.read(limit + 1)
            if len(body) > limit:
                raise ValueError(f"response exceeds 8 MiB: {url}")
            return body
        except (URLError, TimeoutError) as error:
            permanent = isinstance(error, HTTPError) and 400 <= error.code < 500 and error.code != 429
            if permanent or attempt == 1:
                raise


def metadata(url):
    return json.loads(get(url).partition(b"\n")[2])


def commit(revision):
    return metadata(f"+/{revision}?format=JSON")


def file_at(revision, path):
    content = base64.b64decode(get(f"+/{revision}/{quote(path, safe='/')}?format=TEXT"))
    content.decode("utf-8", errors="strict")
    if b"\0" in content:
        raise ValueError("binary file")
    return content


def browse(branch, pages):
    params = {"format": "JSON", "n": "75"}
    pairs = []
    for _ in range(pages):
        try:
            data = metadata(f"+log/refs/branch-heads/{branch}?{urlencode(params)}")
        except (OSError, ValueError, URLError) as error:
            return pairs, {"branch": branch, "cursor": params.get("s"), "error": str(error)}
        for item in data["log"]:
            message = item["message"]
            original = CHERRY_PICK.search(message)
            if original and ORDINARY.search(message.splitlines()[0]) and not EXCLUDE.search(message):
                pairs.append((branch, original[1], item["commit"]))
        if not (cursor := data.get("next")):
            break
        params["s"] = cursor
    return pairs, None


def modified_paths(meta):
    return {entry["new_path"] for entry in meta.get("tree_diff", [])
            if entry["type"] == "modify" and entry["old_path"] == entry["new_path"]}


def read_pair(pair):
    branch, original, ported = pair
    try:
        old, new = commit(original), commit(ported)
        if len(old["parents"]) != 1 or len(new["parents"]) != 1 or EXCLUDE.search(old["message"]):
            return None, None
        common_paths = modified_paths(old) & modified_paths(new)
        valid = [path for path in sorted(common_paths)
                 if Path(path).suffix in LANGUAGE and PATH.search(path) and not EXCLUDE.search(path)]
        if not valid:
            return None, None
        revisions = {"o": old["parents"][0], "on": original, "b": new["parents"][0], "t": ported}
        return (branch, original, ported, revisions, valid, len(new.get("tree_diff", []))), None
    except (OSError, ValueError, URLError) as error:
        return None, {"branch": branch, "original": original, "ported": ported, "error": str(error)}


def materialize(candidate, root):
    branch, original, ported, revisions, path, number_of_files = candidate
    try:
        data = {field: file_at(rev, path) for field, rev in revisions.items()}
        key = hashlib.sha256(f"{ported}\0{path}".encode()).hexdigest()[:20]
        folder = root / "files" / key
        folder.mkdir(parents=True, exist_ok=True)
        for field, contents in data.items():
            (folder / field).write_bytes(contents)
        return {
            "id": key, "group": original, "path": path, "dir": f"files/{key}",
            "languageHint": LANGUAGE[Path(path).suffix], "revision": revisions,
            "branch": branch, "direction": "backport", "changedFilesInPort": number_of_files,
            "source": ORIGIN + "+/" + ported,
        }, None
    except (OSError, ValueError, URLError) as error:
        return None, {"path": path, "original": original, "ported": ported, "error": str(error)}


def save(path, data):
    path.write_text("".join(json.dumps(row) + "\n" for row in data))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--branches", nargs="+", required=True)
    parser.add_argument("--pages", type=int, default=3)
    args = parser.parse_args()
    if any(not re.fullmatch(r"[0-9]{4,5}", name) for name in args.branches):
        raise ValueError("branch heads must be numeric")
    args.out.mkdir(parents=True, exist_ok=True)
    with ThreadPoolExecutor(max_workers=8) as pool:
        discovery = list(pool.map(lambda branch: browse(branch, args.pages), args.branches))
        pairs = sorted({pair for branch, _ in discovery for pair in branch})
        print(f"{len(pairs)} documented candidate cherry-picks", flush=True)
        details = list(pool.map(read_pair, pairs))
        selected = [(branch, original, ported, revisions, path, number_of_files)
                    for pair, _ in details if pair is not None
                    for branch, original, ported, revisions, paths, number_of_files in [pair] for path in paths]
        print(f"{len(selected)} ordinary modified files with paired revisions", flush=True)
        cases = list(pool.map(lambda row: materialize(row, args.out), selected))
    accepted = [item for item, _ in cases if item is not None]
    errors = [error for _, error in discovery + details + cases if error is not None]
    save(args.out / "cases.jsonl", accepted)
    save(args.out / "rejected.jsonl", errors)
    print(f"{len(accepted)} cases in {len({x['group'] for x in accepted})} groups, {len(errors)} fetch errors", flush=True)


if __name__ == "__main__":
    main()
