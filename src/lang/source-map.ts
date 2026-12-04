import type { LineEdgeFault } from './line-edges.ts';
import type { LiteralPair } from './literal-pairs.ts';

export interface GrammarSource {
  readonly file: string;
  readonly package?: string;
  readonly version?: string;
  readonly sha256?: string;
  readonly path?: string;
  // a build kept in git, for a grammar that is on no registry: its path in the repository,
  // relative to the root; `scripts/fetch-grammars.ts` copies it into `grammars/`
  readonly vendored?: string;
}

export interface BlockSpan {
  open: number;
  close: number;
  headerStart?: number;
  closeEnd?: number;
}

export interface SourceMap {
  matchesAt(norm: string, pos: number): boolean;
  occurrences(norm: string, from: number, to: number): Iterable<number>;
  countOccurrences(norm: string, from: number, to: number): number;
  enclosing(pos: number): BlockSpan[];
  blocksWithin(from: number, to: number): BlockSpan[];
  readonly eof: number;
  // is the block that ends at `close` one with no closing token of its own — it ends where
  // the indentation goes back (a block of Python after `:`)?
  endsImplicitBlock(close: number): boolean;
  // does this map hold any such block? Asked before the question above, for speed; a map that
  // does not say is asked block by block.
  readonly hasImplicitBlocks?: boolean;
  // does the canon keep line ends (the language's `canonKeepsLines`)? Then a tight gap of a
  // pattern passes them, as it passes whitespace where the canon drops it
  readonly canonKeepsLines?: boolean;
  // which signs of a pattern literal open or close a block, and of which pair (the reading of
  // the language's record, `lang/literal-pairs.ts`); a map that does not say locks no block
  literalPairs?(raw: string, norm: string): readonly LiteralPair[];
  // the pair whose closer stands at `pos` of the canon, or -1
  closerKindAt?(pos: number): number;
  toOriginalPos(pos: number, side: 'left' | 'right'): number;
  toCanonPos(origPos: number): number;
  readonly source: string;
  lineEdge(pos: number, len: number, raw: string, opens: boolean, closes: boolean): LineEdgeFault | null;
}

export type { LineEdgeFault, LineEdges, LineRules } from './line-edges.ts';
export type { LiteralPair } from './literal-pairs.ts';

export type MapCache = Map<string, SourceMap>;

export function mapFor(adapter: LanguageAdapter, source: string, cache?: MapCache): SourceMap {
  if (cache === undefined) return adapter.buildMap(source);
  const known = cache.get(source);
  if (known !== undefined) return known;
  const built = adapter.buildMap(source);
  cache.set(source, built);
  return built;
}

export interface LanguageAdapter {
  init(): Promise<void>;

  buildMap(source: string): SourceMap;

  normalize(raw: string): string;

  readonly name: string;

  extensions: readonly string[];

  readonly fileNames?: readonly string[] | undefined;

  readonly grammar?: GrammarSource | undefined;

  readonly indentIsStructure?: boolean | undefined;

  // does the canon keep line ends and the indentation of a line (Python, YAML, shell, text)?
  readonly canonKeepsLines?: boolean | undefined;

  // does `text` hold a string that goes on over a line end — text whose lines are not code?
  // An adapter that does not say holds none: inserted text moves with the line it stands by.
  hasMultilineString?(text: string): boolean;

  // which signs of a pattern literal open or close a block, and of which pair: `raw` as the
  // patch wrote it, `norm` its canon; offsets are in `norm` (`lang/literal-pairs.ts`)
  literalPairs?(raw: string, norm: string): readonly LiteralPair[];

  // the pair whose closer stands at `at` in `text` (a file), or -1
  closerKindAt?(text: string, at: number): number;
}
