/**
 * Typed command system (server-authoritative).
 *
 * A command is a list of argument specs plus a handler. Parsing validates every argument before
 * the handler runs; failures produce a specific, localizable error. Permission is checked here on
 * the server for every invocation, never by hiding UI on the client.
 */
import { WORLD_LIMIT } from '../core/coords.ts';
import type { CommandInfo } from '../net/protocol.ts';

export const PermissionLevel = { Player: 0, Moderator: 1, Operator: 2, Developer: 3 } as const;
export type PermissionLevelValue = (typeof PermissionLevel)[keyof typeof PermissionLevel];

export type ArgSpec =
  | { name: string; type: 'int'; min?: number; max?: number; optional?: boolean }
  | { name: string; type: 'number'; min?: number; max?: number; optional?: boolean }
  | { name: string; type: 'word'; optional?: boolean }
  /** The rest of the line, spaces included. Only as the last argument. */
  | { name: string; type: 'text'; optional?: boolean }
  /** A block id with optional properties, e.g. grain_crop[age=7]. */
  | { name: string; type: 'blockstate'; optional?: boolean }
  | { name: string; type: 'enum'; values: readonly string[]; optional?: boolean }
  /** A coordinate; `~` or `~5` is relative to the caller's current position on that axis. */
  | { name: string; type: 'coord'; axis: 'x' | 'y' | 'z'; optional?: boolean };

export interface CommandReply {
  level: 'info' | 'warn' | 'error';
  /** Localization key. */
  key: string;
  params?: Record<string, string | number>;
}

export interface CommandContext<Caller> {
  caller: Caller;
  /** Caller position, for relative coordinates. */
  origin: { x: number; y: number; z: number };
  reply(r: CommandReply): void;
}

export interface CommandDef<Caller> {
  name: string;
  permission: PermissionLevelValue;
  /** Alternative argument lists; the first that parses wins. */
  forms: { args: readonly ArgSpec[]; run(ctx: CommandContext<Caller>, args: Record<string, string | number>): void }[];
  /** Localization key describing the command (used by help and autocomplete). */
  help: string;
}

const parseArg = (spec: ArgSpec, token: string, origin: { x: number; y: number; z: number }): string | number | null => {
  switch (spec.type) {
    case 'int': {
      if (!/^-?\d{1,15}$/.test(token)) return null;
      const n = Number(token);
      if ((spec.min !== undefined && n < spec.min) || (spec.max !== undefined && n > spec.max)) return null;
      return n;
    }
    case 'number': {
      if (!/^-?\d{1,15}(\.\d{1,8})?$/.test(token)) return null;
      const n = Number(token);
      if ((spec.min !== undefined && n < spec.min) || (spec.max !== undefined && n > spec.max)) return null;
      return n;
    }
    case 'word':
      return /^[a-z0-9_:./-]{1,96}$/i.test(token) ? token : null;
    case 'text':
      return token;
    case 'blockstate':
      return /^[a-z0-9_:./-]{1,64}(\[[a-z0-9_]+=[a-z0-9_]+(,[a-z0-9_]+=[a-z0-9_]+)*\])?$/i.test(token) ? token.toLowerCase() : null;
    case 'enum':
      return spec.values.includes(token.toLowerCase()) ? token.toLowerCase() : null;
    case 'coord': {
      let value: number;
      if (token.startsWith('~')) {
        const rest = token.slice(1);
        if (rest !== '' && !/^-?\d{1,9}(\.\d{1,6})?$/.test(rest)) return null;
        value = origin[spec.axis] + (rest === '' ? 0 : Number(rest));
      } else {
        if (!/^-?\d{1,9}(\.\d{1,6})?$/.test(token)) return null;
        value = Number(token);
      }
      const limit = spec.axis === 'y' ? 4096 : WORLD_LIMIT;
      return Math.abs(value) <= limit ? value : null;
    }
  }
};

export class CommandRegistry<Caller> {
  private readonly commands = new Map<string, CommandDef<Caller>>();

  register(def: CommandDef<Caller>): void {
    this.commands.set(def.name, def);
  }

  names(): string[] {
    return [...this.commands.keys()].sort();
  }

  /** Every command this permission allows, as the client's command line needs it. */
  describe(permission: number): CommandInfo[] {
    return this.names()
      .map((n) => this.commands.get(n)!)
      .filter((d) => d.permission <= permission)
      .map((d) => ({ name: d.name, help: d.help, forms: d.forms.map((f) => f.args.map((a) => ({ name: a.name, type: a.type, ...(a.optional ? { optional: true } : {}), ...(a.type === 'enum' ? { values: a.values } : {}) }))) }));
  }

  /** Command names and enum values that complete the given partial input, for autocomplete. */
  suggest(partial: string, permission: number): string[] {
    const text = partial.startsWith('/') ? partial.slice(1) : partial;
    const tokens = text.split(/\s+/);
    if (tokens.length <= 1) {
      return this.names().filter((n) => n.startsWith(tokens[0] ?? '') && this.commands.get(n)!.permission <= permission);
    }
    const def = this.commands.get(tokens[0]!);
    if (!def || def.permission > permission) return [];
    const out = new Set<string>();
    const index = tokens.length - 2;
    const last = tokens[tokens.length - 1]!.toLowerCase();
    for (const form of def.forms) {
      const spec = form.args[index];
      if (spec?.type === 'enum') for (const v of spec.values) if (v.startsWith(last)) out.add(v);
    }
    return [...out].sort();
  }

  /** Parses and runs a command line. Always replies; never throws for bad input. */
  execute(line: string, permission: number, ctx: CommandContext<Caller>): boolean {
    const text = line.trim().replace(/^\//, '');
    const tokens = text.split(/\s+/).filter((t) => t.length > 0);
    const name = (tokens.shift() ?? '').toLowerCase();
    const def = this.commands.get(name);
    if (!def) {
      ctx.reply({ level: 'error', key: 'command.unknown', params: { name: name.slice(0, 32) } });
      return false;
    }
    if (def.permission > permission) {
      ctx.reply({ level: 'error', key: 'command.no_permission', params: { name } });
      return false;
    }
    for (const form of def.forms) {
      const required = form.args.filter((a) => !a.optional).length;
      const last = form.args.length - 1;
      const rest = form.args[last]?.type === 'text';
      if (tokens.length < required || (tokens.length > form.args.length && !rest)) continue;
      const words = rest && tokens.length > last ? [...tokens.slice(0, last), tokens.slice(last).join(' ')] : tokens;
      const parsed: Record<string, string | number> = {};
      let ok = true;
      for (let i = 0; i < words.length && ok; i++) {
        const v = parseArg(form.args[i]!, words[i]!, ctx.origin);
        if (v === null) ok = false;
        else parsed[form.args[i]!.name] = v;
      }
      if (!ok) continue;
      form.run(ctx, parsed);
      return true;
    }
    ctx.reply({ level: 'error', key: 'command.bad_arguments', params: { name, usage: this.usage(def) } });
    return false;
  }

  usage(def: CommandDef<Caller>): string {
    return def.forms
      .map((f) => `/${def.name} ${f.args.map((a) => (a.type === 'enum' ? a.values.join('|') : `<${a.name}>`)).map((s, i) => (f.args[i]!.optional ? `[${s}]` : s)).join(' ')}`.trim())
      .join('  or  ');
  }
}
