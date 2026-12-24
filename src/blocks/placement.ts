/**
 * Placement and support rules. Pure functions of (registry, world, input) so the server can
 * validate a request and the client can preview the same outcome without duplicating logic.
 */
import { DIR_AXIS, DIR_NAMES, DIR_OPPOSITE, DIR_X, DIR_Y, DIR_Z, Dir, dirFromYaw, type Direction } from '../core/coords.ts';
import type { BlockDef, BlockReader, BlockRegistry } from './registry.ts';
import { connectedState, isConnectingType } from './shapes.ts';

export interface PlacementInput {
  /** The block the player is pointing at. */
  readonly x: number;
  readonly y: number;
  readonly z: number;
  /** Face of that block that was hit. */
  readonly face: Direction;
  /** Vertical position of the hit point inside the targeted block, 0 (bottom) to 1 (top). */
  readonly hitY: number;
  readonly def: BlockDef;
  /** Placer's yaw (radians); facing blocks turn their front toward the placer. */
  readonly yaw?: number;
  /** Placer's pitch (radians, positive up): six-way blocks can face up or down. */
  readonly pitch?: number;
}

export interface PlacementResult {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly state: number;
}

/** Horizontal step [dx, dz] toward each facing. */
export const FACING_STEP: Record<string, [number, number]> = { north: [0, -1], south: [0, 1], west: [-1, 0], east: [1, 0] };

/** Step toward each attach direction (from a switch to the block it is fixed to). */
const ATTACH_STEP: Record<string, [number, number, number]> = { down: [0, -1, 0], up: [0, 1, 0], north: [0, 0, -1], south: [0, 0, 1], west: [-1, 0, 0], east: [1, 0, 0] };

/** Support token meaning "any full opaque cube"; everything else in supportBelow is a tag name. */
export const SUPPORT_SOLID = '#solid';

/** Whether a state may remain at a position given what is underneath it. */
export const canSurvive = (blocks: BlockRegistry, world: BlockReader, x: number, y: number, z: number, state: number): boolean => {
  const def = blocks.defOf(state);
  // A ladder hangs on the solid block behind it.
  if (def.modelType === 'ladder') {
    const [dx, dz] = FACING_STEP[blocks.getProperty(state, 'facing') ?? 'north']!;
    if (blocks.opaque[world.getState(x - dx, y, z - dz)] !== 1) return false;
  }
  // Switches and torches need the solid block they are fixed to.
  if (def.modelType === 'torch' || def.modelType === 'lever' || def.modelType === 'button' || def.modelType === 'signal_torch') {
    const a = blocks.getProperty(state, 'attach') ?? 'down';
    const [ax, ay, az] = ATTACH_STEP[a]!;
    if (blocks.opaque[world.getState(x + ax, y + ay, z + az)] !== 1) return false;
    if (a !== 'down') return true;
  }
  // Signs and banners: on a wall they need the block behind them; standing, the block below.
  if (def.modelType === 'sign' || def.modelType === 'banner') {
    const mount = blocks.getProperty(state, 'mount') ?? 'north';
    if (mount.startsWith('wall_')) {
      const [dx, dz] = FACING_STEP[mount.slice(5)]!;
      return blocks.solid[world.getState(x - dx, y, z - dz)] === 1;
    }
    return blocks.solid[world.getState(x, y - 1, z)] === 1;
  }
  // The top half of a door stands on its bottom half (which needs the ground).
  if (def.modelType === 'door' && blocks.getProperty(state, 'half') === 'upper') return blocks.blockIndex[world.getState(x, y - 1, z)] === def.index;
  if (def.supportBelow.length === 0) return true;
  const below = world.getState(x, y - 1, z);
  for (const token of def.supportBelow) {
    if (token === SUPPORT_SOLID ? blocks.opaque[below] === 1 : blocks.hasTag(below, token)) return true;
  }
  return false;
};

/**
 * Decides where a block item ends up and in which state, or null when it cannot be placed.
 * Entity overlap and permissions are checked by the caller.
 */
