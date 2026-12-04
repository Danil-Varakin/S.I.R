// `new-by-old`: the patches this tree writes on stand Р-В, laid by
// an earlier sir on their own base. By 14 А30 it decides nothing — 0.5.0 and 0.6.0 need not read
// each other's patches — it only records which new forms the released matcher cannot lay. Each
// case: `generate` here (o → on, built-in settings, 20 s); the earlier sir lays that patch on `o`
// (its own adapter for the path); a refusal is of a new form when the earlier `generate` writes
// another patch for the same pair, of the same form when it writes this one (hunks alike, header
// aside). `--list` names the refusals of a new form with the first hunk the earlier sir refused.
//
// `npm run bench -- --case new-by-old --old DIR --work DIR [--ids cases/1,…] [--list]`
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { generatePatch } from '../src/generate/pipeline.ts';
import { adapterForFile } from '../src/lang/adapter.ts';

const SETS = ['cases', 'cases150'] as const;
const BUDGET_MS = 20_000;

interface Earlier {
  generate(oldText: string, newText: string, path: string): Promise<string | null>;
  // the error's name and message, or null when it laid
  apply(base: string, md: string, path: string): Promise<string | null>;
}

async function earlier(dir: string): Promise<Earlier> {
  const load = async <T>(p: string): Promise<T> => (await import(pathToFileURL(join(dir, p)).href)) as T;
  const { generatePatch: gen } = await load<{ generatePatch: (r: object) => Promise<{ md: string }> }>('src/generate/pipeline.ts');
  const core = await load<{ applyAll: (s: string, f: unknown, a: unknown) => { source: string } }>('src/core/apply.ts');
  const parser = await load<{ parseSirFile: (md: string) => unknown }>('src/core/sir-parser.ts');
  const lang = await load<{ adapterForFile: (p: string) => { init(): Promise<void> } }>('src/lang/adapter.ts');
  return {
    async generate(oldText, newText, path) {
      try {
        return (await gen({ oldText, newText, path, signal: AbortSignal.timeout(BUDGET_MS) })).md;
      } catch {
        return null;
      }
    },
    async apply(base, md, path) {
      try {
        const a = lang.adapterForFile(path);
        await a.init();
        core.applyAll(base, parser.parseSirFile(md), a);
        return null;
      } catch (e) {
        return `${(e as Error).constructor.name}: ${(e as Error).message.split('\n')[0]!.slice(0, 140)}`;
      }
    },
  };
}

// the hunks of a patch, its header aside
const hunks = (md: string): string => md.slice(md.indexOf('# match'));

export async function caseNewByOld(argv: readonly string[]): Promise<void> {
  const arg = (name: string): string | undefined => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const old = arg('--old');
  const work = arg('--work');
  if (old === undefined || work === undefined || !existsSync(join(work, 'brave'))) {
    console.log('  skipped: needs --old DIR (an earlier sir) and --work DIR (stand Р-В)');
    return;
  }
  const ids = arg('--ids')?.split(',');
  const prev = await earlier(resolve(old));
  const rows: { id: string; lang: string; kind: 'laid' | 'same-form' | 'new-form' | 'no-patch'; why?: string; first?: string }[] = [];
  const t0 = Date.now();
  for (const set of SETS) {
    const root = join(work, 'brave', set);
    const man = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8')) as { id: number; path: string }[];
    for (const c of man) {
      const id = `${set}/${c.id}`;
      if (ids !== undefined && !ids.includes(id)) continue;
      const dir = join(root, String(c.id));
      if (!['o', 'on', 'b', 't'].every((f) => existsSync(join(dir, f)))) continue;
      let adapter;
      try { adapter = adapterForFile(c.path); } catch { continue; }
      const o = readFileSync(join(dir, 'o'), 'utf8');
      const on = readFileSync(join(dir, 'on'), 'utf8');
      let md: string;
      try {
        ({ md } = await generatePatch({ oldText: o, newText: on, path: c.path, signal: AbortSignal.timeout(BUDGET_MS) }));
      } catch {
        rows.push({ id, lang: adapter.name, kind: 'no-patch' });
        continue;
      }
      const why = await prev.apply(o, md, c.path);
      if (why === null) {
        rows.push({ id, lang: adapter.name, kind: 'laid' });
        continue;
      }
      const theirs = await prev.generate(o, on, c.path);
      const same = theirs !== null && hunks(theirs) === hunks(md);
      const first = md.slice(md.indexOf('# match')).split('\n').slice(1, 12).join(' ⏎ ');
      rows.push({ id, lang: adapter.name, kind: same ? 'same-form' : 'new-form', why, first });
    }
  }
  const count = (k: string, rs = rows): number => rs.filter((r) => r.kind === k).length;
  console.log(`  ${rows.length} cases, ${Math.round((Date.now() - t0) / 1000)} s: laid by the earlier sir ${count('laid')}, refused ${count('same-form') + count('new-form')} (the same form ${count('same-form')}, a new form ${count('new-form')}), no patch here ${count('no-patch')}`);
  for (const lang of [...new Set(rows.filter((r) => r.kind === 'new-form').map((r) => r.lang))].sort()) {
    console.log(`    ${lang.padEnd(12)} new form ${count('new-form', rows.filter((r) => r.lang === lang))}`);
  }
  if (argv.includes('--list')) for (const r of rows.filter((x) => x.kind === 'new-form')) console.log(`  ${r.id} (${r.lang}): ${r.why}\n      ${r.first}`);
}
