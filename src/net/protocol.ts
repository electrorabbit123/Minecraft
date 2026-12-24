/**
 * Client/server protocol.
 *
 * The same messages are used for the in-process local host (structured-clone over a worker port)
 * and a remote server (framed over a WebSocket, see socket.ts). PROTOCOL_VERSION is independent
 * of the save format version and of the world-generation version.
 *
 * Trust model: the server treats every client message as hostile input. `validateClientMessage`
 * checks structure, types, ranges and sizes before any handler sees a message; handlers then
 * check game rules (reach, permissions, rate limits). The client is never the authority on
 * anything but its own input.
 */
import type { WindowKind } from '../items/windows.ts';
import type { StackData } from '../items/items.ts';
import type { RuneOffer } from '../items/runes.ts';
import type { TradeView } from '../server/trading.ts';
import { BOOK_PAGES, BOOK_PAGE_LENGTH, BOOK_TITLE_LENGTH, SIGN_LINES, SIGN_LINE_LENGTH, sanitizeBook, sanitizeSignLines, type BannerDesign } from '../items/decor.ts';
import { PLAYER_OFFHAND } from '../items/inventory.ts';
import { isSkin } from '../entities/outfit.ts';
import { WORLD_LIMIT } from '../core/coords.ts';
import { isValidId } from '../core/registry.ts';
import type { GameMode } from '../physics/player.ts';

export const PROTOCOL_VERSION = 11;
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
  /** Proves ownership of the name on a dedicated server: a random secret kept per server address. */
  token?: string;
  /** Colours of the player's skin (see entities/outfit.ts). */
  skin?: string;
}
export interface MoveMsg {
  t: 'move';
  seq: number;
  /** `id` of the last position message applied. Moves made before the client saw the latest one are ignored. */
  ack: number;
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
  /** With the item in the off hand. */
  off?: boolean;
}
export interface ViewDistanceMsg {
  t: 'viewDistance';
  value: number;
}
export interface CommandMsg {
  t: 'command';
  text: string;
}
/** Something said to everyone. */
export interface SayMsg {
  t: 'say';
  text: string;
}
/** Asks which commands this player may use. */
export interface RequestCommandsMsg {
  t: 'requestCommands';
}
export interface PingMsg {
  t: 'ping';
  time: number;
}

/** Survival digging: the server times the dig from this message to the matching "break". */
export interface DigMsg {
  t: 'dig';
  x: number;
  y: number;
  z: number;
  /** "start" a dig, or "abort" the current one. */
  action: 'start' | 'abort';
}
/** Select a hotbar slot (0..8). */
export interface SelectMsg {
  t: 'select';
  slot: number;
}
/** Use (right click) a block that has an interaction: opens its window. */
export interface UseBlockMsg {
  t: 'use';
  x: number;
  y: number;
  z: number;
  off?: boolean;
}
/**
 * Use (right click) the held item on its own: put on armor, or start / stop eating (eating needs
 * the button held for the item's eating time; "stop" cancels).
 */
export interface UseItemMsg {
  t: 'useItem';
  state: 'start' | 'stop';
  off?: boolean;
}
/** Swap what the two hands hold. */
export interface SwapHandsMsg {
  t: 'swapHands';
}
/** Come back to life after dying. */
export interface RespawnMsg {
  t: 'respawn';
}
/** Hit a creature (melee). */
export interface AttackMsg {
  t: 'attack';
  id: number;
}
/** Use (right click) a creature: feed, tame, mount. */
export interface InteractMsg {
  t: 'interact';
  id: number;
}
/** Steering input while riding. */
export interface SteerMsg {
  t: 'steer';
  forward: number;
  strafe: number;
  jump: boolean;
  yaw: number;
}
export interface DismountMsg {
  t: 'dismount';
}
/** Get out of bed. */
export interface LeaveBedMsg {
  t: 'leaveBed';
}
/** Ask for the player's statistics (answered with playerStats). */
export interface RequestStatsMsg {
  t: 'requestStats';
}
export interface OpenInventoryMsg {
  t: 'openInventory';
}
export interface CloseWindowMsg {
  t: 'closeWindow';
  window: number;
}
/** One inventory transaction on an open window (see items/inventory.ts InventoryOp). */
export interface WindowOpMsg {
  t: 'windowOp';
  window: number;
  op: 'click' | 'shift' | 'swap' | 'drop' | 'collect' | 'dropCursor' | 'spread';
  slot: number;
  button: number;
  hotbar: number;
  all: boolean;
  /** 'spread': the slots dragged over, in order. */
  slots?: number[];
}
/** Recipe book: fill the open window's grid with a recipe's ingredients (`all` = as many as possible). */
/** Choose a villager's offer in a trade window (the payment is moved into place), or a rune at a rune table. */
export interface TradeSelectMsg {
  t: 'tradeSelect';
  window: number;
  index: number;
}
export interface FillRecipeMsg {
  t: 'fillRecipe';
  window: number;
  recipe: string;
  all: boolean;
}
/** Throw the held item (one, or the whole stack). */
export interface DropHeldMsg {
  t: 'dropHeld';
  all: boolean;
}
/** Build mode only: put any block or item into a hotbar slot. */
export interface CreativeSetMsg {
  t: 'creativeSet';
  slot: number;
  item: string;
}

