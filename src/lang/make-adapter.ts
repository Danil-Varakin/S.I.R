import { loadGrammar, parse } from './treesitter.ts';
import type { Language, Node } from './treesitter.ts';
import { walk } from './treesitter.ts';
import type { LiteralPair } from './literal-pairs.ts';
import { buildCanon } from './canon.ts';
import { makeSourceMap } from './build-map.ts';
import { collectBlockSpans } from './block-spans.ts';
import type { BlockOf } from './block-spans.ts';
import type { SourceMap, LanguageAdapter, BlockSpan } from './source-map.ts';
import { lineRules } from './line-edges.ts';
import type { LineEdges } from './line-edges.ts';
import { multilineString } from './syntax.ts';
import type { Syntax } from './syntax.ts';
import { literalReader } from './literal-pairs.ts';
import { preprocVariants } from './preproc-variants.ts';
import type { PreprocRules } from './preproc-variants.ts';
import { resolveGrammar } from '../infra/grammar-store.ts';
import type { GrammarSource } from '../infra/grammar-store.ts';

export interface LanguageRules {
  name: string;
  grammar: GrammarSource;
  extensions: readonly string[];
  fileNames?: readonly string[];
  normalize: (raw: string) => string;
  // the record of the language: comments, strings, pairs (`syntax.ts`)
  syntax: Syntax;
  blockOf: BlockOf;
  lines?: LineEdges;
  indentIsStructure?: boolean;
  canonKeepsLines?: boolean;
  preproc?: PreprocRules;
  // a language inside the language: which text of the tree is another language's, by its
  // name in the registry (`<script>` — `javascript`). The text keeps the canon of this language;
  // its blocks, its pairs, its closers and the edges of its lines are the other language's.
  embedded?: {
    readonly languages: readonly string[];
    at(node: Node): { readonly language: string; readonly from: number; readonly to: number } | null;
  };
}

// The registry of languages, given by `adapter.ts` when it loads: the pipeline finds an embedded
// language by its name, and no folder of a language imports another.
let registry: ((name: string) => LanguageAdapter) | null = null;
export function setLanguageRegistry(find: (name: string) => LanguageAdapter): void {
  registry = find;
}

// the pairs of an embedded language are numbered past those of the language around it
const KINDS = 1_000_000;

interface Region {
  readonly from: number;
  readonly to: number;
  readonly adapter: LanguageAdapter;
  readonly map: SourceMap;
  readonly shift: number;
}

export type GrammarAdapter = LanguageAdapter & { readonly grammar: GrammarSource };

export function makeAdapter(rules: LanguageRules): GrammarAdapter {
  let grammar: Language | null = null;
  const lines = rules.lines === undefined ? undefined : lineRules(rules.syntax, rules.lines);
  const reader = literalReader(rules.syntax);

  const embeddedAdapters = (): LanguageAdapter[] => {
    if (rules.embedded === undefined) return [];
    if (registry === null) throw new Error('adapter: the registry of languages is not set');
    return rules.embedded.languages.map(registry);
  };

  return {
    name: rules.name,
    extensions: rules.extensions,
    fileNames: rules.fileNames,
    normalize: rules.normalize,
    grammar: rules.grammar,
    indentIsStructure: rules.indentIsStructure,
    canonKeepsLines: rules.canonKeepsLines,

    hasMultilineString(text: string): boolean {
      return multilineString(text, rules.syntax);
    },

    literalPairs: reader.literalPairs,
    closerKindAt: reader.closerKindAt,

    async init(): Promise<void> {
      const input = await resolveGrammar(rules.grammar, rules.name);
      const key = `${rules.grammar.file}@${rules.grammar.version ?? rules.grammar.sha256 ?? 'local'}`;
      grammar = await loadGrammar(key, input);
      for (const a of embeddedAdapters()) await a.init();
    },

    buildMap(source: string): SourceMap {
      if (grammar === null) throw new Error('adapter: init() was not called before buildMap');
      if (typeof source !== 'string') throw new TypeError('adapter.buildMap: source is not a string');
      const tree = parse(grammar, source);
      try {
        const canon = buildCanon(source, rules.normalize);
        let spans = collectBlockSpans(tree, canon.toCanonPos, rules.blockOf);
        if (rules.preproc !== undefined && tree.rootNode.hasError) {
          spans = blocksByBuilds(grammar, source, canon.toCanonPos, rules, rules.preproc) ?? spans;
        }
        const regions = rules.embedded === undefined ? [] : embeddedRegions(tree, source, rules.embedded, embeddedAdapters());
        for (const r of regions) spans = [...spans, ...shiftedSpans(r, canon.toCanonPos)];
        const map = makeSourceMap(canon, spans, lines, rules.canonKeepsLines === true, reader);
        return regions.length === 0 ? map : withEmbedded(map, regions, embeddedAdapters());
      } finally {
        tree.delete();
      }
    },
  };
}

