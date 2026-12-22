/**
 * Player movement simulation at the fixed tick rate.
 *
 * Movement states are explicit and mutually exclusive, chosen once per tick from the inputs and
 * surroundings (see `resolveMoveState`). Gameplay consequences of a state (speed, drag, whether
 * gravity applies) live here in the simulation, never in animation or camera code.
 */
import { AABB } from '../core/math.ts';
import type { BlockReader, BlockRegistry } from '../blocks/registry.ts';
import { currentStrength, flowForBox } from './fluidFlow.ts';
import { isSpaceFree, moveWithCollisions } from './collision.ts';
import type { PhysicsConfig } from './config.ts';

export const MoveState = {
  Walking: 0,
  Sprinting: 1,
  Crouching: 2,
  Falling: 3,
  Swimming: 4,
  Climbing: 5,
  Flying: 6,
  /** Spectator: free flight without collision. */
  NoClip: 7,
} as const;
export type MoveStateValue = (typeof MoveState)[keyof typeof MoveState];
export const MOVE_STATE_NAMES = ['walking', 'sprinting', 'crouching', 'falling', 'swimming', 'climbing', 'flying', 'noclip'] as const;

export type GameMode = 'survive' | 'build' | 'adventure' | 'spectate';
export const GAME_MODES: readonly GameMode[] = ['survive', 'build', 'adventure', 'spectate'];
/** Modes with health, hunger and limited items. Adventure is survival without digging or building. */
export const isMortal = (mode: string): boolean => mode === 'survive' || mode === 'adventure';

export interface PlayerBody {
  /** Centre of the feet. */
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  /** Radians. 0 faces north (-Z); positive turns toward east (+X). */
  yaw: number;
  /** Radians. Positive looks up. */
  pitch: number;
  onGround: boolean;
  flying: boolean;
  crouching: boolean;
  state: MoveStateValue;
  /** Blocks fallen since last touching ground or fluid; feeds fall damage. */
  fallDistance: number;
  inWater: boolean;
  eyesInWater: boolean;
}

export interface PlayerInput {
  /** -1..1, positive is forward. */
  forward: number;
  /** -1..1, positive is right. */
  strafe: number;
  jump: boolean;
  sprint: boolean;
  crouch: boolean;
  /** Eating or drawing a bow: the player creeps along and cannot sprint. */
  using?: boolean;
}

/** Walking speed while eating or drawing a bow, as a fraction of normal. */
export const USING_MULTIPLIER = 0.2;

export const NO_INPUT: PlayerInput = { forward: 0, strafe: 0, jump: false, sprint: false, crouch: false };

export const createBody = (x: number, y: number, z: number): PlayerBody => ({
  x,
  y,
  z,
  vx: 0,
  vy: 0,
  vz: 0,
  yaw: 0,
  pitch: 0,
  onGround: false,
  flying: false,
  crouching: false,
  state: MoveState.Falling,
  fallDistance: 0,
  inWater: false,
  eyesInWater: false,
});

export const bodyHeight = (body: PlayerBody, cfg: PhysicsConfig): number => (body.crouching ? cfg.player.crouchHeight : cfg.player.height);
export const eyeHeight = (body: PlayerBody, cfg: PhysicsConfig): number => (body.crouching ? cfg.player.crouchEyeHeight : cfg.player.eyeHeight);
export const bodyBox = (body: PlayerBody, cfg: PhysicsConfig): AABB => AABB.fromFeet(body.x, body.y, body.z, cfg.player.width, bodyHeight(body, cfg));

interface Surroundings {
  inWater: boolean;
  eyesInWater: boolean;
  climbing: boolean;
  friction: number;
}