export type ClientMessage =
  | HelloMsg
  | MoveMsg
  | BreakBlockMsg
  | PlaceBlockMsg
  | ViewDistanceMsg
  | CommandMsg
  | SayMsg
  | RequestCommandsMsg
  | PingMsg
  | DigMsg
  | SelectMsg
  | UseBlockMsg
  | UseItemMsg
  | SwapHandsMsg
  | RespawnMsg
  | LeaveBedMsg
  | AttackMsg
  | InteractMsg
  | SteerMsg
  | DismountMsg
  | RequestStatsMsg
  | FillRecipeMsg
  | OpenInventoryMsg
  | CloseWindowMsg
  | WindowOpMsg
  | DropHeldMsg
  | CreativeSetMsg
  | SignTextMsg
  | BookMsg
  | TradeSelectMsg;

/** New text for a sign the player is editing. */
export interface SignTextMsg {
  t: 'signText';
  x: number;
  y: number;
  z: number;
  lines: string[];
}
/** Saves the held notebook's pages; with a title, signs it (it can then only be read). */
export interface BookMsg {
  t: 'book';
  pages: string[];
  title?: string;
}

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
  /** Where the world starts (shown on the map), once known. */
  spawn: { x: number; y: number; z: number } | null;
}
/** Why the server ended or refused a session (each has a text: error.rejected.<code>). */
export const REJECT_CODES = ['protocol_mismatch', 'content_mismatch', 'bad_hello', 'server_full', 'already_connected', 'name_taken', 'banned', 'not_allowed', 'kicked', 'replaced', 'closing'] as const;
export type RejectCode = (typeof REJECT_CODES)[number];
export interface RejectMsg {
  t: 'reject';
  /** Machine-readable reason; the client maps it to localized text. */
  code: RejectCode;
  detail: string;
}
/** Authoritative position: initial spawn, teleports, and corrections of rejected movement. */
export interface PositionMsg {
  t: 'position';
  id: number;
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
/** Someone's words, exactly as written (shown as text, never translated). */
export interface ChatMsg {
  t: 'chat';
  from: string;
  text: string;
  /** Only for this player. */
  whisper?: boolean;
}
/** A command as the player types it: one list of arguments per way of writing it. */
export interface CommandInfo {
  name: string;
  /** Localization key. */
  help: string;
  forms: { name: string; type: string; optional?: boolean; values?: readonly string[] }[][];
}
export interface CommandsMsg {
  t: 'commands';
  list: CommandInfo[];
}
export interface ServerStatsMsg {
  t: 'stats';
  /** Ticks run per second of real time (20 when the server keeps up). */
  tps: number;
  tickMs: number;
  maxTickMs: number;
  loadedChunks: number;
  readyChunks: number;
  pendingLoads: number;
  pendingSaves: number;
  lightMs: number;
  /** Milliseconds a tick spends in each system, smoothed. */
  systems: [string, number][];
}
export interface PongMsg {
  t: 'pong';
  time: number;
}

export interface WireStack {
  item: string;
  count: number;
  data?: StackData;
}
/** Full contents of the player's own inventory (41 slots) and the selected hotbar slot. */
export interface InventoryMsg {
  t: 'inventory';
  slots: (WireStack | null)[];
  selected: number;
}
/** A window was opened or its contents changed. */
export interface WindowMsg {
  t: 'window';
  window: number;
  kind: WindowKind;
  slots: (WireStack | null)[];
  cursor: WireStack | null;
  ranges: Record<string, [number, number]>;
  /** Machine gauges (0..1), for furnace windows. */
  progress?: number;
  burn?: number;
  /** Trade windows: the villager's offers, level and experience. */
  trade?: TradeView;
  /** Rune tables: what can be set into the item, in the order tradeSelect picks from. */
  runes?: (RuneOffer & { affordable: boolean })[];
}
/** The player's own vitals, sent when they change. */
export interface VitalsMsg {
  t: 'vitals';
  health: number;
  food: number;
  saturation: number;
  air: number;
  maxAir: number;
  xp: number;
  /** Ticks left of the current meal (0 when not eating) and its total, for the eating indicator. */
  eating: number;
  eatTotal: number;
  /** On fire (the screen shows flames at the edges). */
  burning: boolean;
}
/** A creature came into view. */
export interface CreatureSpawnMsg {
  t: 'creatureSpawn';
  id: number;
  kind: string;
  x: number;
  y: number;
  z: number;
  yaw: number;
  health: number;
  baby: boolean;
  tamed: boolean;
  /** Lying down (a villager asleep in bed). */
  sleeping?: boolean;
  /** Another player (these have ids below zero): the name to show. */
  name?: string;
}
/** What another player holds and how they stand. */
export interface PlayerLookMsg {
  t: 'playerLook';
  id: number;
  held: string | null;
  offhand: string | null;
  /** Item ids worn on head, chest, legs and feet. */
  armor: (string | null)[];
  skin: string;
  blocking: boolean;
  crouching: boolean;
  sleeping: boolean;
}
/** Batched creature positions: flat [id, x, y, z, yaw] records. */
export interface CreatureMoveMsg {
  t: 'creatureMove';
  data: Float64Array;
}
/** Creatures left view, or died (the client plays the death animation). */
export interface CreatureRemoveMsg {
  t: 'creatureRemove';
  ids: number[];
  died: boolean;
}
export interface CreatureEventMsg {
  t: 'creatureEvent';
  id: number;
  event: 'hurt' | 'attack' | 'love' | 'grown' | 'sleep' | 'wake';
}
/** Projectiles in view this tick: flat [id, x, y, z, vx, vy, vz] records, with their kinds. */
export interface ProjectilesMsg {
  t: 'projectiles';
  data: Float64Array;
  kinds: string[];
}
export interface ProjectileRemoveMsg {
  t: 'projectileRemove';
  ids: number[];
}
/** Something exploded: clients shake the camera and flash. */
export interface ExplosionMsg {
  t: 'explosion';
  x: number;
  y: number;
  z: number;
  power: number;
}
/** Draw this box outline for a while (structure previews): minX, minY, minZ, maxX, maxY, maxZ. */
export interface OutlineMsg {
  t: 'outline';
  box: number[];
  seconds: number;
  /** The player's editing selection: stays until replaced; an empty box ends it. */
  selection?: boolean;
}
/** A sign's text or a banner's design at a block (or neither: it is gone). */
export interface DecorMsg {
  t: 'decor';
  x: number;
  y: number;
  z: number;
  lines?: string[];
  /** Sign text colour (a dye name). */
  color?: string;
  banner?: BannerDesign;
}
/**
 * Blocks a piston moved this tick, for the client to slide into place. `pieces` is flat:
 * x, y, z (end cell), state, dx, dy, dz (movement), hide (1 = stands in for the real block).
 */
export interface PistonMsg {
  t: 'piston';
  pieces: number[];
}
/** Opens the sign editor for a sign the player just placed or right-clicked. */
export interface EditSignMsg {
  t: 'editSign';
  x: number;
  y: number;
  z: number;
  lines: string[];
}
/** A sound at a place in the world (door opening, ...). Names are the client's sound list. */
export interface SoundMsg {
  t: 'sound';
  name: string;
  x: number;
  y: number;
  z: number;
}
/** The player started riding a creature (id) or got off (null). */
export interface RidingMsg {
  t: 'riding';
  id: number | null;
  /** Height of the seat above the creature's feet. */
  seat: number;
}
/** Push the player (melee hits, explosions later); added to the client's velocity. */
export interface KnockbackMsg {
  t: 'knockback';
  vx: number;
  vy: number;
  vz: number;
}
/** Active status effects and the attribute values they result in. */
export interface EffectsMsg {
  t: 'effects';
  effects: { id: string; level: number; ticks: number }[];
  attributes: Record<string, number>;
}
/** The player's statistics, sent on request. */
export interface PlayerStatsMsg {
  t: 'playerStats';
  values: Record<string, number>;
}
/** Current weather (sent on join and whenever it changes). */
export interface WeatherMsg {
  t: 'weather';
  kind: 'clear' | 'rain' | 'thunder';
}
/**
 * The player moved to another dimension: drop every chunk, creature and item of the old one and
 * load the new one (a 'position' with reason 'spawn' follows once the player is placed).
 */
export interface DimensionMsg {
  t: 'dimension';
  id: string;
  dayLength: number;
}
/** A boss's health bar (shown while near it; `visible: false` hides it). */
export interface BossBarMsg {
  t: 'bossBar';
  id: number;
  /** Localization key of its name. */
  name: string;
  /** 0..1 of full health. */
  health: number;
  phase: number;
  phases: number;
  shielded: boolean;
  visible: boolean;
}
/** The world border of the player's dimension: a square of half-size `radius` around (x, z). */
export interface BorderMsg {
  t: 'border';
  x: number;
  z: number;
  radius: number;
}
/** The player lay down in the bed whose head is at x,y,z. */
export interface SleepMsg {
  t: 'sleep';
  x: number;
  y: number;
  z: number;
}
/** The player is out of bed again (got up, was woken, or slept through the night). */
export interface WakeMsg {
  t: 'wake';
  /** True when the night was skipped. */
  morning: boolean;
}
/** The player was hurt (for the screen flash and hurt sound). */
export interface HurtMsg {
  t: 'hurt';
  source: string;
  amount: number;
}
/** The player died; the client shows the death screen until it sends "respawn". */
export interface DeathMsg {
  t: 'death';
  /** Localization key suffix: deaths.<cause>. */
  cause: string;
  /** Experience level that was lost. */
  level: number;
  /** Creature responsible, if any (for the message). */
  by?: string;
}
/** A chest's lid opened (someone is looking inside) or closed; clients animate it. */
export interface ChestLidMsg {
  t: 'chestLid';
  x: number;
  y: number;
  z: number;
  open: boolean;
}
export interface WindowClosedMsg {
  t: 'windowClosed';
  window: number;
}
/** Entities that came into view or changed. Positions are authoritative. */
export interface EntitySpawnMsg {
  t: 'entitySpawn';
  id: number;
  kind: 'item';
  x: number;
  y: number;
  z: number;
  item: string;
  count: number;
}
/** Batched position updates: flat [id, x, y, z] records. */
export interface EntityMoveMsg {
  t: 'entityMove';
  data: Float64Array;
}
export interface EntityRemoveMsg {
  t: 'entityRemove';
  ids: number[];
  /** Entity id of the player who picked them up, if any (for the pickup animation). */
  collectedBy?: string;
}
/** Another player's dig progress on a block (0..9 stages, -1 to clear). */
export interface DigProgressMsg {
  t: 'digProgress';
  x: number;
  y: number;
  z: number;
  stage: number;
}

export type ServerMessage =
  | OutlineMsg
  | PistonMsg
  | DecorMsg
  | EditSignMsg
  | SoundMsg
  | ExplosionMsg
  | RidingMsg
  | ProjectilesMsg
  | ProjectileRemoveMsg
  | KnockbackMsg
  | CreatureSpawnMsg
  | PlayerLookMsg
  | CreatureMoveMsg
  | CreatureRemoveMsg
  | CreatureEventMsg
  | EffectsMsg
  | PlayerStatsMsg
  | WeatherMsg
  | DimensionMsg
  | BorderMsg
  | BossBarMsg
  | SleepMsg
  | WakeMsg
  | VitalsMsg
  | HurtMsg
  | DeathMsg
  | ChestLidMsg
  | InventoryMsg
  | WindowMsg
  | WindowClosedMsg
  | EntitySpawnMsg
  | EntityMoveMsg
  | EntityRemoveMsg
  | DigProgressMsg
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
  | ChatMsg
  | CommandsMsg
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
      if (raw.token !== undefined && !isCleanText(raw.token, 64)) return null;
      return { t: 'hello', protocol: raw.protocol, content: raw.content, name: raw.name.trim(), viewDistance: raw.viewDistance, ...(raw.token !== undefined ? { token: raw.token } : {}), ...(isSkin(raw.skin) ? { skin: raw.skin } : {}) };
    case 'move':
      if (!isInt(raw.seq, 0, Number.MAX_SAFE_INTEGER) || !isInt(raw.ack, 0, Number.MAX_SAFE_INTEGER)) return null;
      if (!isNum(raw.x, -WORLD_LIMIT, WORLD_LIMIT) || !isNum(raw.z, -WORLD_LIMIT, WORLD_LIMIT) || !isNum(raw.y, -Y_LIMIT, Y_LIMIT)) return null;
      if (!isNum(raw.yaw, -1e4, 1e4) || !isNum(raw.pitch, -Math.PI / 2 - 0.01, Math.PI / 2 + 0.01)) return null;
      if (typeof raw.onGround !== 'boolean' || !isInt(raw.flags, 0, 7)) return null;
      return { t: 'move', seq: raw.seq, ack: raw.ack, x: raw.x, y: raw.y, z: raw.z, yaw: raw.yaw, pitch: raw.pitch, onGround: raw.onGround, flags: raw.flags };
    case 'break':
      if (!isInt(raw.x, -WORLD_LIMIT, WORLD_LIMIT) || !isInt(raw.z, -WORLD_LIMIT, WORLD_LIMIT) || !isInt(raw.y, -Y_LIMIT, Y_LIMIT)) return null;
      return { t: 'break', x: raw.x, y: raw.y, z: raw.z };
    case 'place':
      if (!isInt(raw.x, -WORLD_LIMIT, WORLD_LIMIT) || !isInt(raw.z, -WORLD_LIMIT, WORLD_LIMIT) || !isInt(raw.y, -Y_LIMIT, Y_LIMIT)) return null;
      if (!isInt(raw.face, 0, 5) || !isNum(raw.hitY, 0, 1) || !isValidId(raw.block)) return null;
      return { t: 'place', x: raw.x, y: raw.y, z: raw.z, face: raw.face, hitY: raw.hitY, block: raw.block, ...(raw.off === true ? { off: true } : {}) };
    case 'signText':
      if (!isInt(raw.x, -WORLD_LIMIT, WORLD_LIMIT) || !isInt(raw.z, -WORLD_LIMIT, WORLD_LIMIT) || !isInt(raw.y, -Y_LIMIT, Y_LIMIT)) return null;
      if (!Array.isArray(raw.lines) || raw.lines.length > SIGN_LINES || !raw.lines.every((l) => typeof l === 'string' && l.length <= SIGN_LINE_LENGTH * 2)) return null;
      return { t: 'signText', x: raw.x, y: raw.y, z: raw.z, lines: sanitizeSignLines(raw.lines) };
    case 'book': {
      if (!Array.isArray(raw.pages) || raw.pages.length > BOOK_PAGES || !raw.pages.every((p) => typeof p === 'string' && p.length <= BOOK_PAGE_LENGTH * 2)) return null;
      if (raw.title !== undefined && (typeof raw.title !== 'string' || raw.title.length > BOOK_TITLE_LENGTH * 2)) return null;
      const book = sanitizeBook({ pages: raw.pages, title: raw.title, author: 'x' });
      if (!book) return null;
      return { t: 'book', pages: book.pages, ...(book.title ? { title: book.title } : {}) };
    }
    case 'viewDistance':
      if (!isInt(raw.value, 1, 64)) return null;
      return { t: 'viewDistance', value: raw.value };
    case 'command':
    case 'say':
      if (!isCleanText(raw.text, MAX_COMMAND_LENGTH) || raw.text.trim().length === 0) return null;
      return { t: raw.t, text: raw.text };
    case 'ping':
      if (!isNum(raw.time, 0, Number.MAX_SAFE_INTEGER)) return null;
      return { t: 'ping', time: raw.time };
    case 'dig':
      if (!isInt(raw.x, -WORLD_LIMIT, WORLD_LIMIT) || !isInt(raw.z, -WORLD_LIMIT, WORLD_LIMIT) || !isInt(raw.y, -Y_LIMIT, Y_LIMIT)) return null;
      if (raw.action !== 'start' && raw.action !== 'abort') return null;
      return { t: 'dig', x: raw.x, y: raw.y, z: raw.z, action: raw.action };
    case 'select':
      if (!isInt(raw.slot, 0, 8)) return null;
      return { t: 'select', slot: raw.slot };
    case 'use':
      if (!isInt(raw.x, -WORLD_LIMIT, WORLD_LIMIT) || !isInt(raw.z, -WORLD_LIMIT, WORLD_LIMIT) || !isInt(raw.y, -Y_LIMIT, Y_LIMIT)) return null;
      return { t: 'use', x: raw.x, y: raw.y, z: raw.z, ...(raw.off === true ? { off: true } : {}) };
    case 'openInventory':
      return { t: 'openInventory' };
    case 'useItem':
      if (raw.state !== undefined && raw.state !== 'start' && raw.state !== 'stop') return null;
      return { t: 'useItem', state: raw.state === 'stop' ? 'stop' : 'start', ...(raw.off === true ? { off: true } : {}) };
    case 'swapHands':
      return { t: 'swapHands' };
    case 'respawn':
      return { t: 'respawn' };
    case 'leaveBed':
      return { t: 'leaveBed' };
    case 'attack':
      if (!isInt(raw.id, -(2 ** 31), 2 ** 31) || raw.id === 0) return null;
      return { t: 'attack', id: raw.id };
    case 'interact':
      if (!isInt(raw.id, 1, 2 ** 31)) return null;
      return { t: 'interact', id: raw.id };
    case 'steer':
      if (!isNum(raw.forward, -1, 1) || !isNum(raw.strafe, -1, 1) || typeof raw.jump !== 'boolean' || !isNum(raw.yaw, -1e6, 1e6)) return null;
      return { t: 'steer', forward: raw.forward, strafe: raw.strafe, jump: raw.jump, yaw: raw.yaw };
    case 'dismount':
      return { t: 'dismount' };
    case 'requestStats':
    case 'requestCommands':
      return { t: raw.t };
    case 'closeWindow':
      if (!isInt(raw.window, 0, 1e9)) return null;
      return { t: 'closeWindow', window: raw.window };
    case 'windowOp': {
      const ops = ['click', 'shift', 'swap', 'drop', 'collect', 'dropCursor', 'spread'];
      if (!isInt(raw.window, 0, 1e9) || typeof raw.op !== 'string' || !ops.includes(raw.op)) return null;
      if (!isInt(raw.slot, -1, 255) || !isInt(raw.button, 0, 1) || !(isInt(raw.hotbar, 0, 8) || raw.hotbar === PLAYER_OFFHAND) || typeof raw.all !== 'boolean') return null;
      const msg: WindowOpMsg = { t: 'windowOp', window: raw.window, op: raw.op as WindowOpMsg['op'], slot: raw.slot, button: raw.button, hotbar: raw.hotbar, all: raw.all };
      if (raw.op === 'spread') {
        const slots = raw.slots;
        if (!Array.isArray(slots) || slots.length < 1 || slots.length > 64 || !slots.every((s) => isInt(s, 0, 255))) return null;
        msg.slots = slots as number[];
      }
      return msg;
    }
    case 'tradeSelect':
      if (!isInt(raw.window, 0, 1e9) || !isInt(raw.index, 0, 63)) return null;
      return { t: 'tradeSelect', window: raw.window, index: raw.index };
    case 'fillRecipe':
      if (!isInt(raw.window, 0, 1e9) || !isValidId(raw.recipe) || typeof raw.all !== 'boolean') return null;
      return { t: 'fillRecipe', window: raw.window, recipe: raw.recipe, all: raw.all };
    case 'dropHeld':
      if (typeof raw.all !== 'boolean') return null;
      return { t: 'dropHeld', all: raw.all };
    case 'creativeSet':
      if (!isInt(raw.slot, 0, 8) || !isValidId(raw.item)) return null;
      return { t: 'creativeSet', slot: raw.slot, item: raw.item };
    default:
      return null;
  }
};