export const resolvePlacement = (blocks: BlockRegistry, world: BlockReader, input: PlacementInput): PlacementResult | null => {
  const { def, face } = input;
  if (def.modelType === 'none') return null;
  const clicked = world.getState(input.x, input.y, input.z);
  const isSlab = def.modelType === 'slab';

  // Completing a slab by clicking its open face.
  if (isSlab && blocks.blockIndex[clicked] === def.index) {
    const half = blocks.getProperty(clicked, 'half');
    if ((half === 'bottom' && face === Dir.Up) || (half === 'top' && face === Dir.Down)) {
      return { x: input.x, y: input.y, z: input.z, state: blocks.withProperty(clicked, 'half', 'double') };
    }
  }

  let x = input.x;
  let y = input.y;
  let z = input.z;
  if (blocks.replaceable[clicked] !== 1) {
    x += DIR_X[face]!;
    y += DIR_Y[face]!;
    z += DIR_Z[face]!;
  }
  const existing = world.getState(x, y, z);

  let state = def.defaultState;
  if (isSlab && blocks.blockIndex[existing] === def.index && blocks.getProperty(existing, 'half') !== 'double') {
    state = blocks.withProperty(existing, 'half', 'double');
  } else {
    if (blocks.replaceable[existing] !== 1) return null;
    if (def.modelType === 'pillar') {
      state = blocks.withProperty(state, 'axis', ['x', 'y', 'z'][DIR_AXIS[face]!]!);
    } else if (def.modelType === 'facing' || def.modelType === 'machine' || def.modelType === 'chest') {
      // The front faces back toward the player: opposite of the direction they look.
      const look = dirFromYaw(input.yaw ?? 0);
      state = blocks.withProperty(state, 'facing', DIR_NAMES[DIR_OPPOSITE[look]!]!);
    } else if (isSlab) {
      const top = face === Dir.Down || (face !== Dir.Up && input.hitY > 0.5);
      state = blocks.withProperty(state, 'half', top ? 'top' : 'bottom');
    } else if (def.modelType === 'stairs' || def.modelType === 'trapdoor') {
      // Stairs climb away from the player; either can be flipped by clicking high on a side or under a ceiling.
      const look = DIR_NAMES[dirFromYaw(input.yaw ?? 0)]!;
      const top = face === Dir.Down || (face !== Dir.Up && input.hitY > 0.5);
      state = blocks.withProps(state, { facing: look, half: top ? 'top' : 'bottom' });
      if (def.modelType === 'stairs') state = connectedState(blocks, world, x, y, z, state);
    } else if (def.modelType === 'door') {
      state = blocks.withProps(state, { facing: DIR_NAMES[dirFromYaw(input.yaw ?? 0)]!, half: 'lower' });
    } else if (def.modelType === 'ladder') {
      // Only on the side of a block, facing out from it.
      if (face === Dir.Up || face === Dir.Down) return null;
      state = blocks.withProperty(state, 'facing', DIR_NAMES[face]!);
    } else if (def.modelType === 'torch' || def.modelType === 'lever' || def.modelType === 'button' || def.modelType === 'signal_torch') {
      // Fixed to the face that was clicked: the support is back the way the face points.
      const attach = DIR_NAMES[DIR_OPPOSITE[face]!]!;
      if (def.modelType !== 'lever' && def.modelType !== 'button' && attach === 'up') return null;
      state = blocks.withProperty(state, 'attach', attach);
    } else if (def.modelType === 'relay' || def.modelType === 'comparator' || def.modelType === 'latch') {
      // Signals run away from the player.
      state = blocks.withProperty(state, 'facing', DIR_NAMES[dirFromYaw(input.yaw ?? 0)]!);
    } else if (def.modelType === 'piston' || def.modelType === 'facing6' || def.modelType === 'observer') {
      // Six ways from the look direction: pistons and dispensers face the player, observers look away.
      const pitch = input.pitch ?? 0;
      const look = pitch > Math.PI / 4 ? 'up' : pitch < -Math.PI / 4 ? 'down' : DIR_NAMES[dirFromYaw(input.yaw ?? 0)]!;
      const opposite: Record<string, string> = { up: 'down', down: 'up', north: 'south', south: 'north', west: 'east', east: 'west' };
      state = blocks.withProperty(state, 'facing', def.modelType === 'observer' ? look : opposite[look]!);
    } else if (def.modelType === 'sign' || def.modelType === 'banner') {
      // On top of a block: standing, its front toward the player. On a side: fixed to that wall.
      if (face === Dir.Down) return null;
      const opposite: Record<string, string> = { north: 'south', south: 'north', west: 'east', east: 'west' };
      state = blocks.withProperty(state, 'mount', face === Dir.Up ? opposite[DIR_NAMES[dirFromYaw(input.yaw ?? 0)]!]! : `wall_${DIR_NAMES[face]}`);
    } else if (def.modelType === 'hopper') {
      // The spout points into the block that was clicked (down when clicking a top face).
      const into = DIR_NAMES[DIR_OPPOSITE[face]!]!;
      state = blocks.withProperty(state, 'facing', into === 'up' ? 'down' : into);
    } else if (isConnectingType(def.modelType)) {
      state = connectedState(blocks, world, x, y, z, state);
    }
  }
  if (!canSurvive(blocks, world, x, y, z, state)) return null;
  return { x, y, z, state };
};
