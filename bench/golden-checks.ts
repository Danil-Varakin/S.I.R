// `golden-checks`: what synthesis costs on the goldens of `generate` — every pair
// `test/golden/<language>/generate/testN.old.*` → `testN.new.*`, the language by its folder,
// as the golden test reads it. Per pair: the patterns the matcher checked (one `attempt` of the
// trace each — a pattern checked before, by its print, is not checked again), the time, and
// whether synthesis refused. `--list` prints the pairs one per line, for a comparison by pair.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { synthesize } from '../src/generate/synth.ts';
import type { SynthEvent } from '../src/generate/synth.ts';
import { adapterForLanguage } from '../src/lang/adapter.ts';

const GOLDEN = join(import.meta.dirname, '..', 'test', 'golden');

export async function caseGoldenChecks(argv: readonly string[]): Promise<void> {
  const rows: { id: string; checks: number; ms: number; refused?: string }[] = [];
  for (const language of readdirSync(GOLDEN).sort()) {
    const dir = join(GOLDEN, language, 'generate');
    if (!existsSync(dir) || !statSync(dir).isDirectory()) continue;
    const adapter = adapterForLanguage(language);
    await adapter.init();
    const files = readdirSync(dir);
    const numbers = [...new Set(files.map((f) => /^test(\d+)\.old\./.exec(f)?.[1]).filter((n): n is string => n !== undefined))].map(Number).sort((a, b) => a - b);
    for (const n of numbers) {
      const oldFile = files.find((f) => f.startsWith(`test${n}.old.`))!;
      const newFile = files.find((f) => f.startsWith(`test${n}.new.`));
      if (newFile === undefined) continue;
      let checks = 0;
      const trace = (e: SynthEvent): void => { if (e.kind === 'attempt') checks++; };
      const t0 = performance.now();
      let refused: string | undefined;
      try {
        synthesize(readFileSync(join(dir, oldFile), 'utf8'), readFileSync(join(dir, newFile), 'utf8'), adapter, { trace });
      } catch (e) {
        refused = (e as { reason?: string }).reason ?? (e as Error).constructor.name;
      }
      rows.push({ id: `${language}/${n}`, checks, ms: performance.now() - t0, ...(refused === undefined ? {} : { refused }) });
    }
  }
  const sum = (f: (r: (typeof rows)[number]) => number): number => rows.reduce((a, r) => a + f(r), 0);
  const refused = rows.filter((r) => r.refused !== undefined);
  console.log(`  ${rows.length} pairs: pattern checks ${sum((r) => r.checks)}, synthesis ${(sum((r) => r.ms) / 1000).toFixed(2)} s; refused ${refused.length}: ${refused.map((r) => `${r.id} (${r.refused})`).join(', ')}`);
  if (argv.includes('--list')) for (const r of rows) console.log(`  ${r.id.padEnd(16)} ${String(r.checks).padStart(4)} ${r.ms.toFixed(1).padStart(8)} ms ${r.refused ?? ''}`);
}
