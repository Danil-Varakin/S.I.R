// `rebase-tuning`: the settings of `generate` on the real upstream drift of the Brave
// rebase stand (test/upstream/stand), not on the model of `tuning`. Each case is an
// old Brave patch: `generate` (old file → old file with the patch) under one profile, then
// `apply` to the new upstream file and a check against how Brave carried the patch over.
//
// The data is not in the repository: `--work DIR` names the work directory the experiment
// README builds (`brave/cases`, `brave/cases150`, the patches in `brave/old`, `brave/old150`,
// `brave/bc`). A profile runs in a child process, which a watchdog restarts past a case
// that hangs; results are kept in `DIR/tuning/<set>/<profile>.jsonl` and reused unless
// `--fresh`.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { structuredPatch } from 'diff';

import { applyAll } from '../src/core/apply.ts';
import { parseSirFile } from '../src/core/sir-parser.ts';
import { generatePatch } from '../src/generate/pipeline.ts';
import type { PartialLimits } from '../src/generate/limits.ts';
import { adapterForFile } from '../src/lang/adapter.ts';
import { REASONS, upstreamChanged } from './upstream-changed.ts';
import type { Changed, Reason } from './upstream-changed.ts';

// the stand of Brave rebases kept in the repository (test/upstream/stand/README.md)
const STAND = fileURLToPath(new URL('../test/upstream/stand', import.meta.url));

export interface RebaseProfile { readonly label: string; readonly limits: PartialLimits; readonly bridgeGap?: number }

// One setting moved at a time from the built-in values; names as in `sir.config.json`.
export const REBASE_PROFILES: readonly RebaseProfile[] = [
  { label: 'default', limits: {} },
  { label: 'parents.detail.base 1', limits: { parentDetailBase: 1 } },
  { label: 'parents.detail.base 2', limits: { parentDetailBase: 2 } },
  { label: 'siblings.detail.base 1', limits: { siblingDetailBase: 1 } },
  { label: 'siblings.detail.base 2', limits: { siblingDetailBase: 2 } },
  { label: 'parents.min 0', limits: { minParents: 0 } },
  { label: 'parents.min 2', limits: { minParents: 2 } },
  { label: 'parents.min 9', limits: { minParents: 9 } },
  { label: 'parents.max 1', limits: { maxParents: 1 } },
  { label: 'parents.max 2', limits: { maxParents: 2 } },
  { label: 'parents.max 3', limits: { maxParents: 3 } },
  { label: 'parents.required', limits: { parentsRequired: true } },
  { label: 'siblings.min 1', limits: { minSiblings: 1 } },
  { label: 'siblings.min 2', limits: { minSiblings: 2 } },
  { label: 'siblings.max 0', limits: { maxSiblings: 0 } },
  { label: 'siblings.max 1', limits: { maxSiblings: 1 } },
  { label: 'siblings.max 2', limits: { maxSiblings: 2 } },
  { label: 'siblings.max 16', limits: { maxSiblings: 16 } },
  { label: 'bridgeGap 1', limits: {}, bridgeGap: 1 },
  { label: 'bridgeGap 3', limits: {}, bridgeGap: 3 },
];

const SETS = [
  { set: 'cases', old: 'old/patches', title: '1 major (155 → 156)' },
  { set: 'cases150', old: 'old150/patches', title: '6 majors (150 → 156)' },
] as const;

// The files of handoff §2.3: Brave's edit the same, `git apply` right, sir refused.
const GIT_RIGHT_SIR_REFUSED: Record<string, readonly string[]> = {
  cases: [
    'chrome/browser/prefs/browser_prefs.cc', 'chrome/browser/ui/views/frame/browser_view.h',
    'components/sync/engine/cycle/data_type_tracker.cc', 'components/omnibox/browser/autocomplete_controller.cc',
  ],
  cases150: [
    'ClearBrowsingDataFragment.java', 'app/ChromeActivity.java', 'chrome/browser/resources/extensions/extensions.html',
    'downloads/downloads.html', 'pdf/index.html', 'settings/settings.html',
    'chrome/browser/ui/startup/startup_browser_creator_impl.cc', 'password_store/login_database_posix.cc',
  ],
};

