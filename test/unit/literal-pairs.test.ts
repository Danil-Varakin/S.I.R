import { test } from 'node:test';
import assert from 'node:assert/strict';

import { adapterForLanguage } from '../../src/lang/adapter.ts';
import { syntax as cpp } from '../../src/lang/cpp/index.ts';

// The signs of a literal that are code, in the order of the canon, as the adapter reads them.
function codeSigns(language: string, raw: string): string {
  const a = adapterForLanguage(language);
  const norm = a.normalize(raw);
  return (a.literalPairs?.(raw, norm) ?? []).map((p) => norm[p.off]).join('');
}

test('literal: an apostrophe in a C++ comment opens no string — the brackets after it are code (rebase cases/957)', () => {
  const raw = [
    '  if (http_user_agent_settings_) {',
    "    // Only add default Accept-Language if the request didn't have it",
    '    // specified.',
    '    std::string accept_language =',
    '        http_user_agent_settings_->GetAcceptLanguage();',
    '    if (!accept_language.empty()) {',
  ].join('\n');
  assert.equal(codeSigns('cpp', raw), '(){()(()){');
});

test('literal: a TypeScript string that goes on to the next line holds its `}` (rebase cases/1128)', () => {
  const raw = [
    '<cr-feedback-buttons selected-option="${this.feedbackState_}"',
    '    @selected-option-changed="${',
    '        this.onFeedbackSelectedOptionChanged_}">',
  ].join('\n');
  assert.equal(codeSigns('typescript', raw), '');
});

test('literal: offsets are in the canon, and each sign says its pair and whether it opens', () => {
  const a = adapterForLanguage('cpp');
  const raw = 'f ( a ) {';
  const norm = a.normalize(raw);
  const pairs = a.literalPairs!(raw, norm);
  assert.deepEqual(pairs.map((p) => [norm[p.off], p.open]), [['(', true], [')', false], ['{', true]]);
  assert.equal(pairs[0]!.kind, pairs[1]!.kind);
  assert.notEqual(pairs[0]!.kind, pairs[2]!.kind);
  assert.equal(cpp.pairs[pairs[2]!.kind]!.kind, 'sign');
});

test('literal: C++ — a character literal and a digit separator are no brackets', () => {
  assert.equal(codeSigns('cpp', "char c = '}'; f(1'000) {"), '(){');
});

test('literal: C++ — a bracket in a block comment is none, and the comment may go on over a line end', () => {
  assert.equal(codeSigns('cpp', 'f(); /* {\n ( */ g('), '()(');
});

test('literal: `<` is paired by the grammar only — in a literal it is no bracket', () => {
  assert.equal(codeSigns('cpp', 'std::vector<int> v{1};'), '{}');
});

for (const [language, raw, want] of [
  // `if` opens where its header line ends, before the comment (`n` of `then`); `fi` closes it
  ['shell', 'if [ -d x ]; then  # { no block\n  a\nfi', '[]nf'],
  ['yaml', 'a: [1, 2]  # {x}', '[]'],
  ['toml', 'a = [1]  # {', '[]'],
  ['python', 'f(x)  # {', '()'],
] as const) {
  test(`literal: ${language} — \`#\` starts a comment, its brackets are none`, () => {
    assert.equal(codeSigns(language, raw), want);
  });
}

test('literal: shell — a `#` inside a word is no comment', () => {
  assert.equal(codeSigns('shell', 'echo a#{b}'), '{}');
});

test('literal: CSS — `//` is no comment, the brackets after it are code', () => {
  assert.equal(codeSigns('css', '.a { b: url(//x/y); }'), '{()}');
});

test('literal: HTML — no sign of its text is a bracket (`http://`, `(`, `{`); its blocks are tags', () => {
  assert.equal(codeSigns('html', '<a href="http://x">(see) {y}</a>'), '><');
});

test("literal: Rust — `'a` is a lifetime, not a string: the brackets after it are code", () => {
  assert.equal(codeSigns('rust', "fn f<'a>(x: &'a str) {"), '(){');
});

test('closer at a place of a file: the pair of a closer, none for an opener or another sign', () => {
  const a = adapterForLanguage('cpp');
  const text = 'f() { }';
  assert.equal(a.closerKindAt!(text, 2), cpp.pairs.findIndex((p) => p.kind === 'sign' && p.close === ')'));
  assert.equal(a.closerKindAt!(text, 6), cpp.pairs.findIndex((p) => p.kind === 'sign' && p.close === '}'));
  assert.equal(a.closerKindAt!(text, 4), -1);
  assert.equal(a.closerKindAt!(text, 0), -1);
});

// words and tags. An opener whose header or start tag the literal cuts off is
// still an opener — at its own first sign, where no block opens — so the closer of an inner block
// does not pair with an outer opener of its kind.
function pairsOf(language: string, raw: string): string {
  const a = adapterForLanguage(language);
  const norm = a.normalize(raw);
  return (a.literalPairs?.(raw, norm) ?? []).map((p) => `${p.open ? '+' : '-'}${norm[p.off]}`).join(' ');
}

test('literal: shell — `if` opens where its header line ends; one cut off opens at itself', () => {
  assert.equal(pairsOf('shell', 'if [ -n "$a" ]; then'), '+[ -] +n');
  assert.equal(pairsOf('shell', 'if ['), '+i +[');
  assert.equal(pairsOf('shell', 'for x in y; do\n  a\ndone'), '+o -d');
});

test('literal: HTML, XML — a start tag at its `>`, an end tag at its `<`, a cut start tag at its `<`', () => {
  assert.equal(pairsOf('html', '<div id="a">\n  <br>\n</div>'), '+> +> -<');
  assert.equal(pairsOf('xml', '<g id="a"/>\n<g'), '+<');
});
