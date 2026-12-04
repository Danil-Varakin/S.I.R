import { makeTextAdapter } from '../make-text-adapter.ts';
import { replaceWhitespaceOutsideStrings } from '../zones.ts';
import { literalZones } from '../syntax.ts';
import type { Syntax } from '../syntax.ts';
import { indentSpans } from '../indent-units.ts';
import type { IndentRules } from '../indent-units.ts';

// The record of the language (`lang/syntax.ts`): comments, strings, pairs.
export const syntax: Syntax = {
  lineComments: [],
  blockComments: [],
  strings: [],
  pairs: [
    { kind: 'sign', open: '(', close: ')' },
    { kind: 'sign', open: '[', close: ']' },
    { kind: 'sign', open: '{', close: '}' },
  ],
};

const ZONES = literalZones(syntax, 'canon');

// A unit: a line and the lines deeper than it. Nothing else belongs to it.
const UNITS: IndentRules = {};

export function normalize(raw: string): string {
  return replaceWhitespaceOutsideStrings(raw, ZONES, (ws, off) => {
    if (off === 0) return ws.replace(/^\uFEFF/, '');
    const newline = ws.lastIndexOf('\n');
    if (newline !== -1) return ws.slice(0, newline + 1).replace(/[^\n]/g, '') + ws.slice(newline + 1);
    return off + ws.length === raw.length ? '' : ' ';
  });
}

export const textAdapter = makeTextAdapter({
  name: 'text',
  extensions: ['.txt'],
  normalize,
  syntax,
  canonKeepsLines: true,
  endsStatement: ';,{}',
  indentIsStructure: true,
  units: (source) => indentSpans(source, syntax, UNITS),
});