type Outcome = 'right' | 'refused' | 'wrong' | 'no-patch' | 'timeout';
interface CaseResult {
  id: number; outcome: Outcome; why?: string; genMs?: number;
  // the pattern: lines of `# match` blocks, those with no `...` and 40+ characters, and
  // the lines no longer found in the new upstream file (only when not right)
  matchLines?: number; literal40?: number; gone?: string[];
  // `upstream-changed` only: what the warning «upstream changed» would say of this case
  changed?: Changed;
}

const STRUCTURAL = new Set(['', '...', '>>>', '<<<']);

function patternLines(patch: string): string[] {
  const out: string[] = [];
  let inside = false;
  for (const l of patch.split('\n')) {
    if (/^# match\b/.test(l)) inside = true;
    else if (/^# end\b/.test(l)) inside = false;
    else if (inside && !STRUCTURAL.has(l.trim())) out.push(l.trim());
  }
  return out;
}

// A pattern line is still in the file when one line holds all its literal pieces in order.
function stillThere(line: string, file: readonly string[]): boolean {
  const pieces = line.split('...').map((p) => p.trim()).filter((p) => p !== '');
  return file.some((f) => {
    let at = 0;
    for (const p of pieces) { const i = f.indexOf(p, at); if (i === -1) return false; at = i + p.length; }
    return true;
  });
}
interface Manifest { id: number; name: string; path: string; truth: string; git: string; merge: string; oldEqNew: boolean }

const flat = (t: string): string => t.split('\n').map((l) => l.trim()).filter((l) => l !== '').join('\n');
const read = (p: string): string | null => (existsSync(p) ? readFileSync(p, 'utf8') : null);

// ── worker: one profile over a list of cases, one JSON line per case ──

async function worker(jobFile: string): Promise<void> {
  const job = JSON.parse(readFileSync(jobFile, 'utf8')) as { casesDir: string; ids: number[]; profile: RebaseProfile; budgetMs: number; changed?: boolean };
  const man = JSON.parse(readFileSync(join(job.casesDir, 'manifest.json'), 'utf8')) as Manifest[];
  for (const id of job.ids) {
    process.stdout.write(JSON.stringify({ start: id }) + '\n');
    const c = man[id]!;
    const d = join(job.casesDir, String(id));
    const adapter = adapterForFile(c.path);
    await adapter.init();
    const r: CaseResult = { id, outcome: 'no-patch' };
    const t0 = Date.now();
    let patch: string | undefined;
    try {
      ({ md: patch } = await generatePatch({
        oldText: read(join(d, 'o'))!, newText: read(join(d, 'on'))!, path: c.path,
        limits: job.profile.limits, bridgeGap: job.profile.bridgeGap, signal: AbortSignal.timeout(job.budgetMs),
      }));
    } catch (e) { r.why = (e as Error).constructor.name; }
    r.genMs = Date.now() - t0;
    if (patch !== undefined) {
      const lines = patternLines(patch);
      r.matchLines = lines.length;
      r.literal40 = lines.filter((l) => !l.includes('...') && l.length >= 40).length;
    }
    if (patch !== undefined && job.changed === true) {
      try {
        r.changed = await upstreamChanged(read(join(d, 'o'))!, read(join(d, 'b'))!, read(join(d, 't'))!, parseSirFile(patch), adapter, flat);
      } catch (e) { r.why = (e as Error).constructor.name; }
    }
    if (patch !== undefined) {
      try {
        const h = applyAll(read(join(d, 'b'))!, parseSirFile(patch), adapter).source;
        r.outcome = flat(h) === flat(read(join(d, 't'))!) ? 'right' : 'wrong';
      } catch (e) { r.outcome = 'refused'; r.why = (e as Error).constructor.name; }
      if (r.outcome !== 'right') {
        const b = read(join(d, 'b'))!.split('\n');
        r.gone = [...new Set(patternLines(patch).filter((l) => !stillThere(l, b)))].slice(0, 5);
      }
    }
    process.stdout.write(JSON.stringify(r) + '\n');
  }
}

// ── driver: run a profile with a watchdog, resume past a hung case ──

function runProfile(casesDir: string, ids: number[], profile: RebaseProfile, out: string, budgetMs: number, killMs: number, changed = false): Promise<void> {
  const done = new Set<number>();
  if (existsSync(out)) for (const l of readFileSync(out, 'utf8').split('\n')) if (l.startsWith('{')) done.add((JSON.parse(l) as CaseResult).id);
  const todo = ids.filter((id) => !done.has(id));
  if (todo.length === 0) return Promise.resolve();
  const self = fileURLToPath(import.meta.url);
  return new Promise((resolve, reject) => {
    const next = (rest: number[]): void => {
      if (rest.length === 0) { resolve(); return; }
      const jobFile = `${out}.job.json`;
      writeFileSync(jobFile, JSON.stringify({ casesDir, ids: rest, profile, budgetMs, changed }));
      const child = spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', self, '--worker', jobFile], { stdio: ['ignore', 'pipe', 'ignore'] });
      let current = -1;
      let left = [...rest];
      let buf = '';
      let timer: NodeJS.Timeout | undefined;
      const arm = (): void => { clearTimeout(timer); timer = setTimeout(() => child.kill('SIGKILL'), killMs); };
      arm();
      child.stdout.on('data', (chunk: Buffer) => {
        buf += chunk.toString();
        let nl: number;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
          const msg = JSON.parse(line) as { start?: number } & CaseResult;
          if (msg.start !== undefined) { current = msg.start; arm(); continue; }
          appendFileSync(out, line + '\n');
          left = left.filter((id) => id !== msg.id);
          current = -1;
        }
      });
      child.on('error', reject);
      child.on('exit', () => {
        clearTimeout(timer);
        if (current !== -1) {
          appendFileSync(out, JSON.stringify({ id: current, outcome: 'timeout' }) + '\n');
          left = left.filter((id) => id !== current);
        } else if (left.length > 0 && left[0] === rest[0]) { reject(new Error(`worker for ${profile.label} died before any case`)); return; }
        next(left);
      });
    };
    next(todo);
  });
}

async function pool<T>(items: readonly T[], jobs: number, run: (item: T) => Promise<void>): Promise<void> {
  let at = 0;
  await Promise.all(Array.from({ length: Math.min(jobs, items.length) }, async () => {
    while (at < items.length) await run(items[at++]!);
  }));
}

// ── what Brave did with its edit: + and − lines of the old and the new patch ──

function patchLines(text: string): { plus: string[]; minus: string[] } {
  const plus: string[] = [];
  const minus: string[] = [];
  for (const l of text.split('\n')) {
    if (l.startsWith('+++') || l.startsWith('---')) continue;
    const s = l.slice(1).trim();
    if (s === '') continue;
    if (l[0] === '+') plus.push(s);
    else if (l[0] === '-') minus.push(s);
  }
  return { plus, minus };
}

function bagDiff(a: readonly string[], b: readonly string[]): number {
  const m = new Map<string, number>();
  for (const x of a) m.set(x, (m.get(x) ?? 0) + 1);
  for (const x of b) m.set(x, (m.get(x) ?? 0) - 1);
  let pos = 0;
  let neg = 0;
  for (const v of m.values()) { if (v > 0) pos += v; else neg -= v; }
  return Math.max(pos, neg);
}

export type EditKind = 'same' | 'plus-same' | 'tweaked' | 'rewritten' | 'dropped';

function editKind(oldPatch: string, newPatch: string | null): EditKind {
  if (newPatch === null) return 'dropped';
  const o = patchLines(oldPatch);
  const n = patchLines(newPatch);
  const dp = bagDiff(o.plus, n.plus);
  if (dp === 0) return bagDiff(o.minus, n.minus) === 0 ? 'same' : 'plus-same';
  return dp <= 2 ? 'tweaked' : 'rewritten';
}

// ── what upstream did around each change of the old patch (causes 1–5 of handoff §3) ──

export type Event =
  | 'already' | 'gone' | 'replaced' | 'parent-gone' | 'parent-renamed' | 'parent-changed' | 'moved' | 'neighbor-renamed' | 'neighbor-changed' | 'untouched';
export const EVENTS: readonly Event[] = [
  'already', 'gone', 'replaced', 'parent-gone', 'parent-renamed', 'parent-changed', 'moved', 'neighbor-renamed', 'neighbor-changed', 'untouched',
];

interface Group { minus: number[]; at: number; ctx: number[]; plus: string[] }

function groupsOf(patch: string): Group[] {
  const out: Group[] = [];
  let oLine = -1;
  let ctx: number[] = [];
  let cur: Group | null = null;
  let below = 0;
  const close = (): void => { if (cur !== null) { out.push(cur); cur = null; } };
  for (const l of patch.split('\n')) {
    const h = /^@@ -(\d+)/.exec(l);
    if (h !== null) { close(); oLine = Number(h[1]) - 1; ctx = []; continue; }
    if (oLine < 0 || l.startsWith('\\')) continue;
    if (l.startsWith('diff --git')) { close(); oLine = -1; continue; }
    const k = l === '' ? ' ' : l[0];
    if (k === ' ') {
      if (cur !== null && below < 3) { cur.ctx.push(oLine); below++; }
      ctx.push(oLine);
      oLine++;
    } else if (k === '-' || k === '+') {
      if (cur !== null && below > 0) close();
      if (cur === null) { cur = { minus: [], at: oLine, ctx: ctx.slice(-3), plus: [] }; below = 0; }
      if (k === '-') { cur.minus.push(oLine); oLine++; } else cur.plus.push(l.slice(1).trim());
    }
  }
  close();
  return out;
}

const meaningful = (s: string): boolean => s.length >= 3 && /[A-Za-z0-9]/.test(s);
const indent = (s: string): number => s.length - s.trimStart().length;
const skeleton = (s: string): string => s.replace(/[A-Za-z_][A-Za-z0-9_]*|\d+/g, 'w');
const words = (s: string): Set<string> => new Set(s.match(/[A-Za-z_][A-Za-z0-9_]*|\d+/g) ?? []);

function parentsOf(o: readonly string[], g: Group): number[] {
  const first = [...g.minus, ...g.ctx].filter((i) => o[i]!.trim() !== '').sort((a, b) => a - b);
  if (first.length === 0) return [];
  let level = Math.min(...first.map((i) => indent(o[i]!)));
  const out: number[] = [];
  for (let i = Math.min(g.at, first[0]!) - 1; i >= 0 && level > 0; i--) {
    const s = o[i]!.trim();
    if (s === '' || indent(o[i]!) >= level) continue;
    level = indent(o[i]!);
    if (/^([}\])]|<\/|-->|\/\/|\/\*|\*|#)/.test(s)) continue;
    out.push(i);
  }
  return out;
}

