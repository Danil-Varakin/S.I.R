import { makeTextAdapter } from '../make-text-adapter.ts';
import { replaceWhitespaceOutsideStrings } from '../zones.ts';
import { literalZones } from '../syntax.ts';
import type { Syntax } from '../syntax.ts';
import { indentSpans } from '../indent-units.ts';
import type { IndentRules } from '../indent-units.ts';

// The record of the language (`lang/syntax.ts`): comments, strings, pairs.
export const syntax: Syntax = {
  lineComments: [/(?<![^\s])#/],
  blockComments: [],
  strings: [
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

// A unit: a line and the lines deeper than it. The items of a sequence may stand on the
// indentation of the key they belong to — `steps:` and under it `- run: …`.
const UNITS: IndentRules = { sameIndent: { header: /:$/, child: /^-(\s|$)/ } };

// The indentation of a line stays as it is: in YAML it is the structure. A run of
// whitespace inside a line reads as one space, and a space is never dropped — `a: b` is a
// key and a value, `a:b` a plain string.
export function normalize(raw: string): string {
  return replaceWhitespaceOutsideStrings(raw, ZONES, (ws, off) => {
    if (off === 0) return ws.replace(/^\uFEFF/, '');
    const newline = ws.lastIndexOf('\n');
    if (newline !== -1) return ws.slice(0, newline + 1).replace(/[^\n]/g, '') + ws.slice(newline + 1);
    return off + ws.length === raw.length ? '' : ' ';
  });
}

export const yamlAdapter = makeTextAdapter({
  name: 'yaml',
  extensions: ['.yaml', '.yml'],
  normalize,
  syntax,
  canonKeepsLines: true,
  lines: {
    closers: ',)]}',
    continues: '([{,',
    resumes: ')]}',
  },
  endsStatement: ';,{}',
  indentIsStructure: true,
  units: (source) => indentSpans(source, syntax, UNITS),
});