function blocksByBuilds(
  grammar: Language,
  source: string,
  toCanonPos: (origPos: number) => number,
  rules: LanguageRules,
  preproc: PreprocRules,
): BlockSpan[] | null {
  const seen = new Map<number, BlockSpan>();
  let clean = 0;
  for (const variant of preprocVariants(source, preproc, rules.syntax)) {
    const tree = parse(grammar, variant);
    try {
      if (tree.rootNode.hasError) continue;
      clean++;
      for (const span of collectBlockSpans(tree, toCanonPos, rules.blockOf)) {
        const known = seen.get(span.close);
        if (known === undefined || span.open < known.open) seen.set(span.close, span);
      }
    } finally {
      tree.delete();
    }
  }
  return clean === 0 ? null : [...seen.values()];
}

// the texts of embedded languages in a tree, each with the map its own language builds of it
function embeddedRegions(tree: Parameters<typeof walk>[0], source: string, embedded: NonNullable<LanguageRules['embedded']>, adapters: readonly LanguageAdapter[]): Region[] {
  const out: Region[] = [];
  for (const node of walk(tree)) {
    const at = embedded.at(node);
    if (at === null || at.to <= at.from) continue;
    const i = embedded.languages.indexOf(at.language);
    if (i === -1) continue;
    const adapter = adapters[i]!;
    out.push({ from: at.from, to: at.to, adapter, map: adapter.buildMap(source.slice(at.from, at.to)), shift: (i + 1) * KINDS });
  }
  return out;
}

// the blocks of an embedded map, in the canon of the text around it
function shiftedSpans(r: Region, toCanonPos: (origPos: number) => number): BlockSpan[] {
  const back = (p: number, side: 'left' | 'right'): number => toCanonPos(r.from + r.map.toOriginalPos(p, side));
  return r.map.blocksWithin(0, r.map.eof).map((s) => {
    const out: BlockSpan = { open: back(s.open, 'right'), close: back(s.close, 'right') };
    if (s.headerStart !== undefined) out.headerStart = back(s.headerStart, 'right');
    if (s.closeEnd !== undefined) out.closeEnd = back(s.closeEnd, 'left');
    return out;
  });
}

// the pairs of a literal by the language around and by every embedded one: the matcher pairs them
// in the pattern, and only a block of the map that opens at an opener locks it — the blocks of an
// embedded language stand only inside its text
function pairsWithEmbedded(own: readonly LiteralPair[], raw: string, norm: string, adapters: readonly LanguageAdapter[]): readonly LiteralPair[] {
  if (adapters.length === 0) return own;
  const out = [...own];
  adapters.forEach((a, i) => {
    for (const p of a.literalPairs?.(raw, norm) ?? []) out.push({ off: p.off, open: p.open, kind: p.kind + (i + 1) * KINDS });
  });
  return out.sort((x, y) => x.off - y.off);
}

// a map whose questions about a place inside an embedded text are answered by that text's map
function withEmbedded(map: SourceMap, regions: readonly Region[], adapters: readonly LanguageAdapter[]): SourceMap {
  const regionOf = (start: number, end: number): Region | undefined => regions.find((r) => r.from <= start && end <= r.to);
  return {
    ...map,
    literalPairs: (raw: string, norm: string) => pairsWithEmbedded(map.literalPairs?.(raw, norm) ?? [], raw, norm, adapters),
    closerKindAt(pos: number): number {
      const at = map.toOriginalPos(pos, 'right');
      const r = regionOf(at, at + 1);
      if (r === undefined) return map.closerKindAt?.(pos) ?? -1;
      const kind = r.map.closerKindAt?.(r.map.toCanonPos(at - r.from)) ?? -1;
      return kind === -1 ? -1 : kind + r.shift;
    },
    lineEdge(pos: number, len: number, raw: string, opens: boolean, closes: boolean) {
      const start = map.toOriginalPos(pos, 'right');
      const end = map.toOriginalPos(pos + len, 'left');
      const r = regionOf(start, end);
      if (r === undefined) return map.lineEdge(pos, len, raw, opens, closes);
      const from = r.map.toCanonPos(start - r.from);
      return r.map.lineEdge(from, r.map.toCanonPos(end - r.from) - from, raw, opens, closes);
    },
  };
}
