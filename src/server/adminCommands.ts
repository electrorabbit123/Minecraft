/**
 * Commands about the people on a server rather than the world: chat, roles, bans and the
 * allowlist. The same ones run in the game and on the dedicated server's console.
 */
import type { NoticeMsg, RejectCode, ServerMessage } from '../net/protocol.ts';
import { ROLES, type AccessList, type Role } from './access.ts';
import { PermissionLevel, type CommandContext, type CommandRegistry } from './commands.ts';

export interface AdminCaller {
  readonly id: string;
  readonly name: string;
}

export interface OnlinePlayer extends AdminCaller {
  readonly address: string;
  send(msg: ServerMessage): void;
}

export interface AdminHost {
  readonly access: AccessList | null;
  readonly maxPlayers: number;
  online(): readonly OnlinePlayer[];
  permission(id: string): number;
  end(p: OnlinePlayer, code: RejectCode, detail: string): void;
  chat(from: string, text: string): void;
}

/** The dedicated server's own console: above every role. */
export const CONSOLE: AdminCaller = { id: '(console)', name: 'Server' };

/** The id a player name stands for; names that differ only in case or odd characters are the same player. */
export const playerIdOf = (name: string): string => name.toLowerCase().replace(/[^a-z0-9_-]+/g, '_').slice(0, 24);

export const registerAdminCommands = <C extends AdminCaller>(registry: CommandRegistry<C>, host: AdminHost): void => {
  const player = { name: 'player', type: 'word' } as const;
  const reason = { name: 'reason', type: 'text', optional: true } as const;
  const rank = (id: string): number => (id === CONSOLE.id ? PermissionLevel.Developer : host.permission(id));
  const ok = (ctx: CommandContext<C>, key: string, params?: NoticeMsg['params']): void => ctx.reply({ level: 'info', key, params });
  const no = (ctx: CommandContext<C>, key: string, params?: NoticeMsg['params']): void => ctx.reply({ level: 'error', key, params });
  const find = (name: unknown): OnlinePlayer | undefined => host.online().find((p) => p.id === playerIdOf(String(name)));
  /** The server's access list, once the caller is known to stand above the player it concerns. */
  const over = (ctx: CommandContext<C>, id: string): AccessList | null => {
    if (!host.access) no(ctx, 'command.admin.local');
    else if (rank(id) >= rank(ctx.caller.id)) no(ctx, 'command.admin.outranked', { name: id });
    else return host.access;
    return null;
  };

  registry.register({
    name: 'list',
    permission: PermissionLevel.Player,
    help: 'command.list.help',
    forms: [{ args: [], run: (ctx) => ok(ctx, 'command.list.done', { count: host.online().length, max: host.maxPlayers, names: host.online().map((p) => p.name).join(', ') }) }],
  });
  registry.register({
    name: 'msg',
    permission: PermissionLevel.Player,
    help: 'command.msg.help',
    forms: [
      {
        args: [player, { name: 'text', type: 'text' }],
        run: (ctx, a) => {
          const to = find(a.player);
          if (!to) return no(ctx, 'command.admin.offline', { name: String(a.player) });
          to.send({ t: 'chat', from: ctx.caller.name, text: String(a.text), whisper: true });
          ok(ctx, 'command.msg.done', { name: to.name, text: String(a.text) });
        },
      },
    ],
  });
  registry.register({
    name: 'say',
    permission: PermissionLevel.Operator,
    help: 'command.say.help',
    forms: [{ args: [{ name: 'text', type: 'text' }], run: (ctx, a) => host.chat(ctx.caller.name, String(a.text)) }],
  });
  registry.register({
    name: 'kick',
    permission: PermissionLevel.Moderator,
    help: 'command.kick.help',
    forms: [
      {
        args: [player, reason],
        run: (ctx, a) => {
          const p = find(a.player);
          if (!p) return no(ctx, 'command.admin.offline', { name: String(a.player) });
          if (!over(ctx, p.id)) return;
          host.end(p, 'kicked', String(a.reason ?? ''));
          ok(ctx, 'command.kick.done', { name: p.name });
        },
      },
    ],
  });
  for (const byAddress of [false, true]) {
    const name = byAddress ? 'banip' : 'ban';
    registry.register({
      name,
      permission: byAddress ? PermissionLevel.Operator : PermissionLevel.Moderator,
      help: `command.${name}.help`,
      forms: [
        {
          args: [player, reason],
          run: (ctx, a) => {
            const id = playerIdOf(String(a.player));
            const access = over(ctx, id);
            if (!access) return;
            const p = find(id);
            if (byAddress && !p) return no(ctx, 'command.admin.offline', { name: id });
            const why = String(a.reason ?? '');
            access.ban(id, why, ctx.caller.name, byAddress ? p!.address : undefined);
            if (p) host.end(p, 'banned', why);
            ok(ctx, 'command.ban.done', { name: id });
          },
        },
      ],
    });
  }
  registry.register({
    name: 'pardon',
    permission: PermissionLevel.Moderator,
    help: 'command.pardon.help',
    forms: [
      {
        args: [player],
        run: (ctx, a) => {
          const id = playerIdOf(String(a.player));
          const access = over(ctx, id);
          if (!access) return;
          if (access.pardon(id)) ok(ctx, 'command.pardon.done', { name: id });
          else no(ctx, 'command.pardon.none', { name: id });
        },
      },
    ],
  });
  registry.register({
    name: 'role',
    permission: PermissionLevel.Operator,
    help: 'command.role.help',
    forms: [
      {
        args: [player, { name: 'role', type: 'enum', values: Object.keys(ROLES) }],
        run: (ctx, a) => {
          const id = playerIdOf(String(a.player));
          const role = a.role as Role;
          const access = over(ctx, id);
          if (!access) return;
          // Nobody can make someone their equal; operators are named from the console.
          if (ROLES[role] >= rank(ctx.caller.id)) return no(ctx, 'command.role.too_high');
          if (!access.setRole(id, role)) return no(ctx, 'command.role.unknown', { name: id });
          ok(ctx, 'command.role.done', { name: id, role });
        },
      },
    ],
  });
  registry.register({
    name: 'allowlist',
    permission: PermissionLevel.Operator,
    help: 'command.allowlist.help',
    forms: [
      {
        args: [{ name: 'change', type: 'enum', values: ['add', 'remove'] }, player],
        run: (ctx, a) => {
          const id = playerIdOf(String(a.player));
          const access = over(ctx, id);
          if (!access) return;
          access.setAllowed(id, a.change === 'add');
          ok(ctx, a.change === 'add' ? 'command.allowlist.added' : 'command.allowlist.removed', { name: id });
        },
      },
      {
        args: [{ name: 'state', type: 'enum', values: ['on', 'off', 'list'] }],
        run: (ctx, a) => {
          const access = host.access;
          if (!access) return no(ctx, 'command.admin.local');
          if (a.state !== 'list') access.setAllowlist(a.state === 'on');
          const names = Object.entries(access.data.players).filter(([, r]) => r.allowed).map(([id]) => id);
          ok(ctx, access.data.allowlist ? 'command.allowlist.on' : 'command.allowlist.off', { names: names.join(', ') || '-' });
        },
      },
    ],
  });
};
