import { simpleGit } from 'simple-git';

import { alreadyThere, applyAll } from '../src/core/apply.ts';
import { MatchError } from '../src/core/errors.ts';
import { parseSirFile } from '../src/core/sir-parser.ts';
import { printPattern } from '../src/core/sir-printer.ts';
import { resolveHunks } from '../src/core/resolve.ts';
import { generatePatch } from '../src/generate/pipeline.ts';
import type { SynthEvent } from '../src/generate/synth.ts';
import { cppAdapter } from '../src/lang/cpp/index.ts';
import { pythonAdapter } from '../src/lang/python/index.ts';
import { htmlAdapter } from '../src/lang/html/index.ts';
import { xmlAdapter } from '../src/lang/xml/index.ts';
import { cssAdapter } from '../src/lang/css/index.ts';
import { jsonAdapter } from '../src/lang/json/index.ts';
import { json5Adapter } from '../src/lang/json5/index.ts';
import { idlAdapter } from '../src/lang/idl/index.ts';
import type { LanguageAdapter } from '../src/lang/source-map.ts';
import { adapterForLanguage } from '../src/lang/adapter.ts';
import type { PartialLimits } from '../src/generate/limits.ts';
import {
  cppFile, cssEdit, cssFile, editFirstCall, flatCallsFile, flatCallsPatch, htmlEdit, htmlFile, nested, overloadEdit, patchFor, pyEditCheck, pyEditInit, pyFile, pyNested,
  pyNestedEdit, pyPatchFor, pyPatchParentless,
  TUNE_DRIFTS, TUNE_FLAT, TUNE_SYNTAX, tuneModel, tuneRender,
  idlEdit, idlFile, json5Edit, json5File, jsonEdit, jsonFile, siblingsEdit, siblingsFile, withEdits, xmlEdit, xmlFile,
} from './corpus.ts';
import type { TuneSyntax } from './corpus.ts';
import { caseRebaseTuning, caseUpstreamChanged } from './rebase.ts';
import { caseRebaseErrors, caseRebaseOwn, caseRebaseRv } from './rebase-rv.ts';
import { caseGoldenChecks } from './golden-checks.ts';
import { caseUnits } from './units.ts';
import { caseOldPatches } from './old-patches.ts';
import { caseLineEdges } from './line-edges.ts';
import { caseNewByOld } from './new-by-old.ts';
import { caseWalkCount } from './walk-count.ts';

interface Options {
  readonly case: string | undefined;
  readonly reps: number;
  readonly budgetMs: number;
  readonly big: boolean;
  readonly lang: string | undefined;
  readonly detail: boolean;
}

