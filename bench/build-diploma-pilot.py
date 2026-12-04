"""Build separate model inputs and answers from a verified real-case corpus."""

import argparse
from collections import Counter, defaultdict
import hashlib
import json
from pathlib import Path, PurePosixPath
import re


LIMITS = {"train": 48, "validation": 18, "test": 30}
VERIFIED_RESULTS = {"exact-reference", "different-from-reference", "application-refused", "ambiguous"}


def jsonl(path):
    return [json.loads(line) for line in path.read_text().splitlines() if line.strip()]


def write_jsonl(path, rows):
    with path.open("w", encoding="utf-8") as file:
        for row in rows:
            file.write(json.dumps(row, ensure_ascii=False) + "\n")


def digest(value):
    return hashlib.sha256(value).hexdigest()


def changed_lines(record, field):
    return tuple((kind, " ".join(line.split()))
                 for segment in record[field]
                 for kind in ("removed", "added")
                 for line in segment[kind] if line.strip())


def family(case):
    path = PurePosixPath(case["path"])
    stem = re.sub(r"(?:_|-)(?:browser_?tests?|unit_?tests?|interactive_?ui_?tests?|tests?)$", "", path.stem)
    return f"{path.parent}/{stem.casefold()}"


def reviewed_label(case, checked, audit):
    if checked.get("ownBase", {}).get("result") != "exact" or checked["result"] not in VERIFIED_RESULTS:
        return None
    annotation = audit.get(case["id"])
    if annotation is not None:
        if annotation["decision"] == "exclude":
            return None
        if annotation["decision"] not in {"apply-reference", "remove-obsolete", "human-review"}:
            raise ValueError(f"unknown audit decision for {case['id']}")
        return annotation
    if case["braveChange"] == "same-changed-lines" and checked["expectedChanges"]:
        return {"decision": "apply-reference", "reason": "same-changed-lines"}
    return None


def select(candidates):
    # Reserve groups from the latest evaluation folds first, keeping one representative in this pilot.
    seen = defaultdict(set)
    selected = defaultdict(list)
    for split in reversed(tuple(LIMITS)):
        counts = Counter()
        available = [row for row in candidates if row["split"] == split]
        while available and len(selected[split]) < LIMITS[split]:
            row = min(available, key=lambda x: (
                counts[(x["language"], x["outcome"])],
                counts[x["outcome"]],
                counts[x["transition"]],
                counts[x["language"]],
                x["id"],
            ))
            available.remove(row)
            keys = row["groupKeys"]
            if any(key in seen[method] for method, key in keys):
                continue
            for method, key in keys:
                seen[method].add(key)
            selected[split].append(row)
            counts.update([(row["language"], row["outcome"]), row["outcome"], row["transition"], row["language"]])
    return selected


def snapshot(row, directory, file, field):
    content = (directory / file).read_bytes()
    if digest(content) != row["inputs"][field]:
        raise ValueError(f"content hash differs for {row['id']}/{file}")
    return content.decode("utf-8")


def build(root):
    transitions = {item["id"]: item for item in json.loads((root / "transitions.json").read_text())}
    version_folds = {}
    for transition in transitions.values():
        fold = transition["split"]
        if fold not in LIMITS:
            raise ValueError(f"unknown split: {fold}")
        for field in ("oldChromium", "newChromium", "before", "after"):
            version = transition[field]
            if version_folds.setdefault(version, fold) != fold:
                raise ValueError(f"revision spans multiple splits: {version}")
    checks = {row["id"]: row for row in jsonl(root / "verification.jsonl")}
    audit = {row["id"]: row for row in jsonl(root / "review.jsonl")}
    cases = jsonl(root / "cases.jsonl")
    candidates = []
    for case in cases:
        checked = checks[case["id"]]
        label = reviewed_label(case, checked, audit)
        if label is None:
            continue
        payload = changed_lines(checked, "originalChanges")
        # Ignore trivial generic substitutions as duplicate evidence. Keep path/stem grouping for them.
        keys = [("family", family(case))]
        keys.extend(("file-content", value) for value in sorted(set(checked["inputs"].values())))
        if sum(len(line) for _, line in payload) >= 30:
            keys.append(("payload", digest(repr(payload).encode())))
        if "group" in label:
            keys.append(("reviewed-family", label["group"]))
        candidates.append({
            **case,
            "language": checked["language"], "outcome": checked["result"], "answer": label,
            "split": transitions[case["transition"]]["split"], "groupKeys": keys,
        })

    selected = select(candidates)
    index = []
    output = root / "pilot"
    output.mkdir(exist_ok=True)
    for split in LIMITS:
        in_rows, answers = [], []
        for row in sorted(selected[split], key=lambda x: x["id"]):
            checked = checks[row["id"]]
            directory = root / row["dir"]
            in_rows.append({
                "id": row["id"], "language": row["language"],
                "old": snapshot(checked, directory, "o", "old"),
                "oldPatched": snapshot(checked, directory, "on", "oldPatched"),
                "current": snapshot(checked, directory, "b", "current"),
            })
            reference = snapshot(checked, directory, "t", "reference")
            answer = row["answer"]
            answers.append({
                "id": row["id"], "action": answer["decision"],
                "expectedChanges": checked["expectedChanges"] if answer["decision"] == "apply-reference" else [],
                "expectedHash": checked["inputs"]["reference"],
                "expectedFinalNewline": reference.endswith("\n"),
            })
            index.append(row)
        write_jsonl(output / f"{split}.inputs.jsonl", in_rows)
        write_jsonl(output / f"{split}.answers.jsonl", answers)
    write_jsonl(output / "index.jsonl", index)
    report = {
        "reconstructed": len(cases), "eligibleBeforeSplit": len(candidates),
        "folds": {
            split: {
                "count": len(selected[split]),
                "languages": dict(sorted(Counter(row["language"] for row in selected[split]).items())),
                "outcomes": dict(sorted(Counter(row["outcome"] for row in selected[split]).items())),
                "transitions": dict(sorted(Counter(row["transition"] for row in selected[split]).items())),
                "actions": dict(sorted(Counter(row["answer"]["decision"] for row in selected[split]).items())),
            } for split in LIMITS
        },
    }
    (output / "summary.json").write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("corpus", type=Path)
    build(parser.parse_args().corpus)
