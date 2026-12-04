// `upstream-changed`: how often a warning "upstream changed what this hunk leans on"
// would fire on the Brave rebase, and on which outcomes. Nothing is
// warned by sir itself: the patch is laid on its own base and on the new upstream file,
// and what each hunk touched is compared between the two.
//
// What counts as a change: only what changes the canon of the language (`normalize`),
// comments blanked first — a reflowed line, an added or a removed comment is no change.
//
//   range   the text under `>>> … <<<`
//   depth   the number of blocks around the place
//   header  the headers of those blocks, outermost first (depth included)
//   tail    an insertion that closed its block in the base: the last line above it
import { createHash } from 'node:crypto';

import { resolveHunks } from '../src/core/resolve.ts';
import type { SirFile } from '../src/core/ast.ts';
import type { BlockSpan, LanguageAdapter, MapCache, SourceMap } from '../src/lang/source-map.ts';
import { mapFor } from '../src/lang/source-map.ts';
import { loadGrammar, parse, walk } from '../src/lang/treesitter.ts';

export type Reason = 'range' | 'depth' | 'header' | 'tail';
export const REASONS: readonly Reason[] = ['range', 'depth', 'header', 'tail'];

export interface Changed {
  readonly hunks: number;
  // hunks with at least one reason, `header` aside (it holds `depth`)
  readonly warned: number;
  readonly reasons: readonly Reason[];
  // false: a format read as text — comments were compared as code
  readonly stripped: boolean;
  readonly outcome: 'right' | 'wrong' | 'refused';
  // milliseconds: laying the patch on the upstream file, and everything the warning adds
  // to that — the patch laid on its base, comments blanked in both, the comparison
  readonly applyMs: number;
  readonly extraMs: number;
  // the steps before any hunk is looked at: the two files alike in canon, comments
  // blanked (then nothing more is asked), what that comparison costs (part of extraMs),
  // and what the key of a cache would cost — a sha1 of the upstream file
  readonly canonSame: boolean;
  readonly gateMs: number;
  readonly keyMs: number;
  // what each warned hunk saw, base then upstream, cut to 160 characters
  readonly seen: readonly { hunk: number; reasons: readonly Reason[]; base: string; upstream: string }[];
}

// The file with every comment blanked, offsets kept. The grammar is the one the adapter
// loaded in `init()`: `loadGrammar` answers it from its cache by the same key.
async function withoutComments(adapter: LanguageAdapter, source: string): Promise<{ text: string; stripped: boolean }> {
  const g = adapter.grammar;
  if (g === undefined) return { text: source, stripped: false };
  const grammar = await loadGrammar(`${g.file}@${g.version ?? g.sha256 ?? 'local'}`, new Uint8Array());
  const tree = parse(grammar, source);
  try {
    const out = [...source];
    for (const node of walk(tree)) {
      if (!node.type.includes('comment')) continue;
      for (let i = node.startIndex; i < node.endIndex; i++) if (out[i] !== '\n') out[i] = ' ';
    }
    return { text: out.join(''), stripped: true };
  } finally {
    tree.delete();
  }
}

interface Side { readonly clean: string; readonly map: SourceMap; readonly adapter: LanguageAdapter }

function chain(side: Side, pos: number): BlockSpan[] {
  return [...side.map.enclosing(side.map.toCanonPos(pos))].sort((a, b) => a.open - b.open);
}

function headers(side: Side, spans: readonly BlockSpan[]): string {
  return spans
    .map((s) => side.adapter.normalize(side.clean.slice(side.map.toOriginalPos(s.headerStart ?? s.open, 'left'), side.map.toOriginalPos(s.open, 'left') + 1)))
    .join('\u0000');
}

