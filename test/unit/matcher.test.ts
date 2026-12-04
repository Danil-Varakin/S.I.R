import { test } from 'node:test';
import assert from 'node:assert/strict';

import { cppAdapter, normalize } from '../../src/lang/cpp/index.ts';
import { matchPattern, matchSteps } from '../../src/core/matcher.ts';
import type { MatchMarks } from '../../src/core/matcher.ts';
import type { MatchPattern } from '../../src/core/ast.ts';
import { MatchError, AmbiguityError } from '../../src/core/errors.ts';
import { finish } from '../../src/core/steps.ts';
import { firstMatch, wrapMatch } from '../helpers.ts';

function pattern(...matchLines: string[]): MatchPattern {
  return firstMatch(wrapMatch(matchLines.join('\n')));
}

function apply(src: string, marks: MatchMarks, text: string): string {
  const map = cppAdapter.buildMap(src);
  const ins = map.toOriginalPos(marks.insert.pos, marks.insert.side);
  if (marks.replaceEnd === undefined) {
    return src.slice(0, ins) + text + src.slice(ins);
  }
  const end = map.toOriginalPos(marks.replaceEnd.pos, marks.replaceEnd.side);
  return src.slice(0, ins) + text + src.slice(end);
}

function run(src: string, pat: MatchPattern): MatchMarks {
  const map = cppAdapter.buildMap(src);
  return matchPattern(pat, map, normalize);
}

function insAt(src: string, marks: MatchMarks): number {
  const map = cppAdapter.buildMap(src);
  return map.toOriginalPos(marks.insert.pos, marks.insert.side);
}

test('resuming a search preserves matches, derivations and failures', async () => {
  await cppAdapter.init();
  const map = cppAdapter.buildMap('void f(){ if (a) { one(); } two(); }\nvoid g(){ if (a) { one(); } two(); }');
  const options = { derivations: 8 };
  const read = (match: () => MatchMarks): MatchMarks | Error => {
    try {
      return match();
    } catch (e) {
      assert.ok(e instanceof MatchError || e instanceof AmbiguityError);
      return e;
    }
  };
  for (const pat of [
    pattern('... void f() {', '... >>> two();', '... } ...'),
    pattern('... one(); >>> ...'),
    pattern('... if (', '... ) {', '... >>> missing();', '... } ...'),
  ]) {
    let checks = 0;
    const steps = matchSteps(pat, map, normalize, () => ++checks % 2 === 0, options);
    assert.equal(steps.next().done, false);
    assert.deepEqual(read(() => finish(steps)), read(() => matchPattern(pat, map, normalize, options)));
  }
});

test('... >>> inserts at the end of the file (EOF)', async () => {
  await cppAdapter.init();
  const src = 'int x = 1;';
  const marks = run(src, pattern('... >>>'));
  assert.equal(apply(src, marks, '\nint y = 2;'), 'int x = 1;\nint y = 2;');
});

test('>>> ... inserts at the start of the file (BOF)', async () => {
  await cppAdapter.init();
  const src = 'int x = 1;';
  const marks = run(src, pattern('>>> ...'));
  assert.equal(apply(src, marks, '#include "a.h"\n'), '#include "a.h"\nint x = 1;');
});

test('... foo(); >>> ... inserts right after the anchor it found', async () => {
  await cppAdapter.init();
  const src = 'void f(){ foo(); bar(); }';
  const marks = run(src, pattern('... foo(); >>> ...'));
  assert.equal(apply(src, marks, ' baz();'), 'void f(){ foo(); baz(); bar(); }');
});

test('... >>> bar(); ... inserts right before the anchor it found', async () => {
  await cppAdapter.init();
  const src = 'void f(){ foo(); bar(); }';
  const marks = run(src, pattern('... >>> bar(); ...'));
  assert.equal(apply(src, marks, 'baz(); '), 'void f(){ foo(); baz(); bar(); }');
});

