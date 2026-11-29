/**
 * Placement and support rules. Pure functions of (registry, world, input) so the server can
 * validate a request and the client can preview the same outcome without duplicating logic.
 */
import { DIR_AXIS, DIR_NAMES, DIR_OPPOSITE, DIR_X, DIR_Y, DIR_Z, Dir, dirFromYaw, type Direction } from '../core/coords.ts';
import type { BlockDef, BlockReader, BlockRegistry } from './registry.ts';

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
}

export interface PlacementResult {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly state: number;
}

/** Support token meaning "any full opaque cube"; everything else in supportBelow is a tag name. */
export const SUPPORT_SOLID = '#solid';

/** Whether a state may remain at a position given what is underneath it. */
export const canSurvive = (blocks: BlockRegistry, world: BlockReader, x: number, y: number, z: number, state: number): boolean => {
  const def = blocks.defOf(state);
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
    }
  }
  if (!canSurvive(blocks, world, x, y, z, state)) return null;
  return { x, y, z, state };
};
