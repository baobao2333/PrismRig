import type { RigParams } from '../types/rig';

export interface IdleActDelta {
  angleX?: number;
  angleY?: number;
  angleZ?: number;
  bodyAngleX?: number;
  bodyAngleZ?: number;
  eyeBallX?: number;
  eyeBallY?: number;
  /** Multiplicative openness override in [0..1] (1 = keep current openness, 0 = fully closed) */
  eyeLScale?: number;
  eyeRScale?: number;
  browY?: number;
  mouthOpenY?: number;
  cheekBlushAdd?: number;
  windAdd?: number;
}

export interface IdleActSpec {
  id: string;
  label: string;
  durationMs: number;
  /** Normalized progress t in [0..1] to fire a physical bounce impulse, if any */
  bounceAt?: number;
  bounceStrength?: number;
  evaluate: (t: number, dir: 1 | -1) => IdleActDelta;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp01((x - e0) / (e1 - e0));
  return t * t * (3 - 2 * t);
}

/** Smooth bell envelope: fades in over [0..inEnd], holds, fades out over [outStart..1]. */
function bell(t: number, inEnd = 0.22, outStart = 0.78): number {
  return smoothstep(0, inEnd, t) * (1 - smoothstep(outStart, 1, t));
}

export const IDLE_ACTS: IdleActSpec[] = [
  {
    id: 'greet_talk',
    label: '元气打招呼',
    durationMs: 2800,
    evaluate(t, dir) {
      const env = bell(t, 0.18, 0.82);
      const syllables =
        0.5 + 0.5 * Math.sin(t * Math.PI * 12) * Math.cos(t * Math.PI * 4.2);
      const nod = Math.sin(t * Math.PI * 4) * env;
      return {
        angleX: dir * 6 * Math.sin(t * Math.PI) * env,
        angleY: -6 * Math.max(0, nod) + 5 * env,
        angleZ: dir * 7.5 * Math.sin(t * Math.PI * 1.3) * env,
        bodyAngleX: dir * 2.4 * env,
        bodyAngleZ: dir * 2.2 * Math.sin(t * Math.PI) * env,
        browY: 0.34 * env + 0.14 * Math.sin(t * Math.PI * 6) * env,
        mouthOpenY: clamp01(syllables * 0.72 * env),
        cheekBlushAdd: 0.26 * env,
        eyeBallX: -dir * 0.14 * env,
        eyeBallY: 0.08 * env,
      };
    },
  },
  {
    id: 'curious_wink',
    label: '歪头 Wink',
    durationMs: 2650,
    evaluate(t, dir) {
      const env = bell(t, 0.2, 0.8);
      const winkEnv = bell(t, 0.24, 0.72);
      const tilt = Math.sin(t * Math.PI * 1.05);
      return {
        angleZ: dir * 16 * tilt * env,
        angleX: dir * 8.5 * env,
        angleY: 3.5 * env,
        bodyAngleZ: dir * 3.8 * env,
        bodyAngleX: dir * 2.2 * env,
        eyeLScale: dir > 0 ? 1 - winkEnv : 1,
        eyeRScale: dir < 0 ? 1 - winkEnv : 1,
        browY: 0.35 * env,
        mouthOpenY: 0.44 * winkEnv,
        cheekBlushAdd: 0.34 * env,
        eyeBallX: -dir * 0.22 * env,
      };
    },
  },
  {
    id: 'shy_glance',
    label: '害羞偷看',
    durationMs: 3100,
    evaluate(t, dir) {
      const env = bell(t, 0.22, 0.82);
      // Glance away first, then sneak a peek back at viewer!
      const peek = smoothstep(0.42, 0.62, t) * (1 - smoothstep(0.8, 0.96, t));
      const gazeX = dir * (0.55 * env - 0.85 * peek);
      return {
        angleX: dir * 11 * env,
        angleY: -9.5 * env,
        angleZ: -dir * 9.5 * env,
        bodyAngleX: -dir * 2.0 * env,
        bodyAngleZ: -dir * 2.4 * env,
        eyeLScale: 1 - 0.24 * env,
        eyeRScale: 1 - 0.24 * env,
        eyeBallX: gazeX,
        eyeBallY: -0.22 * env + 0.28 * peek,
        browY: 0.38 * env,
        cheekBlushAdd: 0.72 * env,
      };
    },
  },
  {
    id: 'happy_bounce',
    label: '元气小跳',
    durationMs: 1850,
    bounceAt: 0.14,
    bounceStrength: 1.05,
    evaluate(t, dir) {
      const env = bell(t, 0.14, 0.82);
      const hop = Math.sin(t * Math.PI * 3) * (1 - t);
      return {
        angleY: hop * 11 + 4 * env,
        angleZ: dir * 9 * Math.sin(t * Math.PI * 2) * env,
        angleX: dir * 5 * Math.sin(t * Math.PI * 2) * env,
        bodyAngleZ: dir * 2.8 * Math.sin(t * Math.PI * 2) * env,
        browY: 0.58 * env,
        mouthOpenY: 0.58 * env,
        cheekBlushAdd: 0.32 * env,
        eyeBallY: 0.15 * env,
      };
    },
  },
  {
    id: 'breeze_enjoy',
    label: '微风拂发',
    durationMs: 3200,
    evaluate(t, dir) {
      const env = bell(t, 0.22, 0.78);
      const closeEnv = bell(t, 0.28, 0.68);
      return {
        windAdd: 1.45 * env,
        angleX: dir * 11 * Math.sin(t * Math.PI) * env,
        angleY: 6.5 * env,
        angleZ: -dir * 8 * Math.sin(t * Math.PI * 1.4) * env,
        bodyAngleX: dir * 2.5 * env,
        bodyAngleZ: -dir * 2.2 * env,
        eyeLScale: 1 - 0.88 * closeEnv,
        eyeRScale: 1 - 0.88 * closeEnv,
        browY: 0.22 * env,
        cheekBlushAdd: 0.22 * env,
      };
    },
  },
  {
    id: 'tsun_hmph',
    label: '傲娇撇头',
    durationMs: 2950,
    evaluate(t, dir) {
      const env = bell(t, 0.18, 0.82);
      return {
        angleX: -dir * 15 * env,
        angleY: -3.5 * env,
        angleZ: -dir * 8.5 * env,
        bodyAngleX: -dir * 2.8 * env,
        bodyAngleZ: -dir * 2.2 * env,
        eyeLScale: 1 - 0.16 * env,
        eyeRScale: 1 - 0.16 * env,
        eyeBallX: dir * 0.62 * env,
        eyeBallY: 0.12 * env,
        browY: -0.78 * env,
        cheekBlushAdd: 0.48 * env,
      };
    },
  },
  {
    id: 'curious_look',
    label: '好奇张望',
    durationMs: 3150,
    evaluate(t, dir) {
      const env = bell(t, 0.16, 0.84);
      const sweep = Math.sin(t * Math.PI * 2);
      const lift = Math.cos(t * Math.PI * 2);
      return {
        angleX: dir * 14 * sweep * env,
        angleY: 7.5 * lift * env,
        angleZ: dir * 7 * sweep * env,
        bodyAngleX: dir * 2.6 * sweep * env,
        bodyAngleZ: dir * 1.8 * sweep * env,
        eyeBallX: dir * 0.68 * sweep * env,
        eyeBallY: 0.42 * lift * env,
        browY: 0.36 * Math.max(0, lift) * env,
        mouthOpenY: 0.24 * bell(t, 0.3, 0.7),
      };
    },
  },
  {
    id: 'sweet_nod',
    label: '开心点头',
    durationMs: 2350,
    evaluate(t, dir) {
      const env = bell(t, 0.16, 0.82);
      const nod = Math.sin(t * Math.PI * 4);
      return {
        angleY: -12 * Math.abs(nod) * env + 5 * env,
        angleZ: dir * 6.5 * Math.sin(t * Math.PI) * env,
        bodyAngleZ: dir * 2.0 * nod * env,
        eyeLScale: 1 - 0.22 * Math.max(0, -nod) * env,
        eyeRScale: 1 - 0.22 * Math.max(0, -nod) * env,
        browY: 0.32 * env,
        mouthOpenY: 0.34 * env,
        cheekBlushAdd: 0.3 * env,
      };
    },
  },
];