// The last line above an insertion that stands at the end of its block; null when it
// does not stand there.
function tailAbove(side: Side, pos: number): string | null {
  const spans = chain(side, pos);
  const inner = spans[spans.length - 1];
  if (inner === undefined) return null;
  const close = side.map.toOriginalPos(inner.close, 'right');
  if (side.clean.slice(pos, Math.max(pos, close)).trim() !== '') return null;
  const open = side.map.toOriginalPos(inner.open, 'left') + 1;
  const lines = side.clean.slice(Math.min(open, pos), pos).split('\n').filter((l) => l.trim() !== '');
  return side.adapter.normalize(lines[lines.length - 1] ?? '');
}

const cut = (t: string): string => (t.length > 160 ? `${t.slice(0, 160)}…` : t);

export async function upstreamChanged(base: string, upstream: string, truth: string, file: SirFile, adapter: LanguageAdapter, flat: (t: string) => string): Promise<Changed> {
  const maps: MapCache = new Map();
  const t0 = performance.now();
  const inUp = resolveHunks(upstream, file, adapter, maps);
  const applyMs = performance.now() - t0;
  const k0 = performance.now();
  createHash('sha1').update(upstream).digest('hex');
  const keyMs = performance.now() - k0;
  const hunks = file.hunks.length;
  if (inUp.links.some((l) => l.status !== 'ok')) return { hunks, warned: 0, reasons: [], stripped: adapter.grammar !== undefined, outcome: 'refused', applyMs, extraMs: 0, canonSame: false, gateMs: 0, keyMs, seen: [] };
  const t1 = performance.now();
  const cleanBase = await withoutComments(adapter, base);
  const cleanUp = await withoutComments(adapter, upstream);
  const canonSame = adapter.normalize(cleanBase.text) === adapter.normalize(cleanUp.text);
  const gateMs = performance.now() - t1;
  const inBase = resolveHunks(base, file, adapter, maps);
  const o: Side = { clean: cleanBase.text, map: mapFor(adapter, base, maps), adapter };
  const b: Side = { clean: cleanUp.text, map: mapFor(adapter, upstream, maps), adapter };
  const all = new Set<Reason>();
  const seen: { hunk: number; reasons: Reason[]; base: string; upstream: string }[] = [];
  let warned = 0;
  for (let i = 0; i < hunks; i++) {
    const lo = inBase.links[i]?.base;
    const lb = inUp.links[i]?.base;
    if (lo === undefined || lb === undefined) continue;
    const mine = new Set<Reason>();
    const ro = adapter.normalize(o.clean.slice(lo.start, lo.end));
    const rb = adapter.normalize(b.clean.slice(lb.start, lb.end));
    if (ro !== rb) mine.add('range');
    const co = chain(o, lo.start);
    const cb = chain(b, lb.start);
    if (co.length !== cb.length) mine.add('depth');
    if (co.length !== cb.length || headers(o, co) !== headers(b, cb)) mine.add('header');
    const to = lo.start === lo.end ? tailAbove(o, lo.start) : null;
    const tb = lo.start === lo.end ? tailAbove(b, lb.start) : null;
    if (to !== null && to !== tb) mine.add('tail');
    if (mine.has('range') || mine.has('depth') || mine.has('tail')) {
      warned++;
      const show = (r: string, c: readonly BlockSpan[], side: Side, t: string | null): string =>
        cut([mine.has('range') ? `range: ${r}` : '', mine.has('depth') ? `blocks ${c.length}: ${headers(side, c).split('\u0000').join(' ⟩ ')}` : '', mine.has('tail') ? `tail: ${t ?? '(not at the end of a block)'}` : ''].filter((x) => x !== '').join(' | '));
      seen.push({ hunk: i + 1, reasons: REASONS.filter((r) => mine.has(r)), base: show(ro, co, o, to), upstream: show(rb, cb, b, tb) });
    }
    for (const r of mine) all.add(r);
  }
  const extraMs = performance.now() - t1;
  return {
    hunks, warned, reasons: REASONS.filter((r) => all.has(r)), stripped: cleanBase.stripped,
    outcome: flat(inUp.applied) === flat(truth) ? 'right' : 'wrong', applyMs, extraMs, canonSame, gateMs, keyMs, seen,
  };
}
