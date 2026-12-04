import { opensAt } from './syntax.ts';
import type { Opener, Syntax } from './syntax.ts';

// The signs of a language at the edges of a line, from its folder: what may stand after a
// pattern's last literal on its line (`closers`), what a literal may end with and leave the
// line open (`continues`), what a literal may start with and resume a line (`resumes`), the
// sign that carries a line on to the next one (`continuation`).
export interface LineEdges {
  readonly closers: string;
  readonly continues: string;
  readonly resumes: string;
  readonly continuation?: string;
}

// The edges together with the comments of the language's record.
export interface LineRules extends LineEdges {
  readonly comments: readonly Opener[];
  readonly blockComments: readonly (readonly [string, string])[];
}

export function lineRules(syntax: Syntax, edges: LineEdges): LineRules {
  return { ...edges, comments: syntax.lineComments, blockComments: syntax.blockComments };
}

export interface LineEdgeFault {
  readonly side: 'before' | 'after';
  readonly text: string;
}

export function lineEdgeFault(
  source: string,
  rules: LineRules,
  start: number,
  end: number,
  raw: string,
  opens: boolean,
  closes: boolean,
): LineEdgeFault | null {
  if (opens && !rules.resumes.includes(raw[0]!)) {
    const lineStart = source.lastIndexOf('\n', start - 1) + 1;
    const before = source.slice(lineStart, start);
    if (before.trim() !== '') return { side: 'before', text: before.trimStart() };
  }
  if (closes && !rules.continues.includes(raw[raw.length - 1]!)) {
    let lineEnd = source.indexOf('\n', end);
    if (lineEnd === -1) lineEnd = source.length;
    const rest = source.slice(end, lineEnd).replace(/\r$/, '');
    if (!tailOk(rest, rules)) return { side: 'after', text: rest.trim() };
  }
  return null;
}

function tailOk(rest: string, rules: LineRules): boolean {
  let i = 0;
  for (;;) {
    while (i < rest.length && (rest[i] === ' ' || rest[i] === '\t')) i++;
    if (i === rest.length) return true;
    if (rules.comments.some((c) => opensAt(rest, i, c))) return true;
    if (rules.blockComments.some(([open]) => rest.startsWith(open, i))) return true;
    if (rules.continuation !== undefined && rest.slice(i) === rules.continuation) return false;
    if (!rules.closers.includes(rest[i]!)) return false;
    i++;
  }
}
