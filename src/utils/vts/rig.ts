import type { AvatarLandmarks, HeadRigTuning } from '../../types/rig';
export type { HeadRigTuning } from '../../types/rig';
import type { Layer, Tile } from './atlas';
import type { ArtMesh, Parameter, RuntimeRig, Warp } from './moc3';
import { ThinPlateSpline2D, computeHairLockDepth, extractHeadContour, type Point2D } from './tps';

const makeParam = (name: string, keys = [-1, 0, 1], initial = 0): Parameter => ({
  id: `Param${name}`, keys, initial,
});

type Point = [number, number];
type Transform = (x: number, y: number, ...values: number[]) => Point;

interface Binding {
  axes: Parameter[];
  move: Transform;
  opacity?: (...values: number[]) => number;
  drawOrder?: (...values: number[]) => number;
  mask?: number;
}

export interface RigBuildOptions {
  maxYawDeg?: number;
  headTuning?: HeadRigTuning;
}

function ramp(x: number, start: number, end: number) {
  if (end <= start) return x >= end ? 1 : 0;
  const t = Math.max(0, Math.min(1, (x - start) / (end - start)));
  return t * t * (3 - 2 * t);
}

// Smooth C2 monotonic soft-clamp for spherical azimuth angles: prevents mesh self-folding
// past ±90° while preserving genuine near-wide / far-foreshortened 3D perspective!
function softClampAngle(angle: number, limit: number) {
  return limit * Math.tanh(angle / limit);
}

// Maps a normalized horizontal coordinate u ∈ [-∞, +∞] on a 3D spherical surface rotated by yawRad.
// Inside |u| <= 1 it performs exact monotonic spherical rotation; outside |u| > 1 it extends smoothly.
function projectSphericalU(u: number, yawRad: number, limit = 1.44): { uOut: number; zOut: number } {
  const clamped = Math.max(-0.985, Math.min(0.985, u));
  const excess = u - clamped;
  const alpha = Math.asin(clamped);
  const rotated = softClampAngle(alpha + yawRad, limit);
  const cosRot = Math.cos(rotated);
  const uOut = Math.sin(rotated) + excess * (0.35 + 0.65 * Math.max(0.15, cosRot));
  return { uOut, zOut: Math.max(0.05, cosRot) };
}

// The first parameter varies fastest. All bindings MUST follow the model's global parameter order.
function combinations(axes: Parameter[]) {
  return axes.reduce<number[][]>(
    (rows, axis) => axis.keys.flatMap((key) => rows.map((row) => [...row, key])),
    [[]]
  );
}

function grid(columns: number, rows: number, point: (u: number, v: number) => Point) {
  const positions = new Float32Array(2 * (columns + 1) * (rows + 1));
  let offset = 0;
  for (let j = 0; j <= rows; j++) {
    for (let i = 0; i <= columns; i++) {
      const [x, y] = point(i / columns, j / rows);
      positions[offset++] = x;
      positions[offset++] = y;
    }
  }
  return positions;
}

function makeWarp(id: string, parent: number, columns: number, rows: number, axes: Parameter[], move: Transform): Warp {
  const frames = combinations(axes).map((values) => grid(columns, rows, (x, y) => move(x, y, ...values)));
  return { id, parent, columns, rows, axes, frames };
}

function followsHead({ part, detached }: Layer) {
  if (
    detached ||
    [
      'body',
      'body_base',
      'leg_l',
      'leg_r',
      'neck',
      'arm_l',
      'arm_r',
      'arm_upper_l',
      'arm_forearm_l',
      'hand_l',
      'arm_upper_r',
      'arm_forearm_r',
      'hand_r',
      'outfit_inner',
      'outfit_outer',
      'skirt_front',
      'skirt_back',
    ].includes(part.role)
  ) {
    return false;
  }
  return (part.followHead ?? 1) > 0;
}

type SubpartKind =
  | 'bunny_ear_l'
  | 'bunny_ear_r'
  | 'bunny_ear_l_depth'
  | 'bunny_ear_r_depth'
  | 'human_ear_l'
  | 'human_ear_r'
  | 'halo'
  | 'nose_l'
  | 'nose_r'
  | 'hair_crown'
  | 'side_hair_l'
  | 'side_hair_r'
  | 'headpiece'
  | 'headpiece_shadow'
  | 'hairpin_l'
  | 'hairpin_l_shadow'
  | 'hairpin_r'
  | 'hairpin_r_shadow'
  | 'hair_thickness'
  | 'hair_cast_shadow'
  | 'expr_eye_l'
  | 'expr_eye_r'
  | 'expr_mouth'
  | 'expr_face'
  | null;

function subpartKindOf(layer: Layer): SubpartKind {
  const id = layer.part.id;
  const role = layer.part.role;
  if (id.endsWith('_expr_eye_l')) return 'expr_eye_l';
  if (id.endsWith('_expr_eye_r')) return 'expr_eye_r';
  if (id.endsWith('_expr_mouth')) return 'expr_mouth';
  if (id.endsWith('_expr_face')) return 'expr_face';
  if (id.endsWith('_ear_human_l')) return 'human_ear_l';
  if (id.endsWith('_ear_human_r')) return 'human_ear_r';
  if (id.endsWith('_ear_l_depth')) return 'bunny_ear_l_depth';
  if (id.endsWith('_ear_r_depth')) return 'bunny_ear_r_depth';
  if (role === 'animal_ear_l' || id.endsWith('_ear_l')) return 'bunny_ear_l';
  if (role === 'animal_ear_r' || id.endsWith('_ear_r')) return 'bunny_ear_r';
  if (role === 'ahoge' || id.endsWith('_halo')) return 'halo';
  if (id === 'part_nose_3d_l') return 'nose_l';
  if (id === 'part_nose_3d_r') return 'nose_r';
  if (role === 'hair_crown' || id.endsWith('_crown')) return 'hair_crown';
  if (role === 'side_hair_l' || id.endsWith('_side_l')) return 'side_hair_l';
  if (role === 'side_hair_r' || id.endsWith('_side_r')) return 'side_hair_r';
  if (id.endsWith('_headpiece_shadow')) return 'headpiece_shadow';
  if (role === 'headpiece' || id.endsWith('_headpiece')) return 'headpiece';
  if (id.endsWith('_hairpin_l_shadow')) return 'hairpin_l_shadow';
  if (id.endsWith('_hairpin_r_shadow')) return 'hairpin_r_shadow';
  if (id.endsWith('_hairpin_l')) return 'hairpin_l';
  if (role === 'hairpin' || id.endsWith('_hairpin_r')) return 'hairpin_r';
  if (id.endsWith('_thickness')) return 'hair_thickness';
  if (id === 'part_front_hair_cast_shadow') return 'hair_cast_shadow';
  return null;
}

function isHeadSwitchableFrontLayer(layer: Layer): boolean {
  if ((layer.view ?? 'front') !== 'front') return false;
  if (layer.detached) return false;
  return [
    'back_hair',
    'head_base',
    'eye_l',
    'eye_r',
    'eye_l_pupil',
    'eye_r_pupil',
    'eye_closed',
    'eyebrows',
    'mouth',
    'mouth_open',
    'front_hair',
    'accessory',
  ].includes(layer.part.role);
}

function isRigidBodyAccessory(layer: Layer): boolean {
  if (followsHead(layer)) return false;
  return Boolean(layer.part.rigid) || layer.part.role === 'accessory';
}

interface WarpIndices {
  body: number;
  bodyBack: number;
  bodyArmL: number;
  bodyArmR: number;
  armUpperL: number;
  armForearmL: number;
  handL: number;
  armUpperR: number;
  armForearmR: number;
  handR: number;
  legL: number;
  legR: number;
  bodyChest: number;
  bodyOuter: number;
  bodySkirt: number;
  rigidBodyByLayer: Map<Layer, number>;
  neck: number;
  headRoll: number;
  depthBack: number;
  bunnyEarL: number;
  bunnyEarR: number;
  bunnyEarLDepth: number;
  bunnyEarRDepth: number;
  twinTailL: number;
  twinTailR: number;
  humanEarL: number;
  humanEarR: number;
  depthHead: number;
  depthFace: number;
  eyeL: number;
  eyeLInner: number;
  eyeLMid: number;
  eyeLOuter: number;
  eyeR: number;
  eyeRInner: number;
  eyeRMid: number;
  eyeROuter: number;
  browL: number;
  browR: number;
  mouth: number;
  nose3d: number;
  hairCrown: number;
  frontHairMaster: number;
  sideHairL: number;
  sideHairR: number;
  frontThickness: number;
  depthFront: number;
  headpiece: number;
  hairpinL: number;
  hairpinR: number;
  bangsByLayer: Map<Layer, number>;
  backByLayer: Map<Layer, number>;
  hairpinByLayer: Map<Layer, number>;
  halo: number;
  sideLeftBack: number;
  sideLeftFace: number;
  sideLeftFront: number;
  sideRightBack: number;
  sideRightFace: number;
  sideRightFront: number;
}

