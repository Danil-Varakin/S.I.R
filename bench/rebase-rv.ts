// `rebase-rv`: the outcome of every case of the Brave rebase stand (test/upstream/stand) on `src/`, and the time of
// `generate` and `apply`. Р-В is every case of both sets of the Brave rebase experiment that has
// the four files (`o` old file, `on` old file with Brave's patch, `b` new upstream file, `t` how
// Brave carried the patch over) and a language — the cases where upstream left the file alone
// included. Each case: `generate` (o → on, built-in settings, 20 s), `apply` of that patch to
// `b`, compared with `t` without blank lines and spaces at line edges; and the patch laid on its
// own base `o`, which must give `on`.
//
// The data is not in the repository: `--work DIR` names the work directory of the experiment
// (`DIR/brave/cases`, `DIR/brave/cases150`, each with `manifest.json`). Results go to
// `DIR/rv/<label>.jsonl`, one line per case (`--label`, default `current`); `--against LABEL`
// prints, case by case, what changed against an earlier run; `--ids` keeps only the named cases.
// Shards run in child processes; a
// watchdog kills a shard stuck past the budget and resumes after the case it was on.
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseSirFile } from '../src/core/sir-parser.ts';
import { generatePatch } from '../src/generate/pipeline.ts';
import { createHash } from 'node:crypto';

import { adapterForFile, adapterForLanguage } from '../src/lang/adapter.ts';
import { resolveGrammar } from '../src/infra/grammar-store.ts';
import { loadGrammar, parse } from '../src/lang/treesitter.ts';
import { checkPatch, DERIVATIONS } from './own-derivation.ts';
import type { Node } from '../src/lang/treesitter.ts';

import { BUDGET_MS, judge, OUTCOMES, readRows, SETS, STAND, standCases, type Case, type Row } from '../test/upstream/stand/judge.ts';

// ── worker: a list of cases, one JSON line per case ──

async function worker(jobFile: string): Promise<void> {
  const cases = JSON.parse(readFileSync(jobFile, 'utf8')) as Case[];
  for (const c of cases) {
    process.stdout.write(JSON.stringify({ start: c.id }) + '\n');
    process.stdout.write(JSON.stringify(await judge(c)) + '\n');
  }
}

// ── driver: a shard with a watchdog, resumed past a hung case ──

function runShard(cases: Case[], out: string, killMs: number): Promise<void> {
  const done = new Set<string>();
  if (existsSync(out)) for (const l of readFileSync(out, 'utf8').split('\n')) if (l.startsWith('{')) done.add((JSON.parse(l) as Row).id);
  const self = fileURLToPath(import.meta.url);
  return new Promise((resolve, reject) => {
    const next = (rest: Case[]): void => {
      if (rest.length === 0) { resolve(); return; }
      const jobFile = `${out}.job.json`;
      writeFileSync(jobFile, JSON.stringify(rest));
      const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', self, '--worker', jobFile], { stdio: ['ignore', 'pipe', 'inherit'] });
      let current: string | null = null;
      let left = [...rest];
      let buf = '';
      let timer: NodeJS.Timeout | undefined;
      const arm = (): void => { clearTimeout(timer); timer = setTimeout(() => child.kill('SIGKILL'), killMs); };
      arm();
      child.stdout.on('data', (chunk: Buffer) => {
        buf += chunk.toString();
        let nl: number;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          const msg = JSON.parse(line) as { start?: string } & Row;
          if (msg.start !== undefined) { current = msg.start; arm(); continue; }
          appendFileSync(out, line + '\n');
          left = left.filter((c) => c.id !== msg.id);
          current = null;
        }
      });
      child.on('error', reject);
      child.on('exit', () => {
        clearTimeout(timer);
        if (current !== null) {
          const hung = left.find((c) => c.id === current);
          appendFileSync(out, JSON.stringify({ id: current, lang: hung === undefined ? '?' : adapterForFile(hung.path).name, outcome: 'timeout' }) + '\n');
          left = left.filter((c) => c.id !== current);
        } else if (left.length > 0 && left[0] === rest[0]) { reject(new Error('rebase-rv: a worker died before any case')); return; }
        next(left);
      });
    };
    next(cases.filter((c) => !done.has(c.id)));
  });
}

