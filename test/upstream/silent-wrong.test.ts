import { test } from 'node:test';
import assert from 'node:assert/strict';

import { adapterForLanguage } from '../../src/lang/adapter.ts';
import { patchOf } from '../matrix.ts';
import { alreadyThere, applyAll } from '../../src/core/apply.ts';
import { tuneOne } from '../../bench/run.ts';
import { TUNE_FLAT, TUNE_SYNTAX } from '../../bench/corpus.ts';

async function landsRightOrRefuses(language: string, oldText: string, newText: string, base: string, want: string): Promise<void> {
  const a = adapterForLanguage(language);
  await a.init();
  const patch = patchOf(oldText, newText, a);
  let got: string;
  try {
    got = applyAll(base, patch, a).source;
  } catch {
    return;
  }
  assert.equal(got, want);
}

const DELETES: [string, string, string, string][] = [
  ['java', 'class K {\n  void f() {\n    a();\n    X\n    b();\n  }\n}\n', 'drop();', 'keep();'],
  ['typescript', 'function f(): void {\n  a();\n  X\n  b();\n}\n', 'drop();', 'keep();'],
  ['rust', 'fn f() {\n    a();\n    X\n    b();\n}\n', 'drop();', 'keep();'],
  ['kotlin', 'fun f() {\n    a()\n    X\n    b()\n}\n', 'drop()', 'keep()'],
  ['xml', '<r>\n  <a/>\n  X\n  <b/>\n</r>\n', '<drop/>', '<keep/>'],
  ['json', '{\n  "f": {\n    "a": 1,\n    X\n    "b": 2\n  }\n}\n', '"drop": 1,', '"keep": 1,'],
  ['shell', 'f() {\n  a\n  X\n  b\n}\n', 'drop', 'keep'],
  ['proto', 'message M {\n  int32 a = 1;\n  X\n  int32 b = 3;\n}\n', 'int32 drop = 2;', 'int32 keep = 4;'],
];

for (const [language, tpl, drop, keep] of DELETES) {
  test(`${language}: a line deleted — the line upstream added under it stays`, async () => {
    const indent = tpl.split('\n').find((l) => l.includes('X'))!.replace('X', '');
    await landsRightOrRefuses(
      language,
      tpl.replace('X', drop),
      tpl.replace(`${indent}X\n`, ''),
      tpl.replace('X', `${drop}\n${indent}${keep}`),
      tpl.replace('X', keep),
    );
  });
}

test('cpp: the last line of a block deleted — what upstream appended to the block stays', async () => {
  await landsRightOrRefuses(
    'cpp',
    'void f() {\n  a();\n  drop();\n}\n',
    'void f() {\n  a();\n}\n',
    'void f() {\n  a();\n  drop();\n  keep();\n}\n',
    'void f() {\n  a();\n  keep();\n}\n',
  );
});

// no defect (docs/06-upstream.md, closed): a hunk that replaces the file replaces the file, whatever
// upstream wrote into it. The form stays `>>> … ... <<<` to the end of the file; a guard.
test('cpp: the whole file deleted — what upstream appended goes with it, the replacement stays one of the file', async () => {
  const a = adapterForLanguage('cpp');
  await a.init();
  const patch = patchOf('void f() {\n  a();\n}\n', '', a);
  assert.equal(applyAll('void f() {\n  a();\n}\nvoid g();\n', patch, a).source, '');
});

test('python: the last line of a function deleted — upstream edits above it stay', async () => {
  await landsRightOrRefuses(
    'python',
    'def f():\n    a()\n    drop()\n\n\ndef g():\n    d()\n',
    'def f():\n    a()\n\n\ndef g():\n    d()\n',
    'def f():\n    setup()\n    a(fast=True)\n    drop()\n\n\ndef g():\n    d()\n',
    'def f():\n    setup()\n    a(fast=True)\n\n\ndef g():\n    d()\n',
  );
});

test('python: the last line of a method deleted — upstream edits above it stay', async () => {
  await landsRightOrRefuses(
    'python',
    'class K:\n    def f(self):\n        a()\n        b()\n        drop()\n\n    def g(self):\n        d()\n',
    'class K:\n    def f(self):\n        a()\n        b()\n\n    def g(self):\n        d()\n',
    'class K:\n    def f(self):\n        a()\n        b(1)\n        drop()\n\n    def g(self):\n        d()\n',
    'class K:\n    def f(self):\n        a()\n        b(1)\n\n    def g(self):\n        d()\n',
  );
});