function parseOptions(argv: readonly string[]): Options {
  const value = (name: string): string | undefined => {
    const at = argv.indexOf(name);
    return at === -1 ? undefined : argv[at + 1];
  };
  const number = (name: string, fallback: number): number => {
    const raw = value(name);
    if (raw === undefined) return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} takes a positive number, not '${raw}'`);
    return n;
  };
  return {
    case: value('--case'),
    reps: number('--reps', 5),
    budgetMs: number('--budget', 20_000),
    big: argv.includes('--big'),
    lang: value('--lang'),
    detail: argv.includes('--detail'),
  };
}

const ms = (x: number): string => (x >= 1000 ? `${(x / 1000).toFixed(1)} s` : `${x.toFixed(1)}`);

async function measure(opts: Options, body: () => Promise<void> | void): Promise<{ median: number; capped: boolean }> {
  const started = performance.now();
  await body();
  const warm = performance.now() - started;
  if (warm > opts.budgetMs) return { median: warm, capped: true };
  const xs: number[] = [];
  for (let i = 0; i < opts.reps; i++) {
    const t = performance.now();
    await body();
    xs.push(performance.now() - t);
  }
  xs.sort((a, b) => a - b);
  return { median: xs[Math.floor(xs.length / 2)]!, capped: false };
}

function row(cells: readonly string[], widths: readonly number[]): string {
  return cells.map((c, i) => (i === 0 ? c.padEnd(widths[i]!) : c.padStart(widths[i]!))).join('  ');
}

async function cell(opts: Options, body: () => Promise<void> | void): Promise<string> {
  const { median, capped } = await measure(opts, body);
  return capped ? `${ms(median)}*` : ms(median);
}

async function caseParse(opts: Options): Promise<void> {
  const W = [16, 9, 11] as const;
  console.log(row(['lines', 'KB', 'buildMap'], W));
  for (const funcs of sizes(opts)) {
    const source = cppFile(funcs);
    console.log(row([
      String(source.split('\n').length),
      (source.length / 1024).toFixed(0),
      await cell(opts, () => { cppAdapter.buildMap(source); }),
    ], W));
  }
}

async function caseApply(opts: Options): Promise<void> {
  const W = [16, 9, 11, 11, 13, 12] as const;
  console.log(row(['lines', 'KB', 'buildMap', 'apply 1', 'resolve 1', 'apply 10'], W));
  for (const funcs of sizes(opts)) {
    const source = cppFile(funcs);
    const one = parseSirFile(patchFor(0));
    const stride = Math.max(1, Math.floor(funcs / 10));
    const ten = parseSirFile(
      `Sir: 2\n\n${Array.from({ length: 10 }, (_, i) => patchFor(i * stride).split('\n\n').slice(1).join('\n\n')).join('\n')}`,
    );
    console.log(row([
      String(source.split('\n').length),
      (source.length / 1024).toFixed(0),
      await cell(opts, () => { cppAdapter.buildMap(source); }),
      await cell(opts, () => { applyAll(source, one, cppAdapter); }),
      await cell(opts, () => { resolveHunks(source, one, cppAdapter); }),
      await cell(opts, () => { applyAll(source, ten, cppAdapter); }),
    ], W));
  }
}

async function caseAlready(opts: Options): Promise<void> {
  const W = [16, 9, 11, 11, 10] as const;
  console.log(row(['lines', 'KB', 'apply 10', 'taken 10', 'git blob'], W));
  const git = simpleGit(process.cwd());
  const blob = (await git.revparse(['HEAD:package.json']).catch(() => '')).trim();
  for (const funcs of sizes(opts)) {
    const source = cppFile(funcs);
    const stride = Math.max(1, Math.floor(funcs / 10));
    const ten = parseSirFile(
      `Sir: 2\n\n${Array.from({ length: 10 }, (_, i) => patchFor(i * stride).split('\n\n').slice(1).join('\n\n')).join('\n')}`,
    );
    const taken = applyAll(source, ten, cppAdapter).source;
    console.log(row([
      String(source.split('\n').length),
      (source.length / 1024).toFixed(0),
      await cell(opts, () => { alreadyThere(applyAll(source, ten, cppAdapter).copies, ten, cppAdapter, source); }),
      await cell(opts, () => { alreadyThere(applyAll(taken, ten, cppAdapter).copies, ten, cppAdapter, source); }),
      blob === '' ? '—' : await cell(opts, async () => { await git.catFile(['blob', blob]); }),
    ], W));
  }
}

const DAMAGED = 'void damaged(int x) {\n#if A\n  if (y) {\n#else\n  if (z) {\n#endif\n    a(x);\n  }\n}\n\n';

async function casePreproc(opts: Options): Promise<void> {
  const W = [16, 9, 11, 13, 14] as const;
  console.log(row(['lines', 'KB', 'clean', '1 damaged', 'all damaged'], W));
  for (const funcs of sizes(opts)) {
    const clean = cppFile(funcs);
    const one = clean + DAMAGED;
    const all = DAMAGED.repeat(Math.round(clean.split('\n').length / DAMAGED.split('\n').length));
    console.log(row([
      String(clean.split('\n').length),
      (clean.length / 1024).toFixed(0),
      await cell(opts, () => { cppAdapter.buildMap(clean); }),
      await cell(opts, () => { cppAdapter.buildMap(one); }),
      await cell(opts, () => { cppAdapter.buildMap(all); }),
    ], W));
  }
}

async function caseGenerate(opts: Options): Promise<void> {
  const W = [16, 9, 8, 11, 12] as const;
  console.log(row(['lines', 'KB', 'edits', 'generate', 'per edit'], W));
  for (const regime of ['distinct', 'repeat'] as const) {
    console.log(`\n  regime: ${regime}`);
    for (const funcs of sizes(opts)) {
      const oldText = cppFile(funcs, { regime });
      const { text: newText, edits } = withEdits(oldText, 3);
      const { median, capped } = await measure(opts, async () => {
        await generatePatch({ oldText, newText, language: 'cpp' });
      });
      console.log(row([
        String(oldText.split('\n').length),
        (oldText.length / 1024).toFixed(0),
        String(edits),
        capped ? `${ms(median)}*` : ms(median),
        ms(median / edits),
      ], W));
      if (median > opts.budgetMs * 2) { console.log('  (stopping this regime: past twice the budget)'); break; }
    }
  }
}

async function caseCancelMatch(opts: Options): Promise<void> {
  const W = [28, 12, 18] as const;
  const oldText = cppFile(100);
  const { text: newText } = withEdits(oldText, 3);
  const request = { oldText, newText, language: 'cpp', provenance: true } as const;
  const repeated = flatCallsFile(200);
  const patch = parseSirFile(flatCallsPatch(4));
  console.log(row(['case', 'time', 'outcome'], W));
  console.log(row(['apply, rejected pattern', await cell(opts, () => {
    try {
      applyAll(repeated, patch, cppAdapter);
      throw new Error('expected the pattern to fail');
    } catch (e) {
      if (!(e instanceof MatchError)) throw e;
    }
  }), 'MatchError'], W));
  console.log(row(['generate, no signal', await cell(opts, async () => {
    await generatePatch(request);
  }), 'ok'], W));
  console.log(row(['generate, with signal', await cell(opts, async () => {
    await generatePatch({ ...request, signal: new AbortController().signal });
  }), 'ok'], W));
  const one = overloadEdit(2500);
  let outcome = '';
  console.log(row(['cancel a single change', await cell(opts, async () => {
    const control = new AbortController();
    const reason = new Error('cancelled');
    let timer: ReturnType<typeof setImmediate> | undefined;
    let matched = false;
    try {
      await generatePatch({
        ...request,
        ...one,
        signal: control.signal,
        onProgress: () => { timer = setImmediate(() => control.abort(reason)); },
        trace: (event) => { if (event.kind === 'hunk') matched = true; },
      });
      throw new Error('expected cancellation');
    } catch (e) {
      if (e !== reason) throw e;
      outcome = matched ? 'after the match' : 'inside the match';
    } finally {
      if (timer !== undefined) clearImmediate(timer);
    }
  }), outcome], W));
}

async function caseProbes(opts: Options): Promise<void> {
  const W = [16, 8, 11, 13, 11] as const;
  console.log(row(['lines', 'probes', 'total', 'worst probe', 'its result'], W));
  let worstPattern = '';
  for (const funcs of sizes(opts)) {
    const oldText = cppFile(funcs);
    const { text: newText } = withEdits(oldText, 3);
    let probes = 0;
    let worst = 0;
    let worstResult = '';
    let last = performance.now();
    const trace = (event: SynthEvent): void => {
      const now = performance.now();
      if (event.kind === 'attempt') {
        probes++;
        if (now - last > worst) {
          worst = now - last;
          worstResult = `${event.result}/${event.matches}`;
          worstPattern = printPattern(event.pattern).split('\n').join(' / ');
        }
      }
      last = now;
    };
    const started = performance.now();
    await generatePatch({ oldText, newText, language: 'cpp', trace });
    const total = performance.now() - started;
    console.log(row([String(oldText.split('\n').length), String(probes), ms(total), ms(worst), worstResult], W));
    if (total > opts.budgetMs * 2) break;
  }
  if (worstPattern !== '') console.log(`\n  worst pattern: ${worstPattern.slice(0, 200)}`);
}

async function caseDepth(opts: Options): Promise<void> {
  const counts = opts.big ? [25, 50, 100, 200, 400] : [25, 50, 100, 200];
  const W = [16, ...counts.map(() => 9)] as const;
  console.log(row(['depth \\ classes', ...counts.map(String)], W));
  for (const depth of [1, 2, 3, 4]) {
    const cells: string[] = [];
    for (const funcs of counts) {
      const oldText = nested(funcs, depth);
      const newText = editFirstCall(oldText);
      cells.push(await cell(opts, async () => { await generatePatch({ oldText, newText, language: 'cpp' }); }));
    }
    console.log(row([String(depth), ...cells], W));
  }
  console.log(`\n  (lines at the widest: ${nested(counts[counts.length - 1]!, 4).split('\n').length})`);
}

async function outcome(body: () => Promise<unknown>): Promise<string> {
  try {
    await body();
    return 'ok';
  } catch (e) {
    const reason = (e as { reason?: unknown }).reason;
    return typeof reason === 'string' ? reason : (e as Error).name;
  }
}

async function casePython(opts: Options): Promise<void> {
  const W = [16, 9, 13, 13, 13, 13] as const;
  console.log(row(['lines', 'KB', 'gen init', '→', 'gen check', '→'], W));
  for (const classes of sizes(opts)) {
    const oldText = pyFile(classes);
    const cells: string[] = [];
    for (const edit of [pyEditInit, pyEditCheck]) {
      const newText = edit(oldText, classes);
      const run = () => generatePatch({ oldText, newText, language: 'python' });
      const result = await outcome(run);
      cells.push(await cell(opts, async () => { await run().catch(() => undefined); }), result);
    }
    console.log(row([String(oldText.split('\n').length), (oldText.length / 1024).toFixed(0), ...cells], W));
  }
  console.log('');
  const A = [16, 11, 13, 13, 13, 13] as const;
  console.log(row(['lines', 'buildMap', 'parent+closer', '→', 'parentless', '→'], A));
  for (const classes of sizes(opts)) {
    const source = pyFile(classes);
    const mid = Math.floor(classes / 2);
    const cells: string[] = [];
    for (const text of [pyPatchFor(mid), pyPatchParentless(mid)]) {
      const file = parseSirFile(text);
      const status = resolveHunks(source, file, pythonAdapter).links[0]?.status ?? '?';
      cells.push(await cell(opts, () => { resolveHunks(source, file, pythonAdapter); }), status);
    }
    console.log(row([
      String(source.split('\n').length),
      await cell(opts, () => { pythonAdapter.buildMap(source); }),
      ...cells,
    ], A));
  }
}

async function casePythonDepth(opts: Options): Promise<void> {
  const counts = opts.big ? [25, 50, 100, 200, 400] : [25, 50, 100, 200];
  const W = [16, ...counts.map(() => 16)] as const;
  console.log(row(['depth \\ classes', ...counts.map(String)], W));
  for (const depth of [1, 2, 3, 4, 5, 6]) {
    const cells: string[] = [];
    let past = false;
    for (const classes of counts) {
      if (past) { cells.push('—'); continue; }
      const oldText = pyNested(classes, depth);
      const newText = pyNestedEdit(oldText, classes, depth);
      const run = () => generatePatch({ oldText, newText, language: 'python' });
      const started = performance.now();
      const result = await outcome(run);
      if (performance.now() - started > opts.budgetMs) {
        past = true;
        cells.push(`${ms(performance.now() - started)}* ${result === 'ok' ? 'ok' : result.slice(0, 5)}`);
        continue;
      }
      const time = await cell(opts, async () => { await run().catch(() => undefined); });
      cells.push(`${time} ${result === 'ok' ? 'ok' : result.slice(0, 5)}`);
      if (time.endsWith('*')) past = true;
    }
    console.log(row([String(depth), ...cells], W));
  }
  console.log(`\n  (lines at the widest: ${pyNested(counts[counts.length - 1]!, 6).split('\n').length}; — = skipped, the row went past the budget)`);
}

async function caseSiblings(opts: Options): Promise<void> {
  const W = [16, 22, 13, 13] as const;
  console.log(row(['lines', 'limits', 'generate', '→'], W));
  for (const funcs of sizes(opts)) {
    const oldText = siblingsFile(funcs);
    const newText = siblingsEdit(oldText);
    for (const [label, limits] of [['maxSiblings 1', { maxSiblings: 1 }], ['default', undefined]] as const) {
      const run = () => generatePatch({ oldText, newText, language: 'cpp', limits });
      const result = await outcome(run);
      console.log(row([
        String(oldText.split('\n').length),
        label,
        await cell(opts, async () => { await run().catch(() => undefined); }),
        result,
      ], W));
    }
  }
}

async function caseMarkup(opts: Options): Promise<void> {
  const W = [16, 9, 11, 11, 11, 11] as const;
  const kinds: [string, LanguageAdapter, (n: number) => string, (t: string, n: number) => string][] = [
    ['html', htmlAdapter, htmlFile, htmlEdit],
    ['xml', xmlAdapter, xmlFile, xmlEdit],
    ['css', cssAdapter, cssFile, cssEdit],
    ['json', jsonAdapter, jsonFile, jsonEdit],
    ['json5', json5Adapter, json5File, json5Edit],
    ['idl', idlAdapter, idlFile, idlEdit],
  ];
  for (const [language, adapter, make, edit] of kinds) {
    console.log(`\n  ${language}`);
    console.log(row(['lines', 'KB', 'buildMap', 'generate', 'apply 1', 'hunks'], W));
    for (const n of sizes(opts).map((k) => k * 10)) {
      const oldText = make(n);
      const newText = edit(oldText, n);
      const { md, hunkCount } = await generatePatch({ oldText, newText, language });
      const patch = parseSirFile(md);
      console.log(row([
        String(oldText.split('\n').length),
        (oldText.length / 1024).toFixed(0),
        await cell(opts, () => { adapter.buildMap(oldText); }),
        await cell(opts, async () => { await generatePatch({ oldText, newText, language }); }),
        await cell(opts, () => { applyAll(oldText, patch, adapter); }),
        String(hunkCount),
      ], W));
    }
  }
}

export const PROFILES: readonly (readonly [string, PartialLimits & { exact?: boolean }])[] = [
  ['default', {}],
  ['parents 1', { maxParents: 1 }],
  ['parents 2', { maxParents: 2 }],
  ['min-parents 0', { minParents: 0 }],
  ['min-parents 9', { minParents: 9 }],
  ['siblings 0', { maxSiblings: 0 }],
  ['siblings 2', { maxSiblings: 2 }],
  ['min-siblings 2', { minSiblings: 2 }],
  ['parent-detail 1', { parentDetailBase: 1 }],
  ['parent-detail 9', { parentDetailBase: 9 }],
  ['sibling-detail 1', { siblingDetailBase: 1 }],
  ['structural', { minParents: 9, maxSiblings: 0, parentsRequired: true }],
  ['exact', { exact: true }],
];

const TUNE_LANGS = ['cpp', 'java', 'javascript', 'typescript', 'go', 'rust', 'kotlin', 'python', 'html', 'xml', 'json', 'css', 'idl', 'json5', 'proto', 'mojom', 'shell', 'yaml'];

const flat = (text: string): string => text.split('\n').map((l) => l.trim()).filter((l) => l !== '').join('\n');

function matchLines(md: string): number {
  let inside = false;
  let n = 0;
  for (const line of md.split('\n')) {
    if (/^# match\b/.test(line)) inside = true;
    else if (/^# end\b/.test(line)) inside = false;
    else if (inside) n++;
  }
  return n;
}

export interface TuneCell { gen: string; lines: number; ms: number; drifts: Map<string, 'ok' | 'refused' | 'WRONG' | null> }

export async function tuneOne(
  language: string, shape: Parameters<typeof tuneModel>[0], settings: PartialLimits & { exact?: boolean }, budgetMs: number,
): Promise<TuneCell> {
  const syntax = TUNE_SYNTAX[language] ?? TUNE_FLAT[language]!;
  const adapter = adapterForLanguage(syntax.language);
  const model = tuneModel(shape);
  const oldText = tuneRender(syntax, model, false);
  const newText = tuneRender(syntax, model, true);
  const { exact, ...limits } = settings;
  const started = performance.now();
  let md: string;
  try {
    ({ md } = await generatePatch({ oldText, newText, language: syntax.language, limits, exact, signal: AbortSignal.timeout(budgetMs) }));
  } catch (e) {
    const reason = (e as { reason?: unknown }).reason;
    return { gen: typeof reason === 'string' ? reason : (e as Error).name, lines: 0, ms: performance.now() - started, drifts: new Map() };
  }
  const ms = performance.now() - started;
  const patch = parseSirFile(md);
  const drifts = new Map<string, 'ok' | 'refused' | 'WRONG' | null>();
  for (const [name, drift] of Object.entries(TUNE_DRIFTS)) {
    const moved = drift(model, syntax);
    if (moved === null) { drifts.set(name, null); continue; }
    const base = tuneRender(syntax, moved, false);
    const want = tuneRender(syntax, moved, true);
    try {
      const got = applyAll(base, patch, adapter).source;
      drifts.set(name, flat(got) === flat(want) ? 'ok' : 'WRONG');
    } catch {
      drifts.set(name, 'refused');
    }
  }
  return { gen: 'ok', lines: matchLines(md), ms, drifts };
}

async function caseTuning(opts: Options): Promise<void> {
  await tuneGrid(opts, TUNE_SYNTAX, TUNE_LANGS);
}

// One form of `tuning` / `tuning-flat` summed: depth 1–2, every regime,
// the edit in the middle and at the end, the default profile; ok / refused / WRONG over the drifts.
// `--lang html-script[,…]` — the forms (default: html-script).
async function caseTuneSum(opts: Options): Promise<void> {
  for (const form of (opts.lang ?? 'html-script').split(',')) {
    const syntax = TUNE_SYNTAX[form] ?? TUNE_FLAT[form];
    if (syntax === undefined) throw new Error(`tune-sum: no form ${form}`);
    await adapterForLanguage(syntax.language).init();
    const total = new Map<string, number>();
    const wrongBy = new Map<string, number>();
    let gens = 0;
    let failed = 0;
    let lines = 0;
    for (const depth of [1, 2]) for (const regime of ['distinct', 'repeat', 'clone'] as const) for (const at of ['middle', 'end'] as const) {
      const c = await tuneOne(form, { units: 8, depth, regime, at }, {}, opts.budgetMs);
      if (c.gen !== 'ok') { failed++; continue; }
      gens++;
      lines += c.lines;
      for (const [d, v] of c.drifts) {
        if (v === null) continue;
        total.set(v, (total.get(v) ?? 0) + 1);
        if (v === 'WRONG') wrongBy.set(d, (wrongBy.get(d) ?? 0) + 1);
      }
    }
    console.log(`  ${form}: generated ${gens}, synthesis refused ${failed}, # match lines ${(lines / Math.max(gens, 1)).toFixed(1)}`);
    console.log(`    ok ${total.get('ok') ?? 0}, refused ${total.get('refused') ?? 0}, WRONG ${total.get('WRONG') ?? 0}${wrongBy.size > 0 ? ` (${[...wrongBy].map(([d, n]) => `${d} ${n}`).join(', ')})` : ''}`);
  }
}

