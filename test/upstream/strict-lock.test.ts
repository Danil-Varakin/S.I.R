import { test } from 'node:test';
import assert from 'node:assert/strict';

import { adapterForLanguage } from '../../src/lang/adapter.ts';
import { applyAll } from '../../src/core/apply.ts';
import { parseSirFile } from '../../src/core/sir-parser.ts';
import { patchOf } from '../matrix.ts';

// a closer the pattern names together with its opener is the end of
// that block, exactly. The defect it fixes: the closer landed on the first `}` that was no
// block of the stack — one inside a comment (`{@link View}`) — or, in Python, on the `else:` of
// another function.

const JAVA_OLD = [
  'class Coordinator {',
  '    Coordinator(Delegate delegate) {',
  '        Manager manager =',
  '                new Manager(',
  '                        delegate, "Tabs");',
  '        use(manager);',
  '    }',
  '',
  '    /** Returns the root {@link View}. */',
  '    View getView() {',
  '        return mView;',
  '    }',
  '}',
  '',
].join('\n');
const JAVA_NEW = JAVA_OLD.replace('new Manager(', 'new BraveManager(');
// upstream rewrote only the comment
const JAVA_UP = JAVA_OLD.replace('the root {@link View}.', 'the root view.');

const JAVA_HAND = parseSirFile(
  'Sir: 2\n\n# match java\n    ...\n        Coordinator(\n    ...\n    ) {\n    ...\n    >>>\n                    new Manager(\n    <<<\n    ...\n    }\n    ...\n# end\n# patch\n    new BraveManager(\n# end\n',
);

test('java: the } of a pattern that names the constructor is its own } — not the } of `{@link View}` in a comment', async () => {
  const a = adapterForLanguage('java');
  await a.init();
  // the form 0.5.0 wrote: it laid on its base, with its `}` on the comment
  assert.equal(applyAll(JAVA_OLD, JAVA_HAND, a).source, JAVA_NEW);
  // upstream rewrote the comment: the patch was refused, `}` looked for where it had landed
  assert.equal(applyAll(JAVA_UP, JAVA_HAND, a).source, JAVA_UP.replace('new Manager(', 'new BraveManager('));
});

test('java: a patch `generate` writes lays on its base and on the upstream that rewrote the comment', async () => {
  const a = adapterForLanguage('java');
  await a.init();
  const patch = patchOf(JAVA_OLD, JAVA_NEW, a);
  assert.equal(applyAll(JAVA_OLD, patch, a).source, JAVA_NEW);
  assert.equal(applyAll(JAVA_UP, patch, a).source, JAVA_UP.replace('new Manager(', 'new BraveManager('));
});

const PY = 'class C:\n  def f(self):\n    if a:\n      (\n        c.start().Concat(\n          x()\n        )\n      )\n    else:\n      z()\n\n  def g(self):\n    if b:\n      w()\n    else:\n      v()\n';

test('python (cases/1086): `if a: ... >>> c.start().Concat( <<< ... else:` reaches its own else — it was refused', async () => {
  const a = adapterForLanguage('python');
  await a.init();
  const patch = parseSirFile(
    'Sir: 2\n\n# match python\n    ...\n        if a:\n    ...\n    >>>\n            c.start().Concat(\n    <<<\n    ...\n        else:\n    ...\n# end\n# patch\n        c.start2().Concat(\n# end\n',
  );
  // the payload is written as the patch has it; the place is what is checked
  const flat = (t: string): string => t.split('\n').map((l) => l.trim()).join('\n');
  assert.equal(flat(applyAll(PY, patch, a).source), flat(PY.replace('c.start().Concat(', 'c.start2().Concat(')));
});
