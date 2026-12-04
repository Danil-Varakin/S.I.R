import type { MatchPattern, Gap, Literal } from './ast.ts';
import type { BlockSpan, SourceMap } from '../lang/source-map.ts';
import { isWordChar } from '../lang/word.ts';
import { MatchError, AmbiguityError } from './errors.ts';
import { finish } from './steps.ts';

export interface LocatedMark {
  pos: number;
  side: 'left' | 'right';
}

export interface Landed {
  readonly step: number;
  readonly pos: number;
  readonly len: number;
}

export interface MatchMarks {
  insert: LocatedMark;
  replaceEnd?: LocatedMark;
  landed: readonly Landed[];
  // with `MatchOptions.derivations`: every way the pattern reaches this edit, up to that many
  derivations?: readonly (readonly Landed[])[];
}

// For a check, not for `apply`: `derivations` > 0 keeps every derivation of the edit found —
// every way the steps of the pattern reach it — up to that many. An obligation that worked no
// longer cuts the search short, and the search past it only adds derivations of edits already
// found: such an obligation is taken with no alternative, so it never makes a second edit.
export interface MatchOptions {
  readonly derivations?: number;
}

interface Marks {
  insert?: LocatedMark;
  replaceEnd?: LocatedMark;
}

type Search = boolean | (() => Search);

function resume(search: () => Search, next: (found: boolean) => Search): Search {
  const found = search();
  return typeof found === 'function' ? () => resume(found, next) : next(found);
}

function landedOf(last: Matched | null): Landed[] {
  const out: Landed[] = [];
  for (let m = last; m !== null; m = m.prev) out.push({ step: m.step, pos: m.pos, len: m.len });
  return out.reverse();
}

export function matchPattern(
  pattern: MatchPattern,
  map: SourceMap,
  normalize: (raw: string) => string,
  options: MatchOptions = {},
): MatchMarks {
  return finish(matchSteps(pattern, map, normalize, undefined, options));
}

