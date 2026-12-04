import { test } from 'node:test';
import assert from 'node:assert/strict';

import { pythonAdapter, normalize } from '../../src/lang/python/index.ts';
import { cppAdapter } from '../../src/lang/cpp/index.ts';
import { matchPattern } from '../../src/core/matcher.ts';
import type { MatchPattern } from '../../src/core/ast.ts';
import type { SourceMap } from '../../src/lang/source-map.ts';
import { MatchError } from '../../src/core/errors.ts';
import { firstMatch, wrapMatch } from '../helpers.ts';

function pattern(...lines: string[]): MatchPattern {
  return firstMatch(wrapMatch(lines.join('\n'), 'python'));
}

async function landsAt(source: string, pat: MatchPattern, map?: SourceMap): Promise<string> {
  await pythonAdapter.init();
  const m = map ?? pythonAdapter.buildMap(source);
  const marks = matchPattern(pat, m, normalize);
  const at = m.toOriginalPos(marks.insert.pos, marks.insert.side);
  return source.slice(at, source.indexOf('\n', at));
}

const QUEUE = [
  'class Queue:',
  '    def __init__(self, limit=100):',
  '        self.limit = limit',
  '',
  '    def size(self):',
  '        return len(self.items)',
  '',
  '',
  'class Archive:',
  '    def __init__(self):',
  '        self.items = []',
  '',
].join('\n');

const WITH_PARENT = pattern('...', 'class Queue:', '...', '>>>', '    def __init__(self, limit=100):', '<<<', '...', 'class Archive:', '...');

test('outdent: the closer of a class is legal past the method it holds — one outdent ends both', async () => {
  assert.equal(await landsAt(QUEUE, WITH_PARENT), 'def __init__(self, limit=100):');
});

test('outdent: blocks closed together leave the stack — a later closer is judged without them', async () => {
  const source = QUEUE + '    def size(self):\n        return 0\n\n\nclass Next:\n    pass\n';
  assert.equal(
    await landsAt(
      source,
      pattern('...', 'class Queue:', '...', '>>>', '    def __init__(self, limit=100):', '<<<', '...', 'class Archive:', '...', '    def __init__(self):', '...', 'class Next:', '...'),
    ),
    'def __init__(self, limit=100):',
  );
});

test('outdent: a map of a language that closes by its own token keeps the old rule — an escape', async () => {
  await pythonAdapter.init();
  const map = pythonAdapter.buildMap(QUEUE);
  const braces: SourceMap = { ...map, endsImplicitBlock: () => false };
  await assert.rejects(landsAt(QUEUE, WITH_PARENT, braces), MatchError);
});

test('outdent: an overdue bracket inside the class the closer ends is of another kind — no escape, the pattern lands in its class', async () => {
  // it was refused: every overdue block had to close by outdent. The `{` the pattern opened is
  // a bracket inside `class A`, the block `class B:` ends; a closer by outdent could never close
  // a `}`, so leaving it open is no way out of the class
  const source = 'class A:\n    x = {\n        1: 2,\n    }\n    y = 3\nclass B:\n    pass\n';
  assert.equal(await landsAt(source, pattern('...', 'class A:', '...', 'x = {', '...', '>>>', '1: 2,', '<<<', '...', 'class B:', '...')), '1: 2,');
});

test('outdent: an overdue block outside the block the closer ends is an escape', async () => {
  const source = 'def f():\n    if a:\n        go()\ndef g():\n    if b:\n        stop()\ndef h():\n    pass\n';
  await assert.rejects(
    landsAt(source, pattern('...', 'if a:', '...', '>>>', 'go()', '<<<', '...', 'def h():', '...')),
    MatchError,
  );
});

