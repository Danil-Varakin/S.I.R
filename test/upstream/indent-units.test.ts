import { test } from 'node:test';
import assert from 'node:assert/strict';

import { indentSpans } from '../../src/lang/indent-units.ts';
import { syntax as yaml } from '../../src/lang/yaml/index.ts';
import { yamlAdapter } from '../../src/lang/yaml/index.ts';
import { unitsProbe } from '../../bench/units.ts';

const SAME = { sameIndent: { header: /:$/, child: /^-(\s|$)/ } };

// each span as "header … last line"
function units(source: string): string[] {
  return indentSpans(source, yaml, SAME).map((s) => {
    const last = source.slice(source.lastIndexOf('\n', s.close - 1) + 1, s.close).trim();
    return `${source.slice(s.headerStart, s.open + 1)} … ${last}`;
  });
}

test('indent units: a line and the lines deeper than it; nested ones each their own', () => {
  assert.deepEqual(units('jobs:\n  build:\n    a: 1\n    b: 2\n  deploy:\n    c: 3\ntail: 0\n'), ['build: … b: 2', 'deploy: … c: 3', 'jobs: … c: 3']);
});

test('indent units: the items of a sequence on the indentation of their key belong to it', () => {
  assert.deepEqual(units('steps:\n- run: a\n- run: b\nnext: 1\n'), ['steps: … - run: b']);
  assert.deepEqual(units('- name: a\n  run: x\n- name: b\n'), ['- name: a … run: x']);
});

test('indent units: blank and comment lines neither end a unit nor stretch it', () => {
  assert.deepEqual(units('a:\n  x: 1\n\n# note\n  y: 2\n# above b\nb:\n  z: 3\n'), ['a: … y: 2', 'b: … z: 3']);
});

test('indent units: a line that leaves a bracket open heads none; what goes on inside it stretches its line', () => {
  assert.deepEqual(units('a: [1,\n2]\nb:\n  c: [x,\n      y]\nd: 0\n'), ['b: … y]']);
});

test('indent units: a string over a line end belongs to the line it opens on', () => {
  const record = { ...yaml, strings: [{ open: '"""', close: '"""', multiline: true }] };
  const source = 'a:\n  s = """one\ntwo"""\nb: 1\n';
  const spans = indentSpans(source, record);
  assert.equal(spans.length, 1);
  assert.equal(source.slice(spans[0]!.headerStart, spans[0]!.close), 'a:\n  s = """one\ntwo"""');
});

test('YAML: the units are blocks of the map with no closing sign', () => {
  const map = yamlAdapter.buildMap('jobs:\n  build:\n    a: 1\n');
  assert.equal(map.hasImplicitBlocks, true);
  const inner = map.enclosing(map.toCanonPos('jobs:\n  build:\n    a: 1'.length));
  assert.equal(inner.length, 2);
  assert.ok(inner.every((s) => s.closeEnd === undefined && map.endsImplicitBlock(s.close)));
});

// three alike units, the change at the end of `deploy`; upstream moves them
for (const language of ['yaml', 'text']) test(`${language}: generate names the unit; a moved unit is refused, never laid in another`, async () => {
  const rows = await unitsProbe(language);
  const gen = rows.find((r) => r.form === 'generate')!;
  assert.match(gen.pattern, /deploy:/);
  assert.deepEqual(Object.fromEntries(gen.drifts), {
    none: 'ok',
    'deploy-first': 'refused',
    'deploy-after-lint': 'refused',
    'audit-after-deploy': 'refused',
  });
  for (const row of rows) for (const [d, o] of row.drifts) assert.notEqual(o, 'WRONG', `${row.form} ${d}`);
});
