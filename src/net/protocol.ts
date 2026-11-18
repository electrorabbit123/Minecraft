/**
 * Client/server protocol.
 *
 * The same messages are used for the in-process local host (structured-clone over a worker port)
 * and, later, a remote server (binary framing over WebSocket). PROTOCOL_VERSION is independent
 * of the save format version and of the world-generation version.
 *
 * Trust model: the server treats every client message as hostile input. `validateClientMessage`
 * checks structure, types, ranges and sizes before any handler sees a message; handlers then
 * check game rules (reach, permissions, rate limits). The client is never the authority on
 * anything but its own input.
 */
import { WORLD_LIMIT } from '../core/coords.ts';
import { isValidId } from '../core/registry.ts';
import type { GameMode } from '../physics/player.ts';

export const PROTOCOL_VERSION = 1;
export const MAX_VIEW_DISTANCE = 16;
export const MIN_VIEW_DISTANCE = 2;
export const MAX_NAME_LENGTH = 24;
export const MAX_COMMAND_LENGTH = 256;

export const MoveFlag = { Sprint: 1, Crouch: 2, Flying: 4 } as const;

/* ------------------------------------ client -> server ------------------------------------ */

export interface HelloMsg {
  t: 'hello';
  protocol: number;
  /** Fingerprint of the client's content registries; numeric ids are only exchanged if it matches. */
  content: string;
  name: string;
  viewDistance: number;
}
export interface MoveMsg {
  t: 'move';
  seq: number;
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  onGround: boolean;
  flags: number;
}
export interface BreakBlockMsg {
  t: 'break';
  x: number;
  y: number;
  z: number;
}
export interface PlaceBlockMsg {
  t: 'place';
  /** Targeted block and the face that was hit. */
  x: number;
  y: number;
  z: number;
  face: number;
  hitY: number;
  /** Block identifier to place (build mode palette). */
  block: string;
}
export interface ViewDistanceMsg {
  t: 'viewDistance';
  value: number;
}
export interface CommandMsg {
  t: 'command';
  text: string;
}
export interface PingMsg {
  t: 'ping';
  time: number;
}

export type ClientMessage = HelloMsg | MoveMsg | BreakBlockMsg | PlaceBlockMsg | ViewDistanceMsg | CommandMsg | PingMsg;

/* ------------------------------------ server -> client ------------------------------------ */

export interface WelcomeMsg {
  t: 'welcome';
  protocol: number;
  playerId: string;
  worldName: string;
  dimension: string;
  mode: GameMode;
  viewDistance: number;
  ticksPerSecond: number;
  dayLength: number;
  /** True when the previous session of this world did not shut down cleanly. */
  recoveredFromCrash: boolean;
}
export interface RejectMsg {
  t: 'reject';
  /** Machine-readable reason; the client maps it to localized text. */
  code: 'protocol_mismatch' | 'content_mismatch' | 'bad_hello' | 'server_full';
  detail: string;
}
/** Authoritative position: initial spawn, teleports, and corrections of rejected movement. */
export interface PositionMsg {
  t: 'position';
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  /** Whether the player is flying at this position (authoritative; the client does not guess). */
  flying: boolean;
  reason: 'spawn' | 'teleport' | 'correction';
}
export interface ChunkMsg {
  t: 'chunk';
  cx: number;
  cz: number;
  /** Chunk in net codec form, including light. */
  data: Uint8Array;
}
export interface UnloadChunkMsg {
  t: 'unload';
  cx: number;
  cz: number;
}
export interface BlockUpdatesMsg {
  t: 'blocks';
  /** Flat [x, y, z, state] records. */
  updates: Int32Array;
}
export interface LightSection {
  sy: number;
  /** 4096 packed light bytes, or null when the section is uniform. */
  data: Uint8Array | null;
  uniform: number;
}
export interface LightMsg {
  t: 'light';
  cx: number;
  cz: number;
  sections: LightSection[];
}
export interface TimeMsg {
  t: 'time';
  /** Total ticks the world has run. */
  worldTime: number;
  /** Tick within the day/night cycle (drives the sun). */
  dayTime: number;
  frozen: boolean;
}
export interface ModeMsg {
  t: 'mode';
  mode: GameMode;
}
/** A message for the player, as a localization key plus parameters (never pre-rendered text). */
export interface NoticeMsg {
  t: 'notice';
  level: 'info' | 'warn' | 'error';
  key: string;
  params?: Record<string, string | number>;
}
export interface ServerStatsMsg {
  t: 'stats';
  tickMs: number;
  maxTickMs: number;
  loadedChunks: number;
  readyChunks: number;
  pendingLoads: number;
  pendingSaves: number;
  lightMs: number;
}
export interface PongMsg {
  t: 'pong';
  time: number;
}