test('outdent: an overdue bracket beside an overdue method, both inside the class the closer ends — the pattern lands in its class', async () => {
  // it was refused: every overdue block had to close by outdent. The `[` is a bracket inside
  // `class A`, of another kind than the end `class B:` gives; the method closes by outdent
  const source = 'class A:\n    def f(self):\n        x = [\n            1,\n        ]\n        go()\n    def g(self):\n        pass\nclass B:\n    pass\n';
  assert.equal(
    await landsAt(source, pattern('...', 'class A:', '...', '    def f(self):', '...', 'x = [', '...', '>>>', '1,', '<<<', '...', 'class B:', '...')),
    '1,',
  );
});

test('outdent: a block around both that the closer does not end does not close the overdue one', async () => {
  const source =
    'class C:\n    def f(self):\n        if a:\n            go()\n    def g(self):\n        if b:\n            stop()\n    def h(self):\n        pass\n';
  await assert.rejects(landsAt(source, pattern('...', 'if a:', '...', '>>>', 'go()', '<<<', '...', '    def h(self):', '...')), MatchError);
});

test('outdent: blocks nested two deep are closed by the one outdent too', async () => {
  const source =
    'class A:\n    def f(self):\n        if x:\n            go()\n        return 1\n\n' +
    'class B:\n    def f(self):\n        if x:\n            go()\n        return 2\n';
  assert.equal(
    await landsAt(source, pattern('...', 'class A:', '...', 'if x:', '...', '>>>', 'go()', '<<<', '...', 'class B:', '...')),
    'go()',
  );
});

test('outdent: brace languages are untouched — a } past an overdue block is still an escape', async () => {
  await cppAdapter.init();
  const source = 'struct A {\n  void f() {\n    go();\n  }\n  int n;\n};\nstruct B {\n};\n';
  const map = cppAdapter.buildMap(source);
  assert.ok(map.blocksWithin(0, map.eof).every((b) => !map.endsImplicitBlock(b.close)));
  assert.throws(
    () => matchPattern(firstMatch(wrapMatch(['...', 'void f() {', '...', '>>>', 'go();', '<<<', '...', 'int n;', '...', '}', '...'].join('\n'))), map, cppAdapter.normalize),
    MatchError,
  );
});

test('outdent: a pattern that names its class lands in it, not in a later class with the same method', async () => {
  const source = 'class A:\n    def g(self):\n        return 1\n    def h(self):\n        return 2\nclass B:\n    def g(self):\n        return 3\nclass B:\n    pass\n';
  await pythonAdapter.init();
  const map = pythonAdapter.buildMap(source);
  const marks = matchPattern(pattern('...', 'class A:', '...', '>>>', '    def g(self):', '<<<', '...', 'class B:', '...'), map, normalize);
  assert.equal(map.toOriginalPos(marks.insert.pos, marks.insert.side), source.indexOf('def g(self):'), 'the g of class A, not of a class B');
});

const UNIT = (name: string): string[] => [`class ${name}:`, '    def run(self, ctx):', '        if ctx.on:', '            step1()', '            step2()', '', ''];
const TO_G2 = ['...', 'class G2:', '...', '    def run(', '...', '):', '...', '        if ctx.on:', '...', '            step2()', '>>>', '...', 'class G3:', '...'];

test('outdent: a pattern that left the class it named is no escape through the closer the next block owes — refused', async () => {
  const moved = [...UNIT('G2'), ...UNIT('G1'), ...UNIT('G3')].join('\n');
  await assert.rejects(landsAt(moved, pattern(...TO_G2)), MatchError);
});

test('outdent: the same pattern where its class is followed by the closer it names — lands in that class', async () => {
  await pythonAdapter.init();
  const source = [...UNIT('G1'), ...UNIT('G2'), ...UNIT('G3')].join('\n');
  const map = pythonAdapter.buildMap(source);
  const marks = matchPattern(pattern(...TO_G2), map, normalize);
  const at = map.toOriginalPos(marks.insert.pos, marks.insert.side);
  const g2 = source.indexOf('class G2:');
  assert.ok(at > g2 && at < source.indexOf('class G3:'), 'inside G2');
  assert.equal(source.slice(source.lastIndexOf('\n', at - 1) + 1, at).trim(), 'step2()', 'right after its step2()');
});
