import { makeAdapter } from '../make-adapter.ts';
import { isWordChar } from '../word.ts';
import { replaceWhitespaceOutsideStrings } from '../zones.ts';
import { literalZones, signPairs } from '../syntax.ts';
import type { Syntax } from '../syntax.ts';
import type { Node } from '../treesitter.ts';
import type { BlockOf, OrigSpan } from '../block-spans.ts';

// The record of the language (`lang/syntax.ts`): comments, strings, pairs.
export const syntax: Syntax = {
  lineComments: ['//'],
  blockComments: [['/*', '*/']],
  strings: [
    { open: '"', close: '"', escape: '\\' },
    { open: /(?<![0-9a-fA-F])'|'(?![0-9a-fA-F])/, close: "'", escape: '\\' },
  ],
  pairs: [
    { kind: 'sign', open: '{', close: '}' },
    { kind: 'sign', open: '(', close: ')' },
    { kind: 'sign', open: '[', close: ']' },
    // the words of a class: no block of the map (its tree gives brackets only), so they lock
    // nothing until one is
    { kind: 'word', open: '@implementation', close: '@end' },
    { kind: 'word', open: '@interface', close: '@end' },
    { kind: 'word', open: '@protocol', close: '@end' },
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

const objcppBlockOf: BlockOf = (node: Node): OrigSpan | null => {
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

export const objcppAdapter = makeAdapter({
  name: 'objcpp',
  // Objective-C++: on no registry, the build is kept in git (vendor/tree-sitter-objcpp/README.md)
  grammar: {
    file: 'tree-sitter-objcpp.wasm',
    package: 'tree-sitter-objcpp',
    version: '0.1.0',
    sha256: '6d011c839f6fea47b55202bb64de3727193b23e67a8307f66325e22450c3b6dd',
    vendored: 'vendor/tree-sitter-objcpp/tree-sitter-objcpp.wasm',
  },
  extensions: ['.mm'],
  normalize,
  syntax,
  preproc: {
    open: /^[ \t]*#[ \t]*(?:if|ifdef|ifndef)\b/,
    middle: /^[ \t]*#[ \t]*(?:else|elif|elifdef|elifndef)\b/,
    otherwise: /^[ \t]*#[ \t]*else\b/,
    close: /^[ \t]*#[ \t]*endif\b/,
  },
  lines: {
    closers: ',;)]}',
    continues: '([{<,',
    resumes: ')]}>',
    continuation: '\\',
  },
  blockOf: objcppBlockOf,
});