export type ServerMessage =
  | WelcomeMsg
  | RejectMsg
  | PositionMsg
  | ChunkMsg
  | UnloadChunkMsg
  | BlockUpdatesMsg
  | LightMsg
  | TimeMsg
  | ModeMsg
  | NoticeMsg
  | ServerStatsMsg
  | PongMsg;

/* --------------------------------------- validation --------------------------------------- */

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isInt = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;
const isNum = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
const isStr = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;
/** Printable text without control characters; used for names and commands. */
const isCleanText = (v: unknown, max: number): v is string => {
  if (!isStr(v, max)) return false;
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return false;
  }
  return true;
};
const Y_LIMIT = 4096;

/**
 * Returns a sanitized copy of a client message, or null if it is malformed in any way.
 * Only known fields are copied, so unexpected extra data never reaches handlers.
 */
export const validateClientMessage = (raw: unknown): ClientMessage | null => {
  if (!isObj(raw) || typeof raw.t !== 'string') return null;
  switch (raw.t) {
    case 'hello':
      if (!isInt(raw.protocol, 0, 1e6) || !isStr(raw.content, 128) || !isCleanText(raw.name, MAX_NAME_LENGTH) || raw.name.trim().length === 0) return null;
      if (!isInt(raw.viewDistance, 1, 64)) return null;
      return { t: 'hello', protocol: raw.protocol, content: raw.content, name: raw.name.trim(), viewDistance: raw.viewDistance };
    case 'move':
      if (!isInt(raw.seq, 0, Number.MAX_SAFE_INTEGER)) return null;
      if (!isNum(raw.x, -WORLD_LIMIT, WORLD_LIMIT) || !isNum(raw.z, -WORLD_LIMIT, WORLD_LIMIT) || !isNum(raw.y, -Y_LIMIT, Y_LIMIT)) return null;
      if (!isNum(raw.yaw, -1e4, 1e4) || !isNum(raw.pitch, -Math.PI / 2 - 0.01, Math.PI / 2 + 0.01)) return null;
      if (typeof raw.onGround !== 'boolean' || !isInt(raw.flags, 0, 7)) return null;
      return { t: 'move', seq: raw.seq, x: raw.x, y: raw.y, z: raw.z, yaw: raw.yaw, pitch: raw.pitch, onGround: raw.onGround, flags: raw.flags };
    case 'break':
      if (!isInt(raw.x, -WORLD_LIMIT, WORLD_LIMIT) || !isInt(raw.z, -WORLD_LIMIT, WORLD_LIMIT) || !isInt(raw.y, -Y_LIMIT, Y_LIMIT)) return null;
      return { t: 'break', x: raw.x, y: raw.y, z: raw.z };
    case 'place':
      if (!isInt(raw.x, -WORLD_LIMIT, WORLD_LIMIT) || !isInt(raw.z, -WORLD_LIMIT, WORLD_LIMIT) || !isInt(raw.y, -Y_LIMIT, Y_LIMIT)) return null;
      if (!isInt(raw.face, 0, 5) || !isNum(raw.hitY, 0, 1) || !isValidId(raw.block)) return null;
      return { t: 'place', x: raw.x, y: raw.y, z: raw.z, face: raw.face, hitY: raw.hitY, block: raw.block };
    case 'viewDistance':
      if (!isInt(raw.value, 1, 64)) return null;
      return { t: 'viewDistance', value: raw.value };
    case 'command':
      if (!isCleanText(raw.text, MAX_COMMAND_LENGTH) || raw.text.length === 0) return null;
      return { t: 'command', text: raw.text };
    case 'ping':
      if (!isNum(raw.time, 0, Number.MAX_SAFE_INTEGER)) return null;
      return { t: 'ping', time: raw.time };
    default:
      return null;
  }
};
