import type { Hunk } from './ast.ts';
import type { MatchMarks } from './matcher.ts';
import type { Edit } from './patcher.ts';
import type { LanguageAdapter, SourceMap } from '../lang/source-map.ts';

export interface Reindented {
  readonly edit: Edit;
  readonly nested: boolean;
  readonly shift: number;
}

export function reindent(source: string, edit: Edit, hunk: Hunk, marks: MatchMarks, map: SourceMap, adapter: LanguageAdapter): Reindented {
  const same: Reindented = { edit, nested: false, shift: 0 };
  if (edit.start !== edit.end) return same;
  const at = markedStep(hunk);
  if (at === undefined) return same;
  const neighbor = neighborOf(hunk, at.index, at.side);
  if (neighbor === undefined) return same;
  const landed = marks.landed.find((l) => l.step === neighbor.step);
  const line = neighbor.literal.line;
  if (landed === undefined || line === undefined) return same;
  // the lines of a string over line ends are its text, not code: they stay as written
  if (adapter.hasMultilineString?.(edit.text) === true) return same;

  const parts = edit.text.split('\n');
  const lineStart = source.lastIndexOf('\n', edit.start - 1) + 1;
  const before = source.slice(lineStart, edit.start);
  const insideBlanks = before.trim() === '';
  const startsLine = edit.start === lineStart;
  const lineEnd = source.indexOf('\n', edit.end) === -1 ? source.length : source.indexOf('\n', edit.end);
  const textFollows = source.slice(edit.end, lineEnd).trim() !== '';
  const last = parts.length - 1;
  const tail = last >= 1 && parts[last]!.trim() === '' && textFollows;

  // the anchor the mark stands by: its indentation in the patch (T) and in the file (F); the line
  // of the file on the other side of the insertion (other)
  let T: number | undefined;
  let F: number | undefined;
  let other: number | undefined;
  if (at.side === 'right') {
    F = spacesOnly(lineIndentAt(source, map.toOriginalPos(landed.pos, 'right')));
    T = tail && insideBlanks && !startsLine ? spacesOnly(parts[last]!) : line.opens ? spacesOnly(line.indent.first) : undefined;
    other = indentOfLineBefore(source, lineStart);
  } else {
    const end = map.toOriginalPos(landed.pos + landed.len, 'left');
    F = spacesOnly(lineIndentAt(source, end - 1));
    T = spacesOnly(leftTemplateIndent(hunk, marks, map, neighbor.step, source, end - 1));
    other = indentOfLineAfter(source, textFollows ? lineStart : lineEnd + 1);
  }
  if (T === undefined || F === undefined || T === F) return same;

  // the lines the payload writes, with their indentation in the patch
  const lead0 = blanks(parts[0]!).length;
  const inBlanks = at.side === 'right' && insideBlanks && !startsLine && parts[0]!.trim() !== '';
  const carried: { k: number; indent: number }[] = [];
  for (const [k, part] of parts.entries()) {
    if (part.includes('\t') && part.trim() !== '') return same;
    if (part.trim() === '') continue;
    if (k === 0) {
      if (inBlanks) carried.push({ k, indent: T + lead0 });
      else if (startsLine) carried.push({ k, indent: lead0 });
      continue;
    }
    carried.push({ k, indent: blanks(part).length });
  }
  if (carried.length === 0) return same;
  const L = carried[0]!.indent;

  // Two steps. The payload on the level of its anchor goes where the
  // anchor stands in the file. Else: the lines of the file on both sides of the insertion on one
  // level — it goes on that level; on two — the patch decides: the payload is on the side of the
  // anchor its first line leans to, and takes the level of the file line on that side. The
  // indentation of the patch is never compared with that of the file.
  let target: number;
  if (L === T) target = F;
  else if (other === F) {
    if (at.side === 'left' && L > T) return same;
    target = F;
  } else if (other !== undefined && Math.sign(L - T) === Math.sign(other - F)) target = other;
  else return same;
  const shift = target - L;
  if (shift === 0) return same;

  const out = [...parts];
  let nested = false;
  for (const c of carried) {
    const extra = c.indent - L;
    if (extra > 0) nested = true;
    const indent = target + extra;
    if (indent < 0) return same;
    const text = parts[c.k]!.trimStart();
    if (c.k === 0 && inBlanks) {
      if (indent < before.length) return same;
      out[0] = ' '.repeat(indent - before.length) + text;
    } else out[c.k] = ' '.repeat(indent) + text;
  }
  if (tail) out[last] = inBlanks ? before : ' '.repeat(Math.max(0, parts[last]!.length + (F - T)));
  const text = out.join('\n');
  if (text === edit.text) return same;
  return { edit: { ...edit, text }, nested, shift };
}

function indentOfLineBefore(source: string, lineStart: number): number | undefined {
  let end = lineStart - 1;
  while (end > 0) {
    const start = source.lastIndexOf('\n', end - 1) + 1;
    const text = source.slice(start, end);
    if (text.trim() !== '') return spacesOnly(blanks(text));
    end = start - 1;
  }
  return undefined;
}

function indentOfLineAfter(source: string, from: number): number | undefined {
  let start = from;
  while (start < source.length) {
    const nl = source.indexOf('\n', start);
    const text = source.slice(start, nl === -1 ? source.length : nl);
    if (text.trim() !== '') return spacesOnly(blanks(text));
    if (nl === -1) break;
    start = nl + 1;
  }
  return undefined;
}

function markedStep(hunk: Hunk): { index: number; side: 'left' | 'right' } | undefined {
  for (const [index, step] of hunk.match.steps.entries()) {
    if (step.gap.insert !== undefined) return { index, side: step.gap.insert.side };
  }
  return undefined;
}

function neighborOf(hunk: Hunk, index: number, side: 'left' | 'right') {
  const step = side === 'left' ? hunk.match.steps[index - 1] : hunk.match.steps[index];
  if (step === undefined || step.anchor.target !== 'literal') return undefined;
  return { step: side === 'left' ? index - 1 : index, literal: step.anchor.literal };
}

function leftTemplateIndent(
  hunk: Hunk,
  marks: MatchMarks,
  map: SourceMap,
  step: number,
  source: string,
  lineAt: number,
): string | undefined {
  const lineStart = source.lastIndexOf('\n', lineAt) + 1;
  const neighbor = hunk.match.steps[step]!.anchor;
  if (neighbor.target === 'literal' && neighbor.literal.raw.includes('\n') && neighbor.literal.line !== undefined) {
    return neighbor.literal.line.indent.last;
  }
  for (const l of marks.landed) {
    if (l.step > step) break;
    const anchor = hunk.match.steps[l.step]!.anchor;
    if (anchor.target !== 'literal') continue;
    if (map.toOriginalPos(l.pos, 'right') < lineStart) continue;
    const line = anchor.literal.line;
    if (line === undefined || !line.opens) return undefined;
    return line.indent.first;
  }
  return undefined;
}

function lineIndentAt(source: string, pos: number): string {
  const start = source.lastIndexOf('\n', pos - 1) + 1;
  return blanks(source.slice(start, start + 256));
}

const blanks = (line: string): string => /^[ \t]*/.exec(line)![0];

function spacesOnly(indent: string | undefined): number | undefined {
  return indent === undefined || indent.includes('\t') ? undefined : indent.length;
}
