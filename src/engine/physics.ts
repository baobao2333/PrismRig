import type { MotionId, PhysicsState, RigParams } from '../types/rig';

export function createInitialPhysicsState(): PhysicsState {
  return {
    hairL: { angle: 0, vel: 0 },
    hairR: { angle: 0, vel: 0 },
    bangs: { angle: 0, vel: 0 },
    backHair: { angle: 0, vel: 0 },
    skirtFront: { angle: 0, vel: 0 },
    skirtBack: { angle: 0, vel: 0 },
    accessory: { angle: 0, vel: 0 },
    bust: { offsetY: 0, velY: 0, offsetX: 0, velX: 0 },
    bounce: { offsetY: 0, velY: 0 },
    prevAngleX: 0,
    prevAngleY: 0,
    prevAngleZ: 0,
    prevBodyX: 0,
    windPhase: 0,
  };
}

/**
 * Trigger a cute vertical bounce ("ぴょん") impulse with secondary hair, skirt & bust recoil.
 */
export function triggerBounceImpulse(state: PhysicsState, strength = 1.0): void {
  state.bounce.velY = -1.75 * strength;
  state.bust.velY = 0.85 * strength;
  state.hairL.vel += (Math.random() > 0.5 ? 1 : -1) * 1.1 * strength;
  state.hairR.vel += (Math.random() > 0.5 ? -1 : 1) * 1.1 * strength;
  state.skirtFront.vel += (Math.random() > 0.5 ? 1 : -1) * 0.9 * strength;
  state.skirtBack.vel += (Math.random() > 0.5 ? -1 : 1) * 1.1 * strength;
  state.accessory.vel += 1.25 * strength;
}

/**
 * Advance spring-damper pendulum physics for hair, bangs, twin-tails, bust, and bounce.
 */
export function stepPhysics(
  state: PhysicsState,
  params: RigParams,
  dt: number,
  enabled: boolean
): void {
  const clampedDt = Math.min(Math.max(dt, 0.001), 0.04);

  // Compute angular velocities from parameter deltas
  const velX = (params.angleX - state.prevAngleX) / clampedDt;
  const velY = (params.angleY - state.prevAngleY) / clampedDt;
  const velZ = (params.angleZ - state.prevAngleZ) / clampedDt;
  const velBodyX = (params.bodyAngleX - state.prevBodyX) / clampedDt;

  state.prevAngleX = params.angleX;
  state.prevAngleY = params.angleY;
  state.prevAngleZ = params.angleZ;
  state.prevBodyX = params.bodyAngleX;

  // Vertical click bounce spring
  {
    const k = 170;
    const d = 14.5;
    const acc = -k * state.bounce.offsetY - d * state.bounce.velY;
    state.bounce.velY += acc * clampedDt;
    state.bounce.offsetY += state.bounce.velY * clampedDt;
    if (Math.abs(state.bounce.offsetY) < 0.0005 && Math.abs(state.bounce.velY) < 0.001) {
      state.bounce.offsetY = 0;
      state.bounce.velY = 0;
    }
  }

  if (!enabled || params.physicsStrength <= 0.001) {
    // Smooth decay back to neutral
    const decay = Math.exp(-8 * clampedDt);
    state.hairL.angle *= decay;
    state.hairL.vel *= decay;
    state.hairR.angle *= decay;
    state.hairR.vel *= decay;
    state.bangs.angle *= decay;
    state.bangs.vel *= decay;
    state.backHair.angle *= decay;
    state.backHair.vel *= decay;
    state.skirtFront.angle *= decay;
    state.skirtFront.vel *= decay;
    state.skirtBack.angle *= decay;
    state.skirtBack.vel *= decay;
    state.accessory.angle *= decay;
    state.accessory.vel *= decay;
    state.bust.offsetY *= decay;
    state.bust.offsetX *= decay;
    return;
  }

  state.windPhase += clampedDt * (1.8 + params.wind * 1.4);
  const gustL =
    params.wind *
    (0.32 * Math.sin(state.windPhase) + 0.16 * Math.sin(state.windPhase * 2.3 + 0.7));
  const gustR =
    params.wind *
    (0.32 * Math.sin(state.windPhase * 0.94 + 0.45) + 0.16 * Math.sin(state.windPhase * 2.1 + 1.4));

  const physScale = params.physicsStrength;
  const hairScale = params.hairPhysics * physScale;
  const bustScale = params.bustPhysics * physScale;

  // Target gravity pull from head tilt (AngleZ) + inertial impulse from head motion
  const gravityTilt = -params.angleZ * 0.032;
  const inertiaX = (-velX * 0.0042 - velZ * 0.0048 - velBodyX * 0.008) * hairScale;
  const bounceRecoil = -state.bounce.velY * 0.18;

  // Left twin-tail / side hair pendulum
  stepPendulum(
    state.hairL,
    gravityTilt + gustL * 0.42 * hairScale + inertiaX + bounceRecoil * 0.35,
    46,
    5.2,
    clampedDt
  );

  // Right twin-tail / side hair pendulum (slightly different stiffness for natural asymmetry)
  stepPendulum(
    state.hairR,
    gravityTilt + gustR * 0.42 * hairScale + inertiaX * 0.95 - bounceRecoil * 0.35,
    42,
    4.9,
    clampedDt
  );

  // Front bangs pendulum (stiffer, quicker settle)
  stepPendulum(
    state.bangs,
    gravityTilt * 0.55 + gustL * 0.24 * hairScale + inertiaX * 0.55,
    78,
    7.8,
    clampedDt
  );

  // Back hair pendulum (heavier, slower sway)
  stepPendulum(
    state.backHair,
    gravityTilt * 0.8 + gustR * 0.32 * hairScale + inertiaX * 0.72,
    30,
    4.4,
    clampedDt
  );

  // Skirt front & rear cloth pendulums (driven by body sway, wind gusts & vertical bounce!)
  const skirtBodyInertia = (-velBodyX * 0.016 - params.bodyAngleZ * 0.04) * physScale;
  stepPendulum(
    state.skirtFront,
    skirtBodyInertia + gustL * 0.55 * physScale + bounceRecoil * 0.25,
    36,
    4.6,
    clampedDt
  );
  stepPendulum(
    state.skirtBack,
    skirtBodyInertia * 1.15 + gustR * 0.72 * physScale - bounceRecoil * 0.3,
    24,
    3.8,
    clampedDt
  );

  // Hair accessory / ribbon brooch pendulum (crisp springy secondary bounce)
  stepPendulum(
    state.accessory,
    gravityTilt * 0.75 + gustL * 0.48 * hairScale + inertiaX * 0.9 + bounceRecoil * 0.45,
    62,
    6.0,
    clampedDt
  );

  // Bust / torso accessory secondary spring
  {
    const targetY = (state.bounce.velY * 0.08 + velY * 0.0005 + params.breath * 0.015) * bustScale;
    const targetX = (-velBodyX * 0.0018 - velX * 0.0004) * bustScale;
    const k = 125;
    const d = 9.5;
    const accY = k * (targetY - state.bust.offsetY) - d * state.bust.velY;
    const accX = k * (targetX - state.bust.offsetX) - d * state.bust.velX;
    state.bust.velY += accY * clampedDt;
    state.bust.offsetY += state.bust.velY * clampedDt;
    state.bust.velX += accX * clampedDt;
    state.bust.offsetX += state.bust.velX * clampedDt;
  }
}