export function upstreamEvent(oText: string, bText: string, oldPatch: string): Event {
  const o = oText.split('\n');
  const b = bText.split('\n');
  const d = structuredPatch('o', 'b', oText, bText, '', '', { context: 0 });
  const deleted = new Set<number>();
  const gaps = new Set<number>();
  const inserted = new Map<string, number>();
  for (const h of d.hunks) {
    let i = h.oldStart - 1; // jsdiff: a pure insertion has oldStart one past the line it follows
    if (h.oldLines === 0) gaps.add(i);
    for (const l of h.lines) {
      if (l[0] === '-') deleted.add(i++);
      else if (l[0] === '+') { const s = l.slice(1).trim(); inserted.set(s, (inserted.get(s) ?? 0) + 1); }
    }
  }
  const inB = new Map<string, number>();
  for (const l of b) inB.set(l.trim(), (inB.get(l.trim()) ?? 0) + 1);
  const inO = new Set(o.map((l) => l.trim()));
  const bySkeleton = new Map<string, string[]>();
  for (const s of inserted.keys()) { const k = skeleton(s); bySkeleton.set(k, [...(bySkeleton.get(k) ?? []), s]); }
  const renamed = (s: string): boolean => {
    const w = words(s);
    return (bySkeleton.get(skeleton(s)) ?? []).some((c) => {
      const cw = words(c);
      const common = [...w].filter((x) => cw.has(x)).length;
      return c !== s && common / Math.max(1, new Set([...w, ...cw]).size) >= 0.3;
    });
  };
  const rank = (e: Event): number => EVENTS.indexOf(e);
  let worst: Event = 'untouched';
  for (const g of groupsOf(oldPatch)) {
    const ev = ((): Event => {
      const plus = g.plus.filter(meaningful);
      if (plus.length > 0 && plus.every((s) => (inB.get(s) ?? 0) > 0) && plus.some((s) => !inO.has(s))) return 'already';
      const region = [...g.minus, ...g.ctx].filter((i) => o[i] !== undefined && meaningful(o[i]!.trim()));
      if (region.length > 0 && region.filter((i) => (inB.get(o[i]!.trim()) ?? 0) > 0).length * 2 < region.length) return 'gone';
      const touched = region.filter((i) => deleted.has(i));
      if (touched.length > 0 && touched.every((i) => inserted.has(o[i]!.trim()))) return 'moved';
      if (g.minus.some((i) => deleted.has(i))) return 'replaced';
      const regionStart = Math.min(g.at, ...g.minus, ...g.ctx);
      for (const p of parentsOf(o, g)) {
        // the header of a parent runs from its first line to the line that opens it
        let q = p;
        while (q < regionStart - 1 && q - p < 15 && !/[{:>]\s*(\/\/.*)?$/.test(o[q]!.trim())) q++;
        const span = Array.from({ length: q - p + 1 }, (_, k) => p + k);
        const hit = span.filter((i) => deleted.has(i));
        const gap = span.some((i) => i > p && gaps.has(i));
        if (hit.length === 0 && !gap) continue;
        if (hit.length > 0 && hit.every((i) => inserted.has(o[i]!.trim())) && !gap) return 'moved';
        if (!deleted.has(p)) return 'parent-changed';
        return renamed(o[p]!.trim()) ? 'parent-renamed' : 'parent-gone';
      }
      const ctxTouched = g.ctx.filter((i) => deleted.has(i));
      if (ctxTouched.length > 0) return ctxTouched.every((i) => renamed(o[i]!.trim())) ? 'neighbor-renamed' : 'neighbor-changed';
      const lo = Math.min(g.at, ...g.ctx);
      const hi = Math.max(g.at + g.minus.length, ...g.ctx.map((i) => i + 1));
      for (let gap = lo + 1; gap < hi; gap++) if (gaps.has(gap)) return 'neighbor-changed';
      return 'untouched';
    })();
    if (rank(ev) < rank(worst)) worst = ev;
  }
  return worst;
}

// ── the case ──

interface Labeled extends Manifest { edit: EditKind; event: Event; listed: boolean; lang: string }

function label(work: string, set: (typeof SETS)[number]): Labeled[] {
  const brave = join(work, 'brave');
  const man = JSON.parse(readFileSync(join(brave, set.set, 'manifest.json'), 'utf8')) as Manifest[];
  const listed = GIT_RIGHT_SIR_REFUSED[set.set]!;
  const out: Labeled[] = [];
  for (const c of man) {
    if (c.oldEqNew) continue;
    let lang: string;
    try { lang = adapterForFile(c.path).name; } catch { continue; }
    const d = join(brave, set.set, String(c.id));
    const oldPatch = readFileSync(join(brave, set.old, c.name), 'utf8');
    out.push({
      ...c,
      edit: editKind(oldPatch, read(join(brave, 'bc/patches', c.name))),
      event: upstreamEvent(read(join(d, 'o'))!, read(join(d, 'b'))!, oldPatch),
      listed: listed.some((p) => c.path.endsWith(p)),
      lang,
    });
  }
  return out;
}

const pad = (s: string | number, n: number): string => String(s).padStart(n);

export async function caseRebaseTuning(argv: readonly string[]): Promise<void> {
  const at = argv.indexOf('--work');
  const work = at === -1 ? (process.env['SIR_REBASE_WORK'] ?? STAND) : argv[at + 1];
  if (work === undefined || !existsSync(join(work, 'brave'))) {
    console.log('  skipped: no stand: test/upstream/stand/brave is missing — see test/upstream/stand/README.md');
    return;
  }
  const jobsAt = argv.indexOf('--jobs');
  const jobs = jobsAt === -1 ? 6 : Number(argv[jobsAt + 1]);
  const fresh = argv.includes('--fresh');
  const limitAt = argv.indexOf('--limit');
  const limit = limitAt === -1 ? Infinity : Number(argv[limitAt + 1]);
  const onlyAt = argv.indexOf('--profiles');
  const only = onlyAt === -1 ? null : argv[onlyAt + 1]!.split(',');
  const profiles = REBASE_PROFILES.filter((p) => only === null || only.includes(p.label));
  const budgetMs = 30_000;
  for (const set of SETS) {
    const cases = label(work, set).slice(0, limit);
    const dir = join(work, 'tuning', set.set);
    mkdirSync(dir, { recursive: true });
    const file = (p: RebaseProfile): string => join(dir, `${p.label.replace(/[^A-Za-z0-9.]+/g, '_')}.jsonl`);
    if (fresh) for (const p of profiles) writeFileSync(file(p), '');
    const t0 = Date.now();
    await pool(profiles, jobs, (p) => runProfile(join(work, 'brave', set.set), cases.map((c) => c.id), p, file(p), budgetMs, 2 * budgetMs + 30_000));
    const results = new Map<string, Map<number, CaseResult>>();
    for (const p of profiles) {
      const m = new Map<number, CaseResult>();
      for (const l of readFileSync(file(p), 'utf8').split('\n')) if (l.startsWith('{')) { const r = JSON.parse(l) as CaseResult; m.set(r.id, r); }
      results.set(p.label, m);
    }
    report(set.title, cases, results, Math.round((Date.now() - t0) / 1000));
  }
}

function report(title: string, cases: readonly Labeled[], results: Map<string, Map<number, CaseResult>>, seconds: number): void {
  const def = results.get('default') ?? new Map<number, CaseResult>();
  const of = (p: string, id: number): Outcome => results.get(p)!.get(id)?.outcome ?? 'timeout';
  const cell = (p: string, cs: readonly Labeled[]): string => {
    if (cs.length === 0) return '—';
    const n = (o: Outcome): number => cs.filter((c) => of(p, c.id) === o).length;
    const ref = n('refused') + n('no-patch') + n('timeout');
    return `${n('right')}/${ref}/${n('wrong')}`;
  };
  const same = cases.filter((c) => c.edit === 'same');
  const events = EVENTS.filter((e) => same.some((c) => c.event === e));
  console.log(`\n  ${title}: ${cases.length} cases with a language and a changed upstream file, ${same.length} with Brave's edit the same; ${seconds} s`);
  console.log('  edit the same, by what upstream did around it — right / refused (incl. no patch, timeout) / wrong:');
  console.log(`  ${'profile'.padEnd(24)}${events.map((e) => pad(`${e} (${same.filter((c) => c.event === e).length})`, 22)).join('')}${pad('all', 14)}`);
  for (const p of results.keys()) {
    console.log(`  ${p.padEnd(24)}${events.map((e) => pad(cell(p, same.filter((c) => c.event === e)), 22)).join('')}${pad(cell(p, same), 14)}`);
  }
  const kinds: EditKind[] = ['same', 'plus-same', 'tweaked', 'rewritten', 'dropped'];
  console.log('\n  all cases by what Brave did with its edit — right / refused / landed otherwise:');
  console.log(`  ${'profile'.padEnd(24)}${kinds.map((k) => pad(`${k} (${cases.filter((c) => c.edit === k).length})`, 18)).join('')}`);
  for (const p of results.keys()) console.log(`  ${p.padEnd(24)}${kinds.map((k) => pad(cell(p, cases.filter((c) => c.edit === k)), 18)).join('')}`);
  console.log('\n  price against default, edit the same: right→refused, right→wrong | refused→right, wrong→right, refused→wrong');
  for (const p of results.keys()) {
    if (p === 'default') continue;
    const moves = (a: (o: Outcome) => boolean, b: (o: Outcome) => boolean): number =>
      same.filter((c) => a(def.get(c.id)?.outcome ?? 'timeout') && b(of(p, c.id))).length;
    const refused = (o: Outcome): boolean => o === 'refused' || o === 'no-patch' || o === 'timeout';
    const right = (o: Outcome): boolean => o === 'right';
    const wrong = (o: Outcome): boolean => o === 'wrong';
    console.log(`  ${p.padEnd(24)}${pad(moves(right, refused), 5)}${pad(moves(right, wrong), 5)}  |${pad(moves(refused, right), 5)}${pad(moves(wrong, right), 5)}${pad(moves(refused, wrong), 5)}`);
  }
  const listed = cases.filter((c) => c.listed);
  console.log(`\n  the files of handoff §2.3 (${listed.length}): event, then the outcome per profile (r right, · refused, - no patch, ✗ wrong, t timeout)`);
  const mark: Record<Outcome, string> = { right: 'r', refused: '·', 'no-patch': '-', wrong: '✗', timeout: 't' };
  console.log(`  ${''.padEnd(62)}${[...results.keys()].map((_, i) => String(i % 10)).join('')}`);
  for (const c of listed) console.log(`  ${c.path.slice(-44).padEnd(45)}${c.event.padEnd(17)}${[...results.keys()].map((p) => mark[of(p, c.id)]).join('')}  ${c.edit}`);
  console.log(`  profiles: ${[...results.keys()].map((p, i) => `${i % 10} ${p}`).join(', ')}`);
  if (results.has('default')) patternSizes(same, results.get('default')!);
}

// How much the default pattern holds, by language, and what of it upstream changed.
function patternSizes(same: readonly Labeled[], def: Map<number, CaseResult>): void {
  const q = (xs: number[], f: number): number => (xs.length === 0 ? 0 : [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(f * xs.length))]!);
  const langs = [...new Set(same.map((c) => c.lang))].sort();
  console.log('\n  default pattern by language, edit the same: lines of # match (median / p90 / max), lines with no `...` and 40+ chars per pattern,');
  console.log('  refused, refused with a vanished line that has no `...` (20+ chars) — the context written out in full, one such line');
  for (const lang of langs) {
    const cs = same.filter((c) => c.lang === lang).map((c) => def.get(c.id)).filter((r): r is CaseResult => r !== undefined);
    const made = cs.filter((r) => r.matchLines !== undefined);
    const lines = made.map((r) => r.matchLines!);
    const lit = made.reduce((a, r) => a + r.literal40!, 0) / Math.max(1, made.length);
    const refused = cs.filter((r) => r.outcome !== 'right' && r.outcome !== 'wrong');
    const literalGone = refused.filter((r) => (r.gone ?? []).some((l) => !l.includes('...') && l.length >= 20));
    const example = literalGone.flatMap((r) => r.gone ?? []).find((l) => !l.includes('...') && l.length >= 20) ?? '';
    console.log(`  ${lang.padEnd(11)}${pad(cs.length, 5)}${pad(`${q(lines, 0.5)} / ${q(lines, 0.9)} / ${q(lines, 1)}`, 18)}${pad(lit.toFixed(1), 6)}${pad(refused.length, 5)}${pad(literalGone.length, 4)}  ${example.slice(0, 70)}`);
  }
}

