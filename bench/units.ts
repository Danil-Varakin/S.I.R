// a unit with no block of its own. Three alike units — `build`,
// `deploy`, `lint`, twelve steps each — and an edit at the end of `deploy`. Upstream moves the
// units around; the patch must land in `deploy` or be refused, never land in another unit.
//
// Two patterns per language: the one `generate` writes, and form D written by hand — it names
// its unit (`deploy: ... s12 >>> ... lint:`). And the neighbour above: a comment written over
// `deploy`, upstream puts a new unit `audit` between `build` and `deploy`.
//
// `npm run bench -- --case units [--lang yaml,text,toml,shell] [--detail]`
import { applyAll } from '../src/core/apply.ts';
import { parseSirFile } from '../src/core/sir-parser.ts';
import { generatePatch } from '../src/generate/pipeline.ts';
import { adapterForLanguage } from '../src/lang/adapter.ts';

interface UnitSyntax {
  readonly language: string;
  // the lines of a whole unit
  readonly unit: (name: string, steps: readonly string[]) => string[];
  readonly step: (n: number) => string;
  readonly comment: string;
  readonly before?: readonly string[];
  // form D: the lines of the pattern, `...`, `>>>` as they are
  readonly formD: readonly string[];
}

export const UNIT_SYNTAX: Readonly<Record<string, UnitSyntax>> = {
  // a control: units with a closing sign of their own
  cpp: {
    language: 'cpp',
    unit: (n, s) => [`void ${n}() {`, ...s.map((x) => `  ${x}`), '}'],
    step: (n) => `run(s${n});`,
    comment: '// note',
    formD: ['...', 'void deploy() {', '...', '  run(s12);', '>>>', '...', 'void lint() {', '...'],
  },
  yaml: {
    language: 'yaml',
    before: ['jobs:'],
    unit: (n, s) => [`  ${n}:`, ...s.map((x) => `    ${x}`)],
    step: (n) => `- run: s${n}`,
    comment: '  # note',
    formD: ['...', '  deploy:', '...', '    - run: s12', '>>>', '...', '  lint:', '...'],
  },
  text: {
    language: 'text',
    unit: (n, s) => [`${n}:`, ...s.map((x) => `  ${x}`)],
    step: (n) => `run s${n}`,
    comment: 'note',
    formD: ['...', 'deploy:', '...', '  run s12', '>>>', '...', 'lint:', '...'],
  },
  toml: {
    language: 'toml',
    unit: (n, s) => [`[${n}]`, ...s],
    step: (n) => `s${n} = "run"`,
    comment: '# note',
    formD: ['...', '[deploy]', '...', 's12 = "run"', '>>>', '...', '[lint]', '...'],
  },
  shell: {
    language: 'shell',
    unit: (n, s) => [`if [ "$job" = "${n}" ]; then`, ...s.map((x) => `  ${x}`), 'fi'],
    step: (n) => `run s${n}`,
    comment: '# note',
    formD: ['...', 'if [ "$job" = "deploy" ]; then', '...', '  run s12', '>>>', '...', 'if [ "$job" = "lint" ]; then', '...'],
  },
};

const STEPS = 12;
const EDIT = 'extra';

type Outcome = 'ok' | 'refused' | 'WRONG' | 'gen-failed';

const DRIFTS: Readonly<Record<string, readonly string[]>> = {
  none: ['build', 'deploy', 'lint'],
  'deploy-first': ['deploy', 'build', 'lint'],
  'deploy-after-lint': ['build', 'lint', 'deploy'],
  'audit-after-deploy': ['build', 'deploy', 'audit', 'lint'],
};

function render(s: UnitSyntax, order: readonly string[], edited: 'none' | 'end' | 'above'): string {
  const out: string[] = [...(s.before ?? [])];
  for (const name of order) {
    const steps = Array.from({ length: STEPS }, (_, i) => s.step(i + 1));
    if (edited === 'end' && name === 'deploy') steps.push(s.step(0).replace('s0', EDIT));
    if (edited === 'above' && name === 'deploy') out.push(s.comment);
    out.push(...s.unit(name, steps));
  }
  return out.join('\n') + '\n';
}