/**
 * Continuous multi-harmonic organic idle life so the avatar gently breathes,
 * shifts weight, and glances softly even between choreographed acts.
 */
export function evaluateOrganicIdle(nowSec: number): IdleActDelta {
  return {
    angleX: 5.2 * Math.sin(nowSec * 0.43) + 2.4 * Math.sin(nowSec * 0.91 + 1.2),
    angleY: 2.8 * Math.sin(nowSec * 0.67 + 0.4) + 1.3 * Math.cos(nowSec * 1.15),
    angleZ: 4.2 * Math.sin(nowSec * 0.37 + 0.9) + 1.6 * Math.sin(nowSec * 0.83 + 2.1),
    bodyAngleX: 2.3 * Math.sin(nowSec * 0.39 + 0.3),
    bodyAngleZ: 1.7 * Math.sin(nowSec * 0.35 + 1.4),
    eyeBallX: 0.28 * Math.sin(nowSec * 0.53 + 0.7) + 0.12 * Math.sin(nowSec * 1.27),
    eyeBallY: 0.14 * Math.sin(nowSec * 0.47 + 1.9),
  };
}

export interface IdleDirectorState {
  currentAct: IdleActSpec | null;
  actStartedAt: number;
  actDir: 1 | -1;
  bounceFired: boolean;
  nextActAt: number;
  queue: IdleActSpec[];
  lastActId: string | null;
  /** Smooth 0..1 weight that yields immediately when pointer tracking / manual edit takes over */
  blendWeight: number;
  /** Smooth 0..1 weight for expression overlays (yields when a manual expression preset is active) */
  exprWeight: number;
}