// ── `upstream-changed`: the warning «upstream changed», counted on the same cases ──

export async function caseUpstreamChanged(argv: readonly string[]): Promise<void> {
  const at = argv.indexOf('--work');
  const work = at === -1 ? (process.env['SIR_REBASE_WORK'] ?? STAND) : argv[at + 1];
  if (work === undefined || !existsSync(join(work, 'brave'))) {
    console.log('  skipped: no stand: test/upstream/stand/brave is missing — see test/upstream/stand/README.md');
    return;
  }
  const jobsAt = argv.indexOf('--jobs');
  const jobs = jobsAt === -1 ? 6 : Number(argv[jobsAt + 1]);
  const fresh = argv.includes('--fresh');
  const profile = REBASE_PROFILES[0]!;
  const budgetMs = 30_000;
  for (const set of SETS) {
    const cases = label(work, set);
    const dir = join(work, 'tuning', set.set);
    mkdirSync(dir, { recursive: true });
    const parts = Array.from({ length: jobs }, (_, k) => ({ out: join(dir, `upstream-changed.${k}.jsonl`), ids: cases.filter((_c, i) => i % jobs === k).map((c) => c.id) }));
    if (fresh) for (const p of parts) writeFileSync(p.out, '');
    const t0 = Date.now();
    await pool(parts, jobs, (p) => runProfile(join(work, 'brave', set.set), p.ids, profile, p.out, budgetMs, 2 * budgetMs + 30_000, true));
    const got = new Map<number, CaseResult>();
    for (const p of parts) for (const l of readFileSync(p.out, 'utf8').split('\n')) if (l.startsWith('{')) { const r = JSON.parse(l) as CaseResult; got.set(r.id, r); }
    reportChanged(set.title, cases, got, Math.round((Date.now() - t0) / 1000));
  }
}