const ADOPTED: [string, string, string][] = [
  ['html', '<div id="f">\n  <p>a</p>\n  <p>b</p>\nX  <p>c</p>\n</div>\n', '  <p>n</p>\n'],
  ['json', '{\n  "f": {\n    "a": 1,\n    "b": 2,\nX    "c": 3\n  }\n}\n', '    "n": 9,\n'],
];

for (const [language, tpl, line] of ADOPTED) {
  test(`${language}: upstream already holds the change — refused against the patch's base`, async () => {
    const a = adapterForLanguage(language);
    await a.init();
    const oldText = tpl.replace('X', '');
    const result = tpl.replace('X', line);
    const patch = patchOf(oldText, result, a);
    const laid = applyAll(result, patch, a);
    assert.deepEqual(alreadyThere(laid.copies, patch, a, oldText), { kind: 'taken', hunks: [0] });
  });
}

const F_OLD = 'void f(int x) {\n  a(x);\n  b(x);\n  c(x);\n}\n';
const F_NEW = 'void f(int x) {\n  a(x);\n  b(x);\n  NEW(x);\n  c(x);\n}\n';

test('U5 cpp: the old copy under #if 0 — the patch does not land in it', { todo: 'U5' }, async () => {
  const base = `#if 0\n${F_OLD}#endif\n\nvoid f2(int x) {\n  a2(x);\n}\n`;
  await landsRightOrRefuses('cpp', F_OLD, F_NEW, base, '(refused)');
});

test('U5 cpp: the old copy in #else, the live one changed — the patch does not land in it', { todo: 'U5' }, async () => {
  const base = `#if BUILDFLAG(NEW_PATH)\nvoid f(int x) {\n  a(x);\n  b2(x);\n  c(x);\n}\n#else\n${F_OLD}#endif\n`;
  await landsRightOrRefuses('cpp', F_OLD, F_NEW, base, '(refused)');
});

const FAMILY: [string, string][] = [
  ['toml', 'move-first'],
  ['text', 'move-first'],
  ['shell-if', 'move-first'],
  ['html-script', 'move-first'],
];

// the forms whose units are blocks of the map (Python, YAML, text, shell, JavaScript in <script>)
const UNITS = new Set(['python', 'yaml', 'text', 'shell-if', 'html-script']);

for (const [form, drift] of FAMILY) {
  test(`U7 ${form}: the unit moved to the start of the file — the patch does not land in another`, UNITS.has(form) ? {} : { todo: 'U7: TOML has no units' }, async () => {
    const syntax = TUNE_SYNTAX[form] ?? TUNE_FLAT[form]!;
    await adapterForLanguage(syntax.language).init();
    let wrong = 0;
    for (const depth of [1, 2]) {
      for (const regime of ['repeat', 'clone'] as const) {
        for (const at of ['middle', 'end'] as const) {
          const c = await tuneOne(form, { units: 8, depth, regime, at }, {}, 20_000);
          if (c.drifts.get(drift) === 'WRONG') wrong++;
        }
      }
    }
    assert.equal(wrong, 0);
  });
}


test('cpp: #if / #else each opening a `{` — the patch does not move to the next function', async () => {
  const unit = (name: string, extra: string, body: string): string => `void ${name}(int x) {\n${extra}  if (x) {\n${body}  }\n}\n`;
  const ab = '    a(x);\n    b(x);\n';
  const split = '#if BUILDFLAG(A)\n  if (y) {\n#else\n  if (z) {\n#endif\n    c(x);\n  }\n';
  await landsRightOrRefuses(
    'cpp',
    `${unit('f', '', ab)}\n${unit('g', '', ab)}`,
    `${unit('f', '', '    a(x);\n    NEW(x);\n    b(x);\n')}\n${unit('g', '', ab)}`,
    `${unit('f', split, '    a2(x);\n    b(x);\n')}\n${unit('g', '', ab)}`,
    '(refused)',
  );
});

const UNCLOSED: [string, (name: string, extra: string, body: string) => string, string, string][] = [
  ['text', (n, e, b) => `section ${n} {\n${e}  when on {\n${b}  }\n}\n`, '  see (note\n', 'prose with an opening bracket'],
  ['shell', (n, e, b) => `${n}() {\n${e}  if [ -n "$on" ]; then {\n${b}  }; fi\n}\n`, '  cat <<EOF\n  {\nEOF\n', 'a brace inside a heredoc'],
  ['shell', (n, e, b) => `${n}() {\n${e}  if [ -n "$on" ]; then {\n${b}  }; fi\n}\n`, '  echo $(( 1 + (2 ))\n', '`$((` closed by `))` split across brackets'],
];