function createShuffledQueue(excludeFirstId: string | null): IdleActSpec[] {
  const pool = [...IDLE_ACTS];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  if (excludeFirstId && pool.length > 1 && pool[0].id === excludeFirstId) {
    const swapIdx = 1 + Math.floor(Math.random() * (pool.length - 1));
    [pool[0], pool[swapIdx]] = [pool[swapIdx], pool[0]];
  }
  return pool;
}

export function createIdleDirector(now: number): IdleDirectorState {
  // Always open with an immediate, welcoming act ~750ms after landing so the page feels alive right away
  const openers = IDLE_ACTS.filter((a) => a.id === 'greet_talk' || a.id === 'curious_wink');
  const first = openers[Math.floor(Math.random() * openers.length)] || IDLE_ACTS[0];
  const rest = createShuffledQueue(first.id).filter((a) => a.id !== first.id);
  return {
    currentAct: null,
    actStartedAt: 0,
    actDir: Math.random() > 0.5 ? 1 : -1,
    bounceFired: false,
    nextActAt: now + 750,
    queue: [first, ...rest],
    lastActId: null,
    blendWeight: 1,
    exprWeight: 1,
  };
}

export interface IdleStepResult {
  activeLabel: string | null;
  triggerBounceStrength: number | null;
}

/**
 * Advances the autonomous idle choreographer and blends organic sway + scripted
 * expression/motion acts smoothly onto `target`.
 */
