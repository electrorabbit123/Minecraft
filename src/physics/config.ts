/**
 * Tunable physics values, loaded from data/physics.json. Units: blocks, ticks (20 per second).
 * Velocities are blocks per tick; accelerations are blocks per tick squared.
 */
export interface PhysicsConfig {
  ticksPerSecond: number;
  player: {
    width: number;
    height: number;
    crouchHeight: number;
    eyeHeight: number;
    crouchEyeHeight: number;
    /** Highest ledge that is walked up without jumping. */
    stepHeight: number;
    reach: number;
    creativeReach: number;
  };
  movement: {
    gravity: number;
    airDrag: number;
    jumpImpulse: number;
    walkAcceleration: number;
    sprintMultiplier: number;
    crouchMultiplier: number;
    airAcceleration: number;
    /** Multiplied by the friction of the block underfoot to get horizontal ground drag. */
    groundDragBase: number;
    terminalVelocity: number;
    swimAcceleration: number;
    swimDrag: number;
    swimUpImpulse: number;
    fluidGravity: number;
    flySpeed: number;
    flySprintMultiplier: number;
    flyDrag: number;
    flyVerticalSpeed: number;
  };
  damage: {
    fallDamageThreshold: number;
    fallDamagePerBlock: number;
    immunityTicks: number;
  };
  collision: {
    epsilon: number;
  };
}
