// One case of the Brave rebase stand (README.md here): Brave's patch as `generate` writes it
// (`o` → `on`), laid on the new upstream `b`, judged against how Brave rebased it (`t`).
// Shared by `test/upstream/rebase-*.test.ts` and `bench` `rebase-rv`.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { applyAll } from '../../../src/core/apply.ts';
import { parseSirFile } from '../../../src/core/sir-parser.ts';
import { generatePatch } from '../../../src/generate/pipeline.ts';
import { adapterForFile } from '../../../src/lang/adapter.ts';

export type Outcome = 'right' | 'wrong' | 'refused' | 'ambiguous' | 'no-patch' | 'timeout';
export const OUTCOMES: readonly Outcome[] = ['right', 'wrong', 'refused', 'ambiguous', 'no-patch', 'timeout'];

export interface Row {
  id: string; lang: string; outcome: Outcome; why?: string;
  // the patch on its own base: `same` gives `on` byte for byte
  own?: 'same' | 'different' | 'refused';
  genMs?: number; applyMs?: number;
  // hunks of the patch laid on `b` that said `line-edge`
  lineEdge?: number;
}

export interface Case { id: string; dir: string; path: string }

export const STAND = fileURLToPath(new URL('.', import.meta.url));
export const SETS = ['cases', 'cases150'] as const;
export const BUDGET_MS = 20_000;

// "right" compares lines without the blanks at their edges, as the stand always has
const flat = (t: string): string => t.split('\n').map((l) => l.trim()).filter((l) => l !== '').join('\n');

// every case with `o`, `on`, `b`, `t` and a language sir reads
export function standCases(work: string = STAND): Case[] {
  const out: Case[] = [];
  for (const set of SETS) {
    const root = join(work, 'brave', set);
    const man = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8')) as { id: number; path: string }[];
    for (const c of man) {
      const dir = join(root, String(c.id));
      if (!['o', 'on', 'b', 't'].every((f) => existsSync(join(dir, f)))) continue;
      try { adapterForFile(c.path); } catch { continue; }
      out.push({ id: `${set}/${c.id}`, dir, path: c.path });
    }
  }
  return out;
}

export function standCase(id: string, work: string = STAND): Case {
  const [set, n] = id.split('/') as [string, string];
  const root = join(work, 'brave', set);
  const man = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8')) as { id: number; path: string }[];
  const c = man.find((m) => String(m.id) === n);
  if (c === undefined) throw new Error(`no case ${id}`);
  return { id, dir: join(root, n), path: c.path };
}

export async function judge(c: Case): Promise<Row> {
  const adapter = adapterForFile(c.path);
  await adapter.init();
  const [o, on, b, t] = ['o', 'on', 'b', 't'].map((f) => readFileSync(join(c.dir, f), 'utf8')) as [string, string, string, string];
  const row: Row = { id: c.id, lang: adapter.name, outcome: 'no-patch' };
  let patch: string | undefined;
  const t0 = performance.now();
  try {
    ({ md: patch } = await generatePatch({ oldText: o, newText: on, path: c.path, signal: AbortSignal.timeout(BUDGET_MS) }));
  } catch (e) { row.why = (e as { reason?: string }).reason ?? (e as Error).constructor.name; }
  row.genMs = Math.round(performance.now() - t0);
  if (patch === undefined) return row;
  const parsed = parseSirFile(patch);
  const t1 = performance.now();
  try {
    const laid = applyAll(b, parsed, adapter);
    row.outcome = flat(laid.source) === flat(t) ? 'right' : 'wrong';
    row.lineEdge = new Set(laid.notes.filter((x) => x.reason === 'line-edge').map((x) => x.hunk)).size;
  } catch (e) {
    row.why = (e as Error).constructor.name;
    row.outcome = row.why === 'AmbiguityError' ? 'ambiguous' : 'refused';
  }
  row.applyMs = Math.round((performance.now() - t1) * 10) / 10;
  try { row.own = applyAll(o, parsed, adapter).source === on ? 'same' : 'different'; } catch { row.own = 'refused'; }
  return row;
}

export function readRows(file: string): Map<string, Row> {
  const m = new Map<string, Row>();
  for (const l of readFileSync(file, 'utf8').split('\n')) if (l.startsWith('{')) { const r = JSON.parse(l) as Row; m.set(r.id, r); }
  return m;
}
