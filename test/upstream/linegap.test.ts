import { test } from 'node:test';
import assert from 'node:assert/strict';

import { adapterForLanguage } from '../../src/lang/adapter.ts';
import { applyAll } from '../../src/core/apply.ts';
import { parseSirFile } from '../../src/core/sir-parser.ts';
import { MatchError } from '../../src/core/errors.ts';
import { patchOf } from '../matrix.ts';
import { printSirFile } from '../../src/generate/printer.ts';
import { synthesize } from '../../src/generate/synth.ts';

// where the canon keeps line ends (Python, YAML, shell, text), a tight gap
// between two lines of a pattern passes them, as whitespace is passed where the canon drops
// it. One rule for `apply` and `generate`: the generator writes the line it deletes right
// after the line it keeps, with no `...` between.

// a line deleted after another: the base, the new version, an upstream where only lines
// elsewhere changed, and one where the line the deletion stands by changed
const CASES: [string, string, string, string, string][] = [
  ['python',
    'def f():\n    a()\n    drop()\n\n\ndef g():\n    d()\n',
    'def f():\n    a()\n\n\ndef g():\n    d()\n',
    'def f():\n    setup()\n    a()\n    drop()\n\n\ndef g():\n    d(1)\n',
    'def f():\n    a(fast=True)\n    drop()\n\n\ndef g():\n    d()\n'],
  ['yaml',
    'f:\n  a: 1\n  drop: 1\n  b: 2\n',
    'f:\n  a: 1\n  b: 2\n',
    'top: 0\nf:\n  a: 1\n  drop: 1\n  b: 2\n',
    'f:\n  a: 2\n  drop: 1\n  b: 2\n'],
  ['shell',
    'f() {\n  a\n  drop\n  b\n}\n',
    'f() {\n  a\n  b\n}\n',
    'g() {\n  x\n}\nf() {\n  a\n  drop\n  b\n}\n',
    'f() {\n  a --fast\n  drop\n  b\n}\n'],
];

for (const [language, oldText, newText, drifted, anchorChanged] of CASES) {
  test(`${language}: the deletion is written tight after the line it stands by — no \`...\` before \`>>>\``, async () => {
    const a = adapterForLanguage(language);
    await a.init();
    const md = printSirFile(synthesize(oldText, newText, a), a.name);
    const pattern = md.slice(md.indexOf('# match'), md.indexOf('# patch'));
    const lines = pattern.split('\n').map((l) => l.trim());
    const mark = lines.indexOf('>>>');
    assert.ok(mark > 0 && lines[mark - 1] !== '...', `a tight gap before >>>:\n${pattern}`);
  });

  test(`${language}: the patch lays on its own base byte for byte`, async () => {
    const a = adapterForLanguage(language);
    await a.init();
    assert.equal(applyAll(oldText, patchOf(oldText, newText, a), a).source, newText);
  });

  test(`${language}: upstream changed lines elsewhere — the deletion lands`, async () => {
    const a = adapterForLanguage(language);
    await a.init();
    const got = applyAll(drifted, patchOf(oldText, newText, a), a).source;
    assert.ok(!got.includes('drop'), got);
  });

  test(`${language}: upstream changed the line the deletion stands by — refused`, async () => {
    const a = adapterForLanguage(language);
    await a.init();
    assert.throws(() => applyAll(anchorChanged, patchOf(oldText, newText, a), a), MatchError);
  });
}

test('python by hand: a tight gap over a line end lands, where it was refused even on the base', async () => {
  const a = adapterForLanguage('python');
  await a.init();
  const patch = parseSirFile('# match python\n    ...\n    def f():\n    ...\n        a()\n    >>>\n        drop()\n    <<<\n    ...\n# end\n# patch\n# end\n');
  assert.equal(applyAll('def f():\n    a()\n    drop()\n    b()\n', patch, a).source, 'def f():\n    a()\n    b()\n');
});

test('cpp: a language whose canon drops line ends is untouched — its canon has none to pass', async () => {
  const a = adapterForLanguage('cpp');
  await a.init();
  assert.notEqual(a.buildMap('void f() {\n  a();\n}\n').canonKeepsLines, true);
});
