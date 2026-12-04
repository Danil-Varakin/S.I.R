// The record of a language: what in its text is a comment, what is a string, and what opens
// and closes a block. Each language has one, in its own folder (`syntax` in
// `lang/<language>/index.ts`), and every reader here takes it — the canon, the edges of a
// line, the brackets of a build of `#if`, the blocks of a format read as text. This module
// is the mechanism only: it names no sign of any language.
import { stringZones } from './zones.ts';
import type { StringRule } from './zones.ts';

// Where a comment or a string starts: a fixed text, or a pattern tried at the position
// (the `#` of shell is a comment only at the start of a word).
export type Opener = string | RegExp;

// What opens a block and what closes it.
//   sign — one sign each, `(` and `)`; `inText: false` when only the grammar's tree pairs it
//          and plain text cannot: the `<` of a template is also less-than;
//   word — a word each, `if` … `fi`, `@implementation` … `@end`; `after` — the signs after
//          which the word counts, besides the start of a line (shell: where a command starts);
//          none — it counts anywhere. Pairs that share their closer (`@interface`, `@protocol`,
//          `@implementation` … `@end`) are one pair for a closer;
//   tag  — an opening and a closing tag of one name, `<div>` … `</div>`.
export type PairRule =
  | { readonly kind: 'sign'; readonly open: string; readonly close: string; readonly inText?: false }
  | { readonly kind: 'word'; readonly open: string; readonly close: string; readonly after?: string }
  | { readonly kind: 'tag' };

export interface Syntax {
  // a comment to the end of its line
  readonly lineComments: readonly Opener[];
  // a comment to its closer, over line ends too
  readonly blockComments: readonly (readonly [string, string])[];
  // strings, characters, raw strings, here-documents — whatever text is not code
  readonly strings: readonly StringRule[];
  readonly pairs: readonly PairRule[];
}

// The zones of a text that are not code, in the order they are tried at a position:
// comments to the end of a line, block comments, then strings.
//   canon — what the canon keeps as written: a string marked `canon: false` is read by the
//           canon as code (a here-document: its spacing is not kept);
//   code  — every zone, for a reader that asks which signs are code.
export function literalZones(syntax: Syntax, reader: 'canon' | 'code'): StringRule[] {
  return [
    ...syntax.lineComments.map((open): StringRule => ({ open, close: '\n', opaque: false })),
    ...syntax.blockComments.map(([open, close]): StringRule => ({ open, close, multiline: true, opaque: false })),
    ...syntax.strings.filter((s) => reader === 'code' || s.canon !== false),
  ];
}

// The pairs of single signs, opener → closer: `tree` — every one, as the grammar's tree
// pairs them; `text` — only those plain text can pair.
export function signPairs(syntax: Syntax, where: 'tree' | 'text'): Map<string, string> {
  const out = new Map<string, string>();
  for (const p of syntax.pairs) {
    if (p.kind !== 'sign') continue;
    if (where === 'text' && p.inText === false) continue;
    out.set(p.open, p.close);
  }
  return out;
}

// Does `opener` start at `at` in `text`?
export function opensAt(text: string, at: number, opener: Opener): boolean {
  if (typeof opener === 'string') return text.startsWith(opener, at);
  const re = new RegExp(opener.source, opener.flags.includes('y') ? opener.flags : `${opener.flags}y`);
  re.lastIndex = at;
  return re.test(text);
}

// Does `text` hold a string of the record that goes on over a line end? Comments are read too,
// so a quote inside one opens nothing; a comment itself is no string.
export function multilineString(text: string, syntax: Syntax): boolean {
  const comment = (at: number): boolean =>
    syntax.lineComments.some((c) => opensAt(text, at, c)) || syntax.blockComments.some(([open]) => text.startsWith(open, at));
  return stringZones(text, literalZones(syntax, 'code')).some((z) => !comment(z.start) && text.slice(z.start, z.end).includes('\n'));
}