function handPatch(s: UnitSyntax): string {
  const edit = s.unit('deploy', [s.step(0).replace('s0', EDIT)]).at(s.language === 'shell' || s.language === 'cpp' ? -2 : -1)!;
  return ['Sir: 2', '', `# match ${s.language}`, ...s.formD.map((l) => `    ${l}`), '# end', '# patch', '', `    ${edit}`, '# end', ''].join('\n');
}

function outcome(base: string, want: string, patch: string, language: string): Outcome {
  try {
    const got = applyAll(base, parseSirFile(patch), adapterForLanguage(language)).source;
    return got === want ? 'ok' : 'WRONG';
  } catch {
    return 'refused';
  }
}

function matchBlock(md: string): string {
  const lines = md.split('\n');
  const from = lines.findIndex((l) => l.startsWith('# match'));
  const to = lines.indexOf('# end', from);
  return lines.slice(from + 1, to).map((l) => l.slice(4)).join(' ⏎ ');
}

// the probe as pairs to generate from and bases to lay the patch on: `end` — the change at the
// end of `deploy` over the four orders; `above` — the comment over it, with `audit` put between
export function unitCases(language: string): { oldText: string; newText: string; bases: { name: string; base: string; want: string }[] }[] {
  const s = UNIT_SYNTAX[language]!;
  const of = (edited: 'end' | 'above', orders: Record<string, readonly string[]>) => ({
    oldText: render(s, DRIFTS.none!, 'none'),
    newText: render(s, DRIFTS.none!, edited),
    bases: Object.entries(orders).map(([name, order]) => ({ name: `${edited} ${name}`, base: render(s, order, 'none'), want: render(s, order, edited) })),
  });
  return [of('end', DRIFTS), of('above', { none: DRIFTS.none!, 'audit-between': ['build', 'audit', 'deploy', 'lint'] })];
}

export interface UnitsRow {
  readonly language: string;
  readonly form: 'generate' | 'D' | 'above';
  readonly pattern: string;
  readonly drifts: ReadonlyMap<string, Outcome>;
}

export async function unitsProbe(language: string): Promise<UnitsRow[]> {
  const s = UNIT_SYNTAX[language]!;
  await adapterForLanguage(s.language).init();
  const rows: UnitsRow[] = [];
  const run = async (form: UnitsRow['form'], edited: 'end' | 'above', drifts: readonly string[], patch: string | null): Promise<void> => {
    let md = patch;
    if (md === null) {
      try {
        ({ md } = await generatePatch({ oldText: render(s, DRIFTS.none!, 'none'), newText: render(s, DRIFTS.none!, edited), language: s.language }));
      } catch (e) {
        const reason = (e as { reason?: unknown }).reason;
        rows.push({ language, form, pattern: `(${typeof reason === 'string' ? reason : (e as Error).name})`, drifts: new Map(drifts.map((d) => [d, 'gen-failed' as const])) });
        return;
      }
    }
    const out = new Map<string, Outcome>();
    for (const d of drifts) {
      const order = d === 'audit-between' ? ['build', 'audit', 'deploy', 'lint'] : DRIFTS[d]!;
      out.set(d, outcome(render(s, order, 'none'), render(s, order, edited), md, s.language));
    }
    rows.push({ language, form, pattern: matchBlock(md), drifts: out });
  };
  const all = Object.keys(DRIFTS);
  await run('generate', 'end', all, null);
  await run('D', 'end', all, handPatch(s));
  await run('above', 'above', ['none', 'audit-between'], null);
  return rows;
}

export async function caseUnits(lang: string | undefined, detail: boolean): Promise<void> {
  const langs = lang === undefined ? Object.keys(UNIT_SYNTAX) : lang.split(',');
  console.log(`  three alike units (build, deploy, lint), ${STEPS} steps each; the edit at the end of deploy`);
  console.log('  form: generate — the pattern generate writes; D — written by hand, names its unit; above — a comment over deploy\n');
  for (const l of langs) {
    for (const row of await unitsProbe(l)) {
      const cells = [...row.drifts].map(([d, o]) => `${d} ${o}`).join(', ');
      console.log(`  ${row.language.padEnd(6)} ${row.form.padEnd(9)} ${cells}`);
      if (detail) console.log(`         ${row.pattern}`);
    }
  }
}
