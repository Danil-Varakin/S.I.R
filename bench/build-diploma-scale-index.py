"""Audit, group and index exact-release candidates without promoting ambiguous cases."""

import argparse
from collections import Counter, defaultdict
import hashlib
import json
from pathlib import Path, PurePosixPath
import re


FOLDS = {"train": 0, "validation": 1, "test": 2}
TARGETS = {"train": 200, "validation": 50, "test": 100}
CLASSES = ("keep", "repair", "remove", "human")
CLASS_ORDER = {"human": 0, "remove": 1, "repair": 2, "keep": 3}
LANGUAGES = ("cpp", "css", "html", "idl", "java", "javascript", "json", "mojom", "objcpp", "python",
             "rust", "typescript", "xml")
TOKENS = re.compile(r"[\w$]+|[^\w\s]", re.UNICODE)


def jsonl(path):
    with path.open() as file:
        return [json.loads(line) for line in file if line.strip()]


def write_jsonl(path, rows):
    with path.open("w") as file:
        for row in rows:
            file.write(json.dumps(row, ensure_ascii=False) + "\n")


def family(path):
    p = PurePosixPath(path)
    stem = re.sub(r"(?:_|-)(?:browser_?tests?|unit_?tests?|tests?)$", "", p.stem.lower())
    return str(p.parent / stem)


def edit_tokens(trace):
    return tuple(token for segment in trace.get("originalChanges", [])
                 for kind in ("removed", "added")
                 for line in segment[kind] if line.strip()
                 for token in (kind, *TOKENS.findall(line)))


def classify(case, trace, review):
    if trace.get("ownBase", {}).get("result") != "exact":
        return None, "original-patch-not-exact"
    if review is not None:
        label = review["class"]
        if label == "quarantine":
            return None, "reviewed-out-of-scope"
        if label not in CLASSES:
            raise ValueError(f"unknown reviewed class for {case['id']}")
        if label == "remove" and not trace["referenceLeavesCurrentUnchanged"]:
            raise ValueError(f"removed patch has target changes: {case['id']}")
        if label in {"repair", "keep"} and not trace["expectedChanges"]:
            raise ValueError(f"retained patch lacks target changes: {case['id']}")
        return label, "reviewed-with-evidence"
    if case["braveChange"] != "same-changed-lines" or not trace["expectedChanges"]:
        return None, "review-Brave-change"
    if trace["result"] == "exact-reference":
        return "keep", "same-edit-and-exact-reference"
    if trace["result"] in {"application-refused", "ambiguous"}:
        return "repair", "same-edit-refused"
    return None, "review-actual-location"


def groups(rows):
    parent = list(range(len(rows)))

    def root(index):
        while parent[index] != index:
            parent[index] = parent[parent[index]]
            index = parent[index]
        return index

    def join(left, right):
        a, b = root(left), root(right)
        if a != b:
            parent[max(a, b)] = min(a, b)

    exact = {}
    shingles = []
    postings = defaultdict(list)
    for i, row in enumerate(rows):
        tokens = row["tokens"]
        keys = [("path-family", family(row["path"]))]
        keys.extend(("file", value) for value in set(row["hashes"].values()))
        if len(tokens) >= 12:
            keys.append(("edit", tokens))
        for key in keys:
            if key in exact:
                join(exact[key], i)
            exact[key] = i
        signature = {tokens[offset:offset + 5] for offset in range(len(tokens) - 4)} if len(tokens) >= 24 else set()
        common = Counter(other for shingle in signature for other in postings[shingle])
        for other, intersection in common.items():
            union = len(signature) + len(shingles[other]) - intersection
            if intersection * 10 >= union * 9:
                join(i, other)
        shingles.append(signature)
        for shingle in signature:
            postings[shingle].append(i)

    connected = defaultdict(list)
    for i, row in enumerate(rows):
        connected[root(i)].append(row)
    return connected.values()


def eligible(row):
    return row["provisionalClass"] is not None and row["language"] in LANGUAGES


def cell(row):
    return row["language"], row["plannedSplit"], row["provisionalClass"]


def input_signature(row):
    return tuple(row["hashes"][field] for field in ("old", "oldPatched", "current"))


def model_input(root, case, language):
    source = root / case["dir"]
    return {
        "id": case["id"], "language": language,
        **{field: (source / name).read_bytes().decode("utf-8")
           for field, name in (("old", "o"), ("oldPatched", "on"), ("current", "b"))},
    }


