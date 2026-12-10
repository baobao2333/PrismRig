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
      'neck',
      'arm_l',
      'arm_r',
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
  | 'hairpin_l'
  | 'hairpin_r'
  | 'hair_thickness'
  | 'hair_cast_shadow'
  | null;

function subpartKindOf(layer: Layer): SubpartKind {
  const id = layer.part.id;
  const role = layer.part.role;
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
  if (role === 'headpiece' || id.endsWith('_headpiece')) return 'headpiece';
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

interface WarpIndices {
  body: number;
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
  sideHairL: number;
  sideHairR: number;
  frontThickness: number;
  depthFront: number;
  headpiece: number;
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

  const bodyWarp = makeWarp('WarpBody', -1, 12, 26, [...params.torso, params.breath], (x, y, ax, ay, az, inhale) => {
    const upper = 1 - ramp(y, bustCenter.y, Math.max(bustCenter.y + 0.16, 0.86));
    const chest = Math.exp(-(((y - bustCenter.y) / Math.max(0.08, bustCenter.h)) ** 2));
    const dx = x - headPivot.x;
    const lean = Math.max(0, Math.max(0.6, bustCenter.y + 0.1) - y) * 0.0043 * az / aspect;
    x += upper * (lean + ax * 0.0013 - Math.abs(ax) * dx * 0.0025) + dx * chest * 0.013 * inhale;
    y += upper * (dx * aspect * 0.0042 * az - 0.0004 * ay) - (0.0016 * upper + 0.0021 * chest) * inhale;
    // With canvas flags zero, Core converts the file's downward Y to render-space upward Y.
    return [(x - 0.5) * width * scale, (y - 0.5) * height * scale];
  });

  const indices: WarpIndices = {
    body: 0,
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
    sideHairL: -1,
    sideHairR: -1,
    frontThickness: -1,
    depthFront: -1,
    headpiece: -1,
    halo: -1,
    sideLeftBack: -1,
    sideLeftFace: -1,
    sideLeftFront: -1,
    sideRightBack: -1,
    sideRightFace: -1,
    sideRightFront: -1,
  };

  if (!layers.some(followsHead)) return { warps: [bodyWarp], indices };

  const warps: Warp[] = [bodyWarp];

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

  // Commercial asymmetric pitch helper (measured in world-space composed MOC3 of Aiduo 3.0):
  // tY > 0 (look UP) shifts features up (-dy); tY < 0 (look DOWN) shifts features down (+dy).
  const asymPitchDy = (tY: number, upFrac: number, downFrac: number) =>
    tY >= 0 ? -upFrac * tY * faceWY : downFrac * -tY * faceWY;
  const effPitchRad = (ay: number) => (ay * Math.PI) / 180 * 0.55;

  // 1. Back Hair Dome: World-space Aiduo 3.0 counter-parallax!
  // Crown top shifts -9.5% faceW, lower back hair shifts -18.5% faceW, sX ≈ 0.96, sY = 1.000;
  // Pitch counter-parallax: look-up shifts back hair DOWN (+8.5%), look-down lifts back hair UP (-7.0%)!
  indices.depthBack = warps.length;
  warps.push(
    makeWarp('WarpDepthBack', indices.headRoll, 22, 28, yawPitchAxes, (x, y, ax, ay) => {
      const tX = normYaw(ax);
      const tY = normPitch(ay);
      const aX = Math.abs(tX);
      const top = 1 - ramp(y, neckY + 0.35 * ry, neckY + 3.4 * ry);
      const dx = x - headCenter.x;
      const dy = y - headCenter.y;
      const v = Math.max(-1.5, Math.min(1.5, (dy + 0.35 * ry) / (ry * 1.35)));
      const crownTaper = 0.52 + 0.48 * ramp(v, -1.25, 0.15);
      const scaleX = 1 - 0.04 * aX * top;
      const counterShift = -0.185 * faceW * tX * crownTaper * top;
      const pitchDy = asymPitchDy(tY, -0.085, -0.07) * top;
      return [headCenter.x + dx * scaleX + counterShift, headCenter.y + dy + pitchDy];
    })
  );

  // 2. Independent Commercial 3D Bunny Ears (World-space Aiduo 3.0 兔耳 law):
  // Near ear swings forward (+24% faceW) and narrows gently (sX=0.82);
  // Far ear holds back (-5% faceW) and narrows (sX=0.74); strict sY=1.000 on yaw!
  // Pitch: look-up tilts back slightly (+3.8% down), look-down tilts strongly forward (+18.5% down)!
  const makeBunnyEarWarp = (id: string, sideSign: -1 | 1, zOffset = 0) =>
    makeWarp(id, indices.headRoll, 16, 22, yawPitchAxes, (x, y, ax, ay) => {
      const tX = normYaw(ax);
      const tY = normPitch(ay);
      const aX = Math.abs(tX);
      const sockX = sideSign * 0.48 * rx;
      const sockY = -1.36 * ry;
      // Near ear when turning AWAY from its sideSign (e.g. left ear sideSign=-1 is near when turning right tX > 0)
      const nearSign = -sideSign * tX; // > 0 means NEAR ear, < 0 means FAR ear
      const shiftX =
        nearSign >= 0
          ? Math.sign(tX || 1) * 0.24 * faceW * aX + zOffset * tX * 0.55
          : Math.sign(tX || 1) * -0.05 * faceW * aX + zOffset * tX * 0.55;
      const horizScale = nearSign >= 0 ? Math.max(0.76, 1 - 0.18 * aX) : Math.max(0.68, 1 - 0.26 * aX);
      const lx = x - (headCenter.x + sockX);
      const ly = y - (headCenter.y + sockY);
      // Anchor ear roots cleanly to the top skull apex (stays near crown on look-down, tilts gently back on look-up)
      const pitchDy = asymPitchDy(tY, -0.025, 0.068);
      const nx = headCenter.x + sockX + shiftX + lx * horizScale;
      const ny = headCenter.y + sockY + ly + pitchDy;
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
      const pitchShiftV = asymPitchDy(tY, -0.005, 0.135) / ry;
      const pitchScaleY = tY >= 0 ? 1 - 0.075 * tY : 1 - 0.025 * -tY;

      const fromPts: Point2D[] = [];
      const toPts: Point2D[] = [];

      for (let i = 0; i < contourUV.length; i++) {
        const [u, v] = contourUV[i];
        const hNorm = Math.max(0, Math.min(1, (v - minContourV) / spanV));
        const side = u * turnDir; // >0 = FAR edge, <0 = NEAR edge
        const farW = ramp(side, 0.08, 0.72);
        const nearW = ramp(-side, 0.08, 0.72);
        const midW = Math.max(0, 1 - farW - nearW);

        // Exact 8-band Aiduo world-space horizontal displacement (% of trueFaceW)
        const nearFrac = 0.102 + 0.028 * hNorm + 0.065 * hNorm * hNorm;
        const eyeSocket = Math.exp(-(((hNorm - 0.50) / 0.18) ** 2));
        const cheekBulge = Math.exp(-(((hNorm - 0.78) / 0.15) ** 2));
        const farFrac = 0.084 - 0.020 * eyeSocket + 0.024 * cheekBulge + 0.026 * ramp(hNorm, 0.75, 1.0);
        const midFrac = 0.14 + 0.08 * ramp(hNorm, 0.55, 1.0);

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
        const pitchScaleY = tY >= 0 ? 1 - 0.075 * tY : 1 - 0.025 * -tY;
        const ny = headCenter.y + dy * (1 - (1 - pitchScaleY) * top) + asymPitchDy(tY, -0.005, 0.135) * top;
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
      const ny = headCenter.y + dy + asymPitchDy(tY, 0.05, 0.19) * top;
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

      // Exact Aiduo 3.0 world-space horizontal parallax ladder (% of trueFaceW)
      const shiftX = isMouth
        ? 0.28 * faceW * tX
        : (isFar ? 0.148 : 0.29) * faceW * tX;
      const scaleX = isMouth
        ? Math.max(0.62, 1 - 0.30 * aX)
        : isFar
          ? Math.max(0.48, 1 - 0.42 * aX)
          : 1.0;

      // Strict sY = 1.000 on pure yaw! Vertical scaling ONLY responds to pitch (AngleY)!
      const scaleY = isMouth
        ? tY >= 0 ? 1 : 1 - 0.042 * -tY
        : tY >= 0 ? 1 + 0.06 * tY : 1 - 0.22 * -tY;

      const pitchDy = isMouth
        ? asymPitchDy(tY, 0.095, 0.225)
        : asymPitchDy(tY, 0.058, 0.22);

      // Subtle glossy eye physics jiggle (Aiduo PhysicsSetting1)
      const jiggleX = eyePhysParam ? eyeJiggle * 0.018 * faceW : 0;
      const jiggleY = eyePhysParam ? Math.abs(eyeJiggle) * 0.012 * ry : 0;

      const lx = x - anchorX;
      const ly = y - anchorY;
      return [
        anchorX + shiftX + jiggleX + lx * scaleX,
        anchorY + pitchDy + jiggleY + ly * scaleY,
      ];
    });
  };

  indices.eyeL = warps.length;
  warps.push(makeFacialAffineWarp('WarpEyeL', lm.leftEye.x, lm.leftEye.y, -1, params.eyePhysics));
  indices.eyeR = warps.length;
  warps.push(makeFacialAffineWarp('WarpEyeR', lm.rightEye.x, lm.rightEye.y, 1, params.eyePhysics));
  indices.mouth = warps.length;
  warps.push(makeFacialAffineWarp('WarpMouth', lm.mouth.x, lm.mouth.y, 0));

  // 7. Dedicated 3D Nose Proxy: Highest commercial parallax (+33.0% faceW, strict sY=1.000, up -9.5% / down +27.5%)!
  if (layers.some((l) => subpartKindOf(l) === 'nose_l' || subpartKindOf(l) === 'nose_r')) {
    indices.nose3d = warps.length;
    warps.push(
      makeWarp('WarpNose3D', indices.headRoll, 12, 12, yawPitchAxes, (x, y, ax, ay) => {
        const tX = normYaw(ax);
        const tY = normPitch(ay);
        const dx = x - headCenter.x;
        const dy = y - headCenter.y;
        const nx = headCenter.x + 0.33 * faceW * tX + dx;
        const ny = headCenter.y + dy + asymPitchDy(tY, 0.095, 0.275);
        return [nx, ny];
      })
    );
  }

  // 8. Commercial 4-Piece Front Hair System (exact Aiduo 3.0 头顶 + 左/右侧发 + 前中发/刘海):
  // ZERO vertical stretching (sY = 1.000) on ALL pieces!
  // 8a. Locked Hair Crown Dome (头顶发包): stays pinned at ~0% on look-down, counter-rotates -8% on yaw!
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
        const scaleX = 1 - 0.035 * aX;
        const nx = headCenter.x + dx * scaleX - 0.045 * faceW * tX;
        // Exact Aiduo [头顶]: locked (~+0.5%) on look-down, dips back (+4.0%) on look-up, ZERO stretch (sY = 1.000)!
        const ny = headCenter.y + dy + asymPitchDy(tY, -0.04, 0.005);
        return [nx, ny];
      })
    );
  }

  // 8b. Independent Left & Right Side Framing Hair Locks (左/右鬓角侧发):
  // Near side stays full (+16.5%, sX=1.03), far side foreshortens cleanly (+7.5%, sX=0.64),
  // rigid pitch glide (UP -5.0%, DN +14.5%) with ZERO vertical stretch (sY = 1.000)!
  const makeSideHairWarp = (id: string, sideSign: -1 | 1) =>
    makeWarp(id, indices.headRoll, 16, 24, yawPitchAxes, (x, y, ax, ay) => {
      const tX = normYaw(ax);
      const tY = normPitch(ay);
      const aX = Math.abs(tX);
      const anchorX = headCenter.x + sideSign * 0.85 * (faceW * 0.5);
      const isFar = sideSign * tX > 0;
      const shiftX = (isFar ? 0.075 : 0.115) * faceW * tX;
      const scaleX = isFar ? Math.max(0.56, 1 - 0.34 * aX) : 1 + 0.02 * aX;
      const lx = x - anchorX;
      const nx = anchorX + shiftX + lx * scaleX;
      const ny = y + asymPitchDy(tY, 0.05, 0.145);
      return [nx, ny];
    });

  if (layers.some((l) => subpartKindOf(l) === 'side_hair_l')) {
    indices.sideHairL = warps.length;
    warps.push(makeSideHairWarp('WarpSideHairL', -1));
  }
  if (layers.some((l) => subpartKindOf(l) === 'side_hair_r')) {
    indices.sideHairR = warps.length;
    warps.push(makeSideHairWarp('WarpSideHairR', 1));
  }

  // 8c. Center Bangs & Forehead Ornament (前中发 / 刘海 + 额饰):
  // When split from `hair_crown`, glides RIGIDLY over the locked crown dome with STRICT sY = 1.000 (ZERO vertical stretch!)
  // Yaw: +21.5% faceW (sX = 0.86, exact Aiduo [前中发] orbital glide between the eyes)!
  // Pitch: UP -8.0%, DN +19.5% (slides cleanly down over `hair_crown` in sync with eyes without distorting headband/bangs!)
  const makeFrontHairShell = (id: string, yawMult: number, tipLead: number) =>
    makeWarp(id, indices.headRoll, 24, 26, yawPitchAxes, (x, y, ax, ay) => {
      const tX = normYaw(ax);
      const tY = normPitch(ay);
      const aX = Math.abs(tX);
      const top = 1 - ramp(y, neckY + 0.3 * ry, neckY + 2.3 * ry);
      const dx = x - headCenter.x;
      const dy = y - headCenter.y;
      const lockDepth =
        frontLockDepth && frontLockDepth.valid
          ? frontLockDepth.at(x, y)
          : ramp(y, headCenter.y - 1.3 * ry, headCenter.y + 1.05 * ry);

      if (hasSplitCrown) {
        const scaleX = Math.max(0.76, 1 - 0.14 * aX);
        const shiftX = (0.215 * yawMult + tipLead * lockDepth) * faceW * tX;
        const nx = headCenter.x + (dx * (1 - top) + (dx * scaleX + shiftX) * top);
        // Rigid commercial pitch glide: ZERO vertical stretching (sY = 1.000)!
        const ny = headCenter.y + dy + asymPitchDy(tY, 0.08, 0.195) * top;
        return [nx, ny];
      }

      // Fallback when front_hair is unsplit (tiny test assets)
      const turnDir = tX >= 0 ? 1 : -1;
      const w = Math.max(-1.35, Math.min(1.35, dx / (faceW * 0.58)));
      const sideCoord = w * turnDir;
      const farFade = ramp(sideCoord, -0.1, 1.15);
      const nearSide = ramp(-sideCoord, 0.1, 1.15);
      const baseShift = (0.205 * (1 - 0.62 * farFade) - 0.045 * nearSide) * yawMult * tX * faceW;
      const tipShift = tipLead * (1 - 0.5 * farFade) * tX * faceW * lockDepth;
      const nx = headCenter.x + (dx * (1 - top) + (dx + baseShift + tipShift) * top);
      const ny = headCenter.y + dy + asymPitchDy(tY, 0.055, 0.18) * top;
      return [nx, ny];
    });

  if (layers.some((l) => subpartKindOf(l) === 'hair_thickness')) {
    indices.frontThickness = warps.length;
    warps.push(makeFrontHairShell('WarpFrontThickness', 0.84, 0.015));
  }
  indices.depthFront = warps.length;
  warps.push(makeFrontHairShell('WarpDepthFront', 1.0, 0.03));

  // 8d. Discrete Forehead Headpiece / Bow (刘海蝴蝶结): exact Aiduo ArtMesh109 rigid orbital glide!
  // Zero vertical stretch (sY = 1.000), orbits across locked hair_crown (+25% X, sX=0.86, UP -8%, DN +21%)!
  if (layers.some((l) => subpartKindOf(l) === 'headpiece')) {
    indices.headpiece = warps.length;
    warps.push(
      makeWarp('WarpHeadpiece', indices.headRoll, 12, 10, yawPitchAxes, (x, y, ax, ay) => {
        const tX = normYaw(ax);
        const tY = normPitch(ay);
        const aX = Math.abs(tX);
        const dx = x - headCenter.x;
        const scaleX = Math.max(0.76, 1 - 0.14 * aX);
        const nx = headCenter.x + dx * scaleX + 0.25 * faceW * tX;
        const ny = y + asymPitchDy(tY, 0.08, 0.21);
        return [nx, ny];
      })
    );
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
        const ny = haloY + ly + asymPitchDy(tY, -0.03, 0.03);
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
  if (!followsHead(layer)) return indices.body;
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
  if ((sub === 'nose_l' || sub === 'nose_r') && indices.nose3d >= 0) return indices.nose3d;
  if (sub === 'hair_cast_shadow') return indices.depthFace;
  if (sub === 'hair_crown' && indices.hairCrown >= 0) return indices.hairCrown;
  if ((sub === 'side_hair_l' || sub === 'hairpin_l') && indices.sideHairL >= 0) return indices.sideHairL;
  if ((sub === 'side_hair_r' || sub === 'hairpin_r') && indices.sideHairR >= 0) return indices.sideHairR;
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
  const torso = ['X', 'Y', 'Z'].map((axis) => makeParam(`BodyAngle${axis}`, [-10, 0, 10]));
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
  const order = [
    ...head, blink.L, blink.R, ...gaze, brows.L, brows.R, ...mouth, ...torso, breath,
    front, frontY, sideHair, back, backY, earLPhys, earRPhys, eyePhysics,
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
      const lid = closed ? (closed.top + closed.bottom) / 2 : cy + 0.21 * h;
      const gazeMul = role.startsWith('eye_highlight_inner') ? 0.16 : role.startsWith('eye_iris') ? 0.11 : 0;
      return {
        axes: isClippedInner ? [blink[eye], ...gaze] : [blink[eye]],
        mask: isClippedInner && scleraIdx >= 0 ? scleraIdx : -1,
        opacity: (open) => (closed ? ramp(open, 0.1, 0.22) : 1),
        move: (x, y, open, gx = 0, gy = 0) => [
          x + w * gazeMul * gx,
          lid + (y - lid) * (0.06 + 0.94 * open) - h * gazeMul * gy,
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
      return {
        axes: mouth,
        mask: isInner && cavityIdx >= 0 ? cavityIdx : -1,
        opacity: (open) =>
          role === 'mouth_lip_upper' || role === 'mouth_lip_lower' ? 1 : ramp(open, 0.055, 0.15),
        move: (x, y, open, smile) => {
          const edge = Math.min(1, ((x - cx) / Math.max(1, w / 2)) ** 2);
          if (role === 'mouth_teeth') {
            return [cx + (x - cx) * (0.85 + 0.15 * smile), y - 0.06 * h * open];
          }
          if (role === 'mouth_tongue') {
            return [cx + (x - cx) * (0.8 + 0.2 * open), y + 0.12 * h * open - 0.05 * h * smile];
          }
          return [
            cx + (x - cx) * (0.68 + 0.32 * open + 0.2 * smile),
            cy - 0.08 * h * (1 - open) + (y - cy) * (0.08 + 0.92 * open) - 0.1 * h * smile * edge,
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
      return {
        axes: [skirt ? back : sideHair],
        move: (x, y, swing) => {
          const pivot = (part.pivot?.y ?? 0) * height;
          const weight = ramp(y, pivot > top && pivot < bottom ? pivot : top, bottom);
          return [x + h * 0.08 * swing * weight, y + (x - cx) * 0.034 * swing * weight];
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

  const meshes: ArtMesh[] = tiles.map(({ layer, page, x, y, width: tw, height: th }, index) => {
    const { part, left, top, right, bottom } = layer;
    const binding = bindingFor(layer, index);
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
      subKind === 'hair_cast_shadow' ? 'multiply' : 'normal';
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