function buildWarps(
  width: number,
  height: number,
  lm: AvatarLandmarks,
  layers: Layer[],
  hasLeftView: boolean,
  hasRightView: boolean,
  params: {
    angleX: Parameter;
    angleY: Parameter;
    angleZ: Parameter;
    torso: Parameter[];
    breath: Parameter;
    eyePhysics?: Parameter;
  },
  tuning: HeadRigTuning = {}
): { warps: Warp[]; indices: WarpIndices } {
  const faceTurnGain = Math.max(0.5, Math.min(1.6, tuning.faceTurnGain ?? 1.0));
  const chinLiftGain = Math.max(0.5, Math.min(1.6, tuning.chinLiftGain ?? 1.0));
  const chinDropGain = Math.max(0.5, Math.min(1.6, tuning.chinDropGain ?? 1.0));
  const featureParallaxGain = Math.max(0.5, Math.min(1.5, tuning.featureParallaxGain ?? 1.0));
  const aspect = width / height;
  const scale = 2 / Math.max(width, height);
  const { headPivot, headCenter, faceRadius, bustCenter } = lm;
  const rx = Math.max(0.015, faceRadius.rx);
  const ry = Math.max(0.015, faceRadius.ry);
  const neckY = headPivot.y - ry * 0.16;

  // Live2D Commercial Forward-Kinematics (FK) Rigid Skeleton (四肢 + 躯干):
  // 1. Torso splits into a 100% Rigid Ribcage Bone (y <= ribcageBottomY) hinged at the Lumbar Waist Joint,
  //    a short lumbar waist transition (ribcageBottomY..pelvisTopY), and a 100% Rigid Stationary Pelvis (y >= pelvisTopY).
  // 2. All four limbs (UpperArm -> Forearm -> Hand FK chains & Left/Right Leg Bones) are 100% isometric Euclidean
  //    rigid bone warps at ROOT (parent = -1), welded to the Ribcage shoulder sockets & Pelvis hip sockets (0% bone stretch/bend!).
  const cx = headPivot.x;
  const shoulderY = headPivot.y + Math.max(0.025, ry * 0.45);
  const bustY = bustCenter.y;
  const waistJointY = bustCenter.y + Math.max(0.055, bustCenter.h * 0.68);
  const lumbarHalf = Math.max(0.022, bustCenter.h * 0.24);
  const ribcageBottomY = Math.max(shoulderY + 0.035, waistJointY - lumbarHalf);
  const pelvisTopY = Math.min(0.92, Math.max(ribcageBottomY + 0.04, waistJointY + lumbarHalf));
  const ankleY = Math.min(0.97, Math.max(pelvisTopY + 0.14, pelvisTopY + bustCenter.h * 2.4));
  const torsoRx = Math.max(bustCenter.w * 0.60, rx * 1.45, 0.075);
  const bodyFaceWY = 2 * rx * aspect;

  // Exact 2D Euclidean rigid bone rotation in pixel-aspect-corrected normalized coordinates (preserves lengths & angles 100%!)
  const applyRigidBone2D = (
    x: number,
    y: number,
    pivLocalX: number,
    pivLocalY: number,
    pivWorldX: number,
    pivWorldY: number,
    angleRad: number
  ): Point => {
    const dx = (x - pivLocalX) * aspect;
    const dy = y - pivLocalY;
    const c = Math.cos(angleRad);
    const s = Math.sin(angleRad);
    return [pivWorldX + (dx * c - dy * s) / aspect, pivWorldY + (dx * s + dy * c)];
  };

  const toRenderSpace = (nx: number, ny: number): Point => [
    (nx - 0.5) * width * scale,
    (ny - 0.5) * height * scale,
  ];

  const evalBodyNormalized = (x: number, y: number, ax: number, ay: number, az: number, inhale: number): Point => {
    const tX = Math.max(-1, Math.min(1, ax / 10));
    const tY = ay >= 0 ? Math.min(1, ay / 10) : Math.max(-1, ay / 15);
    const tZ = Math.max(-1, Math.min(1, az / 10));
    const bow = Math.max(0, -tY);
    const leanBack = Math.max(0, tY);

    // wRib === 1.000 everywhere on the Rigid Ribcage, Shoulders, Neck, and Head (y <= ribcageBottomY);
    // wRib === 0.000 everywhere on the Rigid Pelvis & Legs (y >= pelvisTopY).
    const wRib = 1 - ramp(y, ribcageBottomY, pelvisTopY);
    const lumbarSpan = Math.max(0.04, pelvisTopY - ribcageBottomY);
    const dxRib = tX * torsoRx * 0.085;
    const bowDrop = bow * Math.min(lumbarSpan * 0.46, Math.max(0.024, bodyFaceWY * 0.30));
    const backLift = leanBack * Math.min(lumbarSpan * 0.32, Math.max(0.013, bodyFaceWY * 0.14));
    const dyRib = bowDrop - backLift - 0.0020 * inhale;
    const thetaRib = tZ * ((3.8 * Math.PI) / 180);

    const [rxOut, ryOut] = applyRigidBone2D(
      x,
      y,
      cx,
      pelvisTopY,
      cx + dxRib * wRib,
      pelvisTopY + dyRib * wRib,
      thetaRib * wRib
    );

    if (inhale <= 1e-5) return [rxOut, ryOut];
    const chestBell = Math.exp(-(((y - bustY) / Math.max(0.07, bustCenter.h * 0.85)) ** 2)) * wRib;
    return [rxOut + (x - cx) * 0.012 * chestBell * inhale, ryOut - 0.0018 * chestBell * inhale];
  };

  const bodyWarp = makeWarp('WarpBody', -1, 14, 28, [...params.torso, params.breath], (x, y, ax, ay, az, inhale) => {
    const [bx, by] = evalBodyNormalized(x, y, ax, ay, az, inhale);
    return toRenderSpace(bx, by);
  });

  const indices: WarpIndices = {
    body: 0,
    bodyBack: -1,
    bodyArmL: -1,
    bodyArmR: -1,
    armUpperL: -1,
    armForearmL: -1,
    handL: -1,
    armUpperR: -1,
    armForearmR: -1,
    handR: -1,
    legL: -1,
    legR: -1,
    bodyChest: -1,
    bodyOuter: -1,
    bodySkirt: -1,
    rigidBodyByLayer: new Map(),
    neck: -1,
    headRoll: -1,
    depthBack: -1,
    bunnyEarL: -1,
    bunnyEarR: -1,
    bunnyEarLDepth: -1,
    bunnyEarRDepth: -1,
    twinTailL: -1,
    twinTailR: -1,
    humanEarL: -1,
    humanEarR: -1,
    depthHead: -1,
    depthFace: -1,
    eyeL: -1,
    eyeLInner: -1,
    eyeLMid: -1,
    eyeLOuter: -1,
    eyeR: -1,
    eyeRInner: -1,
    eyeRMid: -1,
    eyeROuter: -1,
    browL: -1,
    browR: -1,
    mouth: -1,
    nose3d: -1,
    hairCrown: -1,
    frontHairMaster: -1,
    sideHairL: -1,
    sideHairR: -1,
    frontThickness: -1,
    depthFront: -1,
    headpiece: -1,
    hairpinL: -1,
    hairpinR: -1,
    bangsByLayer: new Map(),
    backByLayer: new Map(),
    hairpinByLayer: new Map(),
    halo: -1,
    sideLeftBack: -1,
    sideLeftFace: -1,
    sideLeftFront: -1,
    sideRightBack: -1,
    sideRightFace: -1,
    sideRightFront: -1,
  };

  const warps: Warp[] = [bodyWarp];
  const [bodyAngleX, bodyAngleY, bodyAngleZ] = params.torso;
  const fullBodyAxes = [...params.torso, params.breath];

  // Rigid Left & Right Leg Bones (2x2 isometric Euclidean bone warps at ROOT: 0% squash, 0% bend!)
  for (const side of ['L', 'R'] as const) {
    const legRole = side === 'L' ? 'leg_l' : 'leg_r';
    if (!layers.some((l) => !followsHead(l) && l.part.role === legRole)) continue;
    const warpIdx = warps.length;
    if (side === 'L') indices.legL = warpIdx;
    else indices.legR = warpIdx;
    warps.push(
      makeWarp(`WarpLeg${side}`, -1, 2, 2, [bodyAngleX], (x, y) => toRenderSpace(x, y))
    );
  }

  // Forward-Kinematics (FK) Rigid Arm Bone Chains (Shoulder -> UpperArm -> Elbow -> Forearm -> Wrist -> Hand)
  // Every bone segment uses a 2x2 pure isometric Euclidean bone transform at ROOT (parent = -1) so limbs NEVER bend like rubber!
  for (const side of ['L', 'R'] as const) {
    const isLeft = side === 'L';
    const sideSign = isLeft ? -1 : 1;
    const upperRole = isLeft ? 'arm_upper_l' : 'arm_upper_r';
    const foreRole = isLeft ? 'arm_forearm_l' : 'arm_forearm_r';
    const handRole = isLeft ? 'hand_l' : 'hand_r';
    const wholeArmRole = isLeft ? 'arm_l' : 'arm_r';

    const upperLayer = layers.find((l) => !followsHead(l) && l.part.role === upperRole);
    const foreLayer = layers.find((l) => !followsHead(l) && l.part.role === foreRole);
    const handLayer = layers.find((l) => !followsHead(l) && l.part.role === handRole);
    const wholeLayer = layers.find((l) => !followsHead(l) && !isRigidBodyAccessory(l) && l.part.role === wholeArmRole);

    if (!upperLayer && !foreLayer && !handLayer && !wholeLayer) continue;

    const normBox = (l: Layer) => ({
      l: l.left / width,
      r: l.right / width,
      t: l.top / height,
      b: l.bottom / height,
    });

    let shRest: Point;
    let elRest: Point;
    let wrRest: Point;

    if (upperLayer) {
      const u = normBox(upperLayer);
      shRest = [
        isLeft ? u.l + (u.r - u.l) * 0.72 : u.l + (u.r - u.l) * 0.28,
        Math.min(ribcageBottomY - 0.005, u.t + (u.b - u.t) * 0.14),
      ];
      if (foreLayer) {
        const f = normBox(foreLayer);
        const ovL = Math.max(u.l, f.l);
        const ovR = Math.min(u.r, f.r);
        const ovT = Math.max(u.t, f.t);
        const ovB = Math.min(u.b, f.b);
        elRest = [
          ovR > ovL ? (ovL + ovR) * 0.5 : (u.l + u.r) * 0.5,
          ovB > ovT ? (ovT + ovB) * 0.5 : u.b - (u.b - u.t) * 0.08,
        ];
        if (handLayer) {
          const h = normBox(handLayer);
          const wL = Math.max(f.l, h.l);
          const wR = Math.min(f.r, h.r);
          const wT = Math.max(f.t, h.t);
          const wB = Math.min(f.b, h.b);
          wrRest = [
            wR > wL ? (wL + wR) * 0.5 : (h.l + h.r) * 0.5,
            wB > wT ? (wT + wB) * 0.5 : f.b - (f.b - f.t) * 0.08,
          ];
        } else {
          wrRest = [(f.l + f.r) * 0.5, f.b - (f.b - f.t) * 0.08];
        }
      } else {
        elRest = [(u.l + u.r) * 0.5, u.b];
        wrRest = elRest;
      }
    } else {
      const a = wholeLayer ? normBox(wholeLayer) : { l: cx + sideSign * 0.08, r: cx + sideSign * 0.18, t: shoulderY, b: pelvisTopY };
      shRest = [
        isLeft ? a.l + (a.r - a.l) * 0.78 : a.l + (a.r - a.l) * 0.22,
        Math.min(ribcageBottomY - 0.005, a.t + (a.b - a.t) * 0.10),
      ];
      elRest = [(a.l + a.r) * 0.5, a.t + (a.b - a.t) * 0.50];
      wrRest = [isLeft ? a.l + (a.r - a.l) * 0.25 : a.l + (a.r - a.l) * 0.75, a.t + (a.b - a.t) * 0.85];
    }

    const solveArmFk = (ax: number, ay: number, az: number, inhale: number) => {
      const tX = Math.max(-1, Math.min(1, ax / 10));
      const tY = ay >= 0 ? Math.min(1, ay / 10) : Math.max(-1, ay / 15);
      const tZ = Math.max(-1, Math.min(1, az / 10));
      const bow = Math.max(0, -tY);
      const thetaRib = tZ * ((3.8 * Math.PI) / 180);

      // Shoulder socket is rigidly attached to the Rigid Ribcage Bone (0.000px dislocation!)
      const shWorld = evalBodyNormalized(shRest[0], shRest[1], ax, ay, az, inhale);
      // Gravity pulls hanging upper arm back toward vertical when ribcage tilts, plus subtle 3D swing
      const thetaUpper =
        thetaRib * 0.30 + ((-sideSign * bow * 1.4 + tX * 1.2) * Math.PI) / 180;
      const elWorld = applyRigidBone2D(elRest[0], elRest[1], shRest[0], shRest[1], shWorld[0], shWorld[1], thetaUpper);
      const thetaFore =
        thetaUpper - thetaRib * 0.15 + ((-sideSign * bow * 1.8) * Math.PI) / 180;
      const wrWorld = applyRigidBone2D(wrRest[0], wrRest[1], elRest[0], elRest[1], elWorld[0], elWorld[1], thetaFore);
      const thetaHand = thetaFore + ((-sideSign * bow * 0.6) * Math.PI) / 180;
      return { shWorld, elWorld, wrWorld, thetaUpper, thetaFore, thetaHand };
    };

    if (upperLayer) {
      const idx = warps.length;
      if (isLeft) indices.armUpperL = idx;
      else indices.armUpperR = idx;
      warps.push(
        makeWarp(`WarpArmUpper${side}`, -1, 2, 2, fullBodyAxes, (x, y, ax, ay, az, inhale) => {
          const fk = solveArmFk(ax, ay, az, inhale);
          const [wx, wy] = applyRigidBone2D(x, y, shRest[0], shRest[1], fk.shWorld[0], fk.shWorld[1], fk.thetaUpper);
          return toRenderSpace(wx, wy);
        })
      );
    }
    if (foreLayer) {
      const idx = warps.length;
      if (isLeft) indices.armForearmL = idx;
      else indices.armForearmR = idx;
      warps.push(
        makeWarp(`WarpArmForearm${side}`, -1, 2, 2, fullBodyAxes, (x, y, ax, ay, az, inhale) => {
          const fk = solveArmFk(ax, ay, az, inhale);
          const [wx, wy] = applyRigidBone2D(x, y, elRest[0], elRest[1], fk.elWorld[0], fk.elWorld[1], fk.thetaFore);
          return toRenderSpace(wx, wy);
        })
      );
    }
    if (handLayer) {
      const idx = warps.length;
      if (isLeft) indices.handL = idx;
      else indices.handR = idx;
      warps.push(
        makeWarp(`WarpHand${side}`, -1, 2, 2, fullBodyAxes, (x, y, ax, ay, az, inhale) => {
          const fk = solveArmFk(ax, ay, az, inhale);
          const [wx, wy] = applyRigidBone2D(x, y, wrRest[0], wrRest[1], fk.wrWorld[0], fk.wrWorld[1], fk.thetaHand);
          return toRenderSpace(wx, wy);
        })
      );
    }
    if (wholeLayer) {
      const idx = warps.length;
      if (isLeft) indices.bodyArmL = idx;
      else indices.bodyArmR = idx;
      // Unsegmented single-layer arm: parented at ROOT (-1) with 2-bone FK rigid shafts & tight elbow-only hinge!
      warps.push(
        makeWarp(`WarpBodyArm${side}`, -1, 6, 16, fullBodyAxes, (x, y, ax, ay, az, inhale) => {
          const fk = solveArmFk(ax, ay, az, inhale);
          const wFore = ramp(y, elRest[1] - 0.018, elRest[1] + 0.018);
          const [ux, uy] = applyRigidBone2D(x, y, shRest[0], shRest[1], fk.shWorld[0], fk.shWorld[1], fk.thetaUpper);
          if (wFore <= 1e-4) return toRenderSpace(ux, uy);
          const [fx, fy] = applyRigidBone2D(x, y, elRest[0], elRest[1], fk.elWorld[0], fk.elWorld[1], fk.thetaFore);
          return toRenderSpace(ux + (fx - ux) * wFore, uy + (fy - uy) * wFore);
        })
      );
    }
  }

  // Coherent Multi-layer 2.5D Garment Sub-Warps (welded to the Rigid Ribcage Bone across shoulders & chest!):
  if (layers.some((l) => !followsHead(l) && !isRigidBodyAccessory(l) && l.part.role === 'skirt_back')) {
    indices.bodyBack = warps.length;
    warps.push(
      makeWarp('WarpBodyBack', indices.body, 8, 12, [bodyAngleX, bodyAngleY], (x, y, ax, ay) => {
        const tX = Math.max(-1, Math.min(1, ax / 10));
        const bow = Math.max(0, -Math.max(-1, ay / 15));
        const backDepth = ramp(y, shoulderY + 0.03, bustY + 0.04) * (1 - ramp(y, ribcageBottomY, pelvisTopY));
        return [x - tX * torsoRx * 0.025 * backDepth, y - bow * 0.003 * backDepth];
      })
    );
  }

  if (layers.some((l) => !followsHead(l) && !isRigidBodyAccessory(l) && l.part.role === 'outfit_inner')) {
    indices.bodyChest = warps.length;
    const chestH = Math.max(0.06, waistJointY - shoulderY);
    warps.push(
      makeWarp('WarpBodyChest', indices.body, 8, 12, [bodyAngleX, bodyAngleY, params.breath], (x, y, ax, ay, inhale) => {
        const tX = Math.max(-1, Math.min(1, ax / 10));
        const bow = Math.max(0, -Math.max(-1, ay / 15));
        const stress = Math.min(1, Math.abs(tX) * 0.7 + bow * 0.8);
        const shoulderLock = ramp(y, shoulderY + 0.015, shoulderY + chestH * 0.35);
        const hemLock = ramp(y, bustY + chestH * 0.20, waistJointY + 0.01);
        const chestCore = Math.exp(-(((y - bustY) / (chestH * 0.75)) ** 2));
        const parallaxEnv = chestCore * shoulderLock * (1 - 0.90 * hemLock);
        const seamBleed = hemLock * stress;
        return [
          x + tX * torsoRx * 0.024 * parallaxEnv + (x - cx) * (0.012 * chestCore * inhale + 0.010 * seamBleed),
          y + bow * 0.003 * parallaxEnv + 0.002 * seamBleed - 0.0018 * chestCore * inhale,
        ];
      })
    );
  }

  if (layers.some((l) => !followsHead(l) && !isRigidBodyAccessory(l) && l.part.role === 'outfit_outer')) {
    indices.bodyOuter = warps.length;
    warps.push(
      makeWarp('WarpBodyOuter', indices.body, 8, 12, [bodyAngleX, bodyAngleY, bodyAngleZ], (x, y, ax, ay, az) => {
        const tX = Math.max(-1, Math.min(1, ax / 10));
        const bow = Math.max(0, -Math.max(-1, ay / 15));
        const tZ = Math.max(-1, Math.min(1, az / 10));
        const outerFollow = ramp(y, shoulderY + 0.035, bustY + 0.05) * (1 - ramp(y, pelvisTopY + 0.05, ankleY));
        return [
          x + tX * torsoRx * 0.026 * outerFollow + tZ * 0.002 * outerFollow,
          y + bow * 0.003 * outerFollow,
        ];
      })
    );
  }

  if (layers.some((l) => !followsHead(l) && !isRigidBodyAccessory(l) && l.part.role === 'skirt_front')) {
    indices.bodySkirt = warps.length;
    warps.push(
      makeWarp('WarpBodySkirt', indices.body, 10, 14, [bodyAngleX, bodyAngleY, bodyAngleZ], (x, y, ax, ay, az) => {
        const tX = Math.max(-1, Math.min(1, ax / 10));
        const bow = Math.max(0, -Math.max(-1, ay / 15));
        const tZ = Math.max(-1, Math.min(1, az / 10));
        const hemWeight = ramp(y, waistJointY, pelvisTopY + 0.08) * (1 - ramp(y, ankleY - 0.04, ankleY + 0.04));
        return [
          x + tX * torsoRx * 0.025 * hemWeight + (x - cx) * 0.014 * bow * hemWeight + tZ * 0.0025 * hemWeight,
          y + bow * 0.004 * hemWeight,
        ];
      })
    );
  }

  // Rigid-Soft Separation: pure 2x2 Euclidean rigid bone frame welded to the exact underlying Ribcage/Waist anchor!
  let rigidSeq = 0;
  for (const layer of layers) {
    if (!isRigidBodyAccessory(layer)) continue;
    const ax0 = layer.part.pivot?.x ?? (layer.left + layer.right) / (2 * width);
    const ay0 = layer.part.pivot?.y ?? (layer.top + layer.bottom) / (2 * height);
    const isChestLevel = ay0 < waistJointY - 0.015;
    const outerFollowAtAnchor = ramp(ay0, shoulderY + 0.035, bustY + 0.05) * (1 - ramp(ay0, pelvisTopY + 0.05, ankleY));
    const skirtFollowAtAnchor = ramp(ay0, waistJointY, pelvisTopY + 0.08) * (1 - ramp(ay0, ankleY - 0.04, ankleY + 0.04));
    const eps = 0.02;
    const warpIdx = warps.length;
    indices.rigidBodyByLayer.set(layer, warpIdx);
    warps.push(
      makeWarp(`WarpBodyRigid${rigidSeq++}`, -1, 2, 2, fullBodyAxes, (x, y, ax, ay, az, inhale) => {
        const tX = Math.max(-1, Math.min(1, ax / 10));
        const tY = ay >= 0 ? Math.min(1, ay / 10) : Math.max(-1, ay / 15);
        const tZ = Math.max(-1, Math.min(1, az / 10));
        const bow = Math.max(0, -tY);

        const hostX = isChestLevel
          ? ax0 + tX * torsoRx * 0.026 * outerFollowAtAnchor + tZ * 0.002 * outerFollowAtAnchor
          : ax0 + tX * torsoRx * 0.025 * skirtFollowAtAnchor + (ax0 - cx) * 0.014 * bow * skirtFollowAtAnchor + tZ * 0.0025 * skirtFollowAtAnchor;
        const hostY = isChestLevel
          ? ay0 + bow * 0.003 * outerFollowAtAnchor
          : ay0 + bow * 0.004 * skirtFollowAtAnchor;

        const [anchorX, anchorY] = evalBodyNormalized(hostX, hostY, ax, ay, az, inhale);
        const [pRx, pRy] = evalBodyNormalized(hostX + eps, hostY, ax, ay, az, inhale);
        const [pLx, pLy] = evalBodyNormalized(hostX - eps, hostY, ax, ay, az, inhale);
        const tx = ((pRx - pLx) / (2 * eps)) * aspect;
        const ty = (pRy - pLy) / (2 * eps);
        const theta = Math.max(-0.20, Math.min(0.20, Math.atan2(ty, tx)));
        const [outX, outY] = applyRigidBone2D(x, y, ax0, ay0, anchorX, anchorY, theta);
        return toRenderSpace(outX, outY);
      })
    );
  }

  if (!layers.some(followsHead)) return { warps, indices };

  // Commercial Seam-Filling Neck Plug (涛姐ryla: "脖子给足余量，转头裂开靠脖子图层拉过去补上"):
  // Collar base stays 100% anchored to collar; visible neck column stays centered to expose neck behind turned chin;
  // hidden wide upper overlap flap (y < neckY, behind jaw) tracks & tucks inside FaceOutlineXY so corners never poke out!
  const neckLayers = layers.filter((l) => l.part.role === 'neck');
  if (neckLayers.length > 0) {
    const neckMaxBot = Math.max(...neckLayers.map((l) => l.bottom / height));
    const neckCollarY = Math.max(neckY + 0.14 * ry, Math.min(bustCenter.y, neckMaxBot));
    const neckFaceW = 2 * rx;
    const neckFaceWY = neckFaceW * aspect;
    indices.neck = warps.length;
    warps.push(
      makeWarp('WarpNeck', indices.body, 12, 16, [params.angleX, params.angleY, params.angleZ], (x, y, ax, ay, az) => {
        const collarFollow = 1 - ramp(y, neckY - 0.05 * ry, neckCollarY);
        const hiddenFlap = 1 - ramp(y, neckY - 0.45 * ry, neckY + 0.04 * ry);
        const tX = Math.max(-1, Math.min(1, ax / 30));
        const tY = Math.max(-1, Math.min(1, ay / 30));
        const aX = Math.abs(tX);
        const rollRad = (((az / 30) * (10 * Math.PI)) / 180) * collarFollow;
        // Tuck wide upper seam-filling margin corners inward so they never protrude past turned/lifted jawline
        const flapShrinkX = 1 - Math.min(0.50, (0.34 * aX + 0.18 * Math.max(0, tY)) * hiddenFlap);
        const tx = (x - headPivot.x) * flapShrinkX;
        const ty = y - neckY;
        const rxX = headPivot.x + tx * Math.cos(rollRad) - (ty * Math.sin(rollRad)) / aspect;
        const rxY = neckY + ty * Math.cos(rollRad) + tx * Math.sin(rollRad) * aspect;
        const shiftX = tX * neckFaceW * (0.045 * collarFollow + 0.155 * hiddenFlap) * faceTurnGain;
        const shiftY =
          tY >= 0
            ? -tY * neckFaceWY * (0.014 * collarFollow + 0.112 * hiddenFlap) * chinLiftGain
            : tY * neckFaceWY * (0.020 * collarFollow + 0.095 * hiddenFlap) * chinDropGain;
        return [rxX + shiftX, rxY + shiftY];
      })
    );
  }

  // Level 1: Commercial neck-pivot head roll (Aiduo 3.0 standard: ±20° at ParamAngleZ = ±30)
  // with smooth neck taper so long twin-tails follow at roots and drape naturally.
  indices.headRoll = warps.length;
  warps.push(
    makeWarp('WarpHeadRoll', indices.body, 18, 28, [params.angleZ], (x, y, az) => {
      const tail = ramp(y, neckY, neckY + 3.6 * ry);
      const tx = x - headPivot.x;
      const ty = y - neckY;
      const angle = ((az / 30) * (20 * Math.PI)) / 180 * (1 - tail * 0.9);
      return [
        headPivot.x + tx * Math.cos(angle) - Math.min(ty, 0.45 * ry) * Math.sin(angle) / aspect,
        neckY + ty * Math.cos(angle) + tx * Math.sin(angle) * aspect,
      ];
    })
  );

  const yawPitchAxes = [params.angleX, params.angleY];
  const hasMultiView = hasLeftView || hasRightView;
  // Normalized commercial yaw & pitch: tX = ±1 corresponds to full commercial ±30° turn;
  // scales gracefully with soft compression if caller requests wider ±45°/±60° range.
  const normYaw = (ax: number) => {
    const raw = ax / 30;
    if (Math.abs(raw) <= 1) return raw;
    return Math.sign(raw) * (1 + 0.35 * Math.tanh((Math.abs(raw) - 1) / 0.65));
  };
  const normPitch = (ay: number) => Math.max(-1, Math.min(1, ay / 30));
  // Extract real anime head silhouette contour for TPS face deformation & hair LockDepth map
  const headBaseLayer = layers.find(
    (l) => (l.view ?? 'front') === 'front' && !l.detached && l.part.role === 'head_base'
  );
  const headContour = headBaseLayer ? extractHeadContour(headBaseLayer.part.rgba, width, height, 24) : [];

  const frontHairLayer = layers.find(
    (l) =>
      (l.view ?? 'front') === 'front' &&
      !l.detached &&
      l.part.role === 'front_hair' &&
      subpartKindOf(l) === null
  );
  const frontLockDepth = frontHairLayer
    ? computeHairLockDepth(frontHairLayer.part.rgba, width, height, 24)
    : null;

  // Measure true pixel-accurate face width from head_base contour (invariant to landmark rx looseness!)
  // faceW is in X-normalized units; faceWY converts exact same pixel distance into Y-normalized units!
  const rawContourW =
    headContour.length >= 16
      ? Math.max(...headContour.map((p) => p[0])) - Math.min(...headContour.map((p) => p[0]))
      : 2 * rx;
  const faceW = Math.max(rx * 1.1, Math.min(rx * 2.9, rawContourW));
  const faceWY = faceW * aspect;

  // Commercial asymmetric pitch helper:
  // tY > 0 (look UP) shifts features up (-dy); tY < 0 (look DOWN) shifts features down (+dy).
  const asymPitchDy = (tY: number, upFrac: number, downFrac: number) =>
    tY >= 0 ? -upFrac * tY * faceWY : downFrac * -tY * faceWY;
  const effPitchRad = (ay: number) => (ay * Math.PI) / 180 * 0.55;

  // Universal First-Principles 3D Head-Ellipsoid Projection around the Cervical Spine Axis (z_pivot = 0):
  //   x'(dx) = dx * cos(yaw) + z(dx) * sin(yaw),  where z(dx) = zBase + zRadius * sqrt(1 - k * u^2)
  // Smoothly extends outside |u| > 0.92 with strictly positive C1 slope (>= 0.30) so wide locks never fold!
  const projectEllipsoidX = (
    dx: number,
    rX: number,
    zBase: number,
    zRadius: number,
    kEllip: number,
    yawRad: number
  ): number => {
    const cosY = Math.cos(yawRad);
    const sinY = Math.sin(yawRad);
    const uRaw = dx / Math.max(1e-5, rX);
    const uMax = 0.92;
    const u = Math.max(-uMax, Math.min(uMax, uRaw));
    const excess = uRaw - u;
    const radTerm = Math.sqrt(Math.max(0.08, 1 - kEllip * u * u));
    const z = zBase + zRadius * radTerm;
    const xBase = u * rX * cosY + z * sinY;
    if (Math.abs(excess) < 1e-6) return xBase;
    const dzDu = (-zRadius * kEllip * u) / radTerm;
    const slope = Math.max(0.30, Math.min(1.08, cosY + (dzDu / Math.max(1e-5, rX)) * sinY));
    return xBase + excess * rX * slope;
  };

  // Measure actual top-of-skull apex early so `WarpDepthBack`, `WarpHairCrown`, and `WarpFrontHairMaster`
  // share one rigid-volume spherical north-pole contour (ZERO vertical squash on Look-Up, ZERO noodle stretch on Look-Down!):
  const hairCrownLayer = layers.find((l) => (l.view ?? 'front') === 'front' && subpartKindOf(l) === 'hair_crown');
  const crownApexY = Math.min(
    hairCrownLayer ? hairCrownLayer.top / height : headCenter.y - 1.50 * ry,
    frontHairLayer ? frontHairLayer.top / height : headCenter.y - 1.45 * ry
  );
  const foreheadEquatorY = headCenter.y - 0.32 * ry;

  // Constant-volume 3D spherical meridian pitch profile for front hair & headband (calibrated to Aiduo 3.0 `前中发` dH = -1.7% / -1.1%):
  // - Look-Up (tY = +1): entire hair dome & bangs lift UP together (-8.8% at crown root -> -10.2% at bangs tips, dH ≈ -2%, ZERO squash!).
  // - Look-Down (tY = -1): entire hair dome & bangs translate DOWN together (+15.8% at crown root -> +17.0% at bangs tips, dH ≈ +1.7%, ZERO stretch!),
  //   while facial features (`eyes +21.6%`, `brows +21.0%`) roll further down inside the sphere!
  const crownRootPitchDy = (y: number, tY: number, upMid = 0.102, dnMid = 0.184) => {
    const crownAnchor = ramp(y, crownApexY, foreheadEquatorY);
    const lowerSidelockTaper = ramp(y, headPivot.y - 0.10 * ry, headPivot.y + 1.80 * ry);
    const upFrac = (0.088 + (upMid - 0.088) * crownAnchor - 0.015 * lowerSidelockTaper) * chinLiftGain;
    const dnFrac = (0.170 + (dnMid - 0.170) * crownAnchor - 0.016 * lowerSidelockTaper) * chinDropGain;
    return asymPitchDy(tY, upFrac, dnFrac);
  };

  // 1. SOP 06 Back Hair XY Warps:
  // - `WarpDepthBack` (short skull-hugging back hair, SOP 06: "短发重点保持靠近头形的外轮廓"): hugs `WarpHairCrown` (`后脑勺`)
  //   closely (-9.5%..-11.5% faceW); top scalp rim locks to the spherical north pole so it never pokes above crown on Look-Down,
  //   while rear skull/nape (`y >= headCenter.y - 0.25*ry`) counter-rotates in true 3D opposite to the face!
  // - `WarpBackHairLong*` (long waist/back hair): root follows rear skull with a smooth trailing drag arc!
  indices.depthBack = warps.length;
  warps.push(
    makeWarp('WarpDepthBack', indices.headRoll, 22, 28, yawPitchAxes, (x, y, ax, ay) => {
      const tX = normYaw(ax);
      const tY = normPitch(ay);
      const yawRad = tX * (Math.PI / 6);
      const top = 1 - ramp(y, neckY + 0.35 * ry, neckY + 3.4 * ry);
      const dx = x - headCenter.x;
      const dy = y - headCenter.y;
      const v = Math.max(-1.5, Math.min(1.5, (dy + 0.35 * ry) / (ry * 1.35)));
      const lowerSwing = 0.80 + 0.20 * ramp(v, -1.0, 0.35);
      const xProj = dx * Math.cos(yawRad) - 0.225 * faceW * lowerSwing * Math.sin(yawRad) * faceTurnGain;
      const nx = headCenter.x + dx * (1 - top) + xProj * top;
      const northPoleLock = 1 - ramp(y, crownApexY, headCenter.y - 0.25 * ry);
      const upBackFrac = (0.075 * northPoleLock - 0.058 * (1 - northPoleLock)) * chinLiftGain;
      const dnBackFrac = (0.138 * northPoleLock - 0.048 * (1 - northPoleLock)) * chinDropGain;
      const pitchDy = asymPitchDy(tY, upBackFrac, dnBackFrac) * top;
      return [nx, headCenter.y + dy + pitchDy];
    })
  );

  let longBackSeq = 0;
  for (const layer of layers) {
    if (!followsHead(layer) || (layer.view ?? 'front') !== 'front' || layer.part.role !== 'back_hair') continue;
    const topNorm = layer.top / height;
    const botNorm = layer.bottom / height;
    if (botNorm <= headPivot.y + 1.15 * ry) continue; // short skull-hugging rear hair uses WarpDepthBack
    const warpIdx = warps.length;
    indices.backByLayer.set(layer, warpIdx);
    warps.push(
      makeWarp(`WarpBackHairLong${longBackSeq++}`, indices.headRoll, 20, 28, yawPitchAxes, (x, y, ax, ay) => {
        const tX = normYaw(ax);
        const tY = normPitch(ay);
        const yawRad = tX * (Math.PI / 6);
        const s = ramp(y, Math.max(topNorm, headPivot.y - 0.25 * ry), botNorm);
        // Root follows rear skull counter-rotation; mid-body sweeps in a smooth curved drag arc; heavy tips lag naturally
        const rootWeight = (1 - s) * (1 - 0.35 * s);
        const dragArc = 0.22 * Math.sin(Math.PI * s) * (1 - 0.3 * s);
        const dx = x - headCenter.x;
        const xRoot = dx * Math.cos(yawRad) - 0.16 * faceW * Math.sin(yawRad) * faceTurnGain;
        const nx = headCenter.x + dx * (1 - rootWeight) + xRoot * rootWeight - 0.080 * faceW * tX * dragArc * faceTurnGain;
        const pitchDy = asymPitchDy(tY, -0.068 * chinLiftGain, -0.058 * chinDropGain) * (0.25 + 0.75 * rootWeight);
        return [nx, y + pitchDy];
      })
    );
  }

  // 2. Independent 3D Crown Animal Ears (Aiduo 3.0 ground truth: tilt backward/down +4.2% on Look-Up; roll forward/down +18.5% on Look-Down!):
  const makeBunnyEarWarp = (id: string, sideSign: -1 | 1, zOffset = 0) =>
    makeWarp(id, indices.headRoll, 16, 22, yawPitchAxes, (x, y, ax, ay) => {
      const tX = normYaw(ax);
      const tY = normPitch(ay);
      const aX = Math.abs(tX);
      const yawRad = tX * (Math.PI / 6);
      const nearSigned = -sideSign * tX;
      const sockX = headCenter.x + sideSign * 0.36 * faceW;
      const lx = x - sockX;
      const earZ = (0.34 + 0.09 * nearSigned) * faceW + zOffset;
      const sockShift = ((sockX - headCenter.x) * (Math.cos(yawRad) - 1) + earZ * Math.sin(yawRad)) * faceTurnGain;
      const horizScale = nearSigned >= 0 ? 1 - 0.05 * aX : Math.max(0.68, 1 - 0.28 * aX);
      const farDipY = nearSigned < 0 ? 0.022 * faceWY * (-nearSigned) : 0;
      const pitchDy = asymPitchDy(tY, 0.062 * chinLiftGain, 0.168 * chinDropGain);
      return [sockX + sockShift + lx * horizScale, y + farDipY + pitchDy];
    });

  if (layers.some((l) => subpartKindOf(l) === 'bunny_ear_l')) {
    indices.bunnyEarL = warps.length;
    warps.push(makeBunnyEarWarp('WarpBunnyEarL', -1, 0));
  }
  if (layers.some((l) => subpartKindOf(l) === 'bunny_ear_r')) {
    indices.bunnyEarR = warps.length;
    warps.push(makeBunnyEarWarp('WarpBunnyEarR', 1, 0));
  }
  if (layers.some((l) => subpartKindOf(l) === 'bunny_ear_l_depth')) {
    indices.bunnyEarLDepth = warps.length;
    warps.push(makeBunnyEarWarp('WarpBunnyEarLDepth', -1, -0.065 * rx));
  }
  if (layers.some((l) => subpartKindOf(l) === 'bunny_ear_r_depth')) {
    indices.bunnyEarRDepth = warps.length;
    warps.push(makeBunnyEarWarp('WarpBunnyEarRDepth', 1, -0.065 * rx));
  }

  // 3. Independent Twin-Tails (Left & Right): Smooth 3D temple-socket rotation & drag arc (zero detachment or pitch inversion!)
  const makeTwinTailWarp = (id: string, sideSign: -1 | 1) =>
    makeWarp(id, indices.headRoll, 16, 26, yawPitchAxes, (x, y, ax, ay) => {
      const tX = normYaw(ax);
      const tY = normPitch(ay);
      const aX = Math.abs(tX);
      const yawRad = tX * (Math.PI / 6);
      const rootY = headCenter.y + 0.05 * ry;
      const s = ramp(y, rootY + 0.15 * ry, rootY + 4.8 * ry);
      const rootFollow = 1 - s;
      const dragArc = 0.18 * Math.sin(Math.PI * s) * (1 - 0.25 * s);
      const sockDx = sideSign * 0.50 * faceW;
      const nearSigned = -sideSign * tX; // +1 when rotating forward into view, -1 when receding behind head
      const sockZ = (0.12 + 0.05 * nearSigned) * faceW;
      const rootShiftX = (sockDx * (Math.cos(yawRad) - 1) + sockZ * Math.sin(yawRad)) * faceTurnGain;
      const shiftX = rootShiftX * (0.28 + 0.72 * rootFollow) - 0.06 * faceW * tX * dragArc * faceTurnGain;
      const lx = x - (headCenter.x + sockDx);
      const widthScale = nearSigned < 0 ? Math.max(0.74, 1 - 0.22 * aX) : 1 + 0.04 * aX;
      const nx = headCenter.x + sockDx + shiftX + lx * (1 - (1 - widthScale) * (0.45 + 0.55 * rootFollow));
      // Temple twin-tail socket tracks constant-volume 3D head sphere smoothly on Look-Up & Look-Down
      const ny = y + asymPitchDy(tY, 0.078 * chinLiftGain, 0.172 * chinDropGain) * (0.18 + 0.82 * rootFollow);
      return [nx, ny];
    });

  if (layers.some((l) => l.part.role === 'twin_tail_l')) {
    indices.twinTailL = warps.length;
    warps.push(makeTwinTailWarp('WarpTwinTailL', -1));
  }
  if (layers.some((l) => l.part.role === 'twin_tail_r')) {
    indices.twinTailR = warps.length;
    warps.push(makeTwinTailWarp('WarpTwinTailR', 1));
  }

  // 4. SOP 07 Independent Human Ears (Left & Right): Smooth 3D temple-hinge 9-axis tracking & foreshortened width!
  const makeHumanEarWarp = (id: string, sideSign: -1 | 1) =>
    makeWarp(id, indices.headRoll, 10, 12, yawPitchAxes, (x, y, ax, ay) => {
      const tX = normYaw(ax);
      const tY = normPitch(ay);
      const aX = Math.abs(tX);
      const yawRad = tX * (Math.PI / 6);
      const sockDx = sideSign * 0.48 * faceW;
      const nearSigned = -sideSign * tX;
      const earZ = (0.08 + 0.05 * nearSigned) * faceW;
      const shiftX = (sockDx * (Math.cos(yawRad) - 1) + earZ * Math.sin(yawRad)) * faceTurnGain;
      const lx = x - (headCenter.x + sockDx);
      const wScale = (nearSigned >= 0 ? 1 + 0.06 * aX : Math.max(0.54, 1 - 0.38 * aX)) * (1 - 0.05 * Math.abs(tY));
      const nx = headCenter.x + sockDx + shiftX + lx * wScale;
      const ny = y + asymPitchDy(tY, 0.080 * chinLiftGain, 0.170 * chinDropGain);
      return [nx, ny];
    });

  if (layers.some((l) => subpartKindOf(l) === 'human_ear_l')) {
    indices.humanEarL = warps.length;
    warps.push(makeHumanEarWarp('WarpHumanEarL', -1));
  }
  if (layers.some((l) => subpartKindOf(l) === 'human_ear_r')) {
    indices.humanEarR = warps.length;
    warps.push(makeHumanEarWarp('WarpHumanEarR', 1));
  }

  // 5. SOP 03 `FaceOutlineXY` (`WarpDepthHead`): Modeler-Standard 9-Axis Bald-Head Contour Warp!
  // Unifies 4 Single-Axis Targets (03.3: Left, Right, Look-Up, Look-Down) + 4 Diagonal Corner Refinements (03.4: LU, RU, LD, RD):
  // - Left/Right Turn: midline & chin shift to turned side of collar; turned-toward cheek narrows; opposite cheek-to-chin forms long 3/4 jaw arc exposing neck.
  // - Look-Up (tY > 0): lifts chin markedly above collar exposing longer neck, and flattens pointed V-chin into a gentler upward-tilted jaw arc!
  // - Look-Down (tY < 0): drops chin toward collar covering neck while preserving upper skull crown roundness & volume (no whole-box squash)!
  // - 4 Diagonals: refines long jawline-to-neck transition (LU/RU expose extra neck below jaw; LD/RD tuck chin lower over neck).
  indices.depthHead = warps.length;
  const fScaleU = faceW / rx;
  const evalFacePitchDy = (hNorm: number, uAbsNorm: number, uSignedNorm: number, tX: number, tY: number, longJawW: number): number => {
    const aX = Math.abs(tX);
    // Yanase 3D Spherical Cheek/Jaw Depth Differential (`-tY * nearCheek`):
    // When turned left (`tX < 0`), viewer-right cheek (`uSignedNorm < 0`) is rotated forward (+Z) and viewer-left cheek (`uSignedNorm > 0`) recedes (-Z):
    // -> Look-Down (`tY < 0`): forward near cheek drops slightly lower, receding far temple stays higher (`\` latitude tilt).
    // -> Look-Up (`tY > 0`): forward near cheek lifts slightly higher, receding far cheek stays lower (`/` latitude arch).
    const diagCheekTilt = -tY * (-uSignedNorm * aX) * 0.015 * faceWY * (0.35 + 0.65 * hNorm);
    if (tY >= 0) {
      // Look-Up (SOP 03.3 Constant-Volume 3D Sphere Law):
      // Entire cranium sphere lifts UPWARD together (-8.8% at skull top, -9.8% at jaw sides -> 99% cheek height, ZERO pancake squash!),
      // while localized V-chin center flattening (-2.2% at pointed tip -> -12.0% total chin lift) smooths the pointed V-chin
      // into a gentler upward-tilted jaw arc & exposes a visibly longer neck above the stationary collar!
      const sphereLift = (0.088 + 0.010 * hNorm) * faceWY * tY * chinLiftGain;
      const centerTip = Math.max(0, 1 - Math.min(1, (uAbsNorm / 0.56) ** 2));
      const chinFlatten = 0.022 * faceWY * tY * chinLiftGain * ramp(hNorm, 0.68, 1.0) * (0.12 + 0.88 * centerTip);
      const diagUp = aX * tY;
      const farJawLift = 0.010 * faceWY * diagUp * (0.30 + 0.70 * longJawW) * ramp(hNorm, 0.65, 1.0);
      return -(sphereLift + chinFlatten + farJawLift) + diagCheekTilt;
    }
    // Look-Down (SOP 03.3 Constant-Volume 3D Sphere Law):
    // Entire cranium sphere translates DOWNWARD over collar (+17.0% at skull top, +15.8% at chin -> 99.0% round skull height,
    // ZERO vertical stretching & ZERO squashing!), while facial features (`eyes +21.4%`, `mouth +18.8%`) roll further down inside!
    const down = -tY;
    const crownRollDown = 0.170 * faceWY * down * chinDropGain;
    const midSphere = 0.005 * faceWY * down * chinDropGain * Math.sin(Math.PI * hNorm);
    const lowerJawTuck = -0.012 * faceWY * down * chinDropGain * ramp(hNorm, 0.65, 1.0);
    const diagDown = aX * down;
    const diagChinTuck = 0.008 * faceWY * diagDown * ramp(hNorm, 0.65, 1.0);
    return crownRollDown + midSphere + lowerJawTuck + diagChinTuck + diagCheekTilt;
  };

  if (headContour.length >= 16) {
    const headCols = 28;
    const headRows = 32;
    let minContourV = Infinity;
    let maxContourV = -Infinity;
    const contourUV: Point2D[] = headContour.map(([cx, cy]) => {
      const u = (cx - headCenter.x) / rx;
      const v = (cy - headCenter.y) / ry;
      if (v < minContourV) minContourV = v;
      if (v > maxContourV) maxContourV = v;
      return [u, v];
    });
    const spanV = Math.max(0.5, maxContourV - minContourV);
    const stripVs = [0.12, 0.30, 0.48, 0.66, 0.84, 0.96].map((t) => minContourV + t * spanV);

    const headFrames = combinations(yawPitchAxes).map(([ax, ay]) => {
      if (Math.abs(ax) < 1e-4 && Math.abs(ay) < 1e-4) {
        return grid(headCols, headRows, (x, y) => [x, y]);
      }
      const tX = normYaw(ax);
      const tY = normPitch(ay);
      const aX = Math.abs(tX);
      const turnDir = tX >= 0 ? 1 : -1;
      const diagDampX = 1 - 0.065 * aX * Math.abs(tY);

      const fromPts: Point2D[] = [];
      const toPts: Point2D[] = [];

      for (let i = 0; i < contourUV.length; i++) {
        const [u, v] = contourUV[i];
        const hNorm = Math.max(0, Math.min(1, (v - minContourV) / spanV));
        const uAbsNorm = Math.abs(u) / Math.max(0.3, fScaleU * 0.5);
        const side = u * turnDir; // >0 = turned-toward narrowed cheek; <0 = opposite fuller cheek & long jaw arc
        const turnedTowardW = ramp(side, 0.08, 0.72);
        const longJawSideW = ramp(-side, 0.08, 0.72);
        const midW = Math.max(0, 1 - turnedTowardW - longJawSideW);

        const longJawFrac = 0.112 + 0.036 * hNorm + 0.068 * hNorm * hNorm;
        const eyeSocket = Math.exp(-(((hNorm - 0.54) / 0.17) ** 2));
        const cheekBulge = Math.exp(-(((hNorm - 0.80) / 0.14) ** 2));
        const narrowCheekFrac = 0.086 - 0.028 * eyeSocket + 0.026 * cheekBulge + 0.028 * ramp(hNorm, 0.76, 1.0);
        const midFrac = 0.15 + 0.09 * ramp(hNorm, 0.55, 1.0);

        const shiftFrac =
          (longJawSideW * longJawFrac + turnedTowardW * narrowCheekFrac + midW * midFrac) *
          faceTurnGain *
          diagDampX;
        const pitchTaperU =
          tY >= 0
            ? u * (1 + 0.005 * tY * ramp(hNorm, 0.70, 1.0))
            : u * (1 - 0.006 * -tY * ramp(hNorm, 0.70, 1.0));
        const uTo = pitchTaperU + turnDir * aX * shiftFrac * fScaleU;

        const uSignedNorm = Math.max(-1.2, Math.min(1.2, (u / Math.max(0.3, fScaleU * 0.5)) * turnDir));
        const dyPitch = evalFacePitchDy(hNorm, uAbsNorm, uSignedNorm, tX, tY, longJawSideW);
        const vTo = v + dyPitch / ry;

        fromPts.push([u, v]);
        toPts.push([uTo, vTo]);
      }

      for (const v of stripVs) {
        const hNorm = Math.max(0, Math.min(1, (v - minContourV) / spanV));
        const midFrac =
          (0.14 +
            0.14 * Math.exp(-(((hNorm - 0.56) / 0.30) ** 2)) +
            0.075 * ramp(hNorm, 0.65, 1.0)) *
          faceTurnGain *
          diagDampX;
        const centerShiftU = turnDir * aX * midFrac * fScaleU;
        const dyPitch = evalFacePitchDy(hNorm, 0, 0, tX, tY, 0.5);
        fromPts.push([0, v]);
        toPts.push([centerShiftU, v + dyPitch / ry]);
      }

      const tps = new ThinPlateSpline2D(fromPts, toPts, 1e-3);
      return grid(headCols, headRows, (x, y) => {
        const top = 1 - ramp(y, headPivot.y + 0.25 * ry, headPivot.y + 1.35 * ry);
        const u = (x - headCenter.x) / rx;
        const v = (y - headCenter.y) / ry;
        const dist = Math.hypot(u, v);
        const outerFade = 1 - ramp(dist, 2.2, 3.6);
        let nx = x;
        let ny = y;
        if (outerFade > 1e-4 && top > 1e-4) {
          const [uOut, vOut] = tps.map(u, v);
          const blend = top * outerFade;
          nx = x + (uOut - u) * rx * blend;
          ny = y + (vOut - v) * ry * blend;
        }
        return [nx, ny];
      });
    });

    warps.push({
      id: 'WarpDepthHead',
      parent: indices.headRoll,
      columns: headCols,
      rows: headRows,
      axes: yawPitchAxes,
      frames: headFrames,
    });
  } else {
    warps.push(
      makeWarp('WarpDepthHead', indices.headRoll, 28, 32, yawPitchAxes, (x, y, ax, ay) => {
        const tX = normYaw(ax);
        const tY = normPitch(ay);
        const aX = Math.abs(tX);
        const top = 1 - ramp(y, headPivot.y + 0.25 * ry, headPivot.y + 1.35 * ry);
        const dx = x - headCenter.x;
        const dy = y - headCenter.y;
        const u = dx / rx;
        const hNorm = Math.max(0, Math.min(1, (dy + 1.2 * ry) / (2.4 * ry)));
        const uAbsNorm = Math.abs(dx) / Math.max(1e-4, faceW * 0.5);
        const interior = Math.exp(-((u / 0.85) ** 2));
        const nx =
          headCenter.x +
          dx * (1 - 0.03 * aX * top) +
          (0.10 + 0.115 * interior) * faceW * tX * faceTurnGain * top;
        const uSignedNorm = Math.max(-1.2, Math.min(1.2, (dx / Math.max(1e-4, faceW * 0.5)) * (tX >= 0 ? 1 : -1)));
        const ny = headCenter.y + dy + evalFacePitchDy(hNorm, uAbsNorm, uSignedNorm, tX, tY, 0.5) * top;
        return [nx, ny];
      })
    );
  }

  // 6. Inner Facial Plane (Yanase Unified Spherical Facial-Mask Warp: `∨` chevron on Look-Down, `∧` arch on Look-Up, `/` vs `\` 3D diagonal tilt!):
  indices.depthFace = warps.length;
  warps.push(
    makeWarp('WarpDepthFace', indices.headRoll, 26, 30, yawPitchAxes, (x, y, ax, ay) => {
      const tX = normYaw(ax);
      const tY = normPitch(ay);
      const aX = Math.abs(tX);
      const top = 1 - ramp(y, headPivot.y + 0.20 * ry, headPivot.y + 1.20 * ry);
      const dx = x - headCenter.x;
      const dy = y - headCenter.y;
      const uNorm = Math.max(-1.15, Math.min(1.15, dx / Math.max(1e-4, faceW * 0.5)));
      const scaleX = 1 - 0.14 * aX * top;
      const nx = headCenter.x + dx * scaleX + 0.19 * faceW * tX * faceTurnGain * top;
      const sphereChevron = -tY * (1 - 0.65 * Math.min(1.2, uNorm * uNorm)) * 0.018 * faceWY;
      const diagLatTilt = -tY * (-uNorm * tX) * 0.022 * faceWY;
      const ny = headCenter.y + dy + (asymPitchDy(tY, 0.104 * chinLiftGain, 0.196 * chinDropGain) + sphereChevron + diagLatTilt) * top;
      return [nx, ny];
    })
  );

  // 6b. SOP 04: `FaceOutlineXY`-Coupled Facial XY Warps + 3-Layer Eyeball Depth Sub-Warps + Independent Brow XY Warps!
  // Feature translations & perspective narrowing derive directly from orbital sockets, turned facial midline, and chin lift/drop!
  const evalFeatureSocket = (
    anchorX: number,
    anchorY: number,
    sideSign: -1 | 0 | 1,
    tX: number,
    tY: number,
    kind: 'eye' | 'brow' | 'mouth'
  ) => {
    const aX = Math.abs(tX);
    const isTurnedToward = sideSign * tX > 0; // turned-toward narrowed orbital side
    const diagDampX = 1 - 0.055 * aX * Math.abs(tY);
    const gainX = faceTurnGain * featureParallaxGain * diagDampX;

    // Auto-adapt foreshortening to each character's actual orbital width ratio!
    const eyeU = Math.max(-0.78, Math.min(0.78, (anchorX - headCenter.x) / Math.max(1e-5, faceW * 0.56)));
    const eyeTheta0 = Math.asin(eyeU);
    const yawRad = tX * (Math.PI / 6);
    const cosRatio = Math.cos(eyeTheta0 + yawRad) / Math.max(0.55, Math.cos(eyeTheta0));

    const shiftX =
      kind === 'mouth'
        ? 0.278 * faceW * tX * gainX
        : (isTurnedToward ? 0.164 : 0.268) * faceW * tX * gainX;

    const scaleX =
      kind === 'mouth'
        ? Math.max(0.68, 1 - 0.22 * aX)
        : isTurnedToward
          ? Math.max(0.52, Math.min(1.0, cosRatio * 0.95))
          : Math.min(1.08, Math.max(1.0, 1 + (cosRatio - 1) * 0.62));

    // Strict sY === 1.000 on pure yaw (tY === 0)! Exact cos(28°) = 0.88 trigonometric pitch foreshortening (-12% on Look-Down):
    const scaleY =
      kind === 'mouth'
        ? tY >= 0 ? 1 : 1 - 0.04 * -tY
        : kind === 'brow'
          ? 1
          : tY >= 0 ? 1 + 0.04 * tY : 1 - 0.12 * -tY;

    // Yanase Roto (@yanase_21) 3D Spherical Facial Latitude & Signed Diagonal Orbital Kinematics:
    // 1) Signed 3D orbital depth differential (`nearVsFar = -sideSign * tX`, +1 on forward-rotated near eye, -1 on receding far eye):
    //    - LD (`tX=-1, tY=-1`): far viewer-left eye stays HIGHER (-Δy), near viewer-right eye drops LOWER (+Δy) -> `\` latitude tilt!
    //    - LU (`tX=-1, tY=+1`): far viewer-left eye sits LOWER (+Δy), near viewer-right eye lifts HIGHER (-Δy) -> `/` latitude arch!
    //    - Zero on pure yaw (`tY === 0`) and pure pitch (`tX === 0`)!
    const nearVsFar = -sideSign * tX;
    const diagOrbitalDy = kind === 'mouth' ? 0 : -tY * nearVsFar * 0.023 * faceWY * featureParallaxGain;

    // 2) Pure-affine 3D spherical latitude slope `shearY` (`∂y'/∂x`, strictly 0 when `tY === 0` so sY === 1.000 on pure yaw!):
    //    - Pure Look-Down (`tX=0, tY=-1`): `∨` chevron across face — inner eye corners near nose bridge dip lower than outer eye corners!
    //    - Pure Look-Up (`tX=0, tY=+1`): `∧` arch across face — inner eye corners near nose bridge lift higher than outer eye corners!
    //    - Diagonals (`tX=±1, tY=±1`): eyes, brows, and mouth all tilt coherently along the turned 3D spherical latitude ring!
    const chevronGain =
      kind === 'mouth'
        ? 0
        : (tY >= 0 ? 0.068 * chinLiftGain : 0.082 * chinDropGain) * (1 - 0.35 * aX);
    const diagTiltGain =
      (kind === 'mouth' ? 0.058 : 0.064) * (tY >= 0 ? chinLiftGain : chinDropGain);
    const shearY = (-tY) * (-sideSign * chevronGain - tX * diagTiltGain) * aspect * featureParallaxGain;

    // Coupled to constant-volume FaceOutlineXY sphere (`head_base`: Look-Up -8.8%..-12.0%, Look-Down +17.0%..+15.8%):
    // - Look-Down: eyes +21.4%, brows +20.5%, mouth +18.8% — rolls features down inside constant-height skull!
    // - Look-Up: mouth -12.8%, eyes -8.8%, brows -9.2% — eyeDown/eyeUp > 2.0x commercial ratio with pure affine WarpEye!
    const pitchDy =
      kind === 'mouth'
        ? asymPitchDy(tY, 0.128 * chinLiftGain, 0.188 * chinDropGain)
        : kind === 'brow'
          ? asymPitchDy(tY, 0.092 * chinLiftGain, 0.205 * chinDropGain)
          : asymPitchDy(tY, 0.088 * chinLiftGain, 0.214 * chinDropGain);

    return { shiftX, scaleX, scaleY, shearY, pitchDy: pitchDy + diagOrbitalDy };
  };

  const makeEyeMasterWarp = (id: string, anchorX: number, anchorY: number, sideSign: -1 | 1, eyePhysParam?: Parameter) => {
    const axes = eyePhysParam ? [...yawPitchAxes, eyePhysParam] : yawPitchAxes;
    return makeWarp(id, indices.headRoll, 8, 8, axes, (x, y, ax, ay, eyeJiggle = 0) => {
      const tX = normYaw(ax);
      const tY = normPitch(ay);
      const { shiftX, scaleX, scaleY, shearY, pitchDy } = evalFeatureSocket(anchorX, anchorY, sideSign, tX, tY, 'eye');
      const jiggleX = eyePhysParam ? eyeJiggle * 0.016 * faceW : 0;
      const jiggleY = eyePhysParam ? Math.abs(eyeJiggle) * 0.011 * ry : 0;
      return [
        anchorX + shiftX + jiggleX + (x - anchorX) * scaleX,
        anchorY + pitchDy + jiggleY + (y - anchorY) * scaleY + (x - anchorX) * shearY,
      ];
    });
  };

  // SOP 04 + Yanase Iris Counter-Leveling (`Video 2 @ 00:15`):
  // 3 sibling child XY Warps inside each eye's master Warp (内层 sclera cup, 中层 iris/pupil, 外层 specular dome);
  // `counterLevel` keeps the circular iris upright/round inside the `∨` / `∧` spherical-tilted eyelids!
  const makeEyeLayerSubWarp = (
    id: string,
    parentIdx: number,
    anchorX: number,
    sideSign: -1 | 1,
    depthParallaxX: number,
    depthParallaxY: number,
    counterLevel = 0
  ) =>
    makeWarp(id, parentIdx, 4, 4, yawPitchAxes, (x, y, ax, ay) => {
      const tX = normYaw(ax);
      const tY = normPitch(ay);
      const { shearY } = counterLevel > 0 ? evalFeatureSocket(anchorX, 0.3, sideSign, tX, tY, 'eye') : { shearY: 0 };
      return [
        x + depthParallaxX * faceW * tX * featureParallaxGain,
        y - depthParallaxY * faceWY * tY * featureParallaxGain - counterLevel * shearY * (x - anchorX),
      ];
    });

  indices.eyeL = warps.length;
  warps.push(makeEyeMasterWarp('WarpEyeL', lm.leftEye.x, lm.leftEye.y, -1, params.eyePhysics));
  indices.eyeLInner = warps.length;
  warps.push(makeEyeLayerSubWarp('WarpEyeLInner', indices.eyeL, lm.leftEye.x, -1, -0.006, -0.004, 0));
  indices.eyeLMid = warps.length;
  warps.push(makeEyeLayerSubWarp('WarpEyeLMid', indices.eyeL, lm.leftEye.x, -1, 0.009, 0.006, 0.48));
  indices.eyeLOuter = warps.length;
  warps.push(makeEyeLayerSubWarp('WarpEyeLOuter', indices.eyeL, lm.leftEye.x, -1, 0.020, 0.013, 0.48));

  indices.eyeR = warps.length;
  warps.push(makeEyeMasterWarp('WarpEyeR', lm.rightEye.x, lm.rightEye.y, 1, params.eyePhysics));
  indices.eyeRInner = warps.length;
  warps.push(makeEyeLayerSubWarp('WarpEyeRInner', indices.eyeR, lm.rightEye.x, 1, -0.006, -0.004, 0));
  indices.eyeRMid = warps.length;
  warps.push(makeEyeLayerSubWarp('WarpEyeRMid', indices.eyeR, lm.rightEye.x, 1, 0.009, 0.006, 0.48));
  indices.eyeROuter = warps.length;
  warps.push(makeEyeLayerSubWarp('WarpEyeROuter', indices.eyeR, lm.rightEye.x, 1, 0.020, 0.013, 0.48));

  // SOP 04: Independent Left & Right Eyebrow XY Warps (wrap along spherical `∨`/`∧` brow ridge & diagonal latitude!)
  if (layers.some((l) => l.part.role === 'eyebrows')) {
    indices.browL = warps.length;
    warps.push(
      makeWarp('WarpBrowL', indices.headRoll, 6, 6, yawPitchAxes, (x, y, ax, ay) => {
        const tX = normYaw(ax);
        const tY = normPitch(ay);
        const { shiftX, scaleX, shearY, pitchDy } = evalFeatureSocket(lm.leftBrow.x, lm.leftBrow.y, -1, tX, tY, 'brow');
        return [
          lm.leftBrow.x + shiftX + (x - lm.leftBrow.x) * scaleX,
          lm.leftBrow.y + pitchDy + (y - lm.leftBrow.y) + (x - lm.leftBrow.x) * shearY,
        ];
      })
    );
    indices.browR = warps.length;
    warps.push(
      makeWarp('WarpBrowR', indices.headRoll, 6, 6, yawPitchAxes, (x, y, ax, ay) => {
        const tX = normYaw(ax);
        const tY = normPitch(ay);
        const { shiftX, scaleX, shearY, pitchDy } = evalFeatureSocket(lm.rightBrow.x, lm.rightBrow.y, 1, tX, tY, 'brow');
        return [
          lm.rightBrow.x + shiftX + (x - lm.rightBrow.x) * scaleX,
          lm.rightBrow.y + pitchDy + (y - lm.rightBrow.y) + (x - lm.rightBrow.x) * shearY,
        ];
      })
    );
  }

  indices.mouth = warps.length;
  warps.push(
    makeWarp('WarpMouth', indices.headRoll, 8, 8, yawPitchAxes, (x, y, ax, ay) => {
      const tX = normYaw(ax);
      const tY = normPitch(ay);
      const { shiftX, scaleX, scaleY, shearY, pitchDy } = evalFeatureSocket(lm.mouth.x, lm.mouth.y, 0, tX, tY, 'mouth');
      return [
        lm.mouth.x + shiftX + (x - lm.mouth.x) * scaleX,
        lm.mouth.y + pitchDy + (y - lm.mouth.y) * scaleY + (x - lm.mouth.x) * shearY,
      ];
    })
  );

  // 7. Dedicated 3D Nose Proxy: Aligns directly onto turned facial midline (+28.5% faceW, strict sY=1.000)!
  if (layers.some((l) => subpartKindOf(l) === 'nose_l' || subpartKindOf(l) === 'nose_r' || l.part.role === 'nose')) {
    indices.nose3d = warps.length;
    warps.push(
      makeWarp('WarpNose3D', indices.headRoll, 12, 12, yawPitchAxes, (x, y, ax, ay) => {
        const tX = normYaw(ax);
        const tY = normPitch(ay);
        const diagDampX = 1 - 0.055 * Math.abs(tX) * Math.abs(tY);
        const dx = x - headCenter.x;
        const dy = y - headCenter.y;
        const nx = headCenter.x + 0.285 * faceW * tX * faceTurnGain * featureParallaxGain * diagDampX + dx;
        const ny = headCenter.y + dy + asymPitchDy(tY, 0.118 * chinLiftGain, 0.200 * chinDropGain);
        return [nx, ny];
      })
    );
  }

  // 8. Commercial Unified 3D Spherical-Dome Hair System (Calibrated 1:1 to Constant-Volume FaceOutlineXY Sphere):
  // 8a. Occipital Cranium & Top Hair Dome (`WarpHairCrown` — 商业级立体后脑勺 / 头顶发包):
  // - Top north-pole contour (`domeMeridian = 0`): locked 1:1 to `WarpFrontHairMaster` (`up = +8.8%`, `dn = +15.8%`)
  //   so the top skull silhouette NEVER pokes a double-crown hump on Look-Down or flattens on Look-Up!
  // - Trailing/occipital `后脑勺` hemisphere (`occipitalW > 0`): swings outward behind the turned head (`-0.092..-0.116 * faceW * tX`)
  //   with gentle lower-occipital pitch counter-tilt, forming a seamless round 3D back-of-skull on all side & diagonal turns!
  const hasSplitCrown = Boolean(hairCrownLayer);
  if (hasSplitCrown) {
    indices.hairCrown = warps.length;
    warps.push(
      makeWarp('WarpHairCrown', indices.headRoll, 22, 24, yawPitchAxes, (x, y, ax, ay) => {
        const tX = normYaw(ax);
        const tY = normPitch(ay);
        const aX = Math.abs(tX);
        const turnDir = tX >= 0 ? 1 : -1;
        const yawRad = tX * (Math.PI / 6);
        const dx = x - headCenter.x;
        const domeMeridian = ramp(y, crownApexY + 0.04 * ry, foreheadEquatorY + 0.35 * ry);

        // Leading side (turned-toward front temple, uSigned > 0) vs Trailing occipital `后脑勺` side (uSigned < 0)
        const uNorm = dx / Math.max(1e-4, faceW * 0.55);
        const uSigned = uNorm * turnDir;
        const occipitalW = ramp(-uSigned, -0.15, 0.65); // 1.0 on trailing `后脑勺` back of skull, 0.0 on leading front temple

        const rX = faceW * 0.58;
        const zLeading = (0.04 + 0.17 * domeMeridian) * faceW * faceTurnGain;
        const xLeading = headCenter.x + projectEllipsoidX(dx, rX, 0.01 * faceW * faceTurnGain, zLeading, 0.80, yawRad);

        // Trailing 3D occipital sphere swings outward behind the head (-10.2% faceW * tX, matching `WarpDepthBack` short-hair contour!)
        const xOccipital =
          headCenter.x +
          dx * (1 + 0.04 * aX * (0.35 + 0.65 * domeMeridian)) -
          (0.092 + 0.024 * domeMeridian) * faceW * tX * faceTurnGain;
        const nx = xLeading * (1 - occipitalW) + xOccipital * occipitalW;

        // Top apex (`domeMeridian = 0`) tracks north pole 1:1 with `WarpFrontHairMaster`; lower rear cheek counter-tilts gently:
        const leadUp = (0.088 + 0.014 * domeMeridian) * chinLiftGain;
        const occUp = (0.086 - 0.036 * domeMeridian) * chinLiftGain;
        const leadDn = (0.170 + 0.012 * domeMeridian) * chinDropGain;
        const occDn = (0.168 - 0.036 * domeMeridian) * chinDropGain;
        const upFrac = leadUp * (1 - occipitalW) + occUp * occipitalW;
        const dnFrac = leadDn * (1 - occipitalW) + occDn * occipitalW;
        const ny = y + asymPitchDy(tY, upFrac, dnFrac);
        return [nx, ny];
      })
    );
  }

  // 8b. MASTER FOREGROUND HAIR SHELL (`WarpFrontHairMaster`):
  // True constant-volume 3D spherical dome: tapers smoothly from north-pole scalp root (`z = 0.06*faceW`)
  // down to the forehead equator (`rX = 0.54*faceW, zApex = 0.46*faceW`), preserving strand length on BOTH Look-Up and Look-Down!
  indices.frontHairMaster = warps.length;
  warps.push(
    makeWarp('WarpFrontHairMaster', indices.headRoll, 26, 26, yawPitchAxes, (x, y, ax, ay) => {
      const tX = normYaw(ax);
      const tY = normPitch(ay);
      const aX = Math.abs(tX);
      const yawRad = tX * (Math.PI / 6);
      const top = 1 - ramp(y, neckY + 0.3 * ry, neckY + 2.6 * ry);
      const dx = x - headCenter.x;
      const domeMeridian = ramp(y, crownApexY + 0.04 * ry, foreheadEquatorY);
      const rX = faceW * (0.58 - 0.04 * domeMeridian);
      const zForehead = (0.06 + 0.40 * domeMeridian) * faceW * faceTurnGain;
      const xEllip = projectEllipsoidX(dx, rX, 0.01 * faceW * faceTurnGain, zForehead, 0.85, yawRad);
      const nx = headCenter.x + dx * (1 - top) + xEllip * top;
      const uNorm = Math.max(-1.1, Math.min(1.1, dx / rX));
      // Yanase 3D Spherical Bangs Latitude Wrap (`∨` center curve on Look-Down, `∧` arch on Look-Up, `/` vs `\` diagonal brow alignment, |dH%| <= 3%):
      const lowerFade = 1 - ramp(y, headPivot.y - 0.15 * ry, headPivot.y + 1.2 * ry);
      const bangsLatBell = domeMeridian * lowerFade;
      const bangsChevronDy = -tY * (0.5 - Math.min(1.0, uNorm * uNorm)) * 0.016 * faceWY * bangsLatBell;
      const bangsDiagTiltDy = -tY * (-uNorm * tX) * 0.018 * faceWY * bangsLatBell;
      const ny = y + (crownRootPitchDy(y, tY, 0.102, 0.184) + bangsChevronDy + bangsDiagTiltDy) * top;
      return [nx, ny];
    })
  );

  // 8c. Child Side Framing Hair Locks (`WarpSideHairL/R`, nested inside `WarpFrontHairMaster`!):
  const makeSideHairWarp = (id: string, sideSign: -1 | 1) =>
    makeWarp(id, indices.frontHairMaster, 14, 20, yawPitchAxes, (x, y, ax) => {
      const tX = normYaw(ax);
      const aX = Math.abs(tX);
      const isFar = sideSign * tX > 0;
      if (!isFar) {
        return [x + 0.010 * faceW * tX * faceTurnGain, y];
      }
      const anchorX = headCenter.x + sideSign * 0.44 * faceW;
      const lx = x - anchorX;
      const lowerMask = ramp(y, headCenter.y - 1.2 * ry, headCenter.y + 0.2 * ry);
      const tuckX = -sideSign * (0.018 + 0.014 * lowerMask) * faceW * aX;
      const scaleX = Math.max(0.86, 1 - 0.12 * aX);
      return [anchorX + lx * scaleX + tuckX, y];
    });

  if (layers.some((l) => subpartKindOf(l) === 'side_hair_l')) {
    indices.sideHairL = warps.length;
    warps.push(makeSideHairWarp('WarpSideHairL', -1));
  }
  if (layers.some((l) => subpartKindOf(l) === 'side_hair_r')) {
    indices.sideHairR = warps.length;
    warps.push(makeSideHairWarp('WarpSideHairR', 1));
  }

  // 8d. Center Bangs Shell (`WarpDepthFront`) + Upper-Dome Rim (`WarpFrontThickness`):
  // `WarpFrontThickness` applies ONLY to the solid upper-near dome (ZERO shift on far side or separated tips -> zero double-strand comb ghosts!)
  if (layers.some((l) => subpartKindOf(l) === 'hair_thickness')) {
    indices.frontThickness = warps.length;
    warps.push(
      makeWarp('WarpFrontThickness', indices.frontHairMaster, 20, 22, yawPitchAxes, (x, y, ax) => {
        const tX = normYaw(ax);
        const nearMask = 1 - ramp(((x - headCenter.x) * (tX >= 0 ? 1 : -1)) / Math.max(1e-4, faceW), -0.15, 0.10);
        const upperDomeMask = 1 - ramp(y, headCenter.y - 0.55 * ry, headCenter.y - 0.12 * ry);
        return [x - 0.007 * faceW * tX * nearMask * upperDomeMask * faceTurnGain, y];
      })
    );
  }
  indices.depthFront = warps.length;
  warps.push(
    makeWarp('WarpDepthFront', indices.frontHairMaster, 20, 22, yawPitchAxes, (x, y, ax) => {
      const tX = normYaw(ax);
      const top = 1 - ramp(y, neckY + 0.3 * ry, neckY + 2.3 * ry);
      const lockDepth =
        frontLockDepth && frontLockDepth.valid
          ? frontLockDepth.at(x, y)
          : ramp(y, headCenter.y - 1.3 * ry, headCenter.y + 1.05 * ry);
      // Taper tipLead to 0 on far-side outer sidelocks so baked outer strands hug far cheek edge without crossing far eye!
      const farOuter = ramp(((x - headCenter.x) * (tX >= 0 ? 1 : -1)) / Math.max(1e-4, faceW), 0.18, 0.42);
      const localShiftX = 0.010 * lockDepth * (1 - farOuter) * faceW * tX * faceTurnGain * top;
      return [x + localShiftX, y];
    })
  );

  // 8d-ii. SOP 05 Per-Strand Bangs XY Warps (`每束刘海单独建立一个 XY Warp，置于摆动变形器上方，发根贴头皮、中段发梢修弧线`):
  const bangsLayers = layers.filter(
    (l) => followsHead(l) && (l.view ?? 'front') === 'front' && l.part.role === 'front_hair' && subpartKindOf(l) === null
  );
  if (bangsLayers.length > 1) {
    let strandSeq = 0;
    for (const bLayer of bangsLayers) {
      const rootY = bLayer.top / height;
      const tipY = Math.max(rootY + 0.05, bLayer.bottom / height);
      const strandCx = ((bLayer.left + bLayer.right) * 0.5) / width;
      const warpIdx = warps.length;
      indices.bangsByLayer.set(bLayer, warpIdx);
      warps.push(
        makeWarp(`WarpBangsStrand${strandSeq++}`, indices.frontHairMaster, 14, 18, yawPitchAxes, (x, y, ax, ay) => {
          const tX = normYaw(ax);
          const tY = normPitch(ay);
          // Scalp root stays tightly bolted to WarpFrontHairMaster; mid-lock & tip curve smoothly over brow
          const tipFollow = ramp(y, rootY + (tipY - rootY) * 0.18, tipY);
          const sideBias = Math.max(-1, Math.min(1, (strandCx - headCenter.x) / Math.max(1e-4, faceW * 0.5)));
          const isFarStrand = sideBias * tX > 0.15;
          const localScaleX = isFarStrand ? 1 - 0.08 * Math.abs(tX) * tipFollow : 1;
          const nx = strandCx + (x - strandCx) * localScaleX + 0.022 * faceW * tX * tipFollow;
          const ny = y + asymPitchDy(tY, 0.002, 0.004) * tipFollow;
          return [nx, ny];
        })
      );
    }
  }

  // 8e. Parent-Nested Spherical Surface-Wrap Headpiece / Bow (刘海蝴蝶结):
  // Nested directly inside `WarpDepthFront` (-> `WarpFrontHairMaster`) so roots NEVER skate across bangs!
  // Adds outer-radius thickness lift (+2.6% center, 0% wrapped tips) + asymmetric far-wing dome wrap!
  if (layers.some((l) => subpartKindOf(l) === 'headpiece')) {
    const hpLayer = layers.find((l) => subpartKindOf(l) === 'headpiece')!;
    const hpCy = ((hpLayer.top + hpLayer.bottom) * 0.5) / height;
    indices.headpiece = warps.length;
    warps.push(
      makeWarp('WarpHeadpiece', indices.depthFront, 16, 10, yawPitchAxes, (x, y, ax, ay) => {
        const tX = normYaw(ax);
        const tY = normPitch(ay);
        const aX = Math.abs(tX);
        const dx = x - headCenter.x;
        const u = Math.max(-1.15, Math.min(1.15, dx / (faceW * 0.5)));
        const turnDir = tX >= 0 ? 1 : -1;
        const signedU = u * turnDir;
        const farWing = Math.max(0, signedU);
        const nearWing = Math.max(0, -signedU);
        const farTuck = -0.26 * aX * (farWing * farWing) * turnDir * (faceW * 0.5);
        const nearFull = -0.04 * aX * (nearWing * nearWing) * turnDir * (faceW * 0.5);
        const domeNormal = Math.sqrt(Math.max(0.05, 1 - Math.min(0.95, u * u * 0.85)));
        const thicknessLift = 0.024 * faceW * tX * domeNormal;
        const domeArcY = -0.022 * faceWY * aX * (farWing * farWing);
        // Gentle 3D surface-normal tilt on forehead bow (inherits WarpFrontHairMaster's full sphere pitch without stretching!)
        const pitchScaleY = tY >= 0 ? 1 - 0.06 * tY : 1 + 0.05 * -tY;
        const pitchTiltY = (y - hpCy) * (pitchScaleY - 1) + asymPitchDy(tY, 0.006 * chinLiftGain, 0.010 * chinDropGain) * domeNormal;
        return [x + farTuck + nearFull + thicknessLift, y + domeArcY + pitchTiltY];
      })
    );
  }

  // 8e. SOP 07 Parent-Nested 9-Axis Hairpins (左/右发夹 — side-detected by actual horizontal coordinates + full AngleX × AngleY!):
  const makeHairpinWarp = (id: string, parentIdx: number, sideSign: -1 | 1, pinLayer: Layer) => {
    const leftNorm = pinLayer.left / width;
    const rightNorm = pinLayer.right / width;
    const topNorm = pinLayer.top / height;
    const botNorm = pinLayer.bottom / height;
    const pinCy = (topNorm + botNorm) * 0.5;
    const spansBothSides = leftNorm < headCenter.x - 0.04 && rightNorm > headCenter.x + 0.04;
    if (spansBothSides) {
      return makeWarp(id, indices.depthFront, 14, 10, yawPitchAxes, (x, y, ax, ay) => {
        const tX = normYaw(ax);
        const tY = normPitch(ay);
        const aX = Math.abs(tX);
        const dx = x - headCenter.x;
        const u = Math.max(-1.15, Math.min(1.15, dx / (faceW * 0.5)));
        const turnDir = tX >= 0 ? 1 : -1;
        const farWing = Math.max(0, u * turnDir);
        const farTuck = -0.28 * aX * (farWing * farWing) * turnDir * (faceW * 0.5);
        const domeNormal = Math.sqrt(Math.max(0.05, 1 - Math.min(0.95, u * u * 0.85)));
        const pitchLocalY = (y - pinCy) * (-0.10 * Math.abs(tY)) + asymPitchDy(tY, 0.005, 0.008) * domeNormal;
        return [x + farTuck + 0.012 * faceW * tX * domeNormal, y + pitchLocalY];
      });
    }
    const innerEdgeX = sideSign > 0 ? leftNorm : rightNorm;
    return makeWarp(id, parentIdx, 10, 10, yawPitchAxes, (x, y, ax, ay) => {
      const tX = normYaw(ax);
      const tY = normPitch(ay);
      const aX = Math.abs(tX);
      const isFar = sideSign * tX > 0;
      const lx = x - innerEdgeX;
      const ly = y - pinCy;
      // 3D temple-plane pitch & diagonal tilt so hairpin follows curved hair lock on all 9 directions
      const pitchY = pinCy + ly * (1 - 0.12 * Math.abs(tY)) - sideSign * lx * tY * 0.10 * aspect + asymPitchDy(tY, 0.005, 0.009);
      if (isFar) {
        const scaleX = Math.max(0.58, 1 - 0.38 * aX);
        const tuckX = -sideSign * 0.022 * faceW * aX;
        return [innerEdgeX + lx * scaleX + tuckX, pitchY];
      }
      const scaleX = 1 + 0.03 * aX;
      const thicknessLift = 0.012 * faceW * tX;
      return [innerEdgeX + lx * scaleX + thicknessLift, pitchY];
    });
  };

  const sideHairLLayer = layers.find((l) => (l.view ?? 'front') === 'front' && subpartKindOf(l) === 'side_hair_l');
  const sideHairRLayer = layers.find((l) => (l.view ?? 'front') === 'front' && subpartKindOf(l) === 'side_hair_r');
  const isHairpinOnFrontHair = (pinLayer: Layer, isLeftPin: boolean): boolean => {
    if (!frontHairLayer) return false;
    const sideRef = isLeftPin ? sideHairLLayer : sideHairRLayer;
    if (!sideRef) return true;
    let frontHits = 0;
    let sideHits = 0;
    const pRgba = pinLayer.part.rgba;
    const fRgba = frontHairLayer.part.rgba;
    const sRgba = sideRef.part.rgba;
    for (let y = pinLayer.top; y < pinLayer.bottom; y += 2) {
      const row = y * width;
      for (let x = pinLayer.left; x < pinLayer.right; x += 2) {
        const i = (row + x) * 4 + 3;
        if (pRgba[i] <= 40) continue;
        if (fRgba[i] > 80) frontHits++;
        if (sRgba[i] > 80) sideHits++;
      }
    }
    return frontHits >= Math.max(4, sideHits * 0.35);
  };

  let pinSeq = 0;
  for (const layer of layers) {
    const sub = subpartKindOf(layer);
    if (sub !== 'hairpin_l' && sub !== 'hairpin_r') continue;
    const pinCxNorm = ((layer.left + layer.right) * 0.5) / width;
    const isLeftPin = sub === 'hairpin_l' || ((layer.part.role === 'hairpin' || Boolean(layer.side)) && pinCxNorm < headCenter.x);
    const sideSign: -1 | 1 = isLeftPin ? -1 : 1;
    const onFront = isHairpinOnFrontHair(layer, isLeftPin);
    const hostParent = onFront
      ? indices.depthFront
      : isLeftPin
        ? indices.sideHairL >= 0
          ? indices.sideHairL
          : indices.depthFront
        : indices.sideHairR >= 0
          ? indices.sideHairR
          : indices.depthFront;
    const warpIdx = warps.length;
    indices.hairpinByLayer.set(layer, warpIdx);
    if (isLeftPin && indices.hairpinL < 0) indices.hairpinL = warpIdx;
    if (!isLeftPin && indices.hairpinR < 0) indices.hairpinR = warpIdx;
    if (onFront) {
      // Sits directly on `front_hair` (already 3D-foreshortened by `WarpFrontHairMaster` -> `WarpDepthFront`!):
      // apply ONLY subtle surface-normal relief (+0.5% faceW) so layered motifs (e.g. bunny emblem on bag clip) stay 100% registered!
      const pinCy = ((layer.top + layer.bottom) * 0.5) / height;
      warps.push(
        makeWarp(`WarpHairpin${isLeftPin ? 'L' : 'R'}${pinSeq++}`, hostParent, 8, 8, yawPitchAxes, (x, y, ax, ay) => {
          const tX = normYaw(ax);
          const tY = normPitch(ay);
          return [
            x + 0.004 * faceW * tX * faceTurnGain,
            pinCy + (y - pinCy) * (1 - 0.04 * Math.abs(tY)) - 0.003 * faceWY * tY * chinLiftGain,
          ];
        })
      );
    } else {
      warps.push(makeHairpinWarp(`WarpHairpin${isLeftPin ? 'L' : 'R'}${pinSeq++}`, hostParent, sideSign, layer));
    }
  }

  // 9. Floating Crown Halo / Ahoge: Anchored directly to the locked hair_crown apex (ZERO stretch!)
  if (layers.some((l) => subpartKindOf(l) === 'halo')) {
    indices.halo = warps.length;
    warps.push(
      makeWarp('WarpHalo', indices.headRoll, 12, 12, yawPitchAxes, (x, y, ax, ay) => {
        const tX = normYaw(ax);
        const tY = normPitch(ay);
        const aX = Math.abs(tX);
        const haloX = headCenter.x + 0.14 * rx;
        const haloY = headCenter.y - 2.12 * ry;
        const lx = x - haloX;
        const ly = y - haloY;
        const horizScale = 1 - 0.18 * aX;
        const nx = haloX - 0.04 * faceW * tX + lx * horizScale;
        const ny = haloY + ly + asymPitchDy(tY, 0.082 * chinLiftGain, 0.166 * chinDropGain);
        return [nx, ny];
      })
    );
  }

  // Optional external ±60° side-view warps (only active when caller explicitly provides left/right view art)
  const makeSideWarp = (id: string, targetSign: -1 | 1, zScale: number, pitchScale: number) =>
    makeWarp(id, indices.headRoll, 20, 26, yawPitchAxes, (x, y, ax, ay) => {
      const targetDeg = targetSign * 60;
      const clampedAx = targetSign < 0 ? Math.min(-28, Math.max(-60, ax)) : Math.max(28, Math.min(60, ax));
      const deltaRad = (((clampedAx - targetDeg) * 0.68) * Math.PI) / 180;
      const ph = effPitchRad(ay);
      const sinD = Math.sin(deltaRad);
      const cosD = Math.cos(deltaRad);
      const top = 1 - ramp(y, neckY + 0.15 * ry, neckY + 1.5 * ry);
      const dx = x - headCenter.x;
      const dy = y - headCenter.y;
      const u = Math.max(-1.2, Math.min(1.2, dx / (rx * 1.2)));
      const zS = Math.sqrt(Math.max(0.18, 1 - Math.min(0.82, u * u * 0.48)));
      const nx = headCenter.x + dx * (1 - (1 - cosD) * 0.14 * top) + zScale * rx * zS * sinD * top;
      const ny = headCenter.y + dy * (1 - (1 - Math.cos(ph)) * 0.15 * top) + pitchScale * ry * zS * Math.sin(ph) * top;
      return [nx, ny];
    });

  if (hasLeftView) {
    indices.sideLeftBack = warps.length;
    warps.push(makeSideWarp('WarpSideLeftBack', -1, -0.34, 0.22));
    indices.sideLeftFace = warps.length;
    warps.push(makeSideWarp('WarpSideLeftFace', -1, 0.52, -0.3));
    indices.sideLeftFront = warps.length;
    warps.push(makeSideWarp('WarpSideLeftFront', -1, 0.64, -0.38));
  }
  if (hasRightView) {
    indices.sideRightBack = warps.length;
    warps.push(makeSideWarp('WarpSideRightBack', 1, -0.34, 0.22));
    indices.sideRightFace = warps.length;
    warps.push(makeSideWarp('WarpSideRightFace', 1, 0.52, -0.3));
    indices.sideRightFront = warps.length;
    warps.push(makeSideWarp('WarpSideRightFront', 1, 0.64, -0.38));
  }

  return { warps, indices };
}