function stepPendulum(
  p: { angle: number; vel: number },
  target: number,
  stiffness: number,
  damping: number,
  dt: number
): void {
  const clampedTarget = Math.max(-1.6, Math.min(1.6, target));
  const acc = stiffness * (clampedTarget - p.angle) - damping * p.vel;
  p.vel += acc * dt;
  p.angle += p.vel * dt;
  p.angle = Math.max(-1.8, Math.min(1.8, p.angle));
}

/**
 * Evaluates procedural motion timeline overrides at normalized progress t in [0, 1].
 */
export function evaluateMotion(motionId: MotionId, t: number): Partial<RigParams> {
  const env = Math.sin(Math.min(1, Math.max(0, t)) * Math.PI); // Smooth fade in/out envelope
  switch (motionId) {
    case 'nod': {
      const wave = Math.sin(t * Math.PI * 4) * env;
      return {
        angleY: -14 * Math.abs(wave) + 4 * env,
        bodyAngleZ: wave * 1.4,
        eyeLOpen: 1 - 0.15 * Math.max(0, -wave),
        eyeROpen: 1 - 0.15 * Math.max(0, -wave),
      };
    }
    case 'tilt': {
      const wave = Math.sin(t * Math.PI * 1.5);
      return {
        angleZ: 18 * wave * env,
        angleX: 7 * wave * env,
        bodyAngleZ: 3.5 * wave * env,
        browY: 0.25 * env,
        eyeBallX: -0.25 * wave * env,
      };
    }
    case 'talk': {
      const syllables =
        0.5 +
        0.5 *
          Math.sin(t * Math.PI * 16) *
          Math.cos(t * Math.PI * 5.5);
      return {
        mouthOpenY: Math.max(0, Math.min(1, syllables * 0.85 * env)),
        angleY: Math.sin(t * Math.PI * 6) * 4.5 * env,
        angleZ: Math.cos(t * Math.PI * 4) * 4 * env,
        browY: 0.2 * Math.sin(t * Math.PI * 8) * env,
      };
    }
    case 'breeze': {
      return {
        wind: 1.75 * env + 0.35,
        angleZ: -6 * Math.sin(t * Math.PI * 2) * env,
        angleX: 6 * Math.sin(t * Math.PI) * env,
        eyeLOpen: 1 - 0.3 * env,
        eyeROpen: 1 - 0.3 * env,
      };
    }
    case 'bounce': {
      const hop = Math.sin(t * Math.PI * 3) * (1 - t);
      return {
        angleY: hop * 10,
        angleZ: Math.sin(t * Math.PI * 2) * 8 * env,
        mouthOpenY: 0.45 * env,
        browY: 0.4 * env,
      };
    }
  }
}
