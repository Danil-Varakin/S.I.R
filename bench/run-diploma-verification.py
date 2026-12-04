"""Run the common Sir verifier in bounded, restartable groups of cases."""

import argparse
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
import subprocess


ROOT = Path(__file__).resolve().parents[1]
BATCH_SIZE = 12


def read_lines(path):
    with path.open() as file:
        return [json.loads(line) for line in file if line.strip()]


def run(batch, mode, source):
    pending = list(batch)
    rows = {}
    while pending:
        command = ["node", "--experimental-strip-types", "bench/diploma-corpus.ts", mode, str(source), *pending]
        try:
            process = subprocess.run(command, cwd=ROOT, capture_output=True, timeout=90, check=False)
            output = process.stdout
        except subprocess.TimeoutExpired as error:
            output = error.stdout or b""
        for line in output.splitlines():
            try:
                row = json.loads(line)
            except json.JSONDecodeError:
                continue
            rows[row["id"]] = row
        pending = [key for key in pending if key not in rows]
        if pending:
            # The first missing case stopped this process. Keep a failure and try all following cases.
            key = pending.pop(0)
            rows[key] = {"id": key, "result": "worker-interrupted"}
    return [rows[key] for key in batch]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--manifest", type=Path)
    mode.add_argument("--stand", type=Path)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--jobs", type=int, default=6)
    args = parser.parse_args()
    if args.stand is not None:
        source = args.stand.resolve()
        option = "--stand"
        cases = read_lines(source / "baseline.jsonl")
    else:
        source = args.manifest.resolve()
        option = "--manifest"
        cases = read_lines(source)
    ids = [row["id"] for row in cases]
    if len(set(ids)) != len(ids):
        raise ValueError("duplicate IDs")
    work = args.out.with_suffix(".partial.jsonl")
    results = {r["id"]: r for r in read_lines(work)} if work.is_file() else {}
    if not results.keys() <= set(ids):
        raise ValueError("partial result belongs to a different case list")
    todo = [key for key in ids if key not in results]
    batches = [todo[i:i + BATCH_SIZE] for i in range(0, len(todo), BATCH_SIZE)]
    with work.open("a") as partial, ThreadPoolExecutor(max_workers=args.jobs) as pool:
        for rows in pool.map(lambda batch: run(batch, option, source), batches):
            for row in rows:
                results[row["id"]] = row
                partial.write(json.dumps(row) + "\n")
            partial.flush()
    data = "".join(json.dumps(results[key]) + "\n" for key in ids)
    args.out.write_text(data)
    work.unlink()
    print(f"{len(ids)} cases recorded in {args.out}")


if __name__ == "__main__":
    main()