def classify_and_split(root):
    transitions = {x["id"]: x for x in json.loads((root / "transitions.json").read_text())}
    fold_by_version = {}
    for t in transitions.values():
        for key in ("before", "after", "oldChromium", "newChromium"):
            version = t[key]
            if fold_by_version.setdefault(version, t["split"]) != t["split"]:
                raise ValueError(f"revision crosses split boundary: {version}")
    traces = {x["id"]: x for x in jsonl(root / "verification.jsonl")}
    cases = jsonl(root / "cases.jsonl")
    report_path = root / "review-decisions.jsonl"
    reviews = {x["id"]: x for x in jsonl(report_path)} if report_path.exists() else {}
    if {case["id"] for case in cases} != traces.keys() or len(cases) != len(traces):
        raise ValueError("case list and verification are out of sync")
    rows = []
    for case in cases:
        trace = traces[case["id"]]
        outcome, reason = classify(case, trace, reviews.get(case["id"]))
        rows.append({
            "id": case["id"], "transition": case["transition"], "path": case["path"],
            "language": trace.get("language"), "plannedSplit": transitions[case["transition"]]["split"],
            "sirResult": trace["result"], "provisionalClass": outcome, "decisionBasis": reason,
            "tokens": edit_tokens(trace), "hashes": trace.get("inputs", {}),
        })

    kept, review, index, variants = [], [], [], []
    by_cell = Counter()
    cross_fold = 0
    ordered_groups = sorted(groups(rows), key=lambda group: (
        len({cell(row) for row in group if eligible(row)}), min(row["id"] for row in group),
    ))
    for related in ordered_groups:
        group_id = hashlib.sha256("\n".join(sorted(x["id"] for x in related)).encode()).hexdigest()[:20]
        cross_fold += len({x["plannedSplit"] for x in related}) > 1
        representative = min((row for row in related if eligible(row)), default=None, key=lambda row: (
            by_cell[cell(row)] / TARGETS[row["plannedSplit"]],
            CLASS_ORDER[row["provisionalClass"]], row["id"],
        ))
        group_fold = (representative["plannedSplit"] if representative is not None
                      else max((x["plannedSplit"] for x in related), key=FOLDS.__getitem__))
        for row in related:
            countable = row is representative
            item = {key: value for key, value in row.items() if key not in {"tokens", "hashes"}}
            item.update(group=group_id, reservedSplit=group_fold, countableProvisional=countable)
            index.append(item)
            if countable:
                kept.append(item)
                by_cell[cell(row)] += 1
            if row["decisionBasis"].startswith("review-"):
                review.append(item)
        if representative is not None and group_fold == "train":
            seen = {input_signature(representative)}
            for row in sorted(related, key=lambda x: x["id"]):
                if len(seen) == 4:
                    break
                if cell(row) != cell(representative):
                    continue
                signature = input_signature(row)
                if signature not in seen:
                    seen.add(signature)
                    variants.append({"id": row["id"], "group": group_id, "parent": representative["id"]})

    coverage = [
        {"language": language, "split": fold, "class": label, "target": target,
         "provisional": by_cell[(language, fold, label)],
         "remainingBeforeAudit": max(0, target - by_cell[(language, fold, label)])}
        for language in LANGUAGES for fold, target in TARGETS.items() for label in CLASSES
    ]
    report = {
        "observations": len(rows),
        "groups": len({item["group"] for item in index}),
        "groupsSpanningPlannedFolds": cross_fold,
        "uniqueProvisional": len(kept),
        "reviewQueue": len(review),
        "reviewedObservations": sum(row["id"] in reviews for row in rows),
        "additionalTrainingObservations": len(variants),
        "outcomes": dict(Counter(x["sirResult"] for x in rows)),
        "provisionalBySplit": dict(Counter(x["reservedSplit"] for x in kept)),
        "provisionalByLanguage": dict(Counter(x["language"] for x in kept)),
        "provisionalByClass": dict(Counter(x["provisionalClass"] for x in kept)),
        "nonemptyCells": sum(row["provisional"] > 0 for row in coverage),
        "filledCells": sum(row["provisional"] >= row["target"] for row in coverage),
        "cappedQuotaCoverage": sum(min(row["provisional"], row["target"]) for row in coverage)
        / sum(row["target"] for row in coverage),
        "coverage": coverage,
    }
    write_jsonl(root / "index.jsonl", sorted(index, key=lambda x: x["id"]))
    write_jsonl(root / "review-queue.jsonl", sorted(review, key=lambda x: x["id"]))
    write_jsonl(root / "provisional.jsonl", sorted(kept, key=lambda x: x["id"]))
    source_cases = {case["id"]: case for case in cases}
    split_dir = root / "splits"
    split_dir.mkdir(exist_ok=True)
    for fold in FOLDS:
        selected = sorted((row for row in kept if row["reservedSplit"] == fold), key=lambda x: x["id"])
        write_jsonl(split_dir / f"{fold}.cases.jsonl", (
            {"id": row["id"], "path": row["path"], "dir": "../" + source_cases[row["id"]]["dir"]}
            for row in selected
        ))
        write_jsonl(split_dir / f"{fold}.inputs.jsonl", (
            model_input(root, source_cases[row["id"]], row["language"]) for row in selected
        ))
        write_jsonl(split_dir / f"{fold}.answers.jsonl", (
            {
                "id": row["id"], "group": row["group"], "language": row["language"],
                "class": row["provisionalClass"], "evidence": row["decisionBasis"],
                "reviewEvidence": reviews.get(row["id"], {}).get("evidence"),
                "expectedChanges": traces[row["id"]]["expectedChanges"]
                if row["provisionalClass"] in {"keep", "repair"} else [],
            }
            for row in selected
        ))
    index_by_id = {row["id"]: row for row in index}
    write_jsonl(split_dir / "train.real-variants.cases.jsonl", (
        {"id": row["id"], "path": source_cases[row["id"]]["path"], "dir": "../" + source_cases[row["id"]]["dir"]}
        for row in variants
    ))
    write_jsonl(split_dir / "train.real-variants.inputs.jsonl", (
        model_input(root, source_cases[row["id"]], index_by_id[row["id"]]["language"]) for row in variants
    ))
    write_jsonl(split_dir / "train.real-variants.answers.jsonl", (
        {
            **row, "class": index_by_id[row["id"]]["provisionalClass"],
            "expectedChanges": traces[row["id"]]["expectedChanges"]
            if index_by_id[row["id"]]["provisionalClass"] in {"keep", "repair"} else [],
            "sourceKind": "repeated-real-transition",
        } for row in variants
    ))
    (root / "coverage.json").write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps({key: value for key, value in report.items() if key != "coverage"}, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("corpus", type=Path)
    classify_and_split(parser.parse_args().corpus)
