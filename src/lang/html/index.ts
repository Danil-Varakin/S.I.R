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

const ELEMENTS = new Set(['element', 'script_element', 'style_element']);

// A language inside HTML: the text of `<script>` is JavaScript — when it has no `type`, or a
// type of script — and the text of `<style>` is CSS. Its blocks join the map of the page.
const EMBEDDED: Readonly<Record<string, string>> = { script_element: 'javascript', style_element: 'css' };
const SCRIPT_TYPE = /\btype\s*=\s*["']?([^"'\s>]+)/i;
const SCRIPT_TYPES = /^(text\/javascript|application\/javascript|module|text\/ecmascript)$/i;

function embeddedAt(node: Node): { language: string; from: number; to: number } | null {
  const language = EMBEDDED[node.type];
  if (language === undefined) return null;
  const start = node.firstChild;
  const text = node.namedChildren.find((c) => c.type === 'raw_text');
  if (start === null || text === undefined) return null;
  const type = SCRIPT_TYPE.exec(start.text)?.[1];
  if (language === 'javascript' && type !== undefined && !SCRIPT_TYPES.test(type)) return null;
  return { language, from: text.startIndex, to: text.endIndex };
}

const htmlBlockOf: BlockOf = (node: Node) => {
  if (!ELEMENTS.has(node.type)) return null;
  const start = node.firstChild;
  const end = node.lastChild;
  if (start === null || end === null || start.type !== 'start_tag' || end.type !== 'end_tag') return null;
  const gt = start.lastChild;
  if (gt === null || gt.type !== '>') return null;
  return { open: gt.startIndex, close: end.startIndex, closeEnd: end.endIndex, headerStart: start.startIndex };
};

export const htmlAdapter = makeAdapter({
  name: 'html',
  grammar: {
    file: 'tree-sitter-html.wasm',
    package: 'tree-sitter-html',
    version: '0.23.2',
    sha256: 'c48fcd82c7ea8bf943180088ba7f28c48b2bb5287874179168bf9d31e394cf85',
  },
  extensions: ['.html', '.htm'],
  normalize,
  syntax,
  blockOf: htmlBlockOf,
  embedded: { languages: ['javascript', 'css'], at: embeddedAt },
});
