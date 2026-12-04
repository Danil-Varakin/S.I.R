import { literalZones, signPairs } from './syntax.ts';
import type { Syntax } from './syntax.ts';
import { stringZones, inZone } from './zones.ts';

// The directives of conditional builds, from the language's folder: what opens a group, what
// starts its next branch (`middle`), which of those is the branch of all the rest (`otherwise`),
// what closes the group.
export interface PreprocRules {
  readonly open: RegExp;
  readonly middle: RegExp;
  readonly otherwise: RegExp;
  readonly close: RegExp;
}

const MOST = 4;

export function preprocVariants(source: string, rules: PreprocRules, syntax: Syntax): string[] {
  const lines = source.split('\n');
  const net = bracketNet(source, syntax);
  const groups: { branches: number; hasElse: boolean; net: Map<number, number> }[] = [];
  const path: { group: number; branch: number }[][] = [];
  const directive: boolean[] = [];
  const open: { group: number; branch: number }[] = [];
  for (const [at, line] of lines.entries()) {
    if (rules.open.test(line)) {
      groups.push({ branches: 1, hasElse: false, net: new Map() });
      open.push({ group: groups.length - 1, branch: 0 });
      directive.push(true);
      path.push([]);
    } else if (open.length > 0 && rules.middle.test(line)) {
      const top = open[open.length - 1]!;
      top.branch++;
      groups[top.group]!.branches = top.branch + 1;
      if (rules.otherwise.test(line)) groups[top.group]!.hasElse = true;
      directive.push(true);
      path.push([]);
    } else if (open.length > 0 && rules.close.test(line)) {
      open.pop();
      directive.push(true);
      path.push([]);
    } else {
      directive.push(false);
      path.push(open.map((o) => ({ ...o })));
      const n = net[at]!;
      if (n !== 0) for (const o of open) groups[o.group]!.net.set(o.branch, (groups[o.group]!.net.get(o.branch) ?? 0) + n);
    }
  }
  if (groups.length === 0) return [];
  const unbalanced = (g: number): boolean => [...groups[g]!.net.values()].some((n) => n !== 0);
  const branchesOf = (g: number): number => groups[g]!.branches + (groups[g]!.hasElse || !unbalanced(g) ? 0 : 1);
  const count = Math.min(MOST, Math.max(...groups.map((_, g) => branchesOf(g))));
  const blank = (line: string): string => line.replace(/[^\n]/g, ' ');
  const variants: string[] = [];
  for (let k = 0; k < count; k++) {
    variants.push(
      lines
        .map((line, i) => {
          if (directive[i]) return blank(line);
          const kept = path[i]!.every((p) => Math.min(k, branchesOf(p.group) - 1) === p.branch);
          return kept ? line : blank(line);
        })
        .join('\n'),
    );
  }
  return variants;
}

// For each line, the openers it leaves open minus the closers it closes: the pairs plain
// text can pair, outside the comments and strings of the record. The zones are read over the
// whole file — a block comment or a raw string goes on over line ends.
export function bracketNet(source: string, syntax: Syntax): number[] {
  const pairs = signPairs(syntax, 'text');
  const closers = new Set(pairs.values());
  const zones = stringZones(source, literalZones(syntax, 'code'));
  const out: number[] = [0];
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    if (ch === '\n') { out.push(0); continue; }
    if (!pairs.has(ch) && !closers.has(ch)) continue;
    if (inZone(zones, i)) continue;
    out[out.length - 1]! += pairs.has(ch) ? 1 : -1;
  }
  return out;
}