export function stepIdleDirector(
  director: IdleDirectorState,
  target: RigParams,
  now: number,
  dt: number,
  opts: {
    enabled: boolean;
    pointerActive: boolean;
    manualMotionActive: boolean;
    manualExpressionActive: boolean;
    manualSliderCooldownUntil: number;
  }
): IdleStepResult {
  const nowSec = now * 0.001;
  const userTakingOver =
    !opts.enabled ||
    opts.pointerActive ||
    opts.manualMotionActive ||
    now < opts.manualSliderCooldownUntil;

  const desiredBlend = userTakingOver ? 0 : 1;
  const desiredExpr = userTakingOver || opts.manualExpressionActive ? 0 : 1;

  // Yield swiftly (~0.2s) when user interacts; resume gently (~0.55s) when user lets go
  const blendRate = desiredBlend < director.blendWeight ? 11 : 4.2;
  const exprRate = desiredExpr < director.exprWeight ? 11 : 4.2;
  director.blendWeight += (desiredBlend - director.blendWeight) * (1 - Math.exp(-blendRate * dt));
  director.exprWeight += (desiredExpr - director.exprWeight) * (1 - Math.exp(-exprRate * dt));

  let triggerBounceStrength: number | null = null;

  if (userTakingOver) {
    // Pause & clear running act cleanly when user interacts; schedule a gentle resume after leaving
    if (director.currentAct) {
      director.currentAct = null;
      director.bounceFired = false;
    }
    director.nextActAt = Math.max(director.nextActAt, now + 1700);
  } else {
    if (!director.currentAct && now >= director.nextActAt) {
      if (director.queue.length === 0) {
        director.queue = createShuffledQueue(director.lastActId);
      }
      const next = director.queue.shift()!;
      director.currentAct = next;
      director.actStartedAt = now;
      director.actDir = Math.random() > 0.5 ? 1 : -1;
      director.bounceFired = false;
      director.lastActId = next.id;
    }
  }

  if (director.blendWeight <= 0.004) {
    return { activeLabel: null, triggerBounceStrength: null };
  }

  const w = director.blendWeight;
  const ew = director.exprWeight;

  // 1) Continuous organic micro-idle (always gentle background life)
  const micro = evaluateOrganicIdle(nowSec);
  const microScale = director.currentAct ? 0.42 : 1.0;
  applyDelta(target, micro, w * microScale, ew * microScale);

  // 2) Active choreographed performance act
  let activeLabel: string | null = null;
  const act = director.currentAct;
  if (act) {
    const t = (now - director.actStartedAt) / act.durationMs;
    if (t >= 1) {
      director.currentAct = null;
      director.bounceFired = false;
      director.nextActAt = now + 1150 + Math.random() * 1450;
    } else {
      activeLabel = act.label;
      if (act.bounceAt !== undefined && !director.bounceFired && t >= act.bounceAt) {
        director.bounceFired = true;
        triggerBounceStrength = act.bounceStrength ?? 1.0;
      }
      const delta = act.evaluate(t, director.actDir);
      applyDelta(target, delta, w, ew);
    }
  }

  return { activeLabel, triggerBounceStrength };
}

function applyDelta(
  target: RigParams,
  d: IdleActDelta,
  poseWeight: number,
  exprWeight: number
): void {
  if (d.angleX !== undefined) {
    target.angleX = Math.max(-30, Math.min(30, target.angleX + d.angleX * poseWeight));
  }
  if (d.angleY !== undefined) {
    target.angleY = Math.max(-30, Math.min(30, target.angleY + d.angleY * poseWeight));
  }
  if (d.angleZ !== undefined) {
    target.angleZ = Math.max(-30, Math.min(30, target.angleZ + d.angleZ * poseWeight));
  }
  if (d.bodyAngleX !== undefined) {
    target.bodyAngleX = Math.max(-10, Math.min(10, target.bodyAngleX + d.bodyAngleX * poseWeight));
  }
  if (d.bodyAngleZ !== undefined) {
    target.bodyAngleZ = Math.max(-10, Math.min(10, target.bodyAngleZ + d.bodyAngleZ * poseWeight));
  }
  if (d.windAdd !== undefined) {
    target.wind = Math.max(0, Math.min(2, target.wind + d.windAdd * poseWeight));
  }

  if (exprWeight > 0.004) {
    if (d.eyeBallX !== undefined) {
      target.eyeBallX = Math.max(-1, Math.min(1, target.eyeBallX + d.eyeBallX * exprWeight));
    }
    if (d.eyeBallY !== undefined) {
      target.eyeBallY = Math.max(-1, Math.min(1, target.eyeBallY + d.eyeBallY * exprWeight));
    }
    if (d.eyeLScale !== undefined) {
      const s = 1 - (1 - d.eyeLScale) * exprWeight;
      target.eyeLOpen = Math.max(0, Math.min(1, target.eyeLOpen * s));
    }
    if (d.eyeRScale !== undefined) {
      const s = 1 - (1 - d.eyeRScale) * exprWeight;
      target.eyeROpen = Math.max(0, Math.min(1, target.eyeROpen * s));
    }
    if (d.browY !== undefined) {
      target.browY = Math.max(-1, Math.min(1, target.browY + d.browY * exprWeight));
    }
    if (d.mouthOpenY !== undefined) {
      target.mouthOpenY = Math.max(target.mouthOpenY, d.mouthOpenY * exprWeight);
    }
    if (d.cheekBlushAdd !== undefined) {
      target.cheekBlush = Math.max(0, Math.min(1, target.cheekBlush + d.cheekBlushAdd * exprWeight));
    }
  }
}
