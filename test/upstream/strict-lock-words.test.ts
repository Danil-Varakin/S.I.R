import { test } from 'node:test';
import assert from 'node:assert/strict';

import { adapterForLanguage } from '../../src/lang/adapter.ts';
import { applyAll } from '../../src/core/apply.ts';
import { parseSirFile } from '../../src/core/sir-parser.ts';

// blocks with no brackets: a block whose opener and closer a pattern
// names — words (`if` … `fi`), tags (`<div>` … `</div>`) — is locked as a block of brackets is:
// the literals between stay inside it, the closer lands on its end. A pattern that names one of
// the two lays as before. Each probe: the pattern names the opener of block `a`, a line that
// stands in block `b`, and a closer; the edit goes before that closer.

function patch(language: string, lines: readonly string[], payload: string): ReturnType<typeof parseSirFile> {
  return parseSirFile(`Sir: 2\n\n# match ${language}\n${lines.map((l) => `    ${l}`).join('\n')}\n# end\n# patch\n\n    ${payload}\n# end\n`);
}

function lay(language: string, base: string, lines: readonly string[], payload: string): string {
  try {
    return applyAll(base, patch(language, lines, payload), adapterForLanguage(language)).source;
  } catch (e) {
    return `(refused: ${(e as Error).name})`;
  }
}

interface Probe {
  readonly language: string;
  // block a, then block b: the line `inner` stands in b
  readonly base: string;
  readonly opener: string;
  readonly inner: string;
  readonly closer: string;
  readonly payload: string;
  // the base with `inner` moved into block a, and the result of the edit there
  readonly own: string;
  readonly ownWant: string;
  // where a pattern that names one of the two lands: the base with the edit in block b
  readonly inB: string;
}

const PROBES: Probe[] = [
  {
    language: 'shell',
    base: 'if [ -n "$a" ]; then\n  run a\nfi\nif [ -n "$b" ]; then\n  run x\nfi\n',
    opener: 'if [ -n "$a" ]; then',
    inner: '  run x',
    closer: 'fi',
    payload: '  extra',
    own: 'if [ -n "$a" ]; then\n  run x\nfi\nif [ -n "$b" ]; then\n  run b\nfi\n',
    ownWant: 'if [ -n "$a" ]; then\n  run x\n  extra\nfi\nif [ -n "$b" ]; then\n  run b\nfi\n',
    inB: 'if [ -n "$a" ]; then\n  run a\nfi\nif [ -n "$b" ]; then\n  run x\n  extra\nfi\n',
  },
  {
    language: 'html',
    base: '<div id="a">\n  <p>a</p>\n</div>\n<div id="b">\n  <p>x</p>\n</div>\n',
    opener: '<div id="a">',
    inner: '  <p>x</p>',
    closer: '</div>',
    payload: '  <p>extra</p>',
    own: '<div id="a">\n  <p>x</p>\n</div>\n<div id="b">\n  <p>b</p>\n</div>\n',
    ownWant: '<div id="a">\n  <p>x</p>\n  <p>extra</p>\n</div>\n<div id="b">\n  <p>b</p>\n</div>\n',
    inB: '<div id="a">\n  <p>a</p>\n</div>\n<div id="b">\n  <p>x</p>\n  <p>extra</p>\n</div>\n',
  },
  {
    language: 'xml',
    base: '<r>\n  <g id="a">\n    <s n="a"/>\n  </g>\n  <g id="b">\n    <s n="x"/>\n  </g>\n</r>\n',
    opener: '  <g id="a">',
    inner: '    <s n="x"/>',
    closer: '  </g>',
    payload: '    <s n="extra"/>',
    own: '<r>\n  <g id="a">\n    <s n="x"/>\n  </g>\n  <g id="b">\n    <s n="b"/>\n  </g>\n</r>\n',
    ownWant: '<r>\n  <g id="a">\n    <s n="x"/>\n    <s n="extra"/>\n  </g>\n  <g id="b">\n    <s n="b"/>\n  </g>\n</r>\n',
    inB: '<r>\n  <g id="a">\n    <s n="a"/>\n  </g>\n  <g id="b">\n    <s n="x"/>\n    <s n="extra"/>\n  </g>\n</r>\n',
  },
];

for (const p of PROBES) {
  test(`${p.language}: opener and closer named — the block is locked, a line of the next block is no way out`, async () => {
    await adapterForLanguage(p.language).init();
    const both = ['...', p.opener, '...', p.inner, '>>>', p.closer, '...'];
    assert.match(lay(p.language, p.base, both, p.payload), /^\(refused/);
    assert.equal(lay(p.language, p.own, both, p.payload), p.ownWant);
  });

  test(`${p.language}: only the opener or only the closer named — lays as before`, async () => {
    await adapterForLanguage(p.language).init();
    assert.equal(lay(p.language, p.base, ['...', p.opener, '...', p.inner, '>>>', '...'], p.payload), p.inB);
    assert.equal(lay(p.language, p.base, ['...', p.inner, '>>>', p.closer, '...'], p.payload), p.inB);
  });
}

// Objective-C: `@implementation` … `@end` are pairs of its record, but its map has no such block
// (the tree gives brackets only) — nothing to lock, the pattern lays as before
test('objc: `@implementation … @end` named — no block of the map, lays as before', async () => {
  const base = '@implementation A\n- (void)a {}\n@end\n@implementation B\n- (void)x {}\n@end\n';
  await adapterForLanguage('objc').init();
  assert.equal(
    lay('objc', base, ['...', '@implementation A', '...', '- (void)x {}', '>>>', '@end', '...'], '- (void)extra {}'),
    base.replace('- (void)x {}\n', '- (void)x {}\n- (void)extra {}\n'),
  );
});
