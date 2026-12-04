import { makeAdapter } from '../make-adapter.ts';
import { isWordChar } from '../word.ts';
import { replaceWhitespaceOutsideStrings } from '../zones.ts';
import { literalZones, signPairs } from '../syntax.ts';
import type { Syntax } from '../syntax.ts';
import type { PreprocRules } from '../preproc-variants.ts';
import type { Node } from '../treesitter.ts';
import type { BlockOf, OrigSpan } from '../block-spans.ts';

// The record of the language (`lang/syntax.ts`): comments, strings, pairs.
export const syntax: Syntax = {
  lineComments: ['//'],
  blockComments: [['/*', '*/']],
  strings: [
    { open: /R"([^\s()\\]{0,16})\(/, close: (m) => `)${m[1] ?? ''}"`, multiline: true },
    { open: '"', close: '"', escape: '\\' },
    { open: /(?<![0-9a-fA-F])'|'(?![0-9a-fA-F])/, close: "'", escape: '\\' },
  ],
  pairs: [
    { kind: 'sign', open: '{', close: '}' },
    { kind: 'sign', open: '(', close: ')' },
    { kind: 'sign', open: '[', close: ']' },
    { kind: 'sign', open: '<', close: '>', inText: false },
  ],
};

const STRINGS = literalZones(syntax, 'canon');

export function normalize(raw: string): string {
  return replaceWhitespaceOutsideStrings(raw, STRINGS, (ws, off) =>
    off > 0 && isWordChar(raw[off - 1]!) && isWordChar(raw[off + ws.length] ?? '')
      ? ' '
      : '',
  );
}

const PAIR = signPairs(syntax, 'tree');

function bracketPair(node: Node): { first: Node; last: Node } | null {
  if (!node.isNamed) return null;
  const first = node.firstChild;
  if (first === null) return null;
  const wantClose = PAIR.get(first.type);
  if (wantClose === undefined) return null;
  const last = node.lastChild;
  if (last === null || last.type !== wantClose) return null;
  return { first, last };
}

// The directives of conditional builds (`lang/preproc-variants.ts`).
export const preproc: PreprocRules = {
  open: /^[ \t]*#[ \t]*(?:if|ifdef|ifndef)\b/,
  middle: /^[ \t]*#[ \t]*(?:else|elif|elifdef|elifndef)\b/,
  otherwise: /^[ \t]*#[ \t]*else\b/,
  close: /^[ \t]*#[ \t]*endif\b/,
};

const cppBlockOf: BlockOf = (node: Node): OrigSpan | null => {
  const pair = bracketPair(node);
  if (pair === null) return null;
  const { first, last } = pair;
  const span: OrigSpan = { open: first.startIndex, close: last.startIndex, closeEnd: last.endIndex };
  const parent = node.parent;
  if (parent !== null && bracketPair(parent) === null && parent.startIndex < node.startIndex) {
    span.headerStart = parent.startIndex;
  }
  return span;
};

export const cppAdapter = makeAdapter({
  name: 'cpp',
  grammar: {
    file: 'tree-sitter-cpp.wasm',
    package: 'tree-sitter-cpp',
    version: '0.23.4',
    sha256: '174eb0deb75b2ec7881bcacda9f995648d8e683956e5c2267e69ab6dc503fcbf',
  },
  extensions: ['.cc', '.cpp', '.cxx', '.h', '.hpp', '.inc'],
  normalize,
  syntax,
  preproc,
  lines: {
    closers: ',;)]}',
    continues: '([{<,',
    resumes: ')]}>',
    continuation: '\\',
  },
  blockOf: cppBlockOf,
});
