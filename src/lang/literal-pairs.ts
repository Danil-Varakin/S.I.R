// Which signs of a pattern literal open or close a block, and of which pair — read by the
// record of the language (`syntax.ts`). The mechanism only: no sign of any language is named
// here. The matcher asks it through the adapter (`LanguageAdapter.literalPairs`,
// `closerKindAt`) and names no sign either.
//
// The literal is read as written, before the canon: the canon has no line ends, and without
// them the end of a line comment cannot be seen. A line comment runs to the end of its line,
// a block comment to its closer, a string to its own quote — over line ends too: a pattern
// literal is a piece of a file, and a string it opens may close on its next line. A sign in a
// comment or a string is no sign. The signs of the canon's text are matched to those of the
// written text by their order: the canon changes nothing but whitespace.
//
// Besides signs, the pairs of words and of tags. A word opener stands where the
// map opens its block — the end of its header line, read by `word-blocks.ts` — so a literal
// that holds the opener and that line's end names the block. A tag opener stands at the `>` of
// its start tag, a tag closer at the `<` of its end tag; tags of one name are one pair. An opener
// whose header or start tag the literal cuts off stands at its own first sign: it names no block
// (no block opens there) and locks nothing, but it is still the opener its closer pairs with —
// else the closer of an inner block would pair with an outer opener of its kind. Their offsets in
// the canon are found by the signs that are not blanks.
import { literalZones, signPairs } from './syntax.ts';
import type { Syntax } from './syntax.ts';
import { stringZones, inZone } from './zones.ts';
import type { StringRule, Zone } from './zones.ts';
import { openOf, wordAt, wordsIn } from './word-blocks.ts';

export interface LiteralPair {
  // the offset of the sign in the canon of the literal
  readonly off: number;
  readonly open: boolean;
  // the pair it belongs to: its index in `syntax.pairs`; a tag, one number past them for each name
  readonly kind: number;
}

// The pairs of single signs that plain text can pair, sign → [pair index, opens].
function signsOf(syntax: Syntax): Map<string, { kind: number; open: boolean }> {
  const out = new Map<string, { kind: number; open: boolean }>();
  syntax.pairs.forEach((p, kind) => {
    if (p.kind !== 'sign' || p.inText === false) return;
    out.set(p.open, { kind, open: true });
    out.set(p.close, { kind, open: false });
  });
  return out;
}

// The zones of a literal: those of the record, every string running over line ends.
function literalReading(syntax: Syntax): StringRule[] {
  const strings = new Set(syntax.strings);
  return literalZones(syntax, 'code').map((r) => (strings.has(r) ? { ...r, multiline: true } : r));
}

export function literalPairs(raw: string, norm: string, syntax: Syntax): LiteralPair[] {
  const signs = signsOf(syntax);
  const zones = stringZones(raw, literalReading(syntax));
  const out = signPairsIn(raw, norm, signs, zones);
  const more = [...wordPairsIn(raw, syntax, zones), ...tagPairsIn(raw, syntax, zones)];
  if (more.length === 0) return out;
  const canonOf = canonOffsets(raw, norm);
  for (const m of more) {
    const off = canonOf(m.raw);
    if (off !== -1) out.push({ off, open: m.open, kind: m.kind });
  }
  return out.sort((a, b) => a.off - b.off);
}

function signPairsIn(raw: string, norm: string, signs: ReturnType<typeof signsOf>, zones: readonly Zone[]): LiteralPair[] {
  const code: boolean[] = [];
  for (let o = 0; o < raw.length; o++) if (signs.has(raw[o]!)) code.push(!inZone(zones, o));
  const out: LiteralPair[] = [];
  let nth = 0;
  for (let off = 0; off < norm.length; off++) {
    const sign = signs.get(norm[off]!);
    if (sign === undefined) continue;
    if (code[nth++] !== true) continue;
    out.push({ off, open: sign.open, kind: sign.kind });
  }
  return out;
}

// The pair whose closer stands at `at` in `text`, or -1.
export function closerKindAt(text: string, at: number, syntax: Syntax): number {
  const sign = signsOf(syntax).get(text[at] ?? '');
  if (sign !== undefined) return sign.open ? -1 : sign.kind;
  return wordOrTagCloserAt(text, at, syntax);
}

