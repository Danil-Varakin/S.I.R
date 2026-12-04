// Blocks a format opens and closes with words: `if` … `fi`, `case` … `esac`, `do` … `done`.
// The words are the pairs `word` of the record of the language (`syntax.ts`); this module is the
// mechanism only and names none. A word counts only outside comments and strings, and only where
// its pair says (`after`: where a command starts in shell — `echo done` closes nothing).
//
// The block is what follows its header line; the header is that line (`for x in y; do`), the
// closer is the closing word. A closer meets the nearest opener of its pair still open; openers of
// other pairs above it are dropped, as a closing bracket drops them (`make-text-adapter.ts`). A
// closer with no opener of its pair is passed over. Pairs that share a closer are one pair.
//
// The same reading serves the pattern (`literal-pairs.ts`): where a literal holds an opener and
// the end of its header line, the opener stands where the map opens the block.
import { stringZones, inZone } from './zones.ts';
import type { Zone } from './zones.ts';
import { literalZones, signPairs } from './syntax.ts';
import type { Syntax } from './syntax.ts';
import { isWordChar } from './word.ts';

export interface WordSpan {
  readonly open: number;
  readonly close: number;
  readonly closeEnd: number;
  readonly headerStart: number;
}

export interface Word {
  readonly at: number;
  readonly end: number;
  readonly open: boolean;
  // the pair: the index in `syntax.pairs` of the first word pair with this closer
  readonly kind: number;
}

// The words of the pairs in `text`, in order, outside `zones`.
export function wordsIn(text: string, syntax: Syntax, zones: readonly Zone[]): Word[] {
  const pairs = syntax.pairs.map((p, i) => ({ p, i })).filter(({ p }) => p.kind === 'word');
  if (pairs.length === 0) return [];
  const kindOf = (close: string): number => pairs.find(({ p }) => p.kind === 'word' && p.close === close)!.i;
  const out: Word[] = [];
  for (let i = 0; i < text.length; i++) {
    for (const { p } of pairs) {
      if (p.kind !== 'word') continue;
      const hit = wordAt(text, i, p.open) ? { w: p.open, open: true } : wordAt(text, i, p.close) ? { w: p.close, open: false } : null;
      if (hit === null || inZone(zones, i) || !counts(text, i, p.after)) continue;
      out.push({ at: i, end: i + hit.w.length, open: hit.open, kind: kindOf(p.close) });
      i += hit.w.length - 1;
      break;
    }
  }
  return out;
}

// Does the word `w` stand at `at`, as a whole word?
export function wordAt(text: string, at: number, w: string): boolean {
  if (!text.startsWith(w, at)) return false;
  if (isWordChar(w[0]!) && at > 0 && isWordChar(text[at - 1]!)) return false;
  return !(isWordChar(w[w.length - 1]!) && isWordChar(text[at + w.length] ?? ''));
}

function counts(text: string, at: number, after: string | undefined): boolean {
  if (after === undefined) return true;
  let k = at - 1;
  while (k >= 0 && (text[k] === ' ' || text[k] === '\t')) k--;
  return k < 0 || text[k] === '\n' || after.includes(text[k]!);
}

// Where the block an opener opens begins: the last sign of its header line, or the last of the
// opener's word when its closer follows on that line (`if x; then y; fi`); null when the header
// line ends in an opening bracket (`if x; then {`) — that bracket's block is the unit, under the
// same header. A comment or a string at the end of the line is not its end. `closer` is the
// position of its closer, or -1 when it is not known.
export function openOf(text: string, opener: Word, closer: number, openers: ReadonlySet<string>, zones: readonly Zone[]): number | null {
  const nl = text.indexOf('\n', opener.at);
  const lineEnd = nl === -1 ? text.length : nl;
  if (closer !== -1 && closer < lineEnd) return opener.end - 1;
  let end = lineEnd;
  while (end > opener.end && (/\s/.test(text[end - 1]!) || inZone(zones, end - 1))) end--;
  return openers.has(text[end - 1]!) ? null : end - 1;
}

export function wordSpans(source: string, syntax: Syntax): WordSpan[] {
  const zones = stringZones(source, literalZones(syntax, 'code'));
  const words = wordsIn(source, syntax, zones);
  if (words.length === 0) return [];
  const openers = new Set(signPairs(syntax, 'text').keys());
  const out: WordSpan[] = [];
  const stack: Word[] = [];
  for (const w of words) {
    if (w.open) {
      stack.push(w);
      continue;
    }
    let k = stack.length - 1;
    while (k >= 0 && stack[k]!.kind !== w.kind) k--;
    if (k < 0) continue;
    const opener = stack[k]!;
    stack.length = k;
    const open = openOf(source, opener, w.at, openers, zones);
    if (open !== null) out.push({ open, close: w.at, closeEnd: w.end, headerStart: lineStart(source, opener.at) });
  }
  return out;
}

// the first sign of the opener's line that is not a blank
function lineStart(source: string, at: number): number {
  let k = source.lastIndexOf('\n', at - 1) + 1;
  while (k < at && (source[k] === ' ' || source[k] === '\t')) k++;
  return k;
}
