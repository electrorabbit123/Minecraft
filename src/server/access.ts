/**
 * Who may join a dedicated server and what they may do there: name ownership, roles, bans and
 * the allowlist. Pure data and rules; the dedicated server supplies hashing and storage.
 *
 * There are no accounts. A name belongs to whoever first joins with it: the client keeps a random
 * token per server and the server keeps only its hash, so nobody else can use that name.
 */
import type { RejectCode } from '../net/protocol.ts';
import { PermissionLevel } from './commands.ts';

export const ROLES = { player: PermissionLevel.Player, moderator: PermissionLevel.Moderator, operator: PermissionLevel.Operator } as const;
export type Role = keyof typeof ROLES;

export interface AccessRecord {
  name: string;
  /** Hash of the owner's token; empty until someone joins with this name. */
  token: string;
  role: Role;
  allowed: boolean;
  ban: { reason: string; by: string; at: number } | null;
}

export interface AccessData {
  allowlist: boolean;
  players: Record<string, AccessRecord>;
  /** Banned network addresses and why. */
  addresses: Record<string, string>;
}

export const MIN_TOKEN_LENGTH = 16;

export class AccessList {
  readonly data: AccessData;
  private readonly hash: (token: string) => string;
  /** Called after every change, to store it. */
  private readonly changed: () => void;

  constructor(raw: unknown, hash: (token: string) => string, changed: () => void) {
    this.data = sanitizeAccess(raw);
    this.hash = hash;
    this.changed = changed;
  }

  /** Decides a join; null lets the player in (and claims the name if it was free). */
  admit(id: string, name: string, token: string | undefined, address: string): RejectCode | null {
    if (!token || token.length < MIN_TOKEN_LENGTH) return 'bad_hello';
    const hashed = this.hash(token);
    const known = this.data.players[id];
    if (address in this.data.addresses) return 'banned';
    // A ban follows the client's token too, so picking another name does not get around it.
    if (Object.values(this.data.players).some((r) => r.ban && (r === known || r.token === hashed))) return 'banned';
    if (known?.token && known.token !== hashed) return 'name_taken';
    if (this.data.allowlist && !known?.allowed && this.permission(id) < PermissionLevel.Operator) return 'not_allowed';
    if (!known?.token) {
      // shortcut: every new name adds a record for good; prune old ones if a public server collects very many.
      const r = this.record(id, name);
      r.name = name;
      r.token = hashed;
      this.changed();
    }
    return null;
  }

  permission(id: string): number {
    return ROLES[this.data.players[id]?.role ?? 'player'];
  }

  get(id: string): AccessRecord | undefined {
    return this.data.players[id];
  }

  private record(id: string, name = id): AccessRecord {
    return (this.data.players[id] ??= { name, token: '', role: 'player', allowed: false, ban: null });
  }

  /** False if nobody has joined with that name yet: a role on a free name would go to whoever takes it first. */
  setRole(id: string, role: Role): boolean {
    const r = this.data.players[id];
    if (!r?.token) return false;
    r.role = role;
    this.changed();
    return true;
  }

  ban(id: string, reason: string, by: string, address?: string): void {
    this.record(id).ban = { reason, by, at: Date.now() };
    if (address) this.data.addresses[address] = id;
    this.changed();
  }

  /** Lifts a player's ban and any address ban made with it. Returns whether there was one. */
  pardon(id: string): boolean {
    const r = this.data.players[id];
    const addresses = Object.keys(this.data.addresses).filter((a) => this.data.addresses[a] === id);
    if (!r?.ban && addresses.length === 0) return false;
    if (r) r.ban = null;
    for (const a of addresses) delete this.data.addresses[a];
    this.changed();
    return true;
  }

  setAllowlist(on: boolean): void {
    this.data.allowlist = on;
    this.changed();
  }

  setAllowed(id: string, allowed: boolean): void {
    this.record(id).allowed = allowed;
    this.changed();
  }
}

/** Rebuilds the data from a stored file. Throws on anything that is not an access file, so a damaged one never means "no bans". */
export const sanitizeAccess = (raw: unknown): AccessData => {
  // No prototype: names like "constructor" must not find anything.
  const out: AccessData = { allowlist: false, players: Object.create(null) as AccessData['players'], addresses: Object.create(null) as AccessData['addresses'] };
  if (raw === null || raw === undefined) return out;
  const r = raw as Partial<AccessData>;
  if (typeof r !== 'object' || typeof r.players !== 'object' || r.players === null || typeof r.addresses !== 'object' || r.addresses === null) throw new Error('not an access file');
  out.allowlist = r.allowlist === true;
  for (const [id, p] of Object.entries(r.players)) {
    if (typeof p?.name !== 'string' || typeof p.token !== 'string') throw new Error(`bad player record "${id}"`);
    out.players[id] = {
      name: p.name,
      token: p.token,
      role: Object.hasOwn(ROLES, p.role) ? p.role : 'player',
      allowed: p.allowed === true,
      ban: p.ban ? { reason: String(p.ban.reason ?? ''), by: String(p.ban.by ?? ''), at: Number(p.ban.at) || 0 } : null,
    };
  }
  for (const [a, id] of Object.entries(r.addresses)) out.addresses[a] = String(id);
  return out;
};
