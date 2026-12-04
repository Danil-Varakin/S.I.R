import { test } from 'node:test';
import assert from 'node:assert/strict';

import { adapterForLanguage } from '../../src/lang/adapter.ts';
import { applyAll } from '../../src/core/apply.ts';
import { parseSirFile } from '../../src/core/sir-parser.ts';

// the text of <script> is JavaScript, of <style> CSS. `lang/html` says
// so as data; the pipeline builds their maps by the registry and adds their blocks to the page's.

async function html() {
  const a = adapterForLanguage('html');
  await a.init();
  return a;
}

// the headers of the blocks of a page, as written
async function headers(source: string): Promise<string[]> {
  const a = await html();
  const map = a.buildMap(source);
  return map.blocksWithin(0, map.eof).map((s) => {
    const from = map.toOriginalPos(s.headerStart ?? s.open, 'right');
    return source.slice(from, map.toOriginalPos(s.open, 'right') + 1).replace(/\s+/g, ' ');
  });
}

test('the blocks of JavaScript in <script> and of CSS in <style> are blocks of the page', async () => {
  const page = '<div>\n<script>\nfunction deploy() {\n  run();\n}\n</script>\n<style>\n.panel {\n  padding: 0;\n}\n</style>\n</div>\n';
  const got = await headers(page);
  assert.ok(got.includes('<div>'), JSON.stringify(got));
  assert.ok(got.some((h) => h.startsWith('function deploy()')), JSON.stringify(got));
  assert.ok(got.some((h) => h.startsWith('.panel')), JSON.stringify(got));
});

test('a <script> of another type is no JavaScript — its text makes no blocks', async () => {
  const got = await headers('<script type="text/template">\nfunction deploy() {\n  run();\n}\n</script>\n');
  assert.ok(!got.some((h) => h.startsWith('function')), JSON.stringify(got));
  const module = await headers('<script type="module">\nfunction deploy() {\n  run();\n}\n</script>\n');
  assert.ok(module.some((h) => h.startsWith('function deploy()')), JSON.stringify(module));
});

const PAGE = (a: string, b: string): string =>
  `<script>\nfunction build() {\n  ${a}\n}\nfunction deploy() {\n  ${b}\n}\n</script>\n`;

test('inside <script> the strict reading locks `{ }` — a line of the next function is no way out', async () => {
  const a = await html();
  const patch = parseSirFile('Sir: 2\n\n# match html\n    ...\n    function build() {\n    ...\n      ship();\n    >>>\n    }\n    ...\n# end\n# patch\n\n      extra();\n# end\n');
  assert.throws(() => applyAll(PAGE('run();', 'ship();'), patch, a));
  assert.equal(applyAll(PAGE('ship();', 'run();'), patch, a).source, PAGE('ship();\n  extra();', 'run();'));
});

test('inside <script> a literal against the edges of a line is told by the rules of JavaScript', async () => {
  const a = await html();
  const map = a.buildMap('<script>\nif (cond) { go(); }\n</script>\n');
  const at = map.toCanonPos('<script>\n'.length);
  // `if (cond)` stands before ` {` on its line: an edge of the line in JavaScript (HTML has no rule)
  assert.notEqual(map.lineEdge(at, a.normalize('if (cond)').length, 'if (cond)', false, true), null);
});