function parentWarpFor(layer: Layer, indices: WarpIndices): number {
  if (layer.part.role === 'neck' && indices.neck >= 0) return indices.neck;
  if (!followsHead(layer)) {
    const rigidIdx = indices.rigidBodyByLayer.get(layer);
    if (rigidIdx !== undefined) return rigidIdx;
    const role = layer.part.role;
    if (role === 'leg_l' && indices.legL >= 0) return indices.legL;
    if (role === 'leg_r' && indices.legR >= 0) return indices.legR;
    if (role === 'arm_upper_l' && indices.armUpperL >= 0) return indices.armUpperL;
    if (role === 'arm_forearm_l' && indices.armForearmL >= 0) return indices.armForearmL;
    if (role === 'hand_l' && indices.handL >= 0) return indices.handL;
    if (role === 'arm_upper_r' && indices.armUpperR >= 0) return indices.armUpperR;
    if (role === 'arm_forearm_r' && indices.armForearmR >= 0) return indices.armForearmR;
    if (role === 'hand_r' && indices.handR >= 0) return indices.handR;
    if (role === 'skirt_back' && indices.bodyBack >= 0) return indices.bodyBack;
    if (role === 'arm_l' && indices.bodyArmL >= 0) return indices.bodyArmL;
    if (role === 'arm_r' && indices.bodyArmR >= 0) return indices.bodyArmR;
    if (role === 'outfit_inner' && indices.bodyChest >= 0) return indices.bodyChest;
    if (role === 'outfit_outer' && indices.bodyOuter >= 0) return indices.bodyOuter;
    if (role === 'skirt_front' && indices.bodySkirt >= 0) return indices.bodySkirt;
    return indices.body;
  }
  const role = layer.part.role;
  if (layer.view === 'left' && indices.sideLeftFace >= 0) {
    if (role === 'back_hair') return indices.sideLeftBack;
    if (role === 'front_hair' || role === 'accessory') return indices.sideLeftFront;
    return indices.sideLeftFace;
  }
  if (layer.view === 'right' && indices.sideRightFace >= 0) {
    if (role === 'back_hair') return indices.sideRightBack;
    if (role === 'front_hair' || role === 'accessory') return indices.sideRightFront;
    return indices.sideRightFace;
  }
  const sub = subpartKindOf(layer);
  if (sub === 'bunny_ear_l' && indices.bunnyEarL >= 0) return indices.bunnyEarL;
  if (sub === 'bunny_ear_r' && indices.bunnyEarR >= 0) return indices.bunnyEarR;
  if (sub === 'bunny_ear_l_depth' && indices.bunnyEarLDepth >= 0) return indices.bunnyEarLDepth;
  if (sub === 'bunny_ear_r_depth' && indices.bunnyEarRDepth >= 0) return indices.bunnyEarRDepth;
  if (sub === 'human_ear_l' && indices.humanEarL >= 0) return indices.humanEarL;
  if (sub === 'human_ear_r' && indices.humanEarR >= 0) return indices.humanEarR;
  if ((sub === 'nose_l' || sub === 'nose_r' || role === 'nose') && indices.nose3d >= 0) return indices.nose3d;
  if (sub === 'expr_eye_l' && indices.eyeL >= 0) return indices.eyeL;
  if (sub === 'expr_eye_r' && indices.eyeR >= 0) return indices.eyeR;
  if (sub === 'expr_mouth' && indices.mouth >= 0) return indices.mouth;
  if (sub === 'expr_face') return indices.depthHead;
  if (sub === 'hair_cast_shadow') return indices.depthHead;
  const pinWarpIdx = indices.hairpinByLayer.get(layer);
  if (pinWarpIdx !== undefined) return pinWarpIdx;
  if (sub === 'hair_crown' && indices.hairCrown >= 0) return indices.hairCrown;
  if (sub === 'hairpin_l_shadow' && indices.hairpinL >= 0) return indices.hairpinL;
  if (sub === 'hairpin_r_shadow' && indices.hairpinR >= 0) return indices.hairpinR;
  if ((sub === 'side_hair_l' || sub === 'hairpin_l_shadow') && indices.sideHairL >= 0) return indices.sideHairL;
  if ((sub === 'side_hair_r' || sub === 'hairpin_r_shadow') && indices.sideHairR >= 0) return indices.sideHairR;
  if (sub === 'headpiece_shadow') return indices.depthFront;
  if (sub === 'headpiece' && indices.headpiece >= 0) return indices.headpiece;
  if (sub === 'hair_thickness' && indices.frontThickness >= 0) return indices.frontThickness;
  if (sub === 'halo' && indices.halo >= 0) return indices.halo;
  if (role === 'back_hair') return indices.backByLayer.get(layer) ?? indices.depthBack;
  if (role === 'twin_tail_l' && indices.twinTailL >= 0) return indices.twinTailL;
  if (role === 'twin_tail_r' && indices.twinTailR >= 0) return indices.twinTailR;
  if (role === 'head_base') return indices.depthHead;
  // SOP 04: Route each eye sub-layer to its 3-tier child Warp (Inner sclera cup / Mid iris+pupil / Outer specular dome)
  if (role === 'eye_sclera_l' && indices.eyeLInner >= 0) return indices.eyeLInner;
  if ((role === 'eye_iris_l' || role === 'eye_l_pupil' || role === 'eye_highlight_inner_l') && indices.eyeLMid >= 0) return indices.eyeLMid;
  if (role === 'eye_highlight_outer_l' && indices.eyeLOuter >= 0) return indices.eyeLOuter;
  if ((role === 'eye_l' || role === 'eye_lash_l') && indices.eyeL >= 0) return indices.eyeL;

  if (role === 'eye_sclera_r' && indices.eyeRInner >= 0) return indices.eyeRInner;
  if ((role === 'eye_iris_r' || role === 'eye_r_pupil' || role === 'eye_highlight_inner_r') && indices.eyeRMid >= 0) return indices.eyeRMid;
  if (role === 'eye_highlight_outer_r' && indices.eyeROuter >= 0) return indices.eyeROuter;
  if ((role === 'eye_r' || role === 'eye_lash_r') && indices.eyeR >= 0) return indices.eyeR;

  if (role === 'eyebrows' && layer.side === 'R' && indices.browL >= 0) return indices.browL;
  if (role === 'eyebrows' && layer.side === 'L' && indices.browR >= 0) return indices.browR;
  if (role === 'eye_closed' && layer.side === 'R' && indices.eyeL >= 0) return indices.eyeL;
  if (role === 'eye_closed' && layer.side === 'L' && indices.eyeR >= 0) return indices.eyeR;
  if (
    [
      'mouth',
      'mouth_open',
      'mouth_cavity',
      'mouth_teeth',
      'mouth_tongue',
      'mouth_lip_upper',
      'mouth_lip_lower',
    ].includes(role) &&
    indices.mouth >= 0
  ) {
    return indices.mouth;
  }
  if (role === 'front_hair') return indices.bangsByLayer.get(layer) ?? indices.depthFront;
  if (role === 'accessory') return indices.depthFront;
  return indices.depthFace;
}