async function caseTuningFlat(opts: Options): Promise<void> {
  await tuneGrid(opts, TUNE_FLAT, Object.keys(TUNE_FLAT));
}

async function tuneGrid(opts: Options, syntaxes: Readonly<Record<string, TuneSyntax>>, all: readonly string[]): Promise<void> {
  const langs = opts.lang === undefined ? all : opts.lang.split(',');
  const depths = opts.big ? [1, 2, 3, 5] : [1, 2, 3];
  const units = opts.big ? 24 : 8;
  const regimes = ['distinct', 'repeat', 'clone'] as const;
  const driftNames = Object.keys(TUNE_DRIFTS);
  const short = (d: string): string => d.slice(0, 6);
  console.log(`  ${units} units; depth ${depths.join(', ')}; regimes ${regimes.join(', ')}; the edit in the middle of a block and at its end`);
  console.log('  each drift column: ok of the shapes it applies to; !N = N landed WRONG');
  console.log('  gen: shapes generated; lines: mean of the # match lines; ms: mean generate\n');
  const W = [17, 6, 6, 7, ...driftNames.map(() => 7), 8] as const;
  for (const language of langs) {
    const syntax = syntaxes[language];
    if (syntax === undefined) throw new Error(`tuning: no syntax for '${language}' — one of ${Object.keys(syntaxes).join(', ')}`);
    await adapterForLanguage(syntax.language).init();
    const shapes = depths.filter((d) => d <= syntax.maxDepth)
      .flatMap((depth) => regimes.flatMap((regime) => (['middle', 'end'] as const).map((at) => ({ units, depth, regime, at }))));
    console.log(`\n  ${language}`);
    console.log(row(['profile', 'gen', 'lines', 'ms', ...driftNames.map(short), 'survive'], W));
    for (const [label, settings] of PROFILES) {
      const cells: TuneCell[] = [];
      for (const shape of shapes) {
        const c = await tuneOne(language, shape, settings, opts.budgetMs);
        cells.push(c);
        if (opts.detail) {
          const marks = driftNames.map((d) => ({ ok: '✓', refused: '·', WRONG: '✗', null: ' ' } as const)[String(c.drifts.get(d) ?? null) as 'ok']).join('');
          console.log(`    ${label.padEnd(17)} d${shape.depth} ${shape.regime.padEnd(8)} ${shape.at.padEnd(6)} ${c.gen.padEnd(10)} ${String(c.lines).padStart(3)} ${marks}`);
        }
      }
      const made = cells.filter((c) => c.gen === 'ok');
      const mean = (xs: number[]): number => (xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length);
      let okAll = 0;
      let all = 0;
      const perDrift = driftNames.map((d) => {
        const outcomes = cells.map((c) => (c.gen === 'ok' ? c.drifts.get(d) : 'refused')).filter((x) => x !== null);
        const ok = outcomes.filter((x) => x === 'ok').length;
        const wrong = outcomes.filter((x) => x === 'WRONG').length;
        if (d !== 'none') { okAll += ok; all += outcomes.length; }
        return outcomes.length === 0 ? '—' : `${ok}/${outcomes.length}${wrong > 0 ? `!${wrong}` : ''}`;
      });
      console.log(row([
        label,
        `${made.length}/${cells.length}`,
        mean(made.map((c) => c.lines)).toFixed(1),
        mean(made.map((c) => c.ms)).toFixed(0),
        ...perDrift,
        `${Math.round((100 * okAll) / Math.max(1, all))}%`,
      ], W));
    }
  }
}