test('the counterexample of §3.1: ... func(...){ ... if(...){ ... >>> } ... } ...', async () => {
  await cppAdapter.init();
  const src = [
    'void func(int a) {',
    '  for (;;) {',
    '    switch (a) {',
    '      case 1: {',
    '        if (a > 0) {',
    '          doWork();',
    '        }',
    '      }',
    '    }',
    '  }',
    '}',
  ].join('\n');
  const marks = run(src, pattern('... func( ... ) { ... if( ... ) { ... >>> } ... } ...'));
  const ins = insAt(src, marks);
  assert.equal(src[ins], '}');
  assert.ok(src.slice(0, ins).trimEnd().endsWith('doWork();'), src.slice(0, ins).slice(-20));
});

test('escape: ... func(...){ ... if(...){ ... >>> } ... — an if in a later function', async () => {
  await cppAdapter.init();
  const src = [
    'void func(int a) {',
    '  prepare(a);',
    '}',
    'void handler(int b) {',
    '  if (b > 0) {',
    '    fallback();',
    '  }',
    '}',
  ].join('\n');
  const marks = run(src, pattern('... func( ... ) { ... if( ... ) { ... >>> } ...'));
  const ins = insAt(src, marks);
  assert.equal(src[ins], '}');
  assert.ok(src.slice(0, ins).trimEnd().endsWith('fallback();'), src.slice(0, ins).slice(-20));
});

test('the pattern CLOSES func: an if in another function is a MatchError', async () => {
  await cppAdapter.init();
  const src = [
    'void func(int a) {',
    '  // no if in here',
    '}',
    '',
    'void CriticalShutdown() {',
    '  if (danger) {',
    '    // ← the insertion lands here',
    '  }',
    '}',
  ].join('\n');
  assert.throws(
    () => run(src, pattern('... func( ... ) { ... if( ... ) { ... >>> } ... } ...')),
    MatchError,
  );
});

test('an if both inside and after func is an AmbiguityError', async () => {
  await cppAdapter.init();
  const src = [
    'void func(int a) {',
    '  if (a > 0) {',
    '    inside();',
    '  }',
    '}',
    'void handler(int b) {',
    '  if (b > 0) {',
    '    outside();',
    '  }',
    '}',
  ].join('\n');
  assert.throws(
    () => run(src, pattern('... func( ... ) { ... if( ... ) { ... >>> } ...')),
    AmbiguityError,
  );
});

test('without a trailing ... the anchor has to sit at the end of the file', async () => {
  await cppAdapter.init();
  const pat = pattern('... a(); >>> b();');
  const ok = 'a(); b();';
  assert.equal(apply(ok, run(ok, pat), 'X'), 'a();X b();');
  assert.throws(() => run('a(); b(); c();', pat), MatchError);
});

test('replacing a range: ... a; >>> old(); <<< b; ...', async () => {
  await cppAdapter.init();
  const src = 'a; old(); b;';
  const marks = run(src, pattern('... a; >>> old(); <<< b; ...'));
  assert.ok(marks.replaceEnd !== undefined);
  assert.equal(apply(src, marks, 'new();'), 'a;new(); b;');
});

test('no match is a MatchError', async () => {
  await cppAdapter.init();
  const src = 'void f(){ foo(); }';
  assert.throws(() => run(src, pattern('... nonexistent(); >>> ...')), MatchError);
});

test('two identical anchors give an AmbiguityError carrying both places', async () => {
  await cppAdapter.init();
  const src = 'void f(){ ping(); ping(); }';
  assert.throws(
    () => run(src, pattern('... ping(); >>> ...')),
    (e: unknown) => e instanceof AmbiguityError && e.positions.length === 2,
  );
});

test('... >>> } takes the closer of its own block, never someone else\'s', async () => {
  await cppAdapter.init();
  const src = 'void f(){ a(); } void g(){ b(); }';
  const marks = run(src, pattern('... f() { ... >>> }  ...'));
  const ins = insAt(src, marks);
  assert.equal(src[ins], '}');
  assert.ok(src.slice(0, ins).trimEnd().endsWith('a();'));
  assert.ok(src.slice(0, ins).indexOf('b()') === -1);
});

test('foo >>> bar: a tight gap between two words steps over the space, the mark stays before it', async () => {
  await cppAdapter.init();
  const src = 'int  foo   bar;';
  const marks = run(src, pattern('int foo >>> bar;'));
  assert.equal(apply(src, marks, '@'), 'int  foo@   bar;');
});