// ── the case ──

const pad = (s: string | number, n: number): string => String(s).padStart(n);
const arg = (argv: readonly string[], name: string): string | undefined => {
  const at = argv.indexOf(name);
  return at === -1 ? undefined : argv[at + 1];
};

export async function caseRebaseRv(argv: readonly string[]): Promise<void> {
  const work = arg(argv, '--work') ?? (process.env['SIR_REBASE_WORK'] ?? STAND);
  if (work === undefined || !existsSync(join(work, 'brave'))) {
    console.log('  skipped: no stand: test/upstream/stand/brave is missing — see test/upstream/stand/README.md');
    return;
  }
  const jobs = Number(arg(argv, '--jobs') ?? 6);
  const label = arg(argv, '--label') ?? 'current';
  const against = arg(argv, '--against');
  const dir = join(work, 'rv');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${label}.jsonl`);
  if (argv.includes('--fresh')) writeFileSync(file, '');
  // `--ids cases/869,cases150/539`: only these cases (a rerun of a few, e.g. one process for timing)
  const ids = arg(argv, '--ids')?.split(',');
  const cases = standCases(work).filter((c) => ids === undefined || ids.includes(c.id));
  const t0 = Date.now();
  const parts = Array.from({ length: jobs }, (_, k) => ({ out: `${file}.${k}`, cases: cases.filter((_c, i) => i % jobs === k) }));
  if (argv.includes('--fresh')) for (const p of parts) writeFileSync(p.out, '');
  await Promise.all(parts.map((p) => runShard(p.cases, p.out, 3 * BUDGET_MS + 30_000)));
  // the shards into one file, in the order of the stand
  const got = new Map<string, Row>();
  for (const p of parts) if (existsSync(p.out)) for (const [k, v] of readRows(p.out)) got.set(k, v);
  for (const [k, v] of existsSync(file) ? readRows(file) : new Map<string, Row>()) if (!got.has(k)) got.set(k, v);
  writeFileSync(file, cases.map((c) => got.get(c.id)).filter((r): r is Row => r !== undefined).map((r) => JSON.stringify(r)).join('\n') + '\n');
  const rows = cases.map((c) => got.get(c.id)).filter((r): r is Row => r !== undefined);
  report(rows, cases.length, Math.round((Date.now() - t0) / 1000), file);
  if (against !== undefined) compare(readRows(join(dir, `${against}.jsonl`)), rows, against, label);
}

function report(rows: readonly Row[], total: number, seconds: number, file: string): void {
  const count = (rs: readonly Row[]): string => OUTCOMES.map((o) => pad(rs.filter((r) => r.outcome === o).length, 10)).join('');
  console.log(`  stand Р-В: ${total} cases, ${rows.length} with a result, ${seconds} s; ${file}\n`);
  console.log(`  ${''.padEnd(12)}${pad('cases', 6)}${OUTCOMES.map((o) => pad(o, 10)).join('')}`);
  console.log(`  ${'all'.padEnd(12)}${pad(rows.length, 6)}${count(rows)}`);
  for (const set of SETS) { const rs = rows.filter((r) => r.id.startsWith(`${set}/`)); console.log(`  ${set.padEnd(12)}${pad(rs.length, 6)}${count(rs)}`); }
  for (const lang of [...new Set(rows.map((r) => r.lang))].sort()) {
    const rs = rows.filter((r) => r.lang === lang);
    console.log(`  ${lang.padEnd(12)}${pad(rs.length, 6)}${count(rs)}`);
  }
  const warned = rows.filter((r) => (r.lineEdge ?? 0) > 0);
  console.log(`\n  line-edge: ${warned.length} cases warned (right ${warned.filter((r) => r.outcome === 'right').length}, wrong ${warned.filter((r) => r.outcome === 'wrong').length})`);
  for (const lang of [...new Set(warned.map((r) => r.lang))].sort()) {
    const rs = warned.filter((r) => r.lang === lang);
    console.log(`    ${lang.padEnd(12)}${pad(rs.length, 5)} cases: right ${rs.filter((r) => r.outcome === 'right').length}, wrong ${rs.filter((r) => r.outcome === 'wrong').length}`);
  }
  const own = rows.filter((r) => r.own !== undefined);
  console.log(`\n  the patch on its own base: same ${own.filter((r) => r.own === 'same').length}, different ${own.filter((r) => r.own === 'different').length}, refused ${own.filter((r) => r.own === 'refused').length}`);
  const q = (xs: number[], f: number): number => (xs.length === 0 ? 0 : [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(f * xs.length))]!);
  const times = (name: string, xs: number[]): void => {
    const sum = xs.reduce((a, b) => a + b, 0);
    console.log(`  ${name.padEnd(9)} ${pad(xs.length, 5)} runs: sum ${(sum / 1000).toFixed(1)} s, median ${q(xs, 0.5)} ms, p90 ${q(xs, 0.9)} ms, p99 ${q(xs, 0.99)} ms, max ${q(xs, 1)} ms`);
  };
  console.log('');
  times('generate', rows.filter((r) => r.genMs !== undefined).map((r) => r.genMs!));
  times('apply', rows.filter((r) => r.applyMs !== undefined).map((r) => r.applyMs!));
}

function compare(before: Map<string, Row>, rows: readonly Row[], a: string, b: string): void {
  const moves = new Map<string, string[]>();
  for (const r of rows) {
    const was = before.get(r.id)?.outcome ?? 'absent';
    if (was === r.outcome) continue;
    const k = `${was} → ${r.outcome}`;
    moves.set(k, [...(moves.get(k) ?? []), `${r.id} (${r.lang})`]);
  }
  console.log(`\n  ${a} → ${b}, case by case: ${[...moves.values()].reduce((n, xs) => n + xs.length, 0)} changed`);
  for (const [k, xs] of [...moves].sort()) console.log(`    ${k.padEnd(24)} ${pad(xs.length, 4)}  ${xs.slice(0, 12).join(', ')}${xs.length > 12 ? ', …' : ''}`);
}

// ── `rebase-errors`: how much of the stand's files a grammar cannot read ──
//
// `--ext .mm` picks the files by extension (the old file `o` of every case, each text once);
// `--as objcpp,objc,cpp` reads them with these languages' grammars instead of their own. A line
// is in ERROR when an ERROR node of the tree covers any of it; nested ERROR nodes count once.

export async function caseRebaseErrors(argv: readonly string[]): Promise<void> {
  const work = arg(argv, '--work') ?? (process.env['SIR_REBASE_WORK'] ?? STAND);
  if (work === undefined || !existsSync(join(work, 'brave'))) {
    console.log('  skipped: no stand: test/upstream/stand/brave is missing — see test/upstream/stand/README.md');
    return;
  }
  const ext = arg(argv, '--ext') ?? '.mm';
  const texts = new Map<string, string>();
  for (const c of standCases(work)) {
    if (!c.path.endsWith(ext)) continue;
    const text = readFileSync(join(c.dir, 'o'), 'utf8');
    texts.set(createHash('sha1').update(text).digest('hex'), text);
  }
  const own = [...texts.values()].length > 0 ? adapterForFile(`x${ext}`).name : '';
  const languages = arg(argv, '--as')?.split(',') ?? [own];
  const lines = [...texts.values()].reduce((n, t) => n + t.split('\n').length, 0);
  console.log(`  stand Р-В, files ${ext}: ${texts.size} texts, ${lines} lines\n`);
  console.log(`  ${'grammar'.padEnd(10)}${pad('lines in ERROR', 16)}${pad('%', 8)}${pad('files with none', 17)}${pad('parse, ms', 11)}`);
  for (const language of languages) {
    const a = adapterForLanguage(language);
    const grammar = await loadGrammar(`errors-${language}`, await resolveGrammar(a.grammar!, language));
    let bad = 0;
    let clean = 0;
    let ms = 0;
    for (const text of texts.values()) {
      const t0 = performance.now();
      const tree = parse(grammar, text);
      ms += performance.now() - t0;
      const hit = new Set<number>();
      const walk = (n: Node): void => {
        if (n.isError) {
          for (let r = n.startPosition.row; r <= n.endPosition.row; r++) hit.add(r);
          return;
        }
        for (const ch of n.children) if (ch !== null) walk(ch);
      };
      walk(tree.rootNode);
      tree.delete();
      bad += hit.size;
      if (hit.size === 0) clean++;
    }
    console.log(`  ${language.padEnd(10)}${pad(bad, 16)}${pad(((100 * bad) / Math.max(1, lines)).toFixed(1), 8)}${pad(clean, 17)}${pad(Math.round(ms), 11)}`);
  }
}

// ── `rebase-own`: own derivation on the stand — does every hunk have a derivation in its own text ──
//
// Every case: `generate` (built-in settings, 20 s), then the check of bench/own-derivation.ts on
// its own base. One process; `--ext .mm` keeps one extension. Per language: patches, patches with
// only a closer off its own bracket, patches with foreign text; the derivations per hunk.

export async function caseRebaseOwn(argv: readonly string[]): Promise<void> {
  const work = arg(argv, '--work') ?? (process.env['SIR_REBASE_WORK'] ?? STAND);
  if (work === undefined || !existsSync(join(work, 'brave'))) {
    console.log('  skipped: no stand: test/upstream/stand/brave is missing — see test/upstream/stand/README.md');
    return;
  }
  const ext = arg(argv, '--ext');
  const table = new Map<string, { patches: number; closer: number; text: number }>();
  const samples: string[] = [];
  const derivations: number[] = [];
  const failed: string[] = [];
  const t0 = Date.now();
  for (const c of standCases(work)) {
    if (ext !== undefined && !c.path.endsWith(ext)) continue;
    const adapter = adapterForFile(c.path);
    await adapter.init();
    const oldText = readFileSync(join(c.dir, 'o'), 'utf8');
    let md: string;
    try {
      ({ md } = await generatePatch({ oldText, newText: readFileSync(join(c.dir, 'on'), 'utf8'), path: c.path, signal: AbortSignal.timeout(BUDGET_MS) }));
    } catch {
      continue;
    }
    let checks;
    try {
      checks = checkPatch(oldText, parseSirFile(md), adapter);
    } catch (e) {
      failed.push(`${c.id} ${(e as Error).constructor.name}`);
      continue;
    }
    const row = table.get(adapter.name) ?? { patches: 0, closer: 0, text: 0 };
    row.patches++;
    const foreign = checks.flatMap((k) => k.foreign);
    if (foreign.some((f) => f.kind === 'text')) row.text++;
    else if (foreign.length > 0) row.closer++;
    table.set(adapter.name, row);
    for (const k of checks) derivations.push(k.derivations);
    for (const f of foreign) samples.push(`${f.kind} ${c.id} ${c.path}: line ${f.line} «${f.raw}»`);
  }
  console.log(`  stand Р-В${ext === undefined ? '' : `, files ${ext}`}: ${Math.round((Date.now() - t0) / 1000)} s\n`);
  console.log(`  ${'language'.padEnd(12)}${pad('patches', 9)}${pad('closer', 8)}${pad('text', 6)}`);
  for (const [lang, r] of [...table].sort()) console.log(`  ${lang.padEnd(12)}${pad(r.patches, 9)}${pad(r.closer, 8)}${pad(r.text, 6)}`);
  const all = [...table.values()];
  console.log(`  ${'all'.padEnd(12)}${pad(all.reduce((a, r) => a + r.patches, 0), 9)}${pad(all.reduce((a, r) => a + r.closer, 0), 8)}${pad(all.reduce((a, r) => a + r.text, 0), 6)}`);
  derivations.sort((a, b) => a - b);
  console.log(`\n  derivations per hunk: median ${derivations[derivations.length >> 1] ?? 0}, max ${derivations[derivations.length - 1] ?? 0}, at the cap ${DERIVATIONS}: ${derivations.filter((n) => n >= DERIVATIONS).length}`);
  console.log(`  check failed: ${failed.length}${failed.length > 0 ? ` — ${failed.join(', ')}` : ''}`);
  for (const s of samples) console.log(`  ${s}`);
}

if (process.argv[2] === '--worker') await worker(process.argv[3]!);
