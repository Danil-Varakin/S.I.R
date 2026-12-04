"""Reconstruct additional real transitions for training lineages already assigned a fold."""

import argparse
from collections import Counter
import json
import os
from pathlib import Path
import subprocess


def jsonl(path):
    with path.open() as file:
        return [json.loads(line) for line in file if line.strip()]


def save(path, rows):
    path.write_text("".join(json.dumps(row, ensure_ascii=False) + "\n" for row in rows))


def select(root, repo, output):
    transitions = [t for t in json.loads((root / "transitions.json").read_text()) if t["split"] == "train"]
    cases = {case["id"]: case for case in jsonl(root / "cases.jsonl")}
    already_collected = {(row["transition"], row["patchPath"]) for row in cases.values()}
    parents = [row for row in jsonl(root / "provisional.jsonl")
               if row["reservedSplit"] == "train" and row["provisionalClass"] == "keep"]
    env = {**os.environ, "GIT_NO_LAZY_FETCH": "1"}
    patch_sets = {}
    for transition in transitions:
        pair = [subprocess.check_output(
            ["git", "-C", str(repo), "ls-tree", "-r", "--name-only", transition[side], "--", "patches"],
            env=env, text=True,
        ).splitlines() for side in ("before", "after")]
        patch_sets[transition["id"]] = set(pair[0]) & set(pair[1])
    quotas = Counter()
    chosen = []
    for parent in sorted(parents, key=lambda x: (x["language"], x["id"])):
        patch = cases[parent["id"]]["patchPath"]
        keys = [t["id"] for t in transitions
                if patch in patch_sets[t["id"]] and (t["id"], patch) not in already_collected]
        for key in sorted(keys, key=lambda key: (quotas[key], key))[:2]:
            chosen.append({"transition": key, "patch": patch, "trainingParent": parent["id"]})
            already_collected.add((key, patch))
            quotas[key] += 1
    output.mkdir(parents=True, exist_ok=True)
    (output / "selection.json").write_text(json.dumps({"transitions": transitions, "cases": chosen}, indent=2) + "\n")
    print(f"{len(chosen)} variants in earlier real transitions selected")


def signature(trace):
    return tuple(trace["inputs"][slot] for slot in ("old", "oldPatched", "current"))


def original_payload(trace):
    return tuple((kind, line) for change in trace["originalChanges"]
                 for kind in ("removed", "added") for line in change[kind])


def review(root, output):
    selected = json.loads((output / "selection.json").read_text())["cases"]
    parent_lookup = {(case["transition"], case["patch"]): case["trainingParent"] for case in selected}
    old_traces = {r["id"]: r for r in jsonl(root / "verification.jsonl")}
    new_traces = {r["id"]: r for r in jsonl(output / "verification.jsonl")}
    index = {x["id"]: x for x in jsonl(root / "index.jsonl")}
    reserved = {value for x in index.values() if x["reservedSplit"] != "train"
                for value in old_traces[x["id"]].get("inputs", {}).values()}
    seen = {signature(row) for key, row in old_traces.items()
            if index[key]["reservedSplit"] == "train" and "inputs" in row}
    kind_counts = Counter()
    group_counts = Counter(x["group"] for x in jsonl(root / "splits/train.real-variants.answers.jsonl"))
    cases, answers, inputs = [], [], []
    for item in jsonl(output / "cases.jsonl"):
        row = new_traces[item["id"]]
        parent_id = parent_lookup[(item["transition"], item["patchPath"])]
        parent = index[parent_id]
        if parent["reservedSplit"] != "train" or parent["provisionalClass"] != "keep":
            raise ValueError(f"training lineage changed for {parent_id}")
        if item["braveChange"] != "same-changed-lines" or row["result"] != "exact-reference" or row.get("ownBase", {}).get("result") != "exact":
            kind_counts["needs-review"] += 1
        elif row["language"] != parent["language"] or reserved.intersection(row["inputs"].values()):
            kind_counts["split-or-language-conflict"] += 1
        elif original_payload(row) != original_payload(old_traces[parent_id]):
            kind_counts["different-original-patch"] += 1
        elif signature(row) in seen:
            kind_counts["duplicate-input"] += 1
        elif group_counts[parent["group"]] >= 3:
            kind_counts["training-variant-cap"] += 1
        else:
            cases.append({key: item[key] for key in ("id", "path", "dir")})
            folder = output / item["dir"]
            inputs.append({
                "id": item["id"], "language": row["language"],
                **{field: (folder / file).read_bytes().decode("utf-8")
                   for field, file in (("old", "o"), ("oldPatched", "on"), ("current", "b"))},
            })
            answers.append({
                "id": item["id"], "parent": parent_id, "group": parent["group"], "language": row["language"],
                "class": "keep", "expectedChanges": row["expectedChanges"], "sourceKind": "repeated-real-transition",
            })
            seen.add(signature(row))
            group_counts[parent["group"]] += 1
            kind_counts["verified-training-variant"] += 1
    save(output / "train.cases.jsonl", cases)
    save(output / "train.answers.jsonl", answers)
    save(output / "train.inputs.jsonl", inputs)
    (output / "summary.json").write_text(json.dumps(kind_counts, indent=2) + "\n")
    print(json.dumps(kind_counts, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("corpus", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--brave", type=Path)
    args = parser.parse_args()
    if args.brave is not None:
        select(args.corpus, args.brave, args.output)
    else:
        review(args.corpus, args.output)