for (const [language, unit, extra, what] of UNCLOSED) {
  test(`${language}: ${what} — the patch does not move to the next section`, async () => {
    const ab = '    alpha\n    beta\n';
    await landsRightOrRefuses(
      language,
      `${unit('f', '', ab)}\n${unit('g', '', ab)}`,
      `${unit('f', '', '    alpha\n    added\n    beta\n')}\n${unit('g', '', ab)}`,
      `${unit('f', extra, '    alpha2\n    beta\n')}\n${unit('g', '', ab)}`,
      '(refused)',
    );
  });
}

test('guard: a copy of the function in a comment or a string — refused, not landed in', async () => {
  const fOld = 'void f(int x) {\n  a(x);\n  b(x);\n  c(x);\n}\n';
  const fNew = 'void f(int x) {\n  a(x);\n  b(x);\n  NEW(x);\n  c(x);\n}\n';
  const live = '\nvoid f2(int x) {\n  a2(x);\n}\n';
  for (const base of [
    `// void f(int x) {\n//   a(x);\n//   b(x);\n//   c(x);\n// }\n${live}`,
    `/*\n${fOld}*/\n${live}`,
  ]) {
    await landsRightOrRefuses('cpp', fOld, fNew, base, '(refused)');
  }
  await landsRightOrRefuses(
    'python',
    'def f(x):\n    a(x)\n    b(x)\n    c(x)\n',
    'def f(x):\n    a(x)\n    b(x)\n    NEW(x)\n    c(x)\n',
    'EXAMPLE = """\ndef f(x):\n    a(x)\n    b(x)\n    c(x)\n"""\n\n\ndef f2(x):\n    a2(x)\n',
    '(refused)',
  );
});

test('guard: the replaced line changed upstream, or a line came into a deleted range — refused', async () => {
  const old = 'void f() {\n  a();\n  foo(x, y);\n  b();\n}\n';
  const changed = 'void f() {\n  a();\n  foo(x, y, w);\n  b();\n}\n';
  await landsRightOrRefuses('cpp', old, 'void f() {\n  a();\n  foo(x, z);\n  b();\n}\n', changed, '(refused)');
  await landsRightOrRefuses('cpp', old, 'void f() {\n  a();\n  b();\n}\n', changed, '(refused)');
  const body = Array.from({ length: 12 }, (_, i) => `  s${i}();`);
  await landsRightOrRefuses(
    'cpp',
    ['void f() {', ...body, '}', ''].join('\n'),
    ['void f() {', body[0], body[11], '}', ''].join('\n'),
    ['void f() {', ...body.slice(0, 6), '  added();', ...body.slice(6), '}', ''].join('\n'),
    '(refused)',
  );
});

test('guard: a later hunk whose anchor upstream removed does not settle on what an earlier hunk wrote', async () => {
  await landsRightOrRefuses('yaml', 'f:\n  a: 1\ng:\n  log: 1\n  b: 2\n', 'f:\n  a: 1\n  log: 1\ng:\n  log: 1\n  x: 2\n  b: 2\n', 'f:\n  a: 1\ng:\n  b: 2\n', '(refused)');
  await landsRightOrRefuses(
    'cpp',
    '#include "a.h"\n#include "c.h"\n\nint v;\n#include "b.h"\n#include "e.h"\n',
    '#include "a.h"\n#include "b.h"\n#include "c.h"\n\nint v;\n#include "b.h"\n#include "d.h"\n#include "e.h"\n',
    '#include "a.h"\n#include "c.h"\n\nint v;\n#include "e.h"\n',
    '(refused)',
  );
});

test('guard: the closer a block owes is taken before a `}` in a comment after it', async () => {
  await landsRightOrRefuses(
    'cpp',
    'void f() {\n  a();\n}\n// }\n',
    'void f() {\n  a();\n  NEW();\n}\n// }\n',
    'void f() {\n  a();\n  b();\n}\n// }\n',
    'void f() {\n  a();\n  b();\n  NEW();\n}\n// }\n',
  );
});

test('guard: a closer bracket with no opener in text — the section keeps its blocks', async () => {
  const t = (n: string, e: string, b: string): string => `section ${n} {\n${e}  when on {\n${b}  }\n}\n`;
  const ab = '    alpha\n    beta\n';
  for (const extra of ['  1) first step\n', '  smile :)\n']) {
    await landsRightOrRefuses(
      'text',
      `${t('f', '', ab)}\n${t('g', '', ab)}`,
      `${t('f', '', '    alpha\n    added\n    beta\n')}\n${t('g', '', ab)}`,
      `${t('f', extra, '    alpha2\n    beta\n')}\n${t('g', '', ab)}`,
      '(refused)',
    );
  }
});
