/** What can be typed next on the command line. Pure: works from the server's list of commands. */
import type { CommandInfo } from '../net/protocol.ts';

export interface Completion {
  /** The whole line with this choice made. */
  line: string;
  label: string;
  /** Localization key of the command's description, for command names. */
  help?: string;
}

/** Names for words the server cannot list, by argument name. */
export type Vocabulary = Record<string, readonly string[]>;

const MAX = 40;
type Arg = CommandInfo['forms'][number][number];

/** One way of writing a command: "/give <item> [count]". */
export const usageOf = (name: string, args: readonly Arg[]): string => ['/' + name, ...args.map((a) => (a.optional ? `[${a.name}]` : a.type === 'enum' && a.values!.length === 1 ? a.values![0]! : `<${a.name}>`))].join(' ');

export const complete = (text: string, commands: readonly CommandInfo[], words: Vocabulary): { choices: Completion[]; usage: string[] } => {
  if (!text.startsWith('/')) return { choices: [], usage: [] };
  const parts = text.slice(1).split(/\s+/);
  const typed = parts[parts.length - 1]!.toLowerCase();
  if (parts.length === 1) {
    const choices = commands.filter((c) => c.name.startsWith(typed)).map((c) => ({ line: `/${c.name}${c.forms.some((f) => f.length > 0) ? ' ' : ''}`, label: `/${c.name}`, help: c.help }));
    return { choices, usage: [] };
  }
  const def = commands.find((c) => c.name === parts[0]!.toLowerCase());
  if (!def) return { choices: [], usage: [] };
  const index = parts.length - 2;
  // Ways of writing it that agree with what is there already.
  const forms = def.forms.filter((f) => parts.slice(1, -1).every((p, i) => (f[i] ? f[i]!.type !== 'enum' || f[i]!.values!.includes(p.toLowerCase()) : f[f.length - 1]?.type === 'text')));
  const found = new Set<string>();
  for (const form of forms) {
    const arg = form[index];
    if (!arg) continue;
    const list = arg.type === 'enum' ? arg.values! : arg.type === 'coord' ? ['~'] : arg.type === 'blockstate' ? (words.block ?? []) : (words[arg.name] ?? []);
    for (const v of list) if (v.toLowerCase().startsWith(typed)) found.add(v);
    // Then names with it somewhere inside.
    for (const v of list) if (typed.length > 1 && v.toLowerCase().includes(typed)) found.add(v);
  }
  const before = '/' + parts.slice(0, -1).join(' ');
  const choices = [...found].filter((v) => v !== parts[parts.length - 1]).slice(0, MAX).map((v) => ({ line: `${before} ${v}${forms.some((f) => f.length > index + 1) ? ' ' : ''}`, label: v }));
  return { choices, usage: [...new Set(forms.map((f) => usageOf(def.name, f)))].slice(0, 4) };
};
