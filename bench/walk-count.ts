// Г3, walk-count: the calls of `walk` in `core/matcher.ts` on a pattern that does not land,
// against the bound of docs/BACKLOG.md («Г3 — замеры», 2026-11-18). `src/` is not touched:
// every entry of `walk` at a literal step with a `...` gap calls `map.occurrences` exactly once
// (`searchOn`; an obligation that fails always falls through to it), so the calls of a wrapped
// map count the entries. Patterns here have only `...` gaps and literal anchors.
import { matchPattern } from '../src/core/matcher.ts';
import { parseSirFile } from '../src/core/sir-parser.ts';
import { cppAdapter } from '../src/lang/cpp/index.ts';
import type { SourceMap } from '../src/lang/source-map.ts';
import { flatCallsFile, flatCallsPatch, ifChainFile, ifChainPatch } from './corpus.ts';

interface Count { entries: number; candidates: number; keys: number; ms: number; outcome: string }

function counted(map: SourceMap): { map: SourceMap; c: { entries: number; candidates: number; keys: Set<string> } } {
  const c = { entries: 0, candidates: 0, keys: new Set<string>() };
  const wrapped = new Proxy(map, {
    get(target, key) {
      const v = Reflect.get(target, key, target) as unknown;
      if (key === 'occurrences') {
        return function* (norm: string, from: number, to: number): Iterable<number> {
          c.entries++;
          c.keys.add(`${norm}@${from}`);
          for (const p of target.occurrences(norm, from, to)) { c.candidates++; yield p; }
        };
      }
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
  return { map: wrapped, c };
}

function run(text: string, patch: string, budgetMs: number): Count {
  const hunk = parseSirFile(patch).hunks[0]!;
  const raw = cppAdapter.buildMap(text);
  const { map, c } = counted(raw);
  let outcome = 'ok';
  const t = performance.now();
  try { matchPattern(hunk.match, map, cppAdapter.normalize); } catch (e) { outcome = (e as Error).name; }
  const ms = performance.now() - t;
  void budgetMs;
  return { entries: c.entries, candidates: c.candidates, keys: c.keys.size, ms, outcome };
}

const binom = (n: number, k: number): number => {
  if (k < 0 || k > n) return 0;
  let r = 1;
  for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i;
  return r;
};

const fmt = (x: number): string => (x >= 1e6 ? x.toExponential(2) : String(Math.round(x)));
const msf = (x: number): string => (x >= 1000 ? `${(x / 1000).toFixed(1)} s` : `${x.toFixed(1)} ms`);

function line(cells: readonly (string | number)[]): void {
  console.log(cells.map((c, i) => (i === 0 ? String(c).padEnd(14) : String(c).padStart(12))).join(''));
}

export async function caseWalkCount(argv: readonly string[]): Promise<void> {
  await cppAdapter.init();
  const big = argv.includes('--big');
  const budget = 20_000;
  // Bound A (no brackets): E = Σ_{i=0}^{k-1} C(N, i).
  const boundA = (n: number, k: number): number => { let s = 0; for (let i = 0; i < k; i++) s += binom(n, i); return s; };
  console.log('\nA — no brackets: N lines `x();`, k anchors (k-1 × `x();`, then absent `y();`)');
  line(['N, k', 'walk', 'bound', 'walk/bound', 'cand', '(norm,pos)', 'time']);
  const gridA: [number, number][] = [
    [50, 2], [50, 3], [50, 4], [50, 5],
    [25, 4], [100, 4], [200, 4], ...(big ? [[400, 4], [100, 5]] as [number, number][] : []),
    [100, 3], [200, 3], [400, 3], [800, 3],
  ];
  for (const [n, k] of gridA) {
    const r = run(flatCallsFile(n), flatCallsPatch(k), budget);
    const b = boundA(n, k);
    line([`${n}, ${k}`, fmt(r.entries), fmt(b), (r.entries / b).toFixed(3), fmt(r.candidates), r.keys, msf(r.ms)]);
  }
  // Bound B (brackets): M = F·d `if (` in the file, j pairs in the pattern;
  // each `) {` is the locked closer — one way; t `if (` chosen before the t+1-th `if (` (C(M,t) entries),
  // t+1 chosen at its `) {` (C(M,t+1)), j chosen at `nothere();` (C(M,j)):
  // E = Σ_{t=0}^{j-1} C(M,t) + Σ_{t=1}^{j} C(M,t) + C(M,j). (The first form, Σ 2·C(M,t) + C(M,j) for
  // t < j, shifted the `) {` term by one — an error of arithmetic, walk/bound → 2; kept in Г3.)
  const boundB = (m: number, j: number): number => { let s = binom(m, j); for (let t = 0; t < j; t++) s += binom(m, t) + binom(m, t + 1); return s; };
  console.log('\nB — brackets: F functions, chain of d `if (…) {`, pattern j × `if ( ... ) {`, then absent `nothere();`');
  line(['F, d, j', 'walk', 'bound', 'walk/bound', 'cand', '(norm,pos)', 'time']);
  const gridB: [number, number, number][] = [
    [50, 1, 1], [50, 1, 2], [50, 1, 3], [50, 1, 4],
    [25, 1, 2], [100, 1, 2], [200, 1, 2], [400, 1, 2], [800, 1, 2],
    [25, 1, 3], [100, 1, 3], [200, 1, 3],
    [50, 2, 2], [50, 3, 2], [50, 4, 2], [50, 8, 2],
    [50, 2, 3], [50, 4, 3],
    ...(big ? [[400, 1, 3], [100, 1, 4]] as [number, number, number][] : []),
  ];
  for (const [f, d, j] of gridB) {
    const r = run(ifChainFile(f, d), ifChainPatch(j), budget);
    const b = boundB(f * d, j);
    line([`${f}, ${d}, ${j}`, fmt(r.entries), fmt(b), (r.entries / b).toFixed(3), fmt(r.candidates), r.keys, msf(r.ms)]);
  }
}
