import { makeAdapter } from '../make-adapter.ts';
import { isWordChar } from '../word.ts';
import { replaceWhitespaceOutsideStrings } from '../zones.ts';
import { literalZones } from '../syntax.ts';
import type { Syntax } from '../syntax.ts';
import type { Node } from '../treesitter.ts';
import type { BlockOf } from '../block-spans.ts';

// The record of the language (`lang/syntax.ts`): comments, strings, pairs.
export const syntax: Syntax = {
  lineComments: [],
  blockComments: [['<!--', '-->']],
  strings: [
    { open: '<![CDATA[', close: ']]>', multiline: true, opaque: true },
    { open: /(?<==\s*)"/, close: '"', multiline: true },
    { open: /(?<==\s*)'/, close: "'", multiline: true },
  ],
  // an opening and a closing tag of one name: the strict reading locks them
  pairs: [{ kind: 'tag' }],
};

const STRINGS = literalZones(syntax, 'canon');

export function normalize(raw: string): string {
  return replaceWhitespaceOutsideStrings(raw, STRINGS, (ws, off) =>
    off > 0 && isWordChar(raw[off - 1]!) && isWordChar(raw[off + ws.length] ?? '')
      ? ' '
      : '',
  );
}

const xmlBlockOf: BlockOf = (node: Node) => {
  if (node.type !== 'element') return null;
  const start = node.firstChild;
  const end = node.lastChild;
  if (start === null || end === null || start.type !== 'STag' || end.type !== 'ETag') return null;
  const gt = start.lastChild;
  if (gt === null || gt.type !== '>') return null;
  return { open: gt.startIndex, close: end.startIndex, closeEnd: end.endIndex, headerStart: start.startIndex };
};

export const xmlAdapter = makeAdapter({
  name: 'xml',
  grammar: {
    file: 'tree-sitter-xml.wasm',
    package: '@tree-sitter-grammars/tree-sitter-xml',
    version: '0.7.0',
    sha256: '9950327f8542a3d563fe4192aa05986a53e6fd6adca518cbb1a1699cbc8970ad',
  },
  extensions: ['.xml', '.plist'],
  normalize,
  syntax,
  blockOf: xmlBlockOf,
});