function wordOrTagCloserAt(text: string, at: number, syntax: Syntax): number {
  for (const [i, p] of syntax.pairs.entries()) {
    if (p.kind === 'word' && wordAt(text, at, p.close)) return syntax.pairs.findIndex((q) => q.kind === 'word' && q.close === p.close);
    if (p.kind === 'tag' && text.startsWith('</', at)) {
      const name = /^<\/([A-Za-z_][\w:.-]*)/.exec(text.slice(at, at + 200));
      if (name !== null) return tagKind(syntax, i, name[1]!);
    }
  }
  return -1;
}

interface Found {
  readonly raw: number;
  readonly open: boolean;
  readonly kind: number;
}

// the words of a literal: an opener where its block opens, a closer at its first sign
function wordPairsIn(raw: string, syntax: Syntax, zones: readonly Zone[]): Found[] {
  const words = wordsIn(raw, syntax, zones);
  if (words.length === 0) return [];
  const openers = new Set(signPairs(syntax, 'text').keys());
  const out: Found[] = [];
  for (const [n, w] of words.entries()) {
    if (!w.open) {
      out.push({ raw: w.at, open: false, kind: w.kind });
      continue;
    }
    const closer = words.slice(n + 1).find((x) => !x.open && x.kind === w.kind);
    out.push({ raw: openOf(raw, w, closer?.at ?? -1, openers, zones) ?? w.at, open: true, kind: w.kind });
  }
  return out;
}

// the tags of a literal: a start tag at its `>` (not one that closes itself), an end tag at its `<`
function tagPairsIn(raw: string, syntax: Syntax, zones: readonly Zone[]): Found[] {
  const rule = syntax.pairs.findIndex((p) => p.kind === 'tag');
  if (rule === -1) return [];
  const out: Found[] = [];
  for (let i = raw.indexOf('<'); i !== -1; i = raw.indexOf('<', i + 1)) {
    if (inZone(zones, i)) continue;
    const m = /^<(\/?)([A-Za-z_][\w:.-]*)/.exec(raw.slice(i, i + 200));
    if (m === null) continue;
    if (m[1] === '/') {
      out.push({ raw: i, open: false, kind: tagKind(syntax, rule, m[2]!) });
      continue;
    }
    let j = i + m[0].length;
    while (j < raw.length && (raw[j] !== '>' || inZone(zones, j))) j++;
    if (j >= raw.length) out.push({ raw: i, open: true, kind: tagKind(syntax, rule, m[2]!) });
    else if (raw[j - 1] !== '/') out.push({ raw: j, open: true, kind: tagKind(syntax, rule, m[2]!) });
  }
  return out;
}

// one pair number for each tag name, kept per record: past the indices of `syntax.pairs`
const TAGS = new WeakMap<Syntax, Map<string, number>>();
function tagKind(syntax: Syntax, _rule: number, name: string): number {
  let names = TAGS.get(syntax);
  if (names === undefined) TAGS.set(syntax, (names = new Map()));
  let k = names.get(name);
  if (k === undefined) names.set(name, (k = syntax.pairs.length + names.size));
  return k;
}

// the offset in the canon of a sign of the written literal that is not a blank: the canon changes
// nothing but blanks, so the n-th sign that is not one is the same sign in both; -1 for a blank
function canonOffsets(raw: string, norm: string): (at: number) => number {
  const nth: number[] = [];
  for (let o = 0; o < norm.length; o++) if (!/\s/.test(norm[o]!)) nth.push(o);
  return (at) => {
    if (/\s/.test(raw[at] ?? ' ')) return -1;
    let n = 0;
    for (let o = 0; o < at; o++) if (!/\s/.test(raw[o]!)) n++;
    return nth[n] ?? -1;
  };
}

// The two questions for one language, with the answers for a literal kept: the matcher asks
// them of the same literal again and again. The memory is bounded — a service lives long and
// sees every patch — and starts over when full.
const KEPT = 4096;

export function literalReader(syntax: Syntax): {
  literalPairs(raw: string, norm: string): readonly LiteralPair[];
  closerKindAt(text: string, at: number): number;
} {
  const memo = new Map<string, readonly LiteralPair[]>();
  const signs = signsOf(syntax);
  return {
    literalPairs(raw: string, norm: string): readonly LiteralPair[] {
      const key = `${raw}\u0000${norm}`;
      let got = memo.get(key);
      if (got === undefined) {
        got = literalPairs(raw, norm, syntax);
        if (memo.size >= KEPT) memo.clear();
        memo.set(key, got);
      }
      return got;
    },
    closerKindAt(text: string, at: number): number {
      const sign = signs.get(text[at] ?? '');
      if (sign !== undefined) return sign.open ? -1 : sign.kind;
      return wordOrTagCloserAt(text, at, syntax);
    },
  };
}
