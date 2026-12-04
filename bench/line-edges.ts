// `line-edges`: how many hunks of the goldens say `line-edge`, by
// language. Apply goldens: each `test/golden/<language>/apply/testN.sirp` laid on its base
// `testN.<ext>`. Generate goldens: each `testN.sirp` of `test/golden/<language>/generate/` laid on
// `testN.old.*`, its own base. Both are hand-checked placements, so every note here is a false one.
// An apply golden with no `.expected` file must be refused; it is not counted as refused.
// `--list` names the hunks that warned.
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { applyAll } from '../src/core/apply.ts';
import { parseSirFile } from '../src/core/sir-parser.ts';
import { adapterForLanguage } from '../src/lang/adapter.ts';

const GOLDEN = join(import.meta.dirname, '..', 'test', 'golden');

interface Count { patches: number; hunks: number; warned: number; refused: number; where: string[] }

export async function caseLineEdges(argv: readonly string[]): Promise<void> {
  const kinds = { apply: new Map<string, Count>(), generate: new Map<string, Count>() };
  for (const language of readdirSync(GOLDEN).sort()) {
    for (const kind of ['apply', 'generate'] as const) {
      const dir = join(GOLDEN, language, kind);
      if (!existsSync(dir) || !statSync(dir).isDirectory()) continue;
      const adapter = adapterForLanguage(language);
      await adapter.init();
      const files = readdirSync(dir);
      const count: Count = { patches: 0, hunks: 0, warned: 0, refused: 0, where: [] };
      for (const sirp of files.filter((f) => /^test\d+\.sirp$/.test(f))) {
        const n = sirp.slice(0, -'.sirp'.length);
        const base = kind === 'apply'
          ? files.find((f) => f.startsWith(`${n}.`) && !f.startsWith(`${n}.expected.`) && f !== sirp)
          : files.find((f) => f.startsWith(`${n}.old.`));
        if (base === undefined) continue;
        const patch = parseSirFile(readFileSync(join(dir, sirp), 'utf8'));
        count.patches++;
        count.hunks += patch.hunks.length;
        try {
          const notes = applyAll(readFileSync(join(dir, base), 'utf8'), patch, adapter).notes.filter((x) => x.reason === 'line-edge');
          count.warned += new Set(notes.map((x) => x.hunk)).size;
          for (const x of notes) count.where.push(`${language}/${kind}/${n} hunk ${x.hunk + 1}`);
        } catch {
          // an apply golden with no `.expected` file is one that must be refused
          if (kind === 'generate' || files.some((f) => f.startsWith(`${n}.expected.`))) count.refused++;
        }
      }
      kinds[kind].set(language, count);
    }
  }
  for (const [kind, rows] of Object.entries(kinds)) {
    const all = [...rows.values()];
    const sum = (f: (c: Count) => number): number => all.reduce((a, c) => a + f(c), 0);
    console.log(`\n  ${kind} goldens: ${sum((c) => c.patches)} patches, ${sum((c) => c.hunks)} hunks, line-edge ${sum((c) => c.warned)}, refused where a result is expected ${sum((c) => c.refused)}`);
    console.log(`  ${'language'.padEnd(12)}${'patches'.padStart(8)}${'hunks'.padStart(7)}${'warned'.padStart(8)}`);
    for (const [language, c] of rows) console.log(`  ${language.padEnd(12)}${String(c.patches).padStart(8)}${String(c.hunks).padStart(7)}${String(c.warned).padStart(8)}`);
    if (argv.includes('--list')) for (const c of all) for (const w of c.where) console.log(`    ${w}`);
  }
}
