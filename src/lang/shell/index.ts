import { makeTextAdapter } from '../make-text-adapter.ts';
import { replaceWhitespaceOutsideStrings } from '../zones.ts';
import type { StringRule } from '../zones.ts';
import { literalZones } from '../syntax.ts';
import type { Syntax } from '../syntax.ts';
import { wordSpans } from '../word-blocks.ts';

const HEREDOC: StringRule = {
  open: /(?<!<)(?<!\(\([^\n]*)<<(?!<)(-?)[ \t]*(?:'([A-Za-z_]\w*)'|"([A-Za-z_]\w*)"|\\?([A-Za-z_]\w*))/,
  close: (m) => new RegExp(`\\n${m[1] === '-' ? '[ \\t]*' : ''}${m[2] ?? m[3] ?? m[4]}[ \\t]*(?=\\n|$)`),
  multiline: true,
  canon: false,
};

const COMMAND = ';&|(){';

// The record of the language (`lang/syntax.ts`): comments, strings, pairs. The pairs of words
// are its units too: `if` … `fi`, `case` … `esac`, `do` … `done` (`for`, `while`, `until`).
export const syntax: Syntax = {
  lineComments: [/(?<![^\s])#/],
  blockComments: [],
  strings: [
    { open: '"', close: '"', escape: '\\' },
    { open: "'", close: "'" },
    HEREDOC,
  ],
  pairs: [
    { kind: 'sign', open: '(', close: ')' },
    { kind: 'sign', open: '[', close: ']' },
    { kind: 'sign', open: '{', close: '}' },
    // a word counts where a command starts: at the start of a line or after `;` `&` `|` `(` `)` `{`
    { kind: 'word', open: 'if', close: 'fi', after: COMMAND },
    { kind: 'word', open: 'case', close: 'esac', after: COMMAND },
    { kind: 'word', open: 'do', close: 'done', after: COMMAND },
  ],
};

const ZONES = literalZones(syntax, 'canon');

// The indentation of a line stays as it is: a here-document keeps it. A run of whitespace
// inside a line reads as one space, and a space is never dropped — in shell `a = 1` runs
// the command `a`, `a=1` sets a variable.
export function normalize(raw: string): string {
  return replaceWhitespaceOutsideStrings(raw, ZONES, (ws, off) => {
    if (off === 0) return ws.replace(/^\uFEFF/, '');
    const newline = ws.lastIndexOf('\n');
    if (newline !== -1) return ws.slice(0, newline + 1).replace(/[^\n]/g, '') + ws.slice(newline + 1);
    return off + ws.length === raw.length ? '' : ' ';
  });
}

export const shellAdapter = makeTextAdapter({
  name: 'shell',
  extensions: ['.sh', '.bash'],
  fileNames: ['postinst', 'postrm', 'preinst', 'prerm'],
  normalize,
  syntax,
  canonKeepsLines: true,
  lines: {
    closers: ';,)]}',
    continues: '([{,',
    resumes: ')]}',
    continuation: '\\',
  },
  endsStatement: ';,{}',
  units: (source) => wordSpans(source, syntax),
});