export function buildRuntimeRig(
  width: number,
  height: number,
  lm: AvatarLandmarks,
  tiles: Tile[],
  size: number,
  options: RigBuildOptions = {}
): RuntimeRig {
  const layers = tiles.map((tile) => tile.layer);
  const hasLeftView = layers.some((l) => l.view === 'left');
  const hasRightView = layers.some((l) => l.view === 'right');
  const hasSideViews = hasLeftView || hasRightView;

  const maxYawDeg = options.maxYawDeg ?? (hasSideViews ? 60 : 30);
  const isRealPortrait = width >= 128 && height >= 128;
  // Commercial Aiduo 3.0 standard: [-30, -3, 0, 3, 30] (exact ±3° crisp drawOrder switch on side hair/twin-tails)
  // while keeping dense 15° steps when caller explicitly requests wider ±45° / ±60° range.
  const angleXKeys = hasSideViews
    ? [-60, -39, -35, -31, 0, 31, 35, 39, 60]
    : maxYawDeg >= 55
      ? [-maxYawDeg, -Math.round(maxYawDeg * 0.75), -Math.round(maxYawDeg * 0.5), -Math.round(maxYawDeg * 0.25), 0, Math.round(maxYawDeg * 0.25), Math.round(maxYawDeg * 0.5), Math.round(maxYawDeg * 0.75), maxYawDeg]
      : maxYawDeg >= 40
        ? [-maxYawDeg, -Math.round(maxYawDeg * 0.667), -Math.round(maxYawDeg * 0.333), 0, Math.round(maxYawDeg * 0.333), Math.round(maxYawDeg * 0.667), maxYawDeg]
        : isRealPortrait
          ? [-maxYawDeg, -3, 0, 3, maxYawDeg]
          : [-maxYawDeg, 0, maxYawDeg];

  const angleX = makeParam('AngleX', angleXKeys);
  const angleY = makeParam('AngleY', [-30, 0, 30]);
  const angleZ = makeParam('AngleZ', [-30, 0, 30]);
  const head = [angleX, angleY, angleZ];
  const torso = [
    makeParam('BodyAngleX', [-10, 0, 10]),
    makeParam('BodyAngleY', [-15, -10, 0, 10]),
    makeParam('BodyAngleZ', [-10, 0, 10]),
  ];
  const breath = makeParam('Breath', [0, 1]);
  const blinkKeys = [0, 0.1, 0.22, 0.55, 1];
  const blink = { L: makeParam('EyeLOpen', blinkKeys, 1), R: makeParam('EyeROpen', blinkKeys, 1) };
  const eyeSmile = { L: makeParam('EyeLSmile', [0, 1], 0), R: makeParam('EyeRSmile', [0, 1], 0) };
  const gaze = [makeParam('EyeBallX'), makeParam('EyeBallY')];
  const brows = { L: makeParam('BrowLY'), R: makeParam('BrowRY') };
  const mouth = [makeParam('MouthOpenY', [0, 0.055, 0.15, 0.48, 1]), makeParam('MouthForm')];
  const front = makeParam('HairFront');
  const frontY = makeParam('HairFrontY');
  const sideHair = makeParam('HairSide');
  const back = makeParam('HairBack');
  const backY = makeParam('HairBackY');
  const earLPhys = makeParam('EarL');
  const earRPhys = makeParam('EarR');
  const eyePhysics = makeParam('EyePhysics');
  const toggleParamMap = new Map<string, Parameter>();
  const ensureToggleParam = (rawId: string, defaultVal = 0): Parameter => {
    const id = rawId.startsWith('Param') ? rawId : `Param${rawId}`;
    let p = toggleParamMap.get(id);
    if (!p) {
      p = makeParam(id.slice(5), [0, 1], defaultVal);
      toggleParamMap.set(id, p);
    }
    return p;
  };
  for (const layer of layers) {
    if (layer.part.toggleParam) {
      ensureToggleParam(layer.part.toggleParam, layer.part.toggleDefault ?? 0);
    }
    for (const hideId of layer.part.hideOnToggleParams ?? []) {
      ensureToggleParam(hideId, 0);
    }
  }

  const order = [
    ...head, blink.L, eyeSmile.L, blink.R, eyeSmile.R, ...gaze, brows.L, brows.R, ...mouth, ...torso, breath,
    front, frontY, sideHair, back, backY, earLPhys, earRPhys, eyePhysics,
    ...toggleParamMap.values(),
  ];

  const headBaseIndex = layers.findIndex((l) => (l.view ?? 'front') === 'front' && l.part.role === 'head_base');
  const backHairIndices = layers
    .map((l, idx) => (l.part.role === 'back_hair' && !l.detached ? 100 + idx : -1))
    .filter((v) => v >= 0);
  const minBackOrder = backHairIndices.length > 0 ? Math.min(...backHairIndices) : 100;

  const viewOpacity = (layer: Layer, ax: number): number => {
    if (!hasSideViews) return 1;
    const view = layer.view ?? 'front';
    if (view === 'left') return Math.sqrt(1 - ramp(ax, -39, -31));
    if (view === 'right') return Math.sqrt(ramp(ax, 31, 39));
    if (!isHeadSwitchableFrontLayer(layer)) return 1;
    let t = 1;
    if (hasLeftView) t *= ramp(ax, -39, -31);
    if (hasRightView) t *= 1 - ramp(ax, 31, 39);
    return Math.sqrt(t);
  };

  const bindingFor = (layer: Layer, meshIndex: number): Binding => {
    const { part, side, left, top, right, bottom } = layer;
    const view = layer.view ?? 'front';
    const isSide = view === 'left' || view === 'right';
    const needsViewFade = hasSideViews && (isSide || isHeadSwitchableFrontLayer(layer));
    const role = part.role;
    const sub = subpartKindOf(layer);
    const cx = (left + right) / 2;
    const cy = (top + bottom) / 2;
    const w = right - left;
    const h = bottom - top;
    const rx = width * lm.faceRadius.rx;
    const ry = height * lm.faceRadius.ry;
    const baseDrawOrder = 100 + meshIndex;

    const wrapViewFade = (inner: Binding): Binding => {
      if (!needsViewFade) return inner;
      if (inner.axes.includes(angleX)) return inner;
      return {
        axes: [angleX, ...inner.axes],
        mask: inner.mask,
        move: (x, y, _ax, ...rest) => inner.move(x, y, ...rest),
        opacity: (ax, ...rest) => viewOpacity(layer, ax) * (inner.opacity ? inner.opacity(...rest) : 1),
        drawOrder: inner.drawOrder ? (_ax, ...rest) => inner.drawOrder!(...rest) : undefined,
      };
    };

    if (layer.detached) {
      return {
        axes: [breath],
        move: (x, y, amount) => [
          x,
          y - h * 0.09 * amount * ramp(Math.abs(x - width * lm.headCenter.x), rx, rx * 3),
        ],
      };
    }

    // Independent 3D Crown Animal Ears (front face + extruded thickness back-wall)
    // Driven by dedicated commercial EarL / EarR physics pendulums (which also react to EyeOpen blinks!)
    if (sub === 'bunny_ear_l' || sub === 'bunny_ear_r' || sub === 'bunny_ear_l_depth' || sub === 'bunny_ear_r_depth') {
      const isLeft = sub === 'bunny_ear_l' || sub === 'bunny_ear_l_depth';
      const isDepth = sub === 'bunny_ear_l_depth' || sub === 'bunny_ear_r_depth';
      const earAxis = isRealPortrait ? (isLeft ? earLPhys : earRPhys) : back;
      return {
        axes: [angleX, earAxis],
        move: (x, y, _ax, swing) => {
          const tipWeight = 1 - ramp(y, top, bottom);
          return [
            x + swing * 0.12 * rx * tipWeight,
            y + swing * ((x - cx) * 0.055 + 0.06 * ry) * tipWeight,
          ];
        },
        opacity: isDepth ? (ax) => ramp(Math.abs(ax), 4, 22) * 0.9 : undefined,
        drawOrder: (ax) => {
          const isFar = (isLeft && ax <= -3) || (!isLeft && ax >= 3);
          const isNear = (isLeft && ax >= 3) || (!isLeft && ax <= -3);
          const depthOffset = isDepth ? -1 : 0;
          if (isFar) return Math.max(20, minBackOrder - 6 + depthOffset);
          if (isNear) return minBackOrder + 2 + depthOffset;
          return baseDrawOrder;
        },
      };
    }

    // Commercial Live2D forehead/cheek bangs cast shadow (sits on face sphere, clipped to head_base!)
    if (sub === 'hair_cast_shadow') {
      return {
        axes: isRealPortrait ? [front, frontY] : [front],
        mask: headBaseIndex >= 0 ? headBaseIndex : -1,
        move: (x, y, swing, bounce = 0) => {
          const ends = ramp(y, lm.headCenter.y * height - ry, lm.headPivot.y * height + ry);
          return [x + swing * rx * 0.055 * ends, y + bounce * ry * 0.05 * ends];
        },
      };
    }

    // Commercial Live2D front-hair 3D strand thickness rim (subtle upper-dome rim, never double-ghosting bangs!)
    if (sub === 'hair_thickness') {
      return {
        axes: isRealPortrait ? [angleX, front, frontY] : [angleX, front],
        opacity: (ax) => ramp(Math.abs(ax), 6, 26) * 0.42,
        move: (x, y, _ax, swing, bounce = 0) => {
          const ends = ramp(y, lm.headCenter.y * height - ry, lm.headPivot.y * height + ry);
          const tuft = 1 - ramp(y, top, top + h * 0.25);
          return [
            x + swing * rx * (0.11 * ends + 0.035 * tuft),
            y - swing * (x - cx) * 0.009 * ends + bounce * ry * 0.08 * ends,
          ];
        },
      };
    }

    // Locked skull crown dome: no loose pendulum sway on the skull cap itself!
    if (sub === 'hair_crown') {
      return {
        axes: [],
        move: (x, y) => [x, y],
      };
    }

    // SOP 05 Independent Left & Right Side Framing Locks:
    // Dangling cheek/chin tips sway smoothly with ParamHairFrontY + ParamHairSide, AND when turning toward the
    // far side (`±sideHairFlipDeg`), dynamically retreat behind `head_base` so far cheek & far eye are never blocked!
    const sideFlipDeg = options.headTuning?.sideHairFlipDeg ?? (maxYawDeg >= 45 ? 12 : 3);
    const retreatBehindFaceOrder = headBaseIndex >= 0 ? Math.max(20, 100 + headBaseIndex - 2) : Math.max(20, minBackOrder + 2);
    const frontHairRef = layers.find((l) => (l.view ?? 'front') === 'front' && !l.detached && l.part.role === 'front_hair' && subpartKindOf(l) === null);
    const sideHairLRef = layers.find((l) => (l.view ?? 'front') === 'front' && subpartKindOf(l) === 'side_hair_l');
    const sideHairRRef = layers.find((l) => (l.view ?? 'front') === 'front' && subpartKindOf(l) === 'side_hair_r');
    const sitsOnFrontHair = (pinL: Layer, isLeftP: boolean): boolean => {
      if (!frontHairRef) return false;
      const sRef = isLeftP ? sideHairLRef : sideHairRRef;
      if (!sRef) return true;
      let fHits = 0, sHits = 0;
      for (let py = pinL.top; py < pinL.bottom; py += 2) {
        const rOff = py * width;
        for (let px = pinL.left; px < pinL.right; px += 2) {
          const ai = (rOff + px) * 4 + 3;
          if (pinL.part.rgba[ai] <= 40) continue;
          if (frontHairRef.part.rgba[ai] > 80) fHits++;
          if (sRef.part.rgba[ai] > 80) sHits++;
        }
      }
      return fHits >= Math.max(4, sHits * 0.35);
    };
    if (sub === 'side_hair_l' || sub === 'side_hair_r') {
      const isViewerLeftLock = cx < lm.headCenter.x * width;
      return {
        axes: isRealPortrait ? [angleX, frontY, sideHair] : [angleX, sideHair],
        move: (x, y, _ax, p0, p1) => {
          const bounce = isRealPortrait ? p0 : 0;
          const swing = isRealPortrait ? p1 : p0;
          const ends = ramp(y, lm.headCenter.y * height - 0.5 * ry, lm.headPivot.y * height + 1.6 * ry);
          return [
            x + swing * rx * 0.14 * ends,
            y - swing * (x - cx) * 0.008 * ends + bounce * ry * 0.09 * ends,
          ];
        },
        drawOrder: (ax) => {
          const farRetreat = (isViewerLeftLock && ax <= -sideFlipDeg) || (!isViewerLeftLock && ax >= sideFlipDeg);
          return farRetreat ? retreatBehindFaceOrder : baseDrawOrder;
        },
      };
    }

    if (sub === 'hairpin_l_shadow' || sub === 'hairpin_r_shadow') {
      const spansBoth = left < (lm.headCenter.x - 0.04) * width && right > (lm.headCenter.x + 0.04) * width;
      const isViewerLeftPin = cx < lm.headCenter.x * width;
      if (!spansBoth && !sitsOnFrontHair(layer, isViewerLeftPin)) {
        return {
          axes: [angleX],
          move: (x, y) => [x, y],
          drawOrder: (ax) => {
            const farRetreat = (isViewerLeftPin && ax <= -sideFlipDeg) || (!isViewerLeftPin && ax >= sideFlipDeg);
            return farRetreat ? retreatBehindFaceOrder + 1 : baseDrawOrder;
          },
        };
      }
    }

    // Independent 3D Human Ears: far ear fades cleanly behind head_base near full turn
    if (sub === 'human_ear_l' || sub === 'human_ear_r') {
      const isLeft = sub === 'human_ear_l';
      return {
        axes: [angleX],
        move: (x, y) => [x, y],
        opacity: (ax) => {
          if (isLeft) return 1 - ramp(-ax, 18, 30);
          return 1 - ramp(ax, 18, 30);
        },
        drawOrder: (ax) => {
          const isNear = (isLeft && ax >= 3) || (!isLeft && ax <= -3);
          if (isNear && headBaseIndex >= 0) return 100 + headBaseIndex + 1;
          return baseDrawOrder;
        },
      };
    }

    // Color-matched emerging 3D 3/4 anime nose contour (fades smoothly in across 8°..26°)
    if (sub === 'nose_l' || sub === 'nose_r') {
      const isLeft = sub === 'nose_l';
      return {
        axes: [angleX],
        move: (x, y) => [x, y],
        opacity: (ax) => (isLeft ? ramp(-ax, 8, 26) : ramp(ax, 8, 26)),
        mask: headBaseIndex >= 0 ? headBaseIndex : -1,
      };
    }

    // Side-view combined eye_closed (only for legacy multi-view mode)
    if (isSide && role === 'eye_closed') {
      const eyeParam = view === 'left' ? blink.L : blink.R;
      return wrapViewFade({
        axes: [eyeParam],
        move: (x, y, open) => [x, y - 0.34 * h * open],
        opacity: (open) => 1 - ramp(open, 0.1, 0.22),
      });
    }

    if (isSide && (role === 'eye_l' || role === 'eye_r')) {
      const eyeParam = view === 'left' ? blink.L : blink.R;
      const closed = layers.find((item) => item.view === view && item.part.role === 'eye_closed');
      const lid = closed ? (closed.top + closed.bottom) / 2 : cy + 0.18 * h;
      return wrapViewFade({
        axes: [eyeParam, ...gaze],
        opacity: (open) => (closed ? ramp(open, 0.1, 0.22) : 1),
        move: (x, y, open, gx = 0, gy = 0) => {
          const weight = 0.72 * Math.exp(-(((y - cy) / (0.42 * h)) ** 4));
          x += w * 0.055 * gx * weight;
          y -= h * 0.065 * gy * weight;
          return [x, lid + (y - lid) * (0.06 + 0.94 * open)];
        },
      });
    }

    if (role === 'eye_closed' && side) {
      const eyeLm = side === 'R' ? lm.leftEye : lm.rightEye;
      const eyeCx = eyeLm.x * width;
      const eyeW = Math.max(w, eyeLm.w * width);
      const eyeH = Math.max(h, eyeLm.h * height);
      return wrapViewFade({
        axes: [blink[side], eyeSmile[side]],
        mask: !hasSideViews && maxYawDeg >= 45 && headBaseIndex >= 0 ? headBaseIndex : -1,
        move: (x, y, open, smile = 0) => {
          const u = Math.max(-1.15, Math.min(1.15, (x - eyeCx) / Math.max(1, eyeW * 0.5)));
          const arch = Math.max(0, 1 - u * u);
          // SOP 01: smile=0 relaxes lid into calm downward/flat curve (︶); smile=1 lifts into happy crescent (⌒)!
          const calmRelaxY = 0.10 * arch * eyeH * (1 - smile);
          const smileArcY = (-0.26 * arch + 0.08 * u * u) * eyeH * smile;
          return [x, y - 0.38 * h * open + calmRelaxY + smileArcY];
        },
        opacity: (open) => 1 - ramp(open, 0.1, 0.22),
      });
    }

    // Floating Outer Eye Specular Highlights (100% rigid/unsquashed catchlight: scaleY === 1.000, descends below upper lash on half-blink!)
    if (role === 'eye_highlight_outer_l' || role === 'eye_highlight_outer_r') {
      const isViewerLeft = role === 'eye_highlight_outer_l';
      const eye = isViewerLeft ? 'R' : 'L';
      const eyeLm = isViewerLeft ? lm.leftEye : lm.rightEye;
      const eyeH = Math.max(h, eyeLm.h * height);
      return {
        axes: isRealPortrait ? [blink[eye], eyeSmile[eye], ...gaze, eyePhysics] : [blink[eye], eyeSmile[eye], ...gaze],
        mask: -1, // Explicitly UNCLIPPED so glossy catchlights float freely on top for 3D depth!
        opacity: (open) => ramp(open, 0.36, 0.74),
        move: (x, y, open, smile = 0, gx = 0, gy = 0, jiggle = 0) => {
          const jX = isRealPortrait ? jiggle * w * 0.14 : 0;
          const jY = isRealPortrait ? Math.abs(jiggle) * h * 0.12 : 0;
          return [
            x + w * 0.14 * gx + jX,
            y + 0.34 * eyeH * (1 - open) - h * 0.12 * gy - 0.05 * eyeH * smile + jY,
          ];
        },
      };
    }

    // Commercial Multi-Layer Eye Anatomy (SOP 01: Non-Compressing Eyelid Curtain + 100% Round Unsquashed Eyeball!)
    if (
      role === 'eye_sclera_l' ||
      role === 'eye_sclera_r' ||
      role === 'eye_iris_l' ||
      role === 'eye_iris_r' ||
      role === 'eye_highlight_inner_l' ||
      role === 'eye_highlight_inner_r' ||
      role === 'eye_lash_l' ||
      role === 'eye_lash_r'
    ) {
      const isViewerLeft = role.endsWith('_l');
      const eye = isViewerLeft ? 'R' : 'L';
      const scleraRole = isViewerLeft ? 'eye_sclera_l' : 'eye_sclera_r';
      const lashRole = isViewerLeft ? 'eye_lash_l' : 'eye_lash_r';
      const scleraIdx = layers.findIndex((item) => (item.view ?? 'front') === view && item.part.role === scleraRole);
      const scleraLayer = scleraIdx >= 0 ? layers[scleraIdx] : undefined;
      const lashLayer = layers.find((item) => (item.view ?? 'front') === view && item.part.role === lashRole);
      const isClippedInner = role.startsWith('eye_iris') || role.startsWith('eye_highlight_inner');
      const isSclera = role.startsWith('eye_sclera');
      const closed = layers.find((item) => (item.view ?? 'front') === view && item.part.role === 'eye_closed' && item.side === eye);
      const eyeLm = isViewerLeft ? lm.leftEye : lm.rightEye;
      const eyeCx = eyeLm.x * width;
      const eyeCy = eyeLm.y * height;
      const eyeW = Math.max(w, eyeLm.w * width);
      const eyeH = Math.max(h, eyeLm.h * height);
      const gazeMul = role.startsWith('eye_highlight_inner') ? 0.15 : role.startsWith('eye_iris') ? 0.10 : 0;

      // 1) Eyeball (iris / pupil / inner highlight): NEVER squashes vertically (scaleY === 1.000)!
      //    Occluded cleanly by the closing `eye_sclera` clipping-mask curtain!
      if (isClippedInner) {
        return {
          axes: [blink[eye], eyeSmile[eye], ...gaze],
          mask: scleraIdx >= 0 ? scleraIdx : -1,
          opacity: (open) => (closed ? ramp(open, 0.10, 0.22) : ramp(open, 0.02, 0.09)),
          move: (x, y, open, smile = 0, gx = 0, gy = 0) => [
            x + eyeW * gazeMul * gx,
            y - eyeH * gazeMul * gy + 0.07 * eyeH * (1 - open) - 0.035 * eyeH * smile,
          ],
        };
      }

      // 2) Measure exact per-column open eye aperture [sTop(x), sBot(x)] from `eye_sclera` (or `eye_lash`) pixels
      const refLayer = scleraLayer ?? lashLayer ?? layer;
      const pX0 = refLayer.left;
      const pW = Math.max(1, refLayer.right - refLayer.left);
      const rawTop = new Float32Array(pW).fill(-1);
      const rawBot = new Float32Array(pW).fill(-1);
      const refRgba = refLayer.part.rgba;
      for (let c = 0; c < pW; c++) {
        const px = pX0 + c;
        let tHit = -1;
        let bHit = -1;
        for (let py = refLayer.top; py < refLayer.bottom; py++) {
          if (refRgba[(py * width + px) * 4 + 3] > 42) {
            if (tHit < 0) tHit = py;
            bHit = py;
          }
        }
        if (tHit >= 0 && bHit >= tHit) {
          rawTop[c] = tHit;
          rawBot[c] = bHit;
        }
      }
      let fallbackTop = eyeCy - 0.32 * eyeH;
      let fallbackBot = eyeCy + 0.32 * eyeH;
      for (let c = 0; c < pW; c++) {
        if (rawTop[c] >= 0) {
          fallbackTop = rawTop[c];
          fallbackBot = rawBot[c];
          break;
        }
      }
      for (let c = 0; c < pW; c++) {
        if (rawTop[c] >= 0) {
          fallbackTop = rawTop[c];
          fallbackBot = rawBot[c];
        } else {
          rawTop[c] = fallbackTop;
          rawBot[c] = fallbackBot;
        }
      }
      const sTopArr = new Float32Array(pW);
      const sBotArr = new Float32Array(pW);
      for (let c = 0; c < pW; c++) {
        let st = 0, sb = 0, n = 0;
        for (let k = -3; k <= 3; k++) {
          const nc = c + k;
          if (nc >= 0 && nc < pW) {
            st += rawTop[nc];
            sb += rawBot[nc];
            n++;
          }
        }
        sTopArr[c] = st / n;
        sBotArr[c] = Math.max(sTopArr[c] + 1.5, sb / n);
      }

      const sampleAperture = (x: number): [number, number] => {
        const fc = Math.max(0, Math.min(pW - 1, x - pX0));
        const c0 = Math.floor(fc);
        const c1 = Math.min(pW - 1, c0 + 1);
        const f = fc - c0;
        return [
          sTopArr[c0] + (sTopArr[c1] - sTopArr[c0]) * f,
          sBotArr[c0] + (sBotArr[c1] - sBotArr[c0]) * f,
        ];
      };

      // Measure inner canthus & outer canthus baseline chord from `sclera` so `targetLidY(x)` is a
      // C∞-smooth, kink-free anatomical lid curve across the ENTIRE winged eyelash span!
      const canthusLeftY = sTopArr[Math.min(pW - 1, Math.floor(pW * 0.10))] * 0.4 + sBotArr[Math.min(pW - 1, Math.floor(pW * 0.10))] * 0.6;
      const canthusRightY = sTopArr[Math.max(0, Math.floor(pW * 0.90))] * 0.4 + sBotArr[Math.max(0, Math.floor(pW * 0.90))] * 0.6;
      const chordMidY = (canthusLeftY + canthusRightY) * 0.5;
      const chordSlope = (canthusRightY - canthusLeftY) / Math.max(8, pW * 0.80);
      const lashSpanHalf = Math.max(eyeW * 0.52, ((lashLayer ?? refLayer).right - (lashLayer ?? refLayer).left) * 0.52);

      return {
        axes: [blink[eye], eyeSmile[eye]],
        mask: -1,
        opacity: (open) =>
          closed
            ? ramp(open, 0.10, 0.22)
            : isSclera
              ? ramp(open, 0.02, 0.09)
              : 1,
        move: (x, y, open, smile = 0) => {
          const [sTop, sBot] = sampleAperture(x);
          const gap = Math.max(1.5, sBot - sTop);
          const u = Math.max(-1.15, Math.min(1.15, (x - eyeCx) / Math.max(1, lashSpanHalf)));
          const arch = Math.max(0, 1 - u * u);
          const chordY = chordMidY + chordSlope * (x - (pX0 + pW * 0.5));

          // Smooth kink-free closed seam: calm close (︶) gently relaxes downward (+0.10*eyeH);
          // smile close (⌒) arches into a bright upward crescent (-0.30*eyeH*arch + 0.05*eyeH*u^2)!
          const calmCloseY = chordY + 0.10 * eyeH * arch;
          const smileCloseY = chordY - 0.30 * eyeH * arch + 0.05 * eyeH * (u * u);
          const targetY = calmCloseY + (smileCloseY - calmCloseY) * smile;

          const openTopY = sTop + (-0.025 * arch + 0.02 * u * u) * eyeH * smile;
          const openBotY = Math.max(openTopY + 1.5, sBot - (0.24 * gap + 0.035 * eyeH * arch) * smile);
          const minSep = 1.2;
          const curTopY = (targetY - minSep * 0.5) + (openTopY - (targetY - minSep * 0.5)) * open;
          const curBotY = (targetY + minSep * 0.5) + (openBotY - (targetY + minSep * 0.5)) * open;
          const deltaUpper = curTopY - sTop;
          const deltaLower = curBotY - sBot;

          if (isSclera) {
            const t = Math.max(0, Math.min(1, (y - sTop) / gap));
            return [x, y + deltaUpper + (deltaLower - deltaUpper) * t];
          }
          // `eye_lash`: 100% RIGID STROKE THICKNESS (∂y'/∂y === 1.000 on upper lid/crease AND lower lid)!
          const wLower = ramp(y, sTop + 0.14 * gap, sBot - 0.14 * gap);
          return [x, y + deltaUpper + (deltaLower - deltaUpper) * wLower];
        },
      };
    }

    // Commercial Multi-Layer Mouth Anatomy (SOP 02: Non-Compressing Profile-Unbent Upper/Lower Lip Seam Closure!)
    if (
      role === 'mouth_cavity' ||
      role === 'mouth_teeth' ||
      role === 'mouth_tongue' ||
      role === 'mouth_lip_upper' ||
      role === 'mouth_lip_lower'
    ) {
      const cavityIdx = layers.findIndex((item) => (item.view ?? 'front') === view && item.part.role === 'mouth_cavity');
      const isInner = role === 'mouth_teeth' || role === 'mouth_tongue';
      const isLip = role === 'mouth_lip_upper' || role === 'mouth_lip_lower';
      const mCx = lm.mouth.x * width;
      const mCy = lm.mouth.y * height;
      const mW = Math.max(w, lm.mouth.w * width);
      const mH = Math.max(h, lm.mouth.h * height);

      // Measure alpha-weighted vertical stroke centerline per column so upper lip preserves 100% stroke thickness
      // (∂y'/∂y === 1.000 -> zero dotted line!) while lower-lip open U-sidewalls tuck smoothly behind upper lip!
      let sampleLipCenter: ((x: number) => number) | null = null;
      if (isLip) {
        const lX0 = left;
        const lW = Math.max(1, right - left);
        const rawCenter = new Float32Array(lW).fill(-1);
        const lRgba = part.rgba;
        for (let c = 0; c < lW; c++) {
          const px = lX0 + c;
          let ySum = 0;
          let wSum = 0;
          for (let py = top; py < bottom; py++) {
            const a = lRgba[(py * width + px) * 4 + 3];
            if (a > 18) {
              ySum += py * a;
              wSum += a;
            }
          }
          if (wSum > 0) rawCenter[c] = ySum / wSum;
        }
        let fbC = cy;
        for (let c = 0; c < lW; c++) {
          if (rawCenter[c] >= 0) { fbC = rawCenter[c]; break; }
        }
        for (let c = 0; c < lW; c++) {
          if (rawCenter[c] >= 0) fbC = rawCenter[c];
          else rawCenter[c] = fbC;
        }
        const smoothC = new Float32Array(lW);
        for (let c = 0; c < lW; c++) {
          let s = 0, n = 0;
          for (let k = -3; k <= 3; k++) {
            const nc = c + k;
            if (nc >= 0 && nc < lW) { s += rawCenter[nc]; n++; }
          }
          smoothC[c] = s / n;
        }
        sampleLipCenter = (x: number) => {
          const fc = Math.max(0, Math.min(lW - 1, x - lX0));
          const c0 = Math.floor(fc);
          const c1 = Math.min(lW - 1, c0 + 1);
          return smoothC[c0] + (smoothC[c1] - smoothC[c0]) * (fc - c0);
        };
      }

      return {
        axes: mouth,
        mask: isInner && cavityIdx >= 0 ? cavityIdx : -1,
        opacity: (open) =>
          role === 'mouth_lip_upper'
            ? 1
            : role === 'mouth_lip_lower'
              ? 0.35 + 0.65 * ramp(open, 0.04, 0.22)
              : ramp(open, 0.06, 0.16),
        move: (x, y, open, smile) => {
          const u = Math.max(-1.2, Math.min(1.2, (x - mCx) / Math.max(1, mW * 0.5)));
          const edge = Math.min(1, u * u);
          const center = Math.max(0, 1 - edge);
          const cornerDy = -0.14 * mH * smile * (edge - 0.25);
          const closedSeamY = mCy - 0.08 * mH + cornerDy;
          const widthScale = (0.86 + 0.14 * open) + (0.18 - 0.04 * open) * smile;

          if (role === 'mouth_teeth') {
            return [
              mCx + (x - mCx) * (0.86 + 0.14 * smile),
              mCy + (y - mCy) * (0.12 + 0.88 * open) - 0.06 * mH * open,
            ];
          }
          if (role === 'mouth_tongue') {
            return [
              mCx + (x - mCx) * (0.80 + 0.20 * open),
              mCy + (y - mCy) * (0.12 + 0.88 * open) + 0.10 * mH * open - 0.05 * mH * smile,
            ];
          }
          if (role === 'mouth_lip_upper' && sampleLipCenter) {
            const cY = sampleLipCenter(x);
            // Upper lip line keeps 100.0% full painted stroke thickness (∂y'/∂y === 1.000)!
            const yClosed = closedSeamY + (y - cY);
            const yOpen = y - 0.03 * mH * center + cornerDy * 0.85;
            return [mCx + (x - mCx) * widthScale, yClosed + (yOpen - yClosed) * open];
          }
          if (role === 'mouth_lip_lower' && sampleLipCenter) {
            const cY = sampleLipCenter(x);
            // Lower lip bottom highlight tucks smoothly just beneath closedSeamY without vertical corner hooks!
            const yClosed = closedSeamY + 0.03 * mH + (y - cY) * 0.35;
            const yOpen = y + 0.04 * mH * center + cornerDy * 0.65;
            return [mCx + (x - mCx) * widthScale, yClosed + (yOpen - yClosed) * open];
          }
          // mouth_cavity: stays strictly tucked inside upper & lower lip boundaries across all (open, smile)
          return [
            mCx + (x - mCx) * (widthScale * 0.96),
            closedSeamY + (y - mCy) * (0.04 + 0.96 * open) + (0.01 * mH * center * open + cornerDy * 0.72 * open),
          ];
        },
      };
    }

    // Discrete rigid Headpiece / Hairpin: pins mounted purely on `side_hair` retreat with `side_hair` behind far cheek;
    // pins mounted on `front_hair` stay registered on top of `front_hair`!
    if (sub === 'headpiece' || sub === 'hairpin_l' || sub === 'hairpin_r') {
      const spansBoth = left < (lm.headCenter.x - 0.04) * width && right > (lm.headCenter.x + 0.04) * width;
      const isViewerLeftPin = cx < lm.headCenter.x * width;
      if ((sub === 'hairpin_l' || sub === 'hairpin_r') && !spansBoth && !sitsOnFrontHair(layer, isViewerLeftPin)) {
        return {
          axes: [angleX],
          move: (x, y) => [x, y],
          drawOrder: (ax) => {
            const farRetreat = (isViewerLeftPin && ax <= -sideFlipDeg) || (!isViewerLeftPin && ax >= sideFlipDeg);
            return farRetreat ? retreatBehindFaceOrder + 1 : baseDrawOrder;
          },
        };
      }
      return {
        axes: [],
        move: (x, y) => [x, y],
      };
    }

    if (role === 'eye_l' || role === 'eye_r' || role === 'eye_l_pupil' || role === 'eye_r_pupil') {
      const isViewerLeft = role.startsWith('eye_l');
      const eye = isViewerLeft ? 'R' : 'L';
      const eyeLm = isViewerLeft ? lm.leftEye : lm.rightEye;
      const eyeCx = eyeLm.x * width;
      const eyeCy = eyeLm.y * height;
      const eyeW = Math.max(12, eyeLm.w * width);
      const eyeH = Math.max(10, eyeLm.h * height);
      const sclera = eye === 'R' ? 'eye_l' : 'eye_r';
      const pupil = role.endsWith('_pupil');
      const scleraMask = pupil ? layers.findIndex((item) => (item.view ?? 'front') === view && item.part.role === sclera) : -1;
      const mask = pupil
        ? scleraMask
        : !hasSideViews && maxYawDeg >= 45 && headBaseIndex >= 0
          ? headBaseIndex
          : -1;
      const separate = layers.some((item) => (item.view ?? 'front') === view && item.part.role === `${sclera}_pupil`);
      const closed = layers.find((item) => (item.view ?? 'front') === view && item.part.role === 'eye_closed' && item.side === eye);
      const baseLid = closed ? (closed.top + closed.bottom) / 2 : eyeCy + 0.21 * eyeH;
      const iris = eyeCx + (eye === 'R' ? 1 : -1) * 0.08 * eyeW;
      // If `pupil` is a separate clipped eyeball layer (`eye_l_pupil` / `eye_r_pupil`), NEVER squash it vertically!
      if (pupil) {
        return wrapViewFade({
          axes: [blink[eye], eyeSmile[eye], ...gaze],
          mask,
          opacity: (open) => ramp(open, 0.06, 0.18),
          move: (x, y, open, smile = 0, gx = 0, gy = 0) => [
            x + eyeW * 0.18 * gx,
            y - eyeH * 0.14 * gy + 0.07 * eyeH * (1 - open) - 0.035 * eyeH * smile,
          ],
        });
      }
      return wrapViewFade({
        axes: !separate ? [blink[eye], eyeSmile[eye], ...gaze] : [blink[eye], eyeSmile[eye]],
        mask,
        opacity: (open) => (closed || pupil ? ramp(open, 0.1, 0.22) : 1),
        move: (x, y, open, smile = 0, gx = 0, gy = 0) => {
          const u = Math.max(-1.15, Math.min(1.15, (x - eyeCx) / Math.max(1, eyeW * 0.5)));
          const arch = Math.max(0, 1 - u * u);
          const smileLid = eyeCy - 0.10 * eyeH * arch + 0.08 * eyeH * (u * u);
          const lid = baseLid + (smileLid - baseLid) * smile;
          const falloff = ((x - iris) / (0.34 * eyeW)) ** 4 + ((y - eyeCy - eyeH * 0.05) / (0.38 * eyeH)) ** 4;
          const weight = pupil ? 1 : Math.exp(-falloff);
          x += eyeW * (pupil ? 0.18 : 0.085) * gx * weight;
          let yOpen = y - eyeH * (pupil ? 0.14 : 0.08) * gy * weight;
          if (!pupil) {
            const lowerBand = Math.exp(-(((y - (eyeCy + 0.28 * eyeH)) / Math.max(1, 0.36 * eyeH)) ** 2));
            yOpen -= 0.18 * eyeH * lowerBand * (0.35 + 0.65 * arch) * smile;
          }
          return [x, lid + (yOpen - lid) * (0.06 + 0.94 * open)];
        },
      });
    }

    if (role === 'eyebrows' && side) {
      const sign = side === 'R' ? -1 : 1;
      return wrapViewFade({
        axes: [brows[side]],
        move: (x, y, lift) => [x, y - lift * (ry * 0.075 - (x - cx) * sign * 0.085)],
      });
    }

    if (role === 'mouth_open' || role === 'mouth') {
      const openLayer = role === 'mouth_open';
      const pair = layers.some(
        (item) => (item.view ?? 'front') === view && item.part.role === (openLayer ? 'mouth' : 'mouth_open')
      );
      const mCx = lm.mouth.x * width;
      const mCy = lm.mouth.y * height;
      const mW = Math.max(10, Math.min(w, lm.mouth.w * width * 1.35));
      const mH = Math.max(8, Math.min(h, lm.mouth.h * height * 1.35));
      return wrapViewFade({
        axes: mouth,
        mask: !hasSideViews && maxYawDeg >= 45 && headBaseIndex >= 0 ? headBaseIndex : -1,
        opacity: (open) => {
          if (!pair) return 1;
          const mix = ramp(open, 0.055, 0.15);
          return openLayer ? mix : 1 - mix;
        },
        move: (x, y, open, smile) => {
          // Localize mouth deformation inside actual landmark mouth bounds so skin-mask patches stay flush with cheek skin!
          const u = Math.max(-1.3, Math.min(1.3, (x - mCx) / Math.max(1, mW * 0.5)));
          const v = (y - mCy) / Math.max(1, mH * 0.9);
          const coreEnv = Math.exp(-(u * u * 0.35 + v * v * 0.45));
          const edge = Math.min(1, u * u);
          if (openLayer) {
            const sx = 1 + (-0.28 * (1 - open) + 0.18 * smile) * coreEnv;
            const sy = 1 - 0.88 * (1 - open) * coreEnv;
            const cornerY = -0.14 * mH * smile * (edge - 0.25) * coreEnv;
            return [mCx + (x - mCx) * sx, mCy + (y - mCy) * sy + cornerY];
          }
          const stretch = pair ? 1 : 1 + 0.95 * open * coreEnv;
          const sx = 1 + 0.22 * smile * coreEnv;
          const cornerY = mW * smile * (0.03 - 0.14 * edge) * coreEnv;
          return [
            mCx + (x - mCx) * sx,
            mCy + (y - mCy) * stretch + cornerY + 0.06 * mH * open * coreEnv,
          ];
        },
      });
    }

    // Rigid torso accents (brooches, waist bows, rigid belts) stay strictly locked to their rigid affine warp!
    if (isRigidBodyAccessory(layer)) {
      return { axes: [], move: (x, y) => [x, y] };
    }

    if (role === 'front_hair' || role === 'accessory') {
      return wrapViewFade({
        axes: isRealPortrait && !needsViewFade ? [front, frontY] : [front],
        move: (x, y, swing, bounce = 0) => {
          const ends = ramp(y, lm.headCenter.y * height - ry, lm.headPivot.y * height + ry);
          const tuft = 1 - ramp(y, top, top + h * 0.25);
          return [
            x + swing * rx * (0.11 * ends + 0.035 * tuft),
            y - swing * (x - cx) * 0.009 * ends + bounce * ry * 0.08 * ends,
          ];
        },
      });
    }

    if (role === 'back_hair') {
      return wrapViewFade({
        axes: isRealPortrait && !needsViewFade ? [back, backY] : [back],
        move: (x, y, swing, bounce = 0) => {
          const ends = ramp(y, lm.headCenter.y * height - ry * 0.3, bottom);
          const ears = 1 - ramp(y, top + h * 0.08, top + h * 0.44);
          return [
            x + swing * (0.08 * rx * ears + 0.065 * h * ends),
            y + swing * (x - cx) * 0.055 * ears + bounce * ry * 0.09 * ends,
          ];
        },
      });
    }

    if (role === 'twin_tail_l' || role === 'twin_tail_r' || role === 'skirt_front' || role === 'skirt_back') {
      const skirt = role.startsWith('skirt');
      const isLeftTwin = role === 'twin_tail_l';
      const isRightTwin = role === 'twin_tail_r';
      // Commercial Aiduo 3.0 law: dynamic drawOrder on long side hair/twin-tails flips crisply across ±3°!
      if ((isLeftTwin || isRightTwin) && (isRealPortrait || maxYawDeg >= 45)) {
        const flipDeg = maxYawDeg >= 45 ? 15 : 3;
        return {
          axes: [angleX, sideHair],
          move: (x, y, _ax, swing) => {
            const pivot = (part.pivot?.y ?? 0) * height;
            const weight = ramp(y, pivot > top && pivot < bottom ? pivot : top, bottom);
            return [x + h * 0.085 * swing * weight, y + (x - cx) * 0.034 * swing * weight];
          },
          drawOrder: (ax) => {
            const farBehind = (isLeftTwin && ax <= -flipDeg) || (isRightTwin && ax >= flipDeg);
            if (farBehind) return Math.max(20, minBackOrder - 8);
            return baseDrawOrder;
          },
        };
      }
      const physW = part.physicsWeight !== undefined ? Math.max(0, Math.min(1, part.physicsWeight)) : 0.75;
      if (skirt && physW <= 0.02) {
        return { axes: [], move: (x, y) => [x, y] };
      }
      const swayGain = skirt ? physW / 0.75 : 1;
      const waistAnchorPx = (lm.bustCenter.y + Math.max(0.06, lm.bustCenter.h * 0.72)) * height;
      return {
        axes: [skirt ? back : sideHair],
        move: (x, y, swing) => {
          const explicitPivot = (part.pivot?.y ?? 0) * height;
          const defaultPivot =
            role === 'skirt_front' && waistAnchorPx > top && waistAnchorPx < bottom ? waistAnchorPx : top;
          const pivot = explicitPivot > top && explicitPivot < bottom ? explicitPivot : defaultPivot;
          const weight = ramp(y, pivot, bottom);
          return [
            x + h * 0.08 * swayGain * swing * weight,
            y + (x - cx) * 0.034 * swayGain * swing * weight,
          ];
        },
      };
    }

    return wrapViewFade({ axes: [], move: (x, y) => [x, y] });
  };

  const { warps, indices: warpIndices } = buildWarps(
    width,
    height,
    lm,
    layers,
    hasLeftView,
    hasRightView,
    { angleX, angleY, angleZ, torso, breath, eyePhysics: isRealPortrait ? eyePhysics : undefined },
    options.headTuning
  );

  const wrapToggleBinding = (layer: Layer, base: Binding): Binding => {
    const showId = layer.part.toggleParam
      ? layer.part.toggleParam.startsWith('Param')
        ? layer.part.toggleParam
        : `Param${layer.part.toggleParam}`
      : null;
    const hideIds = (layer.part.hideOnToggleParams ?? []).map((id) => (id.startsWith('Param') ? id : `Param${id}`));
    const extraParams: Parameter[] = [];
    if (showId) {
      const p = toggleParamMap.get(showId);
      if (p && !base.axes.includes(p)) extraParams.push(p);
    }
    for (const hid of hideIds) {
      const p = toggleParamMap.get(hid);
      if (p && !base.axes.includes(p) && !extraParams.includes(p)) extraParams.push(p);
    }
    if (!extraParams.length) return base;
    extraParams.sort((a, b) => order.indexOf(a) - order.indexOf(b));
    const baseLen = base.axes.length;
    const axes = [...base.axes, ...extraParams];
    const showIdx = showId ? extraParams.findIndex((p) => p.id === showId) : -1;
    const hideIndices = hideIds
      .map((hid) => extraParams.findIndex((p) => p.id === hid))
      .filter((i) => i >= 0);
    return {
      ...base,
      axes,
      move: (x, y, ...values) => base.move(x, y, ...values.slice(0, baseLen)),
      opacity: (...values) => {
        let op = base.opacity ? base.opacity(...values.slice(0, baseLen)) : 1;
        if (showIdx >= 0) op *= Math.max(0, Math.min(1, values[baseLen + showIdx] ?? 0));
        for (const hi of hideIndices) {
          op *= 1 - Math.max(0, Math.min(1, values[baseLen + hi] ?? 0));
        }
        return op;
      },
      drawOrder: base.drawOrder ? (...values) => base.drawOrder!(...values.slice(0, baseLen)) : undefined,
    };
  };

  const meshes: ArtMesh[] = tiles.map(({ layer, page, x, y, width: tw, height: th }, index) => {
    const { part, left, top, right, bottom } = layer;
    const binding = wrapToggleBinding(layer, bindingFor(layer, index));
    for (let k = 1; k < binding.axes.length; k++) {
      if (order.indexOf(binding.axes[k - 1]) >= order.indexOf(binding.axes[k])) {
        throw new Error(`Invalid parameter binding order on mesh ${part.role}`);
      }
    }
    const poses = combinations(binding.axes);
    const detail = part.role.startsWith('eye') || part.role.startsWith('mouth') || part.role === 'head_base';
    const compactDetail = detail && poses.length > 60;
    const step = compactDetail
      ? Math.max(1, (right - left) / 10)
      : detail
        ? Math.max(1, (right - left) / 22)
        : Math.max(width, height) / 110;
    const columns = Math.max(4, Math.min(compactDetail ? 12 : 56, Math.ceil((right - left) / step)));
    const rows = Math.max(3, Math.min(compactDetail ? 10 : 72, Math.ceil((bottom - top) / step)));
    const indices: number[] = [];
    for (let row = 0; row < rows; row++) {
      for (let col = 0; col < columns; col++) {
        const a = row * (columns + 1) + col;
        const b = a + columns + 1;
        indices.push(a, b, a + 1, a + 1, b, b + 1);
      }
    }
    const uv = grid(columns, rows, (u, v) => [(x + tw * u) / size, (y + th * v) / size]);
    const frames = poses.map((values) =>
      grid(columns, rows, (u, v) => {
        const px = left + (right - left) * u;
        const py = top + (bottom - top) * v;
        const [xx, yy] = binding.move(px, py, ...values);
        return [xx / width, yy / height];
      })
    );
    const opacity = poses.map((values) => (binding.opacity?.(...values) ?? 1) * Math.min(1, part.opacity ?? 1));
    const drawOrder = binding.drawOrder ? poses.map((values) => binding.drawOrder!(...values)) : undefined;
    const viewTag = layer.view && layer.view !== 'front' ? `_${layer.view}` : '';
    const subTag = subpartKindOf(layer) ? `_${subpartKindOf(layer)}` : '';
    const label = layer.detached ? 'back_ornament' : part.role;
    const id = `${index}_${label}${layer.side ?? ''}${subTag}${viewTag}`;
    const subKind = subpartKindOf(layer);
    const blendMode: 'normal' | 'additive' | 'multiply' =
      part.blendMode ??
      (subKind === 'hair_cast_shadow' ||
      subKind === 'headpiece_shadow' ||
      subKind === 'hairpin_l_shadow' ||
      subKind === 'hairpin_r_shadow'
        ? 'multiply'
        : 'normal');
    return {
      id,
      parent: parentWarpFor(layer, warpIndices),
      axes: binding.axes,
      frames,
      opacity,
      drawOrder,
      blendMode,
      indices,
      uv,
      texture: page,
      mask: binding.mask ?? -1,
    };
  });

  const used = new Set([...warps, ...meshes].flatMap((item) => item.axes));
  return { width, height, warps, meshes, parameters: order.filter((param) => used.has(param)) };
}
