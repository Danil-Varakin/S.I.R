import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { adapterForLanguage } from '../../src/lang/adapter.ts';
import { synthesize } from '../../src/generate/synth.ts';
import { checkPatch } from '../../bench/own-derivation.ts';

// every hunk `generate` writes for a golden pair has a derivation that lies
// wholly in its own text — its unit, the headers and closers of the blocks around its mark. A
// literal elsewhere holds on to text the edit has nothing to do with (bench/own-derivation.ts).
// The formats with no units of their own yet are silent: there every line is "outside" a block.
const NO_UNITS = new Set(['toml']);

const GOLDEN = join(import.meta.dirname, '..', 'golden');

for (const language of readdirSync(GOLDEN).filter((d) => statSync(join(GOLDEN, d)).isDirectory()).sort()) {
  const dir = join(GOLDEN, language, 'generate');
  if (!existsSync(dir) || NO_UNITS.has(language)) continue;
  test(`${language}: every hunk of every generated golden has a derivation in its own text`, async () => {
    const adapter = adapterForLanguage(language);
    await adapter.init();
    const files = readdirSync(dir);
    const bad: string[] = [];
    for (const old of files.filter((f) => /^test\d+\.old\./.test(f))) {
      const n = /^test(\d+)\./.exec(old)![1]!;
      const neu = files.find((f) => f.startsWith(`test${n}.new.`));
      if (neu === undefined) continue;
      const oldText = readFileSync(join(dir, old), 'utf8');
      let hunks;
      try {
        hunks = synthesize(oldText, readFileSync(join(dir, neu), 'utf8'), adapter);
      } catch {
        continue; // a refusal of synthesis: a golden of its own, nothing to check
      }
      for (const [k, check] of checkPatch(oldText, { hunks }, adapter).entries()) {
        for (const f of check.foreign) bad.push(`${language}/${n} hunk ${k + 1}: ${f.kind} at line ${f.line} «${f.raw}»`);
      }
    }
    assert.deepEqual(bad, []);
  });
}

test('control: a hand-written pattern that holds on to a line of the next function is caught; generate for the same edit is not', async () => {
  const { parseSirFile } = await import('../../src/core/sir-parser.ts');
  const cpp = adapterForLanguage('cpp');
  await cpp.init();
  const base = 'void f() {\n  a();\n  b();\n}\n\nvoid g() {\n  c();\n  d();\n}\n';
  const hand = parseSirFile('Sir: 2\n\n# match cpp\n    ...\n    void f() {\n    ...\n    >>>\n    }\n    ...\n      c();\n    ...\n# end\n# patch\n      hook();\n# end\n');
  assert.deepEqual(checkPatch(base, hand, cpp)[0]!.foreign.map((f) => `${f.kind} ${f.line} ${f.raw}`), ['text 7 c();']);
  const hunks = synthesize(base, base.replace('  b();\n', '  b();\n  hook();\n'), cpp);
  assert.deepEqual(checkPatch(base, { hunks }, cpp).flatMap((c) => c.foreign), []);
});
