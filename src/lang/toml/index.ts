import { makeTextAdapter } from '../make-text-adapter.ts';
import { isWordChar } from '../word.ts';
import { replaceWhitespaceOutsideStrings } from '../zones.ts';
import { literalZones } from '../syntax.ts';
import type { Syntax } from '../syntax.ts';

// The record of the language (`lang/syntax.ts`): comments, strings, pairs.
export const syntax: Syntax = {
  lineComments: ['#'],
  blockComments: [],
  strings: [
    { open: '"""', close: '"""', escape: '\\', multiline: true },
    { open: "'''", close: "'''", multiline: true },
    { open: '"', close: '"', escape: '\\' },
    { open: "'", close: "'" },
  ],
  pairs: [
    { kind: 'sign', open: '(', close: ')' },
    { kind: 'sign', open: '[', close: ']' },
    { kind: 'sign', open: '{', close: '}' },
  ],
};

const ZONES = literalZones(syntax, 'canon');

export function normalize(raw: string): string {
  return replaceWhitespaceOutsideStrings(raw, ZONES, (ws, off) =>
    off > 0 && isWordChar(raw[off - 1]!) && isWordChar(raw[off + ws.length] ?? '')
      ? ' '
      : '',
  );
}

export const tomlAdapter = makeTextAdapter({
  name: 'toml',
  extensions: ['.toml'],
  normalize,
  syntax,
  lines: {
    closers: ',)]}',
    continues: '([{,',
    resumes: ')]}',
  },
  endsStatement: ';,{}',
});
