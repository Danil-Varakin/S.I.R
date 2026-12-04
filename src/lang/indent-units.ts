// Blocks a format writes by indentation alone: a line with lines deeper than it heads a
// block, and the block goes on to the last of them. Such a block has no closing sign — its span
// has no `closeEnd`, as a block of Python — so the matcher and the synthesis read it the way they
// read one (`endsImplicitBlock`). This module is the mechanism only: the record of the language
// (`syntax.ts`) says what a comment and a string are, the rules below say the rest.
//
// What is not a line of the structure: a blank line, a comment line, and a line that starts
// inside a bracket or a string opened above — such a line belongs to the line it goes on from,
// and stretches that line's end. A line that leaves a bracket open heads no block: what follows
// it is the bracket's.
import { stringZones, inZone } from './zones.ts';
import { literalZones, opensAt, signPairs } from './syntax.ts';
import type { Syntax } from './syntax.ts';

export interface IndentRules {
  // a line on the header's own indentation that still belongs to its block (YAML: the items
  // `- …` of a sequence under `key:`); tried on the line's text with no indentation
  readonly sameIndent?: { readonly header: RegExp; readonly child: RegExp };
}

export interface IndentSpan {
  // the last sign of the header line; the block is what lies after it
  readonly open: number;
  // the end of the last line of the block
  readonly close: number;
  readonly headerStart: number;
}

interface Line {
  readonly first: number;
  readonly indent: number;
  readonly text: string;
  end: number;
  readonly opensBracket: boolean;
}

export function indentSpans(source: string, syntax: Syntax, rules: IndentRules = {}): IndentSpan[] {
  const lines = structureLines(source, syntax);
  const belongs = (header: Line, line: Line): boolean =>
    line.indent > header.indent ||
    (line.indent === header.indent &&
      rules.sameIndent !== undefined &&
      rules.sameIndent.header.test(header.text) &&
      !rules.sameIndent.child.test(header.text) &&
      rules.sameIndent.child.test(line.text));
  const out: IndentSpan[] = [];
  const open: Line[] = [];
  const close = (upTo: Line): void => {
    const header = open.pop()!;
    out.push({ open: header.end - 1, close: upTo.end, headerStart: header.first });
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    while (open.length > 0 && !belongs(open[open.length - 1]!, line)) close(lines[i - 1]!);
    const next = lines[i + 1];
    if (next !== undefined && !line.opensBracket && belongs(line, next)) open.push(line);
  }
  while (open.length > 0) close(lines[lines.length - 1]!);
  return out;
}

function structureLines(source: string, syntax: Syntax): Line[] {
  const zones = stringZones(source, literalZones(syntax, 'code'));
  const pairs = signPairs(syntax, 'text');
  const closers = new Set(pairs.values());
  const out: Line[] = [];
  let depth = 0;
  for (let start = 0; start <= source.length; ) {
    const nl = source.indexOf('\n', start);
    const stop = nl === -1 ? source.length : nl;
    const startDepth = depth;
    for (let i = start; i < stop; i++) {
      const ch = source[i]!;
      if ((pairs.has(ch) || closers.has(ch)) && !inZone(zones, i)) depth = Math.max(0, depth + (pairs.has(ch) ? 1 : -1));
    }
    let first = start;
    while (first < stop && /\s/.test(source[first]!)) first++;
    let end = stop;
    while (end > first && /\s/.test(source[end - 1]!)) end--;
    const blank = first === stop;
    const continued = startDepth > 0 || zones.some((z) => z.start < start && z.end > first);
    if (!blank && continued) {
      const last = out[out.length - 1];
      if (last !== undefined) last.end = end;
    } else if (!blank && !startsComment(source, first, syntax)) {
      out.push({ first, indent: first - start, text: source.slice(first, end), end, opensBracket: depth > 0 });
    }
    if (nl === -1) break;
    start = nl + 1;
  }
  return out;
}

function startsComment(source: string, at: number, syntax: Syntax): boolean {
  return syntax.lineComments.some((c) => opensAt(source, at, c)) || syntax.blockComments.some(([open]) => source.startsWith(open, at));
}