const probe = (body: PlayerBody, world: BlockReader, blocks: BlockRegistry, cfg: PhysicsConfig): Surroundings => {
  const half = cfg.player.width / 2 - 0.001;
  const h = bodyHeight(body, cfg);
  let inWater = false;
  let climbing = false;
  const x0 = Math.floor(body.x - half), x1 = Math.floor(body.x + half);
  const z0 = Math.floor(body.z - half), z1 = Math.floor(body.z + half);
  const y0 = Math.floor(body.y + 0.001), y1 = Math.floor(body.y + h * 0.6);
  for (let y = y0; y <= y1; y++) {
    for (let z = z0; z <= z1; z++) {
      for (let x = x0; x <= x1; x++) {
        const s = world.getState(x, y, z);
        if (s === 0) continue;
        if (blocks.fluid[s] === 1) inWater = true;
        else if (blocks.hasTag(s, 'climbable')) climbing = true;
      }
    }
  }
  const eyeState = world.getState(Math.floor(body.x), Math.floor(body.y + eyeHeight(body, cfg)), Math.floor(body.z));
  const below = world.getState(Math.floor(body.x), Math.floor(body.y - 0.5), Math.floor(body.z));
  return { inWater, eyesInWater: blocks.fluid[eyeState] === 1, climbing, friction: below === 0 ? 0.6 : blocks.defOf(below).friction };
};

/** Picks exactly one movement state. Order encodes priority, so conflicting inputs cannot combine. */
export const resolveMoveState = (body: PlayerBody, input: PlayerInput, mode: GameMode, env: Surroundings): MoveStateValue => {
  if (mode === 'spectate') return MoveState.NoClip;
  if (body.flying) return MoveState.Flying;
  if (env.inWater) return MoveState.Swimming;
  if (env.climbing) return MoveState.Climbing;
  if (!body.onGround) return MoveState.Falling;
  if (body.crouching) return MoveState.Crouching;
  if (input.sprint && input.forward > 0 && !input.using) return MoveState.Sprinting;
  return MoveState.Walking;
};

/**
 * Advances the body by one tick. Pure with respect to its arguments: the same body, input and
 * world always produce the same result, which is what makes prediction and validation agree.
 */