export function* matchSteps(
  pattern: MatchPattern,
  map: SourceMap,
  normalize: (raw: string) => string,
  pause: (() => boolean) | undefined,
  options: MatchOptions = {},
): Generator<void, MatchMarks, void> {
  const cap = options.derivations ?? 0;
  let collectOnly = 0;
  const steps = pattern.steps;
  const eof = map.eof;

  const normCache = new Map<Literal, string>();
  const normOf = (lit: Literal): string => {
    let n = normCache.get(lit);
    if (n === undefined) {
      n = normalize(lit.raw);
      normCache.set(lit, n);
    }
    return n;
  };

  // A block whose opener and closer the pattern both names is locked: the
  // literals between them stay inside it, and the closer lands exactly on its end. Which signs
  // of a literal open and close a block, and of which pair, the map says by the reading of its
  // language; here they are only paired — a closer takes the nearest opener of its pair still
  // open in the literals before it, a closer with none is passed over, a pair inside one
  // literal locks nothing. An opener with no closer named orders the pattern and locks nothing.
  const closerStepOf = new Map<string, number>();
  if (map.literalPairs !== undefined) {
    const open: { step: number; off: number; kind: number }[] = [];
    steps.forEach((st, i) => {
      if (st.anchor.target !== 'literal') return;
      for (const sign of map.literalPairs!(st.anchor.literal.raw, normOf(st.anchor.literal))) {
        if (sign.open) {
          open.push({ step: i, off: sign.off, kind: sign.kind });
          continue;
        }
        let j = open.length - 1;
        while (j >= 0 && open[j]!.kind !== sign.kind) j--;
        if (j < 0) continue;
        if (open[j]!.step !== i) closerStepOf.set(`${open[j]!.step}:${open[j]!.off}`, i);
        open.length = j;
      }
    });
  }
  // a locked block: where it opens and closes in the file, and the step that names its closer
  type Lock = { readonly open: number; readonly close: number; readonly k: number };
  const fits = (i: number, p: number, len: number, locks: readonly Lock[]): boolean =>
    locks.every((L) => (i < L.k ? p + len <= L.close : i === L.k ? p <= L.close && L.close < p + len : true));
  // the pair of the closer that ends a block at `close`; -1 for a block with no closing sign
  const kindAt = (close: number): number => map.closerKindAt?.(close) ?? -1;

  const edits = new Map<string, MatchMarks>();
  let stop = false;
  let deepestPos = -1;
  let deepestStep = 0;
  let deepestAnchor: string | undefined;
  let deepestMatched: Matched | null = null;
  const recordDeepest = (pos: number, i: number, anchor: string | undefined, last: Matched | null): void => {
    if (pos > deepestPos) {
      deepestPos = pos;
      deepestStep = i;
      deepestAnchor = anchor;
      deepestMatched = last;
    }
  };
  const enclosingCache = new Map<number, BlockSpan[]>();
  const enclosing = (p: number): BlockSpan[] => {
    let spans = enclosingCache.get(p);
    if (spans === undefined) {
      spans = map.enclosing(p);
      enclosingCache.set(p, spans);
    }
    return spans;
  };

  const advance = (
    norm: string,
    A: number,
    stack: readonly number[],
    i: number,
    locks: readonly Lock[],
  ): { pos: number; stack: number[]; locks: Lock[] } => {
    const B = A + norm.length;
    const s = stack.slice();
    while (s[s.length - 1]! >= A && s[s.length - 1]! < B) s.pop();
    const entered = enclosing(B).filter((sp) => sp.open >= A);
    for (let k = entered.length - 1; k >= 0; k--) s.push(entered[k]!.close);
    const l = locks.filter((L) => L.k !== i);
    for (const sp of entered) {
      const k = closerStepOf.get(`${i}:${sp.open - A}`);
      if (k !== undefined) l.push({ open: sp.open, close: sp.close, k });
    }
    return { pos: B, stack: s, locks: l };
  };

  const isCloser = (p: number, len: number): boolean =>
    enclosing(p).some((s) => s.close < p + len);

  const closedTogether = (overdue: readonly number[], p: number, len: number): boolean => {
    if (map.hasImplicitBlocks === false || !overdue.every((c) => map.endsImplicitBlock(c))) return false;
    const closed = enclosing(p).filter((s) => s.close < p + len && s.closeEnd === undefined);
    return overdue.every((c) => closed.some((s) => s.open < c));
  };

  const applySide = (marks: Marks, gap: Gap, side: 'left' | 'right', at: number): Marks => {
    let m = marks;
    if (gap.insert !== undefined && gap.insert.side === side) m = { ...m, insert: { pos: at, side } };
    if (gap.replaceEnd !== undefined && gap.replaceEnd.side === side) m = { ...m, replaceEnd: { pos: at, side } };
    return m;
  };

  const wordGapAt = (i: number, pos: number, norm: string): boolean => {
    const prev = i > 0 ? steps[i - 1]!.anchor : undefined;
    if (prev === undefined || prev.target !== 'literal') return false;
    const before = normOf(prev.literal);
    return isWordChar(before[before.length - 1]!) && isWordChar(norm[0]!) && map.matchesAt(' ', pos);
  };

  const recordFull = (m: Marks, last: Matched | null): void => {
    const key = `${m.insert!.pos}|${m.replaceEnd?.pos}`;
    if (cap === 0) {
      edits.set(key, { ...m, landed: landedOf(last) } as MatchMarks);
    } else {
      if (collectOnly > 0 && !edits.has(key)) return;
      const kept = (edits.get(key)?.derivations ?? []) as (readonly Landed[])[];
      if (kept.length < cap) kept.push(landedOf(last));
      edits.set(key, { ...m, landed: landedOf(last), derivations: kept } as MatchMarks);
    }
    if (edits.size >= 2) stop = true;
  };

  const walk = (i: number, pos: number, stack: number[], marks: Marks, last: Matched | null, locks: Lock[]): Search => {
    if (i === steps.length) {
      if (pos !== eof) {
        recordDeepest(pos, i, undefined, last);
        return false;
      }
      recordFull(marks, last);
      return true;
    }

    const { gap, anchor } = steps[i]!;
    const mL = applySide(marks, gap, 'left', pos);

    if (anchor.target === 'eof') {
      if (gap.mode.op === 'skipAny') {
        const mR = applySide(mL, gap, 'right', eof);
        return walk(i + 1, eof, stack, mR, last, locks);
      }
      return walk(i + 1, pos, stack, mL, last, locks);
    }

    const literal = anchor.literal;
    const norm = normOf(literal);

    if (gap.mode.op === 'tight') {
      let at = wordGapAt(i, pos, norm) ? pos + 1 : pos;
      // where the canon keeps line ends, a tight gap between two lines of the pattern passes
      // them, as it passes the whitespace a canon drops; the next literal then meets the line
      // with its own indentation
      if (map.canonKeepsLines === true && !map.matchesAt(norm, at)) {
        let q = at;
        while (map.matchesAt('\n', q)) q++;
        if (q > at && map.matchesAt(norm, q)) at = q;
      }
      if (!map.matchesAt(norm, at) || !fits(i, at, norm.length, locks)) {
        recordDeepest(pos, i, anchor.literal.raw, last);
        return false;
      }
      const adv = advance(norm, at, stack, i, locks);
      return walk(i + 1, adv.pos, adv.stack, mL, { text: anchor.literal.raw, pos: at, len: norm.length, step: i, prev: last }, adv.locks);
    }

    const W = stack[stack.length - 1] ?? -1;
    let obligation = W >= pos && map.matchesAt(norm, W) && fits(i, W, norm.length, locks);
    if (obligation && map.hasImplicitBlocks !== false) {
      const left = stack.filter((c) => c < W && map.endsImplicitBlock(c));
      obligation = left.length === 0 || closedTogether(left, W, norm.length);
    }
    if (obligation) {
      const mR = applySide(mL, gap, 'right', W);
      const adv = advance(norm, W, stack, i, locks);
      const found = walk(i + 1, adv.pos, adv.stack, mR, { text: anchor.literal.raw, pos: W, len: norm.length, step: i, prev: last }, adv.locks);
      return typeof found === 'function' ? () => resume(found, afterObligation) : afterObligation(found);
    }
    return searchOn(false);

    function afterObligation(found: boolean): Search {
      if (found && cap === 0) return true;
      if (stop) return edits.size > 0;
      if (!found) return searchOn(false);
      collectOnly++;
      const result = searchOn(true);
      return typeof result === 'function' ? () => resume(result, afterSearch) : afterSearch(result);
    }

    function afterSearch(found: boolean): boolean {
      collectOnly--;
      return found;
    }

    function searchOn(
      obligationHeld: boolean,
      from = pos,
      found = false,
      sawCandidate = false,
    ): Search {
      for (const p of from <= eof ? map.occurrences(norm, from, eof) : []) {
        if (pause?.() === true) return () => searchOn(obligationHeld, p, found, sawCandidate);
        if (obligation && p === W) continue;
        if (!fits(i, p, norm.length, locks)) {
          // the occurrences only grow: past the end of a locked block nothing later fits either
          if (locks.some((L) => (i < L.k && p + norm.length > L.close) || (i === L.k && p > L.close))) break;
          continue;
        }
        let open = stack;
        if (isCloser(p, norm.length) && stack.some((c) => c < p)) {
          let overdue = stack.filter((c) => c < p);
          // a block with no closing sign that the literal ends, opened by the pattern: a bracket
          // of another pair overdue inside it is one this end could never close — no escape
          const own = enclosing(p).filter((s) => s.close < p + norm.length && stack.includes(s.close) && map.endsImplicitBlock(s.close));
          overdue = overdue.filter((c) => !own.some((s) => s.open < c && kindAt(s.close) !== kindAt(c)));
          // the literal is the named closer of a locked block: what it passed inside is no escape
          const mine = locks.filter((L) => L.k === i);
          overdue = overdue.filter((c) => !mine.some((L) => L.open < c && c < p));
          if (overdue.length > 0 && !closedTogether(overdue, p, norm.length)) continue;
          open = stack.filter((c) => c >= p);
        }
        sawCandidate = true;
        const mR = applySide(mL, gap, 'right', p);
        const adv = advance(norm, p, open, i, locks);
        const result = walk(i + 1, adv.pos, adv.stack, mR, { text: literal.raw, pos: p, len: norm.length, step: i, prev: last }, adv.locks);
        if (typeof result === 'function') return () => resume(result, (matched) =>
          stop ? edits.size > 0 : searchOn(obligationHeld, p + 1, found || matched, true));
        if (result) found = true;
        if (stop) return edits.size > 0;
      }
      if (!found && !sawCandidate && !obligation) recordDeepest(pos, i, literal.raw, last);
      return found || obligationHeld;
    }
  };

  if (pause?.() === true) yield;
  let search = walk(0, 0, [], {}, null, []);
  while (typeof search === 'function') {
    yield;
    search = search();
  }

  if (edits.size === 0) throw noMatch();
  if (edits.size >= 2) {
    const positions = [...edits.values()].map((m) => map.toOriginalPos(m.insert.pos, m.insert.side));
    const ends = [...edits.values()].map(({ replaceEnd: e }) => (e === undefined ? undefined : map.toOriginalPos(e.pos, e.side)));
    throw new AmbiguityError(
      'ambiguous match: the pattern fits in more than one place — add context',
      positions,
      ends,
    );
  }
  return [...edits.values()][0]!;

  function noMatch(): MatchError {
    const ranPastEnd = deepestStep >= steps.length;
    const detail: {
      totalSteps: number;
      origPos?: number;
      anchorText?: string;
      matchedText?: string;
      matchedPos?: number;
      hint?: string;
    } = { totalSteps: steps.length, origPos: map.toOriginalPos(deepestPos, 'right') };
    if (deepestAnchor !== undefined) detail.anchorText = deepestAnchor;
    const matched: Matched | null = deepestMatched;
    if (matched !== null) {
      detail.matchedText = matched.text;
      detail.matchedPos = map.toOriginalPos(matched.pos, 'right');
    }
    if (ranPastEnd) {
      detail.hint =
        'the pattern requires the file to END here: a match block that stops without a ' +
        'trailing `...` describes the file to its last character. Add `...` at the end.';
    }
    return new MatchError(
      ranPastEnd
        ? 'no match: the pattern ran out of steps while the file went on'
        : 'no match: the pattern did not fit the file',
      deepestPos,
      deepestStep,
      detail,
    );
  }
}

interface Matched {
  readonly text: string;
  readonly pos: number;
  readonly len: number;
  readonly step: number;
  readonly prev: Matched | null;
}
