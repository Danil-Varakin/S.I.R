import { buildCanon } from './canon.ts';
import { makeSourceMap } from './build-map.ts';
import { stringZones, inZone } from './zones.ts';
import type { BlockSpan, SourceMap, LanguageAdapter } from './source-map.ts';
import { lineRules } from './line-edges.ts';
import type { LineEdges } from './line-edges.ts';
import { literalZones, multilineString, signPairs } from './syntax.ts';
import type { Syntax } from './syntax.ts';
import { literalReader } from './literal-pairs.ts';

export interface TextRules {
  name: string;
  extensions: readonly string[];
  fileNames?: readonly string[];
  normalize: (raw: string) => string;
  // the record of the language: comments, strings, pairs (`syntax.ts`); a block is a pair
  // of signs outside the comments and strings
  syntax: Syntax;
  // the signs a line may end with that end a statement: a line ending in one is no header of
  // the block that opens on the next line
  endsStatement: string;
  lines?: LineEdges;
  indentIsStructure?: boolean;
  canonKeepsLines?: boolean;
  // the units of the language besides its pairs of signs, spans in the source: blocks by
  // indentation with no closing sign (`indent-units.ts`), blocks closed by a word with the end of
  // that word as `closeEnd` (`word-blocks.ts`)
  units?: (source: string) => readonly { open: number; close: number; headerStart: number; closeEnd?: number }[];
}

export function makeTextAdapter(rules: TextRules): LanguageAdapter {
  const lines = rules.lines === undefined ? undefined : lineRules(rules.syntax, rules.lines);
  const reader = literalReader(rules.syntax);
  return {
    name: rules.name,
    extensions: rules.extensions,
    fileNames: rules.fileNames,
    normalize: rules.normalize,
    grammar: undefined,
    indentIsStructure: rules.indentIsStructure,
    canonKeepsLines: rules.canonKeepsLines,

    hasMultilineString(text: string): boolean {
      return multilineString(text, rules.syntax);
    },

    literalPairs: reader.literalPairs,
    closerKindAt: reader.closerKindAt,

    async init(): Promise<void> {},

    buildMap(source: string): SourceMap {
      if (typeof source !== 'string') throw new TypeError('adapter.buildMap: source is not a string');
      const canon = buildCanon(source, rules.normalize);
      const spans = bracketSpans(source, rules.syntax, rules.endsStatement).map((s) => {
        const out: BlockSpan = {
          open: canon.toCanonPos(s.open),
          close: canon.toCanonPos(s.close),
          closeEnd: canon.toCanonPos(s.close + 1),
        };
        if (s.headerStart !== undefined) out.headerStart = canon.toCanonPos(s.headerStart);
        return out;
      });
      for (const u of rules.units?.(source) ?? []) {
        const span: BlockSpan = { open: canon.toCanonPos(u.open), close: canon.toCanonPos(u.close), headerStart: canon.toCanonPos(u.headerStart) };
        if (u.closeEnd !== undefined) span.closeEnd = canon.toCanonPos(u.closeEnd);
        spans.push(span);
      }
      return makeSourceMap(canon, spans, lines, rules.canonKeepsLines === true, reader);
    },
  };
}

interface Pair {
  open: number;
  close: number;
  headerStart?: number;
}

export function bracketSpans(source: string, syntax: Syntax, endsStatement: string): Pair[] {
  const inside = stringZones(source, literalZones(syntax, 'code'));
  const closerOf = signPairs(syntax, 'text');
  const closers = new Set(closerOf.values());
  const stack: number[] = [];
  const out: Pair[] = [];
  const openerOf = new Map<number, number>();
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    if (!closerOf.has(ch) && !closers.has(ch)) continue;
    if (inZone(inside, i)) continue;
    if (closerOf.has(ch)) {
      stack.push(i);
      continue;
    }
    let k = stack.length - 1;
    while (k >= 0 && closerOf.get(source[stack[k]!]!) !== ch) k--;
    if (k < 0) continue;
    const top = stack[k]!;
    stack.length = k;
    openerOf.set(i, top);
    const pair: Pair = { open: top, close: i };
    const header = headerOf(source, top, openerOf, endsStatement);
    if (header !== undefined) pair.headerStart = header;
    out.push(pair);
  }
  return out;
}

function headerOf(source: string, open: number, openerOf: ReadonlyMap<number, number>, endsStatement: string): number | undefined {
  const lineStart = source.lastIndexOf('\n', open - 1) + 1;
  let from = lineStart;
  for (let i = lineStart; i < open; i++) {
    const opener = openerOf.get(i);
    if (opener !== undefined && opener < lineStart) from = i + 1;
  }
  const own = firstNonSpace(source, from, open);
  if (own !== undefined) return own;
  let end = lineStart - 1;
  while (end > 0) {
    const prevStart = source.lastIndexOf('\n', end - 1) + 1;
    const text = source.slice(prevStart, end).trimEnd();
    if (text.trim() === '') {
      end = prevStart - 1;
      continue;
    }
    if (endsStatement.includes(text[text.length - 1]!)) return undefined;
    return firstNonSpace(source, prevStart, end);
  }
  return undefined;
}

function firstNonSpace(source: string, from: number, to: number): number | undefined {
  for (let i = from; i < to; i++) if (!/\s/.test(source[i]!)) return i;
  return undefined;
}