function reportChanged(title: string, cases: readonly Labeled[], got: Map<number, CaseResult>, seconds: number): void {
  const rows = cases.map((c) => ({ c, ch: got.get(c.id)?.changed })).filter((r): r is { c: Labeled; ch: Changed } => r.ch !== undefined);
  console.log(`\n── ${title}: ${cases.length} cases, ${rows.length} with a patch, ${rows.filter((r) => !r.ch.stripped).length} of them with comments not blanked, ${seconds}s ──\n`);
  const says = (ch: Changed, which: readonly Reason[]): boolean => which.some((r) => ch.reasons.includes(r));
  const line = (name: string, rs: readonly { c: Labeled; ch: Changed }[]): void => {
    const cell = (which: readonly Reason[]): string => pad(rs.filter((r) => says(r.ch, which)).length, 8);
    console.log(`  ${name.padEnd(34)}${pad(rs.length, 6)}${cell(['range', 'depth', 'tail'])}${REASONS.map((r) => cell([r])).join('')}`);
  };
  console.log(`  ${''.padEnd(34)}${pad('cases', 6)}${pad('any', 8)}${REASONS.map((r) => pad(r, 8)).join('')}   (any = range, depth or tail)`);
  for (const [name, keep] of [['every edit of Brave', () => true], ['the edit of Brave is the same', (c: Labeled) => c.edit === 'same']] as const) {
    console.log(`  ${name}`);
    for (const outcome of ['right', 'wrong'] as const) line(`    ${outcome}`, rows.filter((r) => r.ch.outcome === outcome && keep(r.c)));
  }
  const hunks = rows.filter((r) => r.ch.outcome !== 'refused');
  console.log(`\n  hunks laid: ${hunks.reduce((n, r) => n + r.ch.hunks, 0)}, warned (range, depth or tail): ${hunks.reduce((n, r) => n + r.ch.warned, 0)}`);
  // what the warning costs: the time of laying the patch, and what the check adds to it
  const sum = (f: (ch: Changed) => number): number => hunks.reduce((n, r) => n + f(r.ch), 0);
  const ratios = hunks.map((r) => r.ch.extraMs / Math.max(r.ch.applyMs, 0.001)).sort((a, b) => a - b);
  const q = (p: number): string => (ratios[Math.min(ratios.length - 1, Math.floor(p * ratios.length))] ?? 0).toFixed(2);
  console.log(`  time over ${hunks.length} files laid: apply ${sum((ch) => ch.applyMs).toFixed(0)} ms, the check adds ${sum((ch) => ch.extraMs).toFixed(0)} ms; added / apply per file: median ${q(0.5)}, p90 ${q(0.9)}, max ${q(1)}`);
  // the steps that come before the hunks, and a cache keyed by the upstream file
  const alike = hunks.filter((r) => r.ch.canonSame);
  console.log(`  alike in canon, comments aside: ${alike.length} of ${hunks.length} files (warned among them: ${alike.filter((r) => r.ch.warned > 0).length}); that comparison ${sum((ch) => ch.gateMs).toFixed(0)} ms of the added time; with it the check adds ${sum((ch) => (ch.canonSame ? ch.gateMs : ch.extraMs)).toFixed(0)} ms`);
  console.log(`  a cache keyed by the upstream file: sha1 of every file ${sum((ch) => ch.keyMs).toFixed(1)} ms — a second run adds that instead of ${sum((ch) => ch.extraMs).toFixed(0)} ms`);
  // against what upstream did around the edit (`upstreamEvent`), outcome aside
  console.log(`\n  ${'upstream around the edit'.padEnd(26)}${pad('files', 6)}${pad('warned', 8)}`);
  for (const ev of EVENTS) {
    const rs = hunks.filter((r) => r.c.event === ev);
    if (rs.length > 0) console.log(`  ${ev.padEnd(26)}${pad(rs.length, 6)}${pad(rs.filter((r) => says(r.ch, ['range', 'depth', 'tail'])).length, 8)}`);
  }
  const wrongSame = rows.filter((r) => r.ch.outcome === 'wrong' && r.c.edit === 'same');
  console.log('\n  wrong, the edit of Brave the same:');
  for (const r of wrongSame) console.log(`    ${String(r.c.id).padStart(5)}  ${(r.ch.reasons.join(',') || '—').padEnd(24)} ${r.c.path}`);
}

if (process.argv[2] === '--worker') await worker(process.argv[3]!);
