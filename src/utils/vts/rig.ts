import type { AvatarLandmarks } from '../../types/rig';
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
  eyeR: number;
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
  }
): { warps: Warp[]; indices: WarpIndices } {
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
    const dxRib = tX * torsoRx * 0.085;
    const bowDrop = bow * Math.max(0.024, bodyFaceWY * 0.30);
    const backLift = leanBack * Math.max(0.013, bodyFaceWY * 0.14);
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
    eyeR: -1,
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
  // Top of neck smoothly tracks jaw/chin lateral shift + roll while bottom stays bolted to collarbone!
  if (layers.some((l) => l.part.role === 'neck')) {
    indices.neck = warps.length;
    warps.push(
      makeWarp('WarpNeck', indices.body, 10, 14, [params.angleX, params.angleY, params.angleZ], (x, y, ax, ay, az) => {
        const upperFollow = 1 - ramp(y, neckY - 0.1 * ry, bustCenter.y);
        const tX = Math.max(-1, Math.min(1, ax / 30));
        const tY = Math.max(-1, Math.min(1, ay / 30));
        const rollRad = ((az / 30) * (10 * Math.PI)) / 180 * upperFollow;
        const tx = x - headPivot.x;
        const ty = y - neckY;
        const rxX = headPivot.x + tx * Math.cos(rollRad) - ty * Math.sin(rollRad) / aspect;
        const rxY = neckY + ty * Math.cos(rollRad) + tx * Math.sin(rollRad) * aspect;
        return [
          rxX + tX * 0.14 * rx * upperFollow,
          rxY + (tY >= 0 ? -0.02 * tY : 0.05 * -tY) * ry * upperFollow,
        ];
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

  // Shared crown-root pitch profile: bridges hair_crown (+4.8%) at skull apex smoothly to bangs/temples (+13.8%)
  const crownRootPitchDy = (y: number, tY: number, upBottom = 0.044, dnBottom = 0.140) => {
    const crownAnchor = ramp(y, headCenter.y - 1.55 * ry, headCenter.y - 0.35 * ry);
    const dnFrac = 0.074 + (dnBottom - 0.074) * crownAnchor;
    const upFrac = 0.016 + (upBottom - 0.016) * crownAnchor;
    return asymPitchDy(tY, upFrac, dnFrac);
  };

  // 1. Back Hair Dome: 3D cervical-pivot rear shell (z = -0.21 * faceW -> -10.5% center, near -2% / far -18%)!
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
      const lowerSwing = 0.65 + 0.35 * ramp(v, -1.1, 0.3);
      const xProj = dx * Math.cos(yawRad) - 0.21 * faceW * lowerSwing * Math.sin(yawRad);
      const nx = headCenter.x + dx * (1 - top) + xProj * top;
      const pitchDy = asymPitchDy(tY, -0.059, -0.051) * top;
      return [nx, headCenter.y + dy + pitchDy];
    })
  );

  // 2. Independent 3D Crown Animal Ears (Universal Rigid-Body 3D Crown Orbit around cervical spine axis):
  // Any top-of-head ear (bunny/cat/fox/horns) orbits via x' = x0*cos(yaw) + zEar*sin(yaw):
  // Near ear naturally swings boldly forward (+30..+38%, full width); far ear cancels out & tucks behind (~0%, sX≈0.68)!
  const makeBunnyEarWarp = (id: string, sideSign: -1 | 1, zOffset = 0) =>
    makeWarp(id, indices.headRoll, 16, 22, yawPitchAxes, (x, y, ax, ay) => {
      const tX = normYaw(ax);
      const tY = normPitch(ay);
      const aX = Math.abs(tX);
      const yawRad = tX * (Math.PI / 6);
      const isNear = -sideSign * tX >= 0;
      const sockX = headCenter.x + sideSign * 0.38 * faceW;
      const sockY = headCenter.y - 1.36 * ry;
      const dx = x - headCenter.x;
      const lx = x - sockX;
      // Physical 3D crown-socket depth: near ear projects forward-outward, far ear recedes behind skull!
      const earZ = (isNear ? 0.56 : 0.14) * faceW + zOffset;
      const sockShift = (sockX - headCenter.x) * (Math.cos(yawRad) - 1) + earZ * Math.sin(yawRad);
      const horizScale = isNear ? Math.max(0.90, 1 - 0.06 * aX) : Math.max(0.64, 1 - 0.32 * aX);
      const farDipY = isNear ? 0 : 0.036 * faceWY * aX;
      const pitchDy = asymPitchDy(tY, -0.024, 0.098);
      const nx = sockX + sockShift + lx * horizScale;
      const ny = y + farDipY + pitchDy;
      void dx;
      return [nx, ny];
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

  // 3. Independent Twin-Tails (Left & Right): commercial side-hair depth & crisp occlusion
  const makeTwinTailWarp = (id: string, sideSign: -1 | 1) =>
    makeWarp(id, indices.headRoll, 16, 26, yawPitchAxes, (x, y, ax, ay) => {
      const tX = normYaw(ax);
      const tY = normPitch(ay);
      const aX = Math.abs(tX);
      const rootY = headCenter.y + 0.12 * ry;
      const rootFollow = 1 - ramp(y, rootY + 0.3 * ry, rootY + 4.8 * ry);
      const sockX = sideSign * 0.90 * rx;
      const isFar = sideSign * tX > 0;
      const shiftX = (isFar ? -0.14 : 0.08) * faceW * tX * (0.35 + 0.65 * rootFollow);
      const lx = x - (headCenter.x + sockX);
      const widthScale = isFar ? Math.max(0.72, 1 - 0.20 * aX) : 1 + 0.06 * aX;
      const nx = headCenter.x + sockX + shiftX + lx * (1 - (1 - widthScale) * (0.45 + 0.55 * rootFollow));
      const ny = y + asymPitchDy(tY, -0.055, -0.035) * rootFollow;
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

  // 4. Independent Human Ears (Left & Right): strict sY=1.000, near moves forward slightly, far tucks gently
  const makeHumanEarWarp = (id: string, sideSign: -1 | 1) =>
    makeWarp(id, indices.headRoll, 10, 12, yawPitchAxes, (x, y, ax, ay) => {
      const tX = normYaw(ax);
      const tY = normPitch(ay);
      const aX = Math.abs(tX);
      const sockX = sideSign * 0.88 * rx;
      const isNear = sideSign * tX < 0;
      const shiftX = (isNear ? 0.08 : -0.11) * faceW * tX;
      const lx = x - (headCenter.x + sockX);
      const wScale = isNear ? 1 + 0.08 * aX : Math.max(0.58, 1 - 0.34 * aX);
      const nx = headCenter.x + sockX + shiftX + lx * wScale;
      const ny = y + asymPitchDy(tY, -0.025, 0.06);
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

  // 5. Head Base: World-Space Aiduo 3.0 8-Band TPS Contour Law!
  // Measured directly from composed world-space vertices of Aiduo 3.0 ArtMesh353 (脸):
  // - BOTH near and far silhouette edges shift FORWARD in the turn direction (+9.7% centroid, sX ≈ 0.96-0.975)!
  // - Near edge dL: +10.2% forehead -> +12.5% cheek -> +19.5% chin (tucks cleanly inward with head turn!)
  // - Far edge dR: +8.4% forehead -> +6.4% subtle eye-socket tuck -> +8.8% soft cheek bulge -> +11.0% chin!
  // - Central midline: +14% forehead -> +28% nose/eye bridge -> +20% chin!
  // - Strict sY = 1.000 on pure yaw; asymmetric pitch: look-up +0.5% (sY=0.92), look-down +13.5% (sY=0.975)!
  indices.depthHead = warps.length;
  const fScaleU = faceW / rx;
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
    const stripVs = [0.12, 0.30, 0.48, 0.66, 0.84].map((t) => minContourV + t * spanV);

    const headFrames = combinations(yawPitchAxes).map(([ax, ay]) => {
      if (Math.abs(ax) < 1e-4 && Math.abs(ay) < 1e-4) {
        return grid(headCols, headRows, (x, y) => [x, y]);
      }
      const tX = normYaw(ax);
      const tY = normPitch(ay);
      const aX = Math.abs(tX);
      const turnDir = tX >= 0 ? 1 : -1;
      const pitchShiftV = asymPitchDy(tY, -0.007, 0.093) / ry;
      const pitchScaleY = tY >= 0 ? 1 - 0.06 * tY : 1 - 0.02 * -tY;

      const fromPts: Point2D[] = [];
      const toPts: Point2D[] = [];

      for (let i = 0; i < contourUV.length; i++) {
        const [u, v] = contourUV[i];
        const hNorm = Math.max(0, Math.min(1, (v - minContourV) / spanV));
        const side = u * turnDir; // >0 = FAR edge, <0 = NEAR edge
        const farW = ramp(side, 0.08, 0.72);
        const nearW = ramp(-side, 0.08, 0.72);
        const midW = Math.max(0, 1 - farW - nearW);

        // 3D anime skull 8-band horizontal displacement (% of trueFaceW):
        // Forehead +9.6% -> orbital concavity dips to +5.8% on far side -> zygomatic cheek bulge +8.8% -> chin forward +15.5%!
        const nearFrac = 0.100 + 0.032 * hNorm + 0.068 * hNorm * hNorm;
        const eyeSocket = Math.exp(-(((hNorm - 0.54) / 0.17) ** 2));
        const cheekBulge = Math.exp(-(((hNorm - 0.80) / 0.14) ** 2));
        const farFrac = 0.088 - 0.028 * eyeSocket + 0.026 * cheekBulge + 0.024 * ramp(hNorm, 0.76, 1.0);
        const midFrac = 0.15 + 0.09 * ramp(hNorm, 0.55, 1.0);

        const shiftFrac = nearW * nearFrac + farW * farFrac + midW * midFrac;
        const uTo = u + turnDir * aX * shiftFrac * fScaleU;
        // Strict sY = 1.000 on pure yaw (only pitch moves Y!)
        const vTo = v * pitchScaleY + pitchShiftV * (1 - 0.22 * Math.min(1, u * u));

        fromPts.push([u, v]);
        toPts.push([uTo, vTo]);
      }

      // Locked central facial midline shifts +14% forehead -> +28% nose/eyes -> +20% chin
      for (const v of stripVs) {
        const hNorm = Math.max(0, Math.min(1, (v - minContourV) / spanV));
        const midFrac =
          0.14 +
          0.14 * Math.exp(-(((hNorm - 0.56) / 0.30) ** 2)) +
          0.06 * ramp(hNorm, 0.65, 1.0);
        const centerShiftU = turnDir * aX * midFrac * fScaleU;
        const vMidTo = v * pitchScaleY + pitchShiftV * 1.08;
        fromPts.push([0, v]);
        toPts.push([centerShiftU, vMidTo]);
      }

      const tps = new ThinPlateSpline2D(fromPts, toPts, 1e-3);
      return grid(headCols, headRows, (x, y) => {
        const top = 1 - ramp(y, neckY - 0.08 * ry, neckY + 0.85 * ry);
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
        const top = 1 - ramp(y, neckY - 0.08 * ry, neckY + 0.85 * ry);
        const dx = x - headCenter.x;
        const dy = y - headCenter.y;
        const u = dx / rx;
        const interior = Math.exp(-((u / 0.85) ** 2));
        const nx = headCenter.x + dx * (1 - 0.03 * aX * top) + (0.097 + 0.11 * interior) * faceW * tX * top;
        const pitchScaleY = tY >= 0 ? 1 - 0.06 * tY : 1 - 0.02 * -tY;
        const ny = headCenter.y + dy * (1 - (1 - pitchScaleY) * top) + asymPitchDy(tY, -0.007, 0.093) * top;
        return [nx, ny];
      })
    );
  }

  // 6. Inner Facial Plane (used for hair_cast_shadow & general facial fallback):
  // Follows exact world-space face-surface parallax (+19% faceW) with strict sY = 1.000 on yaw!
  indices.depthFace = warps.length;
  warps.push(
    makeWarp('WarpDepthFace', indices.headRoll, 26, 30, yawPitchAxes, (x, y, ax, ay) => {
      const tX = normYaw(ax);
      const tY = normPitch(ay);
      const aX = Math.abs(tX);
      const top = 1 - ramp(y, neckY - 0.05 * ry, neckY + 0.85 * ry);
      const dx = x - headCenter.x;
      const dy = y - headCenter.y;
      const scaleX = 1 - 0.14 * aX * top;
      const nx = headCenter.x + dx * scaleX + 0.19 * faceW * tX * top;
      const ny = headCenter.y + dy + asymPitchDy(tY, 0.042, 0.142) * top;
      return [nx, ny];
    })
  );

  // 6b. Independent Pure 2D Affine Warps for Eyes & Mouth (WarpEyeL, WarpEyeR, WarpMouth):
  // Calibrated directly to Aiduo 3.0's composed WORLD-SPACE ArtMesh measurements:
  // - Near Eye: shifts +29.0% faceW, sX = 1.000 (ZERO squash!), sY = 1.000 on yaw!
  // - Far Eye: shifts +14.8% faceW, sX = 0.580 -> inner corner +21%, outer corner +8.4% LOCKED to far cheek edge!
  // - Mouth: shifts +28.0% faceW, sX = 0.700, strict sY = 1.000 on yaw!
  // - Asymmetric pitch: look-up -5.8% (sY=1.06), look-down +22.0% (sY=0.78 on eyes, 0.958 on mouth)!
  const makeFacialAffineWarp = (
    id: string,
    anchorX: number,
    anchorY: number,
    sideSign: -1 | 0 | 1,
    eyePhysParam?: Parameter
  ) => {
    const axes = eyePhysParam ? [...yawPitchAxes, eyePhysParam] : yawPitchAxes;
    return makeWarp(id, indices.headRoll, 8, 8, axes, (x, y, ax, ay, eyeJiggle = 0) => {
      const tX = normYaw(ax);
      const tY = normPitch(ay);
      const aX = Math.abs(tX);
      const isMouth = sideSign === 0;
      const isFar = sideSign * tX > 0;

      // Universal 3D front-face ellipsoid projection (adapts automatically to each character's eye spacing!):
      // Near eye rotates straight face-on (sX = cos(theta0+yaw)/cos(theta0) ≈ 1.07, dx ≈ +29.5%);
      // Far eye rotates toward orbital edge (sX ≈ 0.57, dx ≈ +15.8%, subtle +2.0% perspective dip);
      // Mouth rides facial midline (+28.5%, sX ≈ 0.76). Strict sY === 1.000 on pure yaw!
      const eyeU = Math.max(-0.75, Math.min(0.75, (anchorX - headCenter.x) / Math.max(1e-5, faceW * 0.56)));
      const eyeTheta0 = Math.asin(eyeU);
      const yawRad = tX * (Math.PI / 6);
      const cosRatio = Math.cos(eyeTheta0 + yawRad) / Math.max(0.55, Math.cos(eyeTheta0));

      const shiftX = isMouth
        ? 0.295 * faceW * tX
        : (isFar ? 0.158 : 0.298) * faceW * tX;
      const scaleX = isMouth
        ? Math.max(0.66, 1 - 0.24 * aX)
        : isFar
          ? Math.max(0.50, Math.min(1.0, cosRatio * 0.96))
          : Math.min(1.08, Math.max(1.0, 1 + (cosRatio - 1) * 0.65));

      // Strict sY = 1.000 on pure yaw! Vertical scaling ONLY responds to pitch (AngleY)!
      const scaleY = isMouth
        ? tY >= 0 ? 1 : 1 - 0.042 * -tY
        : tY >= 0 ? 1 + 0.055 * tY : 1 - 0.24 * -tY;

      const farYawDipY = !isMouth && isFar ? 0.020 * faceWY * aX : 0;
      const pitchDy = isMouth
        ? asymPitchDy(tY, 0.066, 0.154)
        : asymPitchDy(tY, 0.054, 0.18);

      // Subtle glossy eye physics jiggle (Aiduo PhysicsSetting1)
      const jiggleX = eyePhysParam ? eyeJiggle * 0.018 * faceW : 0;
      const jiggleY = eyePhysParam ? Math.abs(eyeJiggle) * 0.012 * ry : 0;

      const lx = x - anchorX;
      const ly = y - anchorY;
      return [
        anchorX + shiftX + jiggleX + lx * scaleX,
        anchorY + pitchDy + farYawDipY + jiggleY + ly * scaleY,
      ];
    });
  };

  indices.eyeL = warps.length;
  warps.push(makeFacialAffineWarp('WarpEyeL', lm.leftEye.x, lm.leftEye.y, -1, params.eyePhysics));
  indices.eyeR = warps.length;
  warps.push(makeFacialAffineWarp('WarpEyeR', lm.rightEye.x, lm.rightEye.y, 1, params.eyePhysics));
  indices.mouth = warps.length;
  warps.push(makeFacialAffineWarp('WarpMouth', lm.mouth.x, lm.mouth.y, 0));

  // 7. Dedicated 3D Nose Proxy: Highest commercial parallax (+33.0% faceW, strict sY=1.000)!
  if (layers.some((l) => subpartKindOf(l) === 'nose_l' || subpartKindOf(l) === 'nose_r' || l.part.role === 'nose')) {
    indices.nose3d = warps.length;
    warps.push(
      makeWarp('WarpNose3D', indices.headRoll, 12, 12, yawPitchAxes, (x, y, ax, ay) => {
        const tX = normYaw(ax);
        const tY = normPitch(ay);
        const dx = x - headCenter.x;
        const dy = y - headCenter.y;
        const nx = headCenter.x + 0.33 * faceW * tX + dx;
        const ny = headCenter.y + dy + asymPitchDy(tY, 0.066, 0.185);
        return [nx, ny];
      })
    );
  }

  // 8. Commercial Unified 3D Forehead-Cylinder Hair System (Universal First-Principles Architecture!):
  // 8a. Rear-Top Hair Crown Dome (头顶发包): sits behind cervical spine pivot (z = -0.15*faceW -> -7.5% yaw counter-parallax)!
  const hasSplitCrown = layers.some((l) => subpartKindOf(l) === 'hair_crown');
  if (hasSplitCrown) {
    indices.hairCrown = warps.length;
    warps.push(
      makeWarp('WarpHairCrown', indices.headRoll, 20, 22, yawPitchAxes, (x, y, ax, ay) => {
        const tX = normYaw(ax);
        const tY = normPitch(ay);
        const aX = Math.abs(tX);
        const dx = x - headCenter.x;
        const dy = y - headCenter.y;
        const scaleX = 1 - 0.03 * aX;
        const nx = headCenter.x + dx * scaleX - 0.075 * faceW * tX;
        // Cohesive skull-dome pitch: dips +4.8% on look-down (neck-pivot forward nod) so crown stays sealed to bangs/side-hair roots!
        const ny = headCenter.y + dy + asymPitchDy(tY, -0.022, 0.048);
        return [nx, ny];
      })
    );
  }

  // 8b. MASTER FOREGROUND HAIR SHELL (`WarpFrontHairMaster` — mirrors commercial master front-hair container!):
  // Places ALL foreground hair & accessories (front_hair, side_hair_l/r, headpiece, hairpins, contact shadows) on ONE
  // continuous 3D forehead ellipsoid around the cervical spine axis (zApex = +0.62*faceW):
  //   - Center bangs (u=0): automatically orbits +31.0% (sX ≈ 0.86) in lockstep with eyes & mouth!
  //   - Near side hair (u=-0.6): rotates face-on -> automatically orbits +32% (sX ≈ 1.00) with ZERO tearing from bangs!
  //   - Far side hair (u=+0.6..0.85): curves around cheek -> automatically compresses sX ≈ 0.60, orbits +15..18%!
  //   - Crown-root pitch anchoring bridges hair_crown (+4.8%) cleanly down to bangs/temples (+14.0%)!
  indices.frontHairMaster = warps.length;
  warps.push(
    makeWarp('WarpFrontHairMaster', indices.headRoll, 26, 26, yawPitchAxes, (x, y, ax, ay) => {
      const tX = normYaw(ax);
      const tY = normPitch(ay);
      const aX = Math.abs(tX);
      const yawRad = tX * (Math.PI / 6);
      const top = 1 - ramp(y, neckY + 0.3 * ry, neckY + 2.6 * ry);
      const dx = x - headCenter.x;
      const rX = faceW * 0.68;
      // Pure 3D forehead semi-ellipsoid: zApex = +0.62*faceW, tapering smoothly to temples at |u|=1!
      const xEllip = projectEllipsoidX(dx, rX, 0.02 * faceW, 0.60 * faceW, 0.78, yawRad);
      const nx = headCenter.x + dx * (1 - top) + xEllip * top;
      // Subtle 3D perspective dip on far temple hair (+1.4% faceWY)
      const uSigned = Math.max(-1, Math.min(1, dx / rX)) * (tX >= 0 ? 1 : -1);
      const farDipY = 0.015 * faceWY * aX * Math.max(0, uSigned) * top;
      const ny = y + (crownRootPitchDy(y, tY, 0.044, 0.140) + farDipY) * top;
      return [nx, ny];
    })
  );

  // 8c. Child Side Framing Hair Locks (`WarpSideHairL/R`, nested inside `WarpFrontHairMaster`!):
  // Inherits the continuous 3D forehead cylinder automatically; applies ONLY gentle local far-cheek wrap refinement!
  const makeSideHairWarp = (id: string, sideSign: -1 | 1) =>
    makeWarp(id, indices.frontHairMaster, 14, 20, yawPitchAxes, (x, y, ax) => {
      const tX = normYaw(ax);
      const aX = Math.abs(tX);
      const isFar = sideSign * tX > 0;
      if (!isFar) {
        // Near side already sits at ~+32% with full volume from WarpFrontHairMaster; keep tight to bangs!
        return [x + 0.012 * faceW * tX, y];
      }
      // Far side tucks smoothly inward around far cheek contour (matching 3/4 orbital silhouette!)
      const anchorX = headCenter.x + sideSign * 0.44 * faceW;
      const lx = x - anchorX;
      const lowerMask = ramp(y, headCenter.y - 1.2 * ry, headCenter.y + 0.2 * ry);
      const tuckX = -sideSign * (0.042 + 0.025 * lowerMask) * faceW * aX;
      const scaleX = Math.max(0.84, 1 - 0.14 * aX);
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

  // 8d. Center Bangs Shell (`WarpDepthFront`, nested inside `WarpFrontHairMaster`!):
  // Inherits unified 3D cylinder + crown-root pitch; adds subtle lock-depth tip lead (+2.5%) for layered bangs parallax!
  const makeFrontHairShell = (id: string, depthOffset: number, tipLead: number) =>
    makeWarp(id, indices.frontHairMaster, 20, 22, yawPitchAxes, (x, y, ax) => {
      const tX = normYaw(ax);
      const top = 1 - ramp(y, neckY + 0.3 * ry, neckY + 2.3 * ry);
      const lockDepth =
        frontLockDepth && frontLockDepth.valid
          ? frontLockDepth.at(x, y)
          : ramp(y, headCenter.y - 1.3 * ry, headCenter.y + 1.05 * ry);
      const localShiftX = (depthOffset + tipLead * lockDepth) * faceW * tX * top;
      return [x + localShiftX, y];
    });

  if (layers.some((l) => subpartKindOf(l) === 'hair_thickness')) {
    indices.frontThickness = warps.length;
    warps.push(makeFrontHairShell('WarpFrontThickness', -0.022, 0.008));
  }
  indices.depthFront = warps.length;
  warps.push(makeFrontHairShell('WarpDepthFront', 0.0, 0.022));

  // 8e. Parent-Nested Spherical Surface-Wrap Headpiece / Bow (刘海蝴蝶结):
  // Nested directly inside `WarpDepthFront` (-> `WarpFrontHairMaster`) so roots NEVER skate across bangs!
  // Adds outer-radius thickness lift (+2.6% center, 0% wrapped tips) + asymmetric far-wing dome wrap!
  if (layers.some((l) => subpartKindOf(l) === 'headpiece')) {
    indices.headpiece = warps.length;
    warps.push(
      makeWarp('WarpHeadpiece', indices.depthFront, 16, 10, yawPitchAxes, (x, y, ax, ay) => {
        const tX = normYaw(ax);
        const tY = normPitch(ay);
        const aX = Math.abs(tX);
        const dx = x - headCenter.x;
        const u = Math.max(-1.15, Math.min(1.15, dx / (faceW * 0.5)));
        const turnDir = tX >= 0 ? 1 : -1;
        const signedU = u * turnDir; // >0 on FAR wing, <0 on NEAR wing
        const farWing = Math.max(0, signedU);
        const nearWing = Math.max(0, -signedU);
        const farTuck = -0.26 * aX * (farWing * farWing) * turnDir * (faceW * 0.5);
        const nearFull = -0.04 * aX * (nearWing * nearWing) * turnDir * (faceW * 0.5);
        // Outer forehead-layer thickness parallax (+2.6% at apex -> ~+34% total, tapering cleanly to 0% at wrapped tips!)
        const domeNormal = Math.sqrt(Math.max(0.05, 1 - Math.min(0.95, u * u * 0.85)));
        const thicknessLift = 0.026 * faceW * tX * domeNormal;
        const domeArcY = -0.022 * faceWY * aX * (farWing * farWing);
        const pitchLocalY = asymPitchDy(tY, 0.004, 0.008) * domeNormal;
        return [x + farTuck + nearFull + thicknessLift, y + domeArcY + pitchLocalY];
      })
    );
  }

  // 8e. Parent-Nested Spherical Edge-Wrap Side Hairpins (左/右发夹):
  // Nested directly inside `WarpSideHairL/R` so clips stay bolted to their side lock,
  // compressing & tucking tightly along the temple contour on the FAR side so they never float in thin air!
  const makeHairpinWarp = (id: string, parentIdx: number, sideSign: -1 | 1, pinLayer: Layer) => {
    const leftNorm = pinLayer.left / width;
    const rightNorm = pinLayer.right / width;
    const spansBothSides = leftNorm < headCenter.x - 0.04 && rightNorm > headCenter.x + 0.04;
    if (spansBothSides) {
      // Merged left+right hairpin layer (e.g. Aiduo 74_hairpin): apply symmetric spherical forehead wrap inside WarpDepthFront!
      return makeWarp(id, indices.depthFront, 14, 10, yawPitchAxes, (x, y, ax) => {
        const tX = normYaw(ax);
        const aX = Math.abs(tX);
        const dx = x - headCenter.x;
        const u = Math.max(-1.15, Math.min(1.15, dx / (faceW * 0.5)));
        const turnDir = tX >= 0 ? 1 : -1;
        const farWing = Math.max(0, u * turnDir);
        const farTuck = -0.28 * aX * (farWing * farWing) * turnDir * (faceW * 0.5);
        const domeNormal = Math.sqrt(Math.max(0.05, 1 - Math.min(0.95, u * u * 0.85)));
        return [x + farTuck + 0.012 * faceW * tX * domeNormal, y];
      });
    }
    const innerEdgeX = sideSign > 0 ? leftNorm : rightNorm;
    return makeWarp(id, parentIdx, 10, 10, yawPitchAxes, (x, y, ax) => {
      const tX = normYaw(ax);
      const aX = Math.abs(tX);
      const isFar = sideSign * tX > 0;
      const lx = x - innerEdgeX;
      if (isFar) {
        const scaleX = Math.max(0.58, 1 - 0.38 * aX);
        const tuckX = -sideSign * 0.022 * faceW * aX;
        return [innerEdgeX + lx * scaleX + tuckX, y];
      }
      const scaleX = 1 + 0.04 * aX;
      const thicknessLift = 0.014 * faceW * tX;
      return [innerEdgeX + lx * scaleX + thicknessLift, y];
    });
  };
  const pinLLayer = layers.find((l) => subpartKindOf(l) === 'hairpin_l');
  if (pinLLayer && indices.sideHairL >= 0) {
    indices.hairpinL = warps.length;
    warps.push(makeHairpinWarp('WarpHairpinL', indices.sideHairL, -1, pinLLayer));
  }
  const pinRLayer = layers.find((l) => subpartKindOf(l) === 'hairpin_r');
  if (pinRLayer && indices.sideHairR >= 0) {
    indices.hairpinR = warps.length;
    warps.push(makeHairpinWarp('WarpHairpinR', indices.sideHairR, 1, pinRLayer));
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
        const ny = haloY + ly + asymPitchDy(tY, -0.025, 0.065);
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
  if (sub === 'expr_face') return indices.depthFace;
  if (sub === 'hair_cast_shadow') return indices.depthFace;
  if (sub === 'hair_crown' && indices.hairCrown >= 0) return indices.hairCrown;
  if (sub === 'hairpin_l' && indices.hairpinL >= 0) return indices.hairpinL;
  if (sub === 'hairpin_r' && indices.hairpinR >= 0) return indices.hairpinR;
  if ((sub === 'side_hair_l' || sub === 'hairpin_l' || sub === 'hairpin_l_shadow') && indices.sideHairL >= 0) return indices.sideHairL;
  if ((sub === 'side_hair_r' || sub === 'hairpin_r' || sub === 'hairpin_r_shadow') && indices.sideHairR >= 0) return indices.sideHairR;
  if (sub === 'headpiece_shadow') return indices.depthFront;
  if (sub === 'headpiece' && indices.headpiece >= 0) return indices.headpiece;
  if (sub === 'hair_thickness' && indices.frontThickness >= 0) return indices.frontThickness;
  if (sub === 'halo' && indices.halo >= 0) return indices.halo;
  if (role === 'back_hair') return indices.depthBack;
  if (role === 'twin_tail_l' && indices.twinTailL >= 0) return indices.twinTailL;
  if (role === 'twin_tail_r' && indices.twinTailR >= 0) return indices.twinTailR;
  if (role === 'head_base') return indices.depthHead;
  if (
    [
      'eye_l',
      'eye_l_pupil',
      'eye_sclera_l',
      'eye_iris_l',
      'eye_highlight_inner_l',
      'eye_highlight_outer_l',
      'eye_lash_l',
    ].includes(role) &&
    indices.eyeL >= 0
  ) {
    return indices.eyeL;
  }
  if (
    [
      'eye_r',
      'eye_r_pupil',
      'eye_sclera_r',
      'eye_iris_r',
      'eye_highlight_inner_r',
      'eye_highlight_outer_r',
      'eye_lash_r',
    ].includes(role) &&
    indices.eyeR >= 0
  ) {
    return indices.eyeR;
  }
  if ((role === 'eye_closed' || role === 'eyebrows') && layer.side === 'R' && indices.eyeL >= 0) return indices.eyeL;
  if ((role === 'eye_closed' || role === 'eyebrows') && layer.side === 'L' && indices.eyeR >= 0) return indices.eyeR;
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
  if (role === 'front_hair' || role === 'accessory') return indices.depthFront;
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
    ...head, blink.L, blink.R, ...gaze, brows.L, brows.R, ...mouth, ...torso, breath,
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

    // Commercial Live2D front-hair 3D strand thickness rim (emerges smoothly as head turns!)
    if (sub === 'hair_thickness') {
      return {
        axes: isRealPortrait ? [angleX, front, frontY] : [angleX, front],
        opacity: (ax) => ramp(Math.abs(ax), 5, 24) * 0.72,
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

    // Independent Left & Right Side Framing Locks: dangling cheek/chin tips sway smoothly with ParamHairFrontY + ParamHairSide!
    if (sub === 'side_hair_l' || sub === 'side_hair_r') {
      return {
        axes: isRealPortrait ? [frontY, sideHair] : [sideHair],
        move: (x, y, p0, p1) => {
          const bounce = isRealPortrait ? p0 : 0;
          const swing = isRealPortrait ? p1 : p0;
          const ends = ramp(y, lm.headCenter.y * height - 0.5 * ry, lm.headPivot.y * height + 1.6 * ry);
          return [
            x + swing * rx * 0.14 * ends,
            y - swing * (x - cx) * 0.008 * ends + bounce * ry * 0.09 * ends,
          ];
        },
      };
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
      return wrapViewFade({
        axes: [blink[side]],
        mask: !hasSideViews && maxYawDeg >= 45 && headBaseIndex >= 0 ? headBaseIndex : -1,
        move: (x, y, open) => [x, y - 0.38 * h * open],
        opacity: (open) => 1 - ramp(open, 0.1, 0.22),
      });
    }

    // Floating Outer Eye Specular Highlights (涛姐ryla: 外高光独立悬浮不裁剪 + 果冻晃动 = 眼睛立体感关键!)
    if (role === 'eye_highlight_outer_l' || role === 'eye_highlight_outer_r') {
      const eye = role === 'eye_highlight_outer_l' ? 'R' : 'L';
      return {
        axes: isRealPortrait ? [blink[eye], ...gaze, eyePhysics] : [blink[eye], ...gaze],
        mask: -1, // Explicitly UNCLIPPED so glossy catchlights float freely on top for 3D depth!
        opacity: (open) => ramp(open, 0.24, 0.62),
        move: (x, y, open, gx = 0, gy = 0, jiggle = 0) => {
          const jX = isRealPortrait ? jiggle * w * 0.14 : 0;
          const jY = isRealPortrait ? Math.abs(jiggle) * h * 0.12 : 0;
          return [
            x + w * 0.14 * gx + jX,
            cy + (y - cy) * (0.25 + 0.75 * open) - h * 0.12 * gy + jY,
          ];
        },
      };
    }

    // Commercial Multi-Layer Eye Anatomy (Sclera / Iris / Inner Highlight / Lash)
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
      const scleraIdx = layers.findIndex((item) => (item.view ?? 'front') === view && item.part.role === scleraRole);
      const isClippedInner = role.startsWith('eye_iris') || role.startsWith('eye_highlight_inner');
      const closed = layers.find((item) => (item.view ?? 'front') === view && item.part.role === 'eye_closed' && item.side === eye);
      const eyeLm = isViewerLeft ? lm.leftEye : lm.rightEye;
      const lid = closed ? (closed.top + closed.bottom) / 2 : (eyeLm.y + 0.16 * eyeLm.h) * height;
      const eyeW = Math.max(w, eyeLm.w * width);
      const eyeH = Math.max(h, eyeLm.h * height);
      const gazeMul = role.startsWith('eye_highlight_inner') ? 0.15 : role.startsWith('eye_iris') ? 0.10 : 0;
      return {
        axes: isClippedInner ? [blink[eye], ...gaze] : [blink[eye]],
        mask: isClippedInner && scleraIdx >= 0 ? scleraIdx : -1,
        opacity: (open) => (closed ? ramp(open, 0.1, 0.22) : 1),
        move: (x, y, open, gx = 0, gy = 0) => [
          x + eyeW * gazeMul * gx,
          lid + (y - lid) * (0.06 + 0.94 * open) - eyeH * gazeMul * gy,
        ],
      };
    }

    // Commercial Multi-Layer Mouth Anatomy (Cavity mask -> Teeth + Tongue clipped inside cavity -> Lips)
    if (
      role === 'mouth_cavity' ||
      role === 'mouth_teeth' ||
      role === 'mouth_tongue' ||
      role === 'mouth_lip_upper' ||
      role === 'mouth_lip_lower'
    ) {
      const cavityIdx = layers.findIndex((item) => (item.view ?? 'front') === view && item.part.role === 'mouth_cavity');
      const isInner = role === 'mouth_teeth' || role === 'mouth_tongue';
      const mCx = lm.mouth.x * width;
      const mCy = lm.mouth.y * height;
      const mW = Math.max(w, lm.mouth.w * width);
      const mH = Math.max(h, lm.mouth.h * height);
      return {
        axes: mouth,
        mask: isInner && cavityIdx >= 0 ? cavityIdx : -1,
        opacity: (open) =>
          role === 'mouth_lip_upper' || role === 'mouth_lip_lower' ? 1 : ramp(open, 0.055, 0.15),
        move: (x, y, open, smile) => {
          const edge = Math.min(1, ((x - mCx) / Math.max(1, mW / 2)) ** 2);
          if (role === 'mouth_teeth') {
            return [mCx + (x - mCx) * (0.85 + 0.15 * smile), mCy + (y - mCy) * (0.12 + 0.88 * open) - 0.06 * mH * open];
          }
          if (role === 'mouth_tongue') {
            return [mCx + (x - mCx) * (0.8 + 0.2 * open), mCy + (y - mCy) * (0.12 + 0.88 * open) + 0.10 * mH * open - 0.05 * mH * smile];
          }
          return [
            mCx + (x - mCx) * (0.68 + 0.32 * open + 0.2 * smile),
            mCy - 0.08 * mH * (1 - open) + (y - mCy) * (0.08 + 0.92 * open) - 0.1 * mH * smile * edge,
          ];
        },
      };
    }

    // Discrete rigid Headpiece / Hairpin: crisp subtle follow with zero rubber distortion
    if (sub === 'headpiece' || sub === 'hairpin_l' || sub === 'hairpin_r') {
      return {
        axes: [],
        move: (x, y) => [x, y],
      };
    }

    if (role === 'eye_l' || role === 'eye_r' || role === 'eye_l_pupil' || role === 'eye_r_pupil') {
      const eye = role.startsWith('eye_l') ? 'R' : 'L';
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
      const lid = closed ? (closed.top + closed.bottom) / 2 : cy + 0.21 * h;
      const iris = cx + (eye === 'R' ? 1 : -1) * 0.105 * w;
      return wrapViewFade({
        axes: pupil || !separate ? [blink[eye], ...gaze] : [blink[eye]],
        mask,
        opacity: (open) => (closed || pupil ? ramp(open, 0.1, 0.22) : 1),
        move: (x, y, open, gx = 0, gy = 0) => {
          const falloff = ((x - iris) / (0.27 * w)) ** 4 + ((y - cy - h * 0.07) / (0.31 * h)) ** 4;
          const weight = pupil ? 1 : Math.exp(-falloff);
          x += w * (pupil ? 0.18 : 0.075) * gx * weight;
          y -= h * (pupil ? 0.14 : 0.07) * gy * weight;
          return [x, lid + (y - lid) * (0.06 + 0.94 * open)];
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
      return wrapViewFade({
        axes: mouth,
        mask: !hasSideViews && maxYawDeg >= 45 && headBaseIndex >= 0 ? headBaseIndex : -1,
        opacity: (open) => {
          if (!pair) return 1;
          const mix = ramp(open, 0.055, 0.15);
          return openLayer ? mix : 1 - mix;
        },
        move: (x, y, open, smile) => {
          const edge = Math.min(1, ((x - cx) / Math.max(1, w / 2)) ** 2);
          if (openLayer) {
            return [
              cx + (x - cx) * (0.65 + 0.35 * open + 0.21 * smile),
              cy - 0.1 * h * (1 - open) + (y - cy) * (0.06 + 0.94 * open) - 0.11 * h * smile * edge,
            ];
          }
          const stretch = pair ? 1 : 1 + 1.2 * open;
          return [
            cx + (x - cx) * (1 + 0.37 * smile),
            cy + (y - cy) * stretch + w * smile * (0.065 - 0.33 * edge) + 0.1 * h * open,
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
    { angleX, angleY, angleZ, torso, breath, eyePhysics: isRealPortrait ? eyePhysics : undefined }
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
