import { test } from 'node:test';
import assert from 'node:assert/strict';

import { adapterForLanguage } from '../../src/lang/adapter.ts';

// The adapter answers from the record of its language: a string over a line end is text whose
// lines are not code (core/indent.ts leaves such an insertion as written).
const CASES: [string, string, boolean][] = [
  ['python', 'log("""x""")\n', false],
  ['python', 'log("""one\ntwo""")\n', true],
  ['python', "x = '''one\n  two'''\n", true],
  ['python', 'a = 1  # don\'t\nb = "x"\n', false],
  ['python', 'a = 1  # """\nb = 2\n', false],
  ['yaml', "- msg: '''x'''\n- b: 2\n", false],
  ['yaml', 'a: "one\n  two"\n', false],
  ['text', 'say """one\ntwo"""\n', false],
  ['shell', 'cat <<EOF\none\nEOF\n', true],
  ['shell', 'echo "x" # it\'s\necho y\n', false],
  ['cpp', 'f(R"(one\ntwo)");\n', true],
  ['cpp', 'f(); /* one\ntwo */\n', false],
];

for (const [language, text, want] of CASES) {
  test(`syntax: ${language} — ${JSON.stringify(text)} ${want ? 'holds' : 'holds no'} string over a line end`, () => {
    assert.equal(adapterForLanguage(language).hasMultilineString?.(text), want);
  });
}