test('>>> on a line of its own between two words', async () => {
  await cppAdapter.init();
  const src = 'return\n  value;';
  const marks = run(src, pattern('return', '>>>', 'value;'));
  assert.equal(apply(src, marks, ' *'), 'return *\n  value;');
});

test('>>> foo <<< bar: the range runs from right after the left word to right after foo', async () => {
  await cppAdapter.init();
  const src = 'unsigned long n;';
  const marks = run(src, pattern('unsigned >>> long <<< n;'));
  assert.equal(apply(src, marks, ' int'), 'unsigned int n;');
});

test('inside a string literal one space between words is stepped over as well', async () => {
  await cppAdapter.init();
  const src = 'puts("hello world");';
  const marks = run(src, pattern('puts("hello >>> world");'));
  assert.equal(apply(src, marks, ','), 'puts("hello, world");');
});

test('only one space is stepped over: two inside a string still do not fit', async () => {
  await cppAdapter.init();
  assert.throws(() => run('puts("hello  world");', pattern('puts("hello >>> world");')), MatchError);
});

test('no step where a word does not meet a word: a+ >>> b stays tight', async () => {
  await cppAdapter.init();
  const src = 'x = a + b;';
  const marks = run(src, pattern('x = a + >>> b;'));
  assert.equal(apply(src, marks, ' 2*'), 'x = a + 2* b;');
});

test('... f() { ... >>> } ... takes the } of f, not the } of a block nested in f', async () => {
  await cppAdapter.init();
  const src = 'void f(){ if(x){ a(); } b(); }';
  const marks = run(src, pattern('... f() { ... >>> } ...'));
  assert.equal(apply(src, marks, '@'), 'void f(){ if(x){ a(); } b(); @}');
});

// a closer the pattern names together with its opener is the end of that
// block, exactly. It was tried on an inner `}` when the rest did not follow the obligation; now
// that is a refusal — the pattern meant another block, and says so by naming its opener.
test('a } named with the { of f is the end of f: the rest does not follow — refused, no inner } is tried (a search after it)', async () => {
  await cppAdapter.init();
  const src = 'void f(){ if(x){ a(); } b(); }';
  assert.throws(() => run(src, pattern('... f() { ... >>> } ... b(); ...')), MatchError);
});

test('a } named with the { of f is the end of f: the rest does not follow — refused, no inner } is tried (a tight step after it)', async () => {
  await cppAdapter.init();
  const src = 'void f(){ if(x){ a(); } b(); }';
  assert.throws(() => run(src, pattern('... f() { ... } >>> b(); ...')), MatchError);
});

test('the inner } is reached by naming its opener: `if ( ... ) {` … `}` is the block of the if', async () => {
  await cppAdapter.init();
  const src = 'void f(){ if(x){ a(); } b(); }';
  assert.equal(apply(src, run(src, pattern('... f() { ... if ( ... ) { ... >>> } ... b(); ...')), '@'), 'void f(){ if(x){ a(); @} b(); }');
  assert.equal(apply(src, run(src, pattern('... f() { ... if ( ... ) { ... } >>> b(); ...')), '@'), 'void f(){ if(x){ a(); }@ b(); }');
});

test('} b(); } is one literal, not an obligation: it starts at the inner } and runs through the } of f', async () => {
  await cppAdapter.init();
  const src = 'void f(){ if(x){ a(); } b(); }';
  const marks = run(src, pattern('... f() { ... >>> } b(); } ...'));
  assert.equal(apply(src, marks, '@'), 'void f(){ if(x){ a(); @} b(); }');
});

test('obligations in a row: each } is the closer of the block opened last, no ambiguity', async () => {
  await cppAdapter.init();
  const src = 'void f(){ if(x){ while(y){ a(); } } b(); }';
  const marks = run(src, pattern('... f() { ... if (x) { ... } ... >>> } ...'));
  assert.equal(apply(src, marks, '@'), 'void f(){ if(x){ while(y){ a(); } } b(); @}');
});

test('an obligation that fits through a later search is not tried again from an inner closer', async () => {
  await cppAdapter.init();
  const src = 'void f(){ if(x){ a(); } b(); } c();';
  const marks = run(src, pattern('... f() { ... >>> } ... c(); ...'));
  assert.equal(apply(src, marks, '@'), 'void f(){ if(x){ a(); } b(); @} c();');
});