function sizes(opts: Options): number[] {
  return opts.big ? [10, 25, 50, 100, 300, 600] : [10, 25, 50, 100];
}

const CASES = new Map<string, (opts: Options) => Promise<void>>([
  ['parse', caseParse],
  ['apply', caseApply],
  ['already', caseAlready],
  ['preproc', casePreproc],
  ['generate', caseGenerate],
  ['cancel-match', caseCancelMatch],
  ['probes', caseProbes],
  ['depth', caseDepth],
  ['python', casePython],
  ['python-depth', casePythonDepth],
  ['siblings', caseSiblings],
  ['markup', caseMarkup],
  ['tuning', caseTuning],
  ['tuning-flat', caseTuningFlat],
  ['units', (opts) => caseUnits(opts.lang, opts.detail)],
  ['tune-sum', caseTuneSum],
]);

export async function main(argv: readonly string[]): Promise<void> {
  const opts = parseOptions(argv);
  // Needs data outside the repository, so it runs only when asked for by name.
  if (opts.case === 'rebase-tuning') {
    console.log(`\nsir bench — rebase-tuning, Node ${process.versions.node}, ${process.platform}-${process.arch}\n`);
    await caseRebaseTuning(argv);
    return;
  }
  if (opts.case === 'upstream-changed') {
    console.log(`\nsir bench — upstream-changed, Node ${process.versions.node}, ${process.platform}-${process.arch}\n`);
    await caseUpstreamChanged(argv);
    return;
  }
  if (opts.case === 'rebase-rv') {
    console.log(`\nsir bench — rebase-rv, Node ${process.versions.node}, ${process.platform}-${process.arch}\n`);
    await caseRebaseRv(argv);
    return;
  }
  if (opts.case === 'golden-checks') {
    console.log(`\nsir bench — golden-checks, Node ${process.versions.node}, ${process.platform}-${process.arch}\n`);
    await caseGoldenChecks(argv);
    return;
  }
  if (opts.case === 'new-by-old') {
    console.log(`\nsir bench — new-by-old, Node ${process.versions.node}, ${process.platform}-${process.arch}\n`);
    await caseNewByOld(argv);
    return;
  }
  if (opts.case === 'walk-count') {
    console.log(`\nsir bench — walk-count, Node ${process.versions.node}, ${process.platform}-${process.arch}\n`);
    await caseWalkCount(argv);
    return;
  }
  if (opts.case === 'line-edges') {
    console.log(`\nsir bench — line-edges, Node ${process.versions.node}, ${process.platform}-${process.arch}\n`);
    await caseLineEdges(argv);
    return;
  }
  if (opts.case === 'old-patches') {
    console.log(`\nsir bench — old-patches, Node ${process.versions.node}, ${process.platform}-${process.arch}\n`);
    await caseOldPatches(argv);
    return;
  }
  if (opts.case === 'rebase-own') {
    console.log(`\nsir bench — rebase-own, Node ${process.versions.node}, ${process.platform}-${process.arch}\n`);
    await caseRebaseOwn(argv);
    return;
  }
  if (opts.case === 'rebase-errors') {
    console.log(`\nsir bench — rebase-errors, Node ${process.versions.node}, ${process.platform}-${process.arch}\n`);
    await caseRebaseErrors(argv);
    return;
  }
  const chosen = opts.case === undefined ? [...CASES.keys()] : [opts.case];
  for (const name of chosen) {
    if (!CASES.has(name)) throw new Error(`unknown case '${name}' — one of ${[...CASES.keys()].join(', ')}`);
  }
  await cppAdapter.init();
  await pythonAdapter.init();
  await htmlAdapter.init();
  await xmlAdapter.init();
  await cssAdapter.init();
  await jsonAdapter.init();
  await json5Adapter.init();
  console.log(
    `\nsir bench — synthetic C++, Python, HTML, XML, CSS, JSON, JSON5 and IDL, Node ${process.versions.node}, ${process.platform}-${process.arch}\n` +
      `up to ${opts.reps} runs after a warm-up, median; budget ${opts.budgetMs / 1000} s per cell ` +
      `(* = one run, past the budget); times in ms unless marked s\n`,
  );
  for (const name of chosen) {
    console.log(`\n── ${name} ──`);
    await CASES.get(name)!(opts);
  }
  console.log('');
}