export const stepPlayer = (body: PlayerBody, input: PlayerInput, world: BlockReader, blocks: BlockRegistry, cfg: PhysicsConfig, mode: GameMode): void => {
  const m = cfg.movement;

  // Crouching changes the body height; standing back up needs headroom.
  const wantCrouch = input.crouch && mode !== 'spectate' && !body.flying;
  if (wantCrouch) body.crouching = true;
  else if (body.crouching) {
    const standing = AABB.fromFeet(body.x, body.y, body.z, cfg.player.width, cfg.player.height);
    if (isSpaceFree(world, blocks, standing)) body.crouching = false;
  }

  const env = probe(body, world, blocks, cfg);
  body.inWater = env.inWater;
  body.eyesInWater = env.eyesInWater;
  const state = resolveMoveState(body, input, mode, env);
  body.state = state;

  // Input direction in world space.
  let f = input.forward;
  let s = input.strafe;
  const len = Math.hypot(f, s);
  if (len > 1) {
    f /= len;
    s /= len;
  }
  const sin = Math.sin(body.yaw);
  const cos = Math.cos(body.yaw);
  const wishX = f * sin + s * cos;
  const wishZ = -f * cos + s * sin;

  if (state === MoveState.Flying || state === MoveState.NoClip) {
    const speed = m.flySpeed * (input.sprint ? m.flySprintMultiplier : 1) * (1 - m.flyDrag);
    body.vx += wishX * speed;
    body.vz += wishZ * speed;
    const vertical = (input.jump ? 1 : 0) - (input.crouch ? 1 : 0);
    body.vy += vertical * m.flyVerticalSpeed * (input.sprint ? m.flySprintMultiplier : 1) * (1 - m.flyDrag);
    if (state === MoveState.NoClip) {
      body.x += body.vx;
      body.y += body.vy;
      body.z += body.vz;
      body.onGround = false;
    } else {
      const box = bodyBox(body, cfg);
      const r = moveWithCollisions(world, blocks, box, body.vx, body.vy, body.vz, 0, false);
      body.x += r.dx;
      body.y += r.dy;
      body.z += r.dz;
      if (r.collidedX) body.vx = 0;
      if (r.collidedZ) body.vz = 0;
      if (r.collidedY) body.vy = 0;
      // Touching down ends flight, like landing.
      if (r.onGround) {
        body.onGround = true;
        body.flying = false;
      } else body.onGround = false;
    }
    body.vx *= m.flyDrag;
    body.vy *= m.flyDrag;
    body.vz *= m.flyDrag;
    body.fallDistance = 0;
    return;
  }

  let accel: number;
  let dragH: number;
  if (state === MoveState.Swimming) {
    accel = m.swimAcceleration;
    dragH = m.swimDrag;
    // Flowing water carries the player along.
    const box = bodyBox(body, cfg);
    const flow = flowForBox(world, blocks, box);
    if (flow.x !== 0 || flow.y !== 0 || flow.z !== 0) {
      const k = currentStrength(blocks, world.getState(Math.floor(body.x), Math.floor(body.y + 0.1), Math.floor(body.z)));
      body.vx += flow.x * k;
      body.vy += flow.y * k;
      body.vz += flow.z * k;
    }
    if (input.jump) body.vy += m.swimUpImpulse;
    if (input.crouch) body.vy -= m.swimUpImpulse * 0.5;
  } else if (body.onGround) {
    const drag = env.friction * m.groundDragBase;
    // Scale so the terminal speed is the same on every surface; slippery blocks only accelerate slower.
    const base = m.walkAcceleration * (0.16277136 / (drag * drag * drag));
    accel = base * (state === MoveState.Sprinting ? m.sprintMultiplier : state === MoveState.Crouching ? m.crouchMultiplier : 1) * (input.using ? USING_MULTIPLIER : 1);
    dragH = drag;
    if (input.jump) {
      body.vy = m.jumpImpulse;
      if (state === MoveState.Sprinting) {
        body.vx += sin * 0.2;
        body.vz -= cos * 0.2;
      }
    }
  } else {
    accel = m.airAcceleration * (input.sprint && input.forward > 0 ? m.sprintMultiplier : 1);
    dragH = m.groundDragBase;
  }
  body.vx += wishX * accel;
  body.vz += wishZ * accel;

  if (state === MoveState.Climbing) {
    body.vx = Math.max(-0.15, Math.min(0.15, body.vx));
    body.vz = Math.max(-0.15, Math.min(0.15, body.vz));
    if (body.vy < -0.15) body.vy = -0.15;
    if (input.crouch && body.vy < 0) body.vy = 0;
    if (input.jump || input.forward > 0) body.vy = 0.12;
  }

  let dx = body.vx;
  const dy = body.vy;
  let dz = body.vz;
  const box = bodyBox(body, cfg);

  // Crouching keeps the player from walking off an edge.
  if (state === MoveState.Crouching && body.onGround) {
    const probeBox = (ox: number, oz: number): boolean => isSpaceFree(world, blocks, box.clone().translate(ox, -cfg.player.stepHeight, oz));
    const shrink = (v: number): number => (Math.abs(v) < 0.05 ? 0 : v - Math.sign(v) * 0.05);
    while (dx !== 0 && probeBox(dx, 0)) dx = shrink(dx);
    while (dz !== 0 && probeBox(0, dz)) dz = shrink(dz);
    while (dx !== 0 && dz !== 0 && probeBox(dx, dz)) {
      dx = shrink(dx);
      dz = shrink(dz);
    }
  }

  const wasOnGround = body.onGround;
  const r = moveWithCollisions(world, blocks, box, dx, dy, dz, cfg.player.stepHeight, wasOnGround);
  body.x += r.dx;
  body.y += r.dy;
  body.z += r.dz;
  if (r.collidedX || dx !== body.vx) body.vx = r.collidedX ? 0 : dx;
  if (r.collidedZ || dz !== body.vz) body.vz = r.collidedZ ? 0 : dz;

  if (r.dy < 0 && !r.onGround && state !== MoveState.Swimming && state !== MoveState.Climbing) body.fallDistance -= r.dy;
  if (r.onGround || state === MoveState.Swimming || state === MoveState.Climbing) body.fallDistance = 0;
  body.onGround = r.onGround;
  if (r.collidedY || r.onGround) body.vy = 0;

  if (state === MoveState.Swimming) {
    body.vy = (body.vy - m.fluidGravity) * m.swimDrag;
    // A small hop out of the water when pushing against a bank.
    if ((r.collidedX || r.collidedZ) && input.jump && isSpaceFree(world, blocks, bodyBox(body, cfg).translate(body.vx, 0.6, body.vz))) body.vy = 0.3;
  } else if (state !== MoveState.Climbing || !body.onGround) {
    body.vy = Math.max(-m.terminalVelocity, (body.vy - m.gravity) * m.airDrag);
  }
  body.vx *= dragH;
  body.vz *= dragH;
  if (Math.abs(body.vx) < 0.003) body.vx = 0;
  if (Math.abs(body.vz) < 0.003) body.vz = 0;
};
