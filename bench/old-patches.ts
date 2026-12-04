// F1 for a change of the map: the patches an earlier sir wrote, laid by it and by this tree on
// the same bases. A patch the earlier one laid right must lay right here too; one it laid wrong
// may be refused here (a fix); anything else is a change a user would notice.
//
// The earlier sir is a checkout given by `--old DIR` (with its `node_modules` and `grammars/`);
// it writes every patch. Bases: the synthetic stands `tuning` and `tuning-flat` (every shape at
// depth 1–3, every drift, the default profile), the probe of three units (`units`), and the
// goldens of `generate` laid on their own old file. `--lang yaml[,…]` — the languages, by name
// in `# match`.
//
// `npm run bench -- --case old-patches --old DIR --lang yaml`
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { applyAll } from '../src/core/apply.ts';
import { parseSirFile } from '../src/core/sir-parser.ts';
import { adapterForLanguage } from '../src/lang/adapter.ts';
import { TUNE_DRIFTS, TUNE_FLAT, TUNE_SYNTAX, tuneModel, tuneRender } from './corpus.ts';
import { UNIT_SYNTAX, unitCases } from './units.ts';

type Outcome = 'ok' | 'refused' | 'WRONG';

interface Sir {
  generate(oldText: string, newText: string, language: string): Promise<string | null>;
  apply(base: string, md: string, language: string): string;
}

async function earlier(dir: string): Promise<Sir> {
  const load = async <T>(p: string): Promise<T> => (await import(pathToFileURL(join(dir, p)).href)) as T;
  const { generatePatch } = await load<{ generatePatch: (r: object) => Promise<{ md: string }> }>('src/generate/pipeline.ts');
  const core = await load<{ applyAll: (s: string, f: unknown, a: unknown) => { source: string } }>('src/core/apply.ts');
  const parser = await load<{ parseSirFile: (md: string) => unknown }>('src/core/sir-parser.ts');
  const lang = await load<{ adapterForLanguage: (n: string) => { init(): Promise<void> } }>('src/lang/adapter.ts');
  return {
    async generate(oldText, newText, language) {
      try {
        return (await generatePatch({ oldText, newText, language, signal: AbortSignal.timeout(20_000) })).md;
      } catch {
        return null;
      }
    },
    apply(base, md, language) {
      const a = lang.adapterForLanguage(language);
      return core.applyAll(base, parser.parseSirFile(md), a).source;
    },
  };
}

function outcome(lay: () => string, want: string): Outcome {
  try {
    return lay() === want ? 'ok' : 'WRONG';
  } catch {
    return 'refused';
  }
}

interface Pair { corpus: string; oldText: string; newText: string; bases: { name: string; base: string; want: string }[] }

function pairs(language: string, root: string): Pair[] {
  const out: Pair[] = [];
  const syntaxes = [...Object.entries(TUNE_SYNTAX), ...Object.entries(TUNE_FLAT)].filter(([, s]) => s.language === language);
  for (const [form, syntax] of syntaxes) {
    for (const depth of [1, 2, 3].filter((d) => d <= syntax.maxDepth)) {
      for (const regime of ['distinct', 'repeat', 'clone'] as const) {
        for (const at of ['middle', 'end'] as const) {
          const model = tuneModel({ units: 8, depth, regime, at });
          const bases = [];
          for (const [name, drift] of Object.entries(TUNE_DRIFTS)) {
            const moved = drift(model, syntax);
            if (moved !== null) bases.push({ name, base: tuneRender(syntax, moved, false), want: tuneRender(syntax, moved, true) });
          }
          out.push({ corpus: `tuning ${form}`, oldText: tuneRender(syntax, model, false), newText: tuneRender(syntax, model, true), bases });
        }
      }
    }
  }
  if (UNIT_SYNTAX[language] !== undefined) for (const c of unitCases(language)) out.push({ corpus: 'units', ...c });
  const dir = join(root, 'test', 'golden', language, 'generate');
  if (existsSync(dir)) {
    const files = readdirSync(dir);
    for (const old of files.filter((f) => /^test\d+\.old\./.test(f))) {
      const n = /^test(\d+)\./.exec(old)![1]!;
      const neu = files.find((f) => f.startsWith(`test${n}.new.`));
      if (neu === undefined) continue;
      const oldText = readFileSync(join(dir, old), 'utf8');
      const newText = readFileSync(join(dir, neu), 'utf8');
      out.push({ corpus: 'goldens', oldText, newText, bases: [{ name: `test${n}`, base: oldText, want: newText }] });
    }
  }
  return out;
}

export async function caseOldPatches(argv: readonly string[]): Promise<void> {
  const at = argv.indexOf('--old');
  const langAt = argv.indexOf('--lang');
  if (at === -1) {
    console.log('  skipped: needs --old DIR, a checkout of the earlier sir with node_modules and grammars/');
    return;
  }
  const old = await earlier(resolve(argv[at + 1]!));
  const languages = langAt === -1 ? Object.keys(UNIT_SYNTAX) : argv[langAt + 1]!.split(',');
  const root = resolve(import.meta.dirname, '..');
  console.log(`  the patches the sir in ${argv[at + 1]} writes, laid by it (before) and by this tree (after)\n`);
  for (const language of languages) {
    await adapterForLanguage(language).init();
    const tally = new Map<string, number>();
    const changed: string[] = [];
    const probe: string[] = [];
    let patches = 0;
    let laid = 0;
    for (const p of pairs(language, root)) {
      const md = await old.generate(p.oldText, p.newText, language);
      if (md === null) continue;
      patches++;
      const file = parseSirFile(md);
      for (const b of p.bases) {
        const before = outcome(() => old.apply(b.base, md, language), b.want);
        const after = outcome(() => applyAll(b.base, file, adapterForLanguage(language)).source, b.want);
        laid++;
        const key = `${before} → ${after}`;
        tally.set(key, (tally.get(key) ?? 0) + 1);
        if (before !== after && changed.length < 12) changed.push(`${p.corpus} / ${b.name}: ${key}`);
        if (p.corpus === 'units') probe.push(`units / ${b.name}: ${key}`);
      }
    }
    console.log(`  ${language}: ${patches} patches, laid ${laid} times`);
    for (const [k, n] of [...tally].sort()) console.log(`    ${k.padEnd(20)} ${n}`);
    for (const c of changed) console.log(`      ${c}`);
    for (const c of probe) console.log(`      ${c}`);
  }
}
