import { test } from 'node:test';
import assert from 'node:assert/strict';

import { wordSpans } from '../../src/lang/word-blocks.ts';
import { syntax as shell } from '../../src/lang/shell/index.ts';
import { unitsProbe } from '../../bench/units.ts';


// each span as "header … closer"
function blocks(source: string): string[] {
  return wordSpans(source, shell).map((s) => `${source.slice(s.headerStart, s.open + 1)} … ${source.slice(s.close, s.closeEnd)}`);
}

test('word blocks: if … fi, case … esac, for/while … do … done, nested', () => {
  const src = 'if [ -n "$a" ]; then\n  for x in y; do\n    run\n  done\nfi\ncase "$1" in\n  a) b ;;\nesac\nwhile read l\ndo\n  echo\ndone\n';
  assert.deepEqual(blocks(src), ['for x in y; do … done', 'if [ -n "$a" ]; then … fi', 'case "$1" in … esac', 'do … done']);
});

test('word blocks: a word counts only where a command starts, outside comments and strings', () => {
  assert.deepEqual(blocks('if a; then\n  echo done fi\n  # fi\n  echo "fi"\nfi\n'), ['if a; then … fi']);
});

test('word blocks: a closer drops the openers of other pairs above its own; one with none is passed over', () => {
  assert.deepEqual(blocks('done\nif a; then\n  for x in y; do\nfi\n'), ['if a; then … fi']);
});

test('word blocks: on one line the block is what follows the opener', () => {
  const src = 'if a; then b; fi\n';
  const [s] = wordSpans(src, shell);
  assert.equal(src.slice(s!.open + 1, s!.close), ' a; then b; ');
});

test('word blocks: a header line that ends in a bracket leaves the unit to the bracket', () => {
  assert.deepEqual(blocks('if a; then {\n  b\n}; fi\n'), []);
});

// three alike units, the change at the end of `deploy`; upstream moves them. In
// shell the unit has its closer (`fi`): the patch names `if …deploy…` and `fi` and follows it.
test('shell: generate names the unit and its closer; a moved unit takes the patch with it', async () => {
  const rows = await unitsProbe('shell');
  const gen = rows.find((r) => r.form === 'generate')!;
  assert.match(gen.pattern, /"deploy" \]; then .* fi/);
  assert.deepEqual(Object.fromEntries(gen.drifts), { none: 'ok', 'deploy-first': 'ok', 'deploy-after-lint': 'ok', 'audit-after-deploy': 'ok' });
  assert.ok([...rows.find((r) => r.form === 'D')!.drifts.values()].every((o) => o !== 'WRONG'));
});

test('U1 shell: a comment over a unit, a new unit put between — refused or right', { todo: 'U1' }, async () => {
  const above = (await unitsProbe('shell')).find((r) => r.form === 'above')!;
  assert.notEqual(above.drifts.get('audit-between'), 'WRONG');
});
