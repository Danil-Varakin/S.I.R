// does a hunk have a derivation that lies wholly in its own text? A
// check of synthesis — not a rule of `apply`. Read by `test/unit/own-derivation.test.ts` (the
// goldens of `generate`) and by the bench case `rebase-own` (stand Р-В).
//
// The unit of an edit is the nearest block around its `>>>`, the brackets of a call or an index
// aside; for a replacement, the nearest block around both its ends. A literal of the pattern is
// its own when it lies inside the unit, or on the header or the closer of a block around the
// mark. Any other literal holds on to text the edit has nothing to do with: upstream changes that
// text, and the patch is refused or lands elsewhere. A literal that is only closing signs is
// told apart: a closer that did not land on its own bracket.
//
// The matcher keeps one derivation per edit; the check asks it for all of them, up to 2000 a hunk
// (`MatchOptions.derivations`), and looks for one with nothing foreign.
import { matchPattern } from '../src/core/matcher.ts';
import { planHunk } from '../src/core/apply.ts';
import { applyEdit } from '../src/core/patcher.ts';
import type { Hunk, SirFile } from '../src/core/ast.ts';
import type { LanguageAdapter, SourceMap } from '../src/lang/source-map.ts';

export const DERIVATIONS = 2000;

export interface Foreign {
  readonly kind: 'closer' | 'text';
  readonly line: number;
  readonly raw: string;
}

export interface HunkCheck {
  readonly foreign: readonly Foreign[];
  readonly derivations: number;
}

// the signs that open a call or an index, not a unit of code
const NOT_A_UNIT = new Set(['(', '[']);

export function foreignLiterals(hunk: Hunk, map: SourceMap, adapter: LanguageAdapter, source: string): HunkCheck {
  const marks = matchPattern(hunk.match, map, adapter.normalize, { derivations: DERIVATIONS });
  const ends = marks.replaceEnd === undefined ? null : new Set(map.enclosing(marks.replaceEnd.pos).map((s) => s.open));
  const around = map.enclosing(marks.insert.pos).filter((s) => ends === null || ends.has(s.open));
  const openSign = (open: number): string => source[map.toOriginalPos(open, 'right')] ?? '';
  const unit = around.find((s) => !NOT_A_UNIT.has(openSign(s.open)));
  const derivations = marks.derivations ?? [marks.landed];
  if (unit === undefined) return { foreign: [], derivations: derivations.length };
  const own = (p: number, len: number): boolean =>
    (p >= unit.open && p + len <= (unit.closeEnd ?? unit.close + 1)) ||
    around.some((s) => (p < s.open + 1 && p + len > (s.headerStart ?? s.open)) || (p < (s.closeEnd ?? s.close + 1) && p + len > s.close));
  let best: Foreign[] | null = null;
  for (const landed of derivations) {
    const out: Foreign[] = [];
    for (const l of landed) {
      if (own(l.pos, l.len)) continue;
      const anchor = hunk.match.steps[l.step]!.anchor;
      const raw = anchor.target === 'literal' ? anchor.literal.raw.trim() : '';
      out.push({
        kind: /^[)\]}>;,]+$/.test(raw) ? 'closer' : 'text',
        line: source.slice(0, map.toOriginalPos(l.pos, 'right')).split('\n').length,
        raw: raw.split('\n')[0]!.slice(0, 60),
      });
    }
    if (best === null || out.length < best.length) best = out;
    if (best.length === 0) break;
  }
  return { foreign: best ?? [], derivations: derivations.length };
}

// every hunk of a patch, laid one after another on `source` as `apply` lays them
export function checkPatch(source: string, patch: SirFile, adapter: LanguageAdapter): HunkCheck[] {
  let current = source;
  const out: HunkCheck[] = [];
  for (const hunk of patch.hunks) {
    const map = adapter.buildMap(current);
    out.push(foreignLiterals(hunk, map, adapter, current));
    current = applyEdit(current, planHunk(current, map, hunk, adapter).edit);
  }
  return out;
}