test('a literal that starts with the { itself opens the block: its } is the obligation', async () => {
  await cppAdapter.init();
  const src = 'struct S { int a; struct T { int b; } t; };';
  const marks = run(src, pattern('... S ... { int a; ... >>> } ...'));
  assert.equal(apply(src, marks, '@'), 'struct S { int a; struct T { int b; } t; @};');
});

test('inside a string a word and a sign keep no space between them: x, >>> y does not fit "x, y"', async () => {
  await cppAdapter.init();
  assert.throws(() => run('puts("x, y");', pattern('puts("x, >>> y");')), MatchError);
});

test('nor does hi >>> ! fit "hi !": the space is stepped over only before a word', async () => {
  await cppAdapter.init();
  assert.throws(() => run('puts("hi !");', pattern('puts("hi >>> !");')), MatchError);
});

test('... b(); >>> inserts at the end of the file when b(); ends it', async () => {
  await cppAdapter.init();
  const src = 'a(); b();';
  assert.equal(apply(src, run(src, pattern('... b(); >>>')), '@'), 'a(); b();@');
});

test('... a(); >>> refuses when the file goes on after a();, and says to add ...', async () => {
  await cppAdapter.init();
  assert.throws(
    () => run('a(); b();', pattern('... a(); >>>')),
    (e: unknown) =>
      e instanceof MatchError &&
      e.message === 'no match: the pattern ran out of steps while the file went on' &&
      e.deepestPos === 4 &&
      e.failedStepIndex === 2 &&
      e.totalSteps === 2 &&
      e.origPos === 5 &&
      e.anchorText === undefined &&
      e.matchedText === 'a();' &&
      e.matchedPos === 0 &&
      /END here/.test(e.hint ?? '') &&
      /Add `\.\.\.` at the end/.test(e.hint ?? ''),
  );
});

test('a MatchError at the first step: position 0, the anchor, nothing matched, no hint', async () => {
  await cppAdapter.init();
  assert.throws(
    () => run('int x;', pattern('zzz(); >>> ...')),
    (e: unknown) =>
      e instanceof MatchError &&
      e.message === 'no match: the pattern did not fit the file' &&
      e.deepestPos === 0 &&
      e.failedStepIndex === 0 &&
      e.totalSteps === 2 &&
      e.origPos === 0 &&
      e.anchorText === 'zzz();' &&
      e.matchedText === undefined &&
      e.matchedPos === undefined &&
      e.hint === undefined,
  );
});

test('a MatchError reports the deepest failure, not the last one tried', async () => {
  await cppAdapter.init();
  const src = 'void f(){ if(x){ a(); } b(); }';
  assert.throws(
    () => run(src, pattern('... f() { ... } >>> zzz(); ...')),
    (e: unknown) =>
      e instanceof MatchError &&
      e.deepestPos === 25 &&
      e.failedStepIndex === 2 &&
      e.totalSteps === 4 &&
      e.origPos === 30 &&
      e.anchorText === 'zzz();' &&
      e.matchedText === '}' &&
      e.matchedPos === 29 &&
      e.hint === undefined,
  );
});

test('a range that can end at two places is ambiguous: one start, two ends', async () => {
  await cppAdapter.init();
  assert.throws(
    () => run('a; x; c; y; c;', pattern('... a; >>> ... <<< c; ...')),
    (e: unknown) =>
      e instanceof AmbiguityError &&
      JSON.stringify(e.positions) === '[2,2]' &&
      JSON.stringify(e.spanEnds) === '[6,12]',
  );
});

test('an insertion has no end: an ambiguity between two insertions carries no span ends', async () => {
  await cppAdapter.init();
  assert.throws(
    () => run('void f(){ ping(); ping(); }', pattern('... ping(); >>> ...')),
    (e: unknown) =>
      e instanceof AmbiguityError &&
      e.spanEnds.length === 2 &&
      e.spanEnds.every((x) => x === undefined),
  );
});

test('the search stops at the second place: three fits report the first two', async () => {
  await cppAdapter.init();
  assert.throws(
    () => run('ping(); ping(); ping();', pattern('... ping(); >>> ...')),
    (e: unknown) => e instanceof AmbiguityError && JSON.stringify(e.positions) === '[7,15]',
  );
});
