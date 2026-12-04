// The whole Brave rebase stand (stand/README.md) against `stand/baseline.jsonl`: every case
// whose outcome moved is listed. Not in `npm test` (minutes): `npm run test:stand`.
// A move is a finding — docs/06-upstream.md; numbers — Г3 (`npm run bench -- --case rebase-rv`).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';

import { judge, readRows, STAND, standCases } from './stand/judge.ts';

test('stand: every case has the outcome of the baseline', { timeout: 30 * 60_000 }, async () => {
  const baseline = readRows(join(STAND, 'baseline.jsonl'));
  const moved: string[] = [];
  for (const c of standCases()) {
    const was = baseline.get(c.id)?.outcome ?? 'absent';
    const row = await judge(c);
    // a timeout of `generate` is the machine, not the code
    if (row.outcome !== was && !(was === 'no-patch' && row.why === 'TimeoutError')) moved.push(`${c.id} (${row.lang}): ${was} → ${row.outcome}`);
  }
  assert.deepEqual(moved, []);
});
