"""Expand the release corpus and inventory the older Brave benchmark."""

import argparse
from collections import Counter, defaultdict
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess


LANGUAGES = {
    ".cc": "cpp", ".cpp": "cpp", ".h": "cpp", ".hpp": "cpp",
    ".css": "css", ".html": "html", ".idl": "idl", ".java": "java",
    ".js": "javascript", ".json": "json", ".mojom": "mojom", ".mm": "objcpp",
    ".py": "python", ".rs": "rust", ".ts": "typescript",
    ".xml": "xml", ".grd": "xml", ".grdp": "xml",
}
RELEASES = (
    ("144-145-release", "1.87.x", "41c1a56e1f"),
    ("145-146-release", "1.88.x", "c208138eb2"),
    ("146-147-release", "1.89.x", "019cc1c6a4"),
    ("147-148-release", "1.90.x", "313a76c4bd"),
    ("148-149-release", "1.91.x", "ede1c397c9"),
    ("149-150-release", "1.92.x", "18ad825dbb"),
)
ORDINARY = re.compile(
    r"^patches/(?:build-|testing-|tools-|base-(?:test|metrics)|"
    r"chrome-(?:app-|android-|browser-(?:ui-|resources-|bookmarks-|themes-)|test-)|"
    r"components-(?:bookmarks-|strings-|theme-)|ios-(?:build-|chrome-browser-|web-public-test-)|ui-)"
)
EXCLUDE = re.compile(
    r"cve|security|auth|sandbox|privilege|credential|enterpris|policy|permission|"
    r"secur|vulnerab|network|password|wallet|sync|payment|redirect|incognito|safe_brows|"
    r"content_setting|signin|sign_in|crypt|tls|tracking|cookie|profile|download|adblock|"
    r"privacy|certificat|ipfs|protocol_handler|vpn|crash|keep_alive|memory_pressure|"
    r"layout_manager_base|prefetch|navigation|mojo_facade",
    re.I,
)


def read_lines(path):
    with path.open() as file:
        return [json.loads(line) for line in file if line.strip()]


def write_json(path, data):
    path.write_text(json.dumps(data, indent=2, sort_keys=True) + "\n")


def git(repo, *args):
    return subprocess.check_output(
        ["git", "-C", str(repo), *args], text=True,
        env={**os.environ, "GIT_NO_LAZY_FETCH": "1"},
    ).splitlines()


def stand_inventory(stand):
    snapshots = {}
    for collection in ("cases", "cases150"):
        manifest = stand / "brave" / collection / "manifest.json"
        for row in json.loads(manifest.read_text()):
            snapshots[f"{collection}/{row['id']}"] = row
    counts = defaultdict(Counter)
    paths = defaultdict(set)
    baseline = {}
    for row in read_lines(stand / "baseline.jsonl"):
        item = snapshots[row["id"]]
        lang = row["lang"]
        counts[lang][row["outcome"]] += 1
        paths[lang].add(item["path"])
        baseline.setdefault(item["name"], set()).add(row["outcome"])
    return baseline, {
        "commonTarget": "156.0.8078.48",
        "languages": {lang: {"observations": sum(counts[lang].values()), "uniquePaths": len(paths[lang]),
                             "oldVerifierOutcomes": dict(counts[lang])} for lang in sorted(paths)},
        "uniquePaths": len(set.union(*paths.values())),
    }


def patch_names(repo, rev):
    return set(git(repo, "ls-tree", "-r", "--name-only", rev, "--", "patches"))


def inventory(repo, transitions, baseline):
    output = defaultdict(list)
    for transition in transitions:
        before, after = transition["before"], transition["after"]
        names_before, names_after = patch_names(repo, before), patch_names(repo, after)
        changed = {
            line.split("\t", 1)[1]
            for line in git(repo, "diff-tree", "--no-commit-id", "--name-status", "--no-renames",
                            "-r", before, after, "--", "patches")
        }
        for name in sorted(names_before):
            if not name.endswith(".patch") or not ORDINARY.search(name) or EXCLUDE.search(name):
                continue
            language = LANGUAGES.get(Path(name.removesuffix(".patch")).suffix)
            if language is None:
                continue
            historical = baseline.get(Path(name).name, set())
            output[(language, transition["split"])].append({
                "transition": transition["id"], "patch": name, "languageHint": language,
                "removed": name not in names_after, "changedInRoll": name in changed,
                "historicalDisagreement": bool(historical - {"right"}),
            })
    return output


def choose(groups, limit):
    def priority(case):
        order = 0 if case["removed"] else 1 if case["changedInRoll"] else 2 if case["historicalDisagreement"] else 3
        stable = hashlib.sha256(f"{case['patch']}:{case['transition']}".encode()).hexdigest()
        return order, stable

    # Candidates can recur across folds; this inventory is used for discovery and receives no gold labels.
    # Within each fold and language, select likely difficult cases before convenience examples.
    selected = []
    for group, rows in sorted(groups.items()):
        by_patch = {}
        for row in sorted(rows, key=priority):
            by_patch.setdefault(row["patch"], row)
        selected.extend(list(by_patch.values())[:limit])
    return selected


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--brave", type=Path, required=True)
    parser.add_argument("--stand", type=Path, required=True)
    parser.add_argument("--pilot-selection", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--limit", type=int, default=120)
    args = parser.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    previous = json.loads(args.pilot_selection.read_text())
    transitions = previous["transitions"]
    for name, branch, rev in RELEASES:
        after = git(args.brave, "rev-parse", rev)[0]
        before = git(args.brave, "rev-parse", after + "^1")[0]
        transitions.append({"id": name, "branch": branch, "before": before, "after": after, "split": "train"})
    baseline, old_inventory = stand_inventory(args.stand)
    groups = inventory(args.brave, transitions, baseline)
    chosen = choose(groups, args.limit)
    write_json(args.out / "stand-inventory.json", old_inventory)
    write_json(args.out / "candidate-inventory.json", {
        "allObservations": sum(map(len, groups.values())),
        "distinctPatchPaths": len({case["patch"] for rows in groups.values() for case in rows}),
        "groups": {
            f"{language}/{split}": {
                "observations": len(rows),
                "distinctPatchPaths": len({row["patch"] for row in rows}),
                "selected": sum(row["languageHint"] == language and row["transition"] in transition_ids for row in chosen),
            }
            for (language, split), rows in sorted(groups.items())
            for transition_ids in [{row["transition"] for row in rows}]
        },
    })
    write_json(args.out / "selection.json", {"transitions": transitions, "cases": chosen})
    print(f"{len(chosen)} selected candidate observations across {len(transitions)} releases")


if __name__ == "__main__":
    main()
