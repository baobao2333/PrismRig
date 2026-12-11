import type { AvatarLandmarks, AvatarModel, PhysicsState, RectNorm, RigParams, RigPart } from '../types/rig';

interface LoadedPartGPU {
  partId: string;
  role: RigPart['role'];
  imageUrl: string;
  texture: WebGLTexture;
  imgWidth: number;
  imgHeight: number;
  bounds: RectNorm;
  cols: number;
  rows: number;
  uvs: Float32Array;
  basePos: Float32Array;
  deformedPos: Float32Array;
  vertexAlphas: Float32Array;
  triIndices: Uint16Array;
  lineIndices: Uint16Array;
  posBuffer: WebGLBuffer;
  uvBuffer: WebGLBuffer;
  alphaBuffer: WebGLBuffer;
  triIndexBuffer: WebGLBuffer;
  lineIndexBuffer: WebGLBuffer;
}

export interface CameraTransform {
  panX: number; // Normalized canvas width offset
  panY: number; // Normalized canvas height offset
  zoom: number; // 0.5 .. 3.0
}

const VERT_SRC = `
  attribute vec2 a_pos;
  attribute vec2 a_uv;
  attribute float a_alpha;

  uniform vec2 u_resolution;
  uniform vec2 u_modelSize;
  uniform vec2 u_pan;
  uniform float u_zoom;

  varying vec2 v_uv;
  varying float v_alpha;

  void main() {
    // Convert normalized character coordinates [0..1] into centered pixel space
    float scale = min(u_resolution.x / u_modelSize.x, u_resolution.y / u_modelSize.y) * 0.92 * u_zoom;
    vec2 centered = (a_pos - vec2(0.5, 0.5)) * u_modelSize * scale;
    vec2 px = centered + u_resolution * 0.5 + u_pan * u_resolution;

    // Convert pixel space to WebGL clip space (-1..1, y-up)
    vec2 clip = (px / u_resolution) * 2.0 - 1.0;
    gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
    v_uv = a_uv;
    v_alpha = a_alpha;
  }
`;

const FRAG_SRC = `
  precision mediump float;
  uniform sampler2D u_tex;
  uniform sampler2D u_maskTex;
  uniform int u_useMask;
  uniform vec2 u_maskOffset;
  uniform float u_opacity;
  uniform int u_mode; // 0 = textured part, 1 = wireframe overlay, 2 = cheek blush glow
  uniform vec4 u_color;

  varying vec2 v_uv;
  varying float v_alpha;

  void main() {
    if (u_mode == 1) {
      gl_FragColor = vec4(u_color.rgb, u_color.a * v_alpha);
      return;
    }
    if (u_mode == 2) {
      float d = length(v_uv * 2.0 - 1.0);
      float glow = smoothstep(1.0, 0.0, d);
      glow = glow * glow;
      gl_FragColor = vec4(u_color.rgb, u_color.a * glow * u_opacity);
      return;
    }
    vec4 texColor = texture2D(u_tex, v_uv);
    float finalAlpha = texColor.a * u_opacity * v_alpha;
    if (u_useMask == 1) {
      vec2 maskUv = v_uv + u_maskOffset;
      float maskAlpha = texture2D(u_maskTex, maskUv).a;
      finalAlpha *= smoothstep(0.05, 0.28, maskAlpha);
    }
    if (finalAlpha < 0.004) discard;
    gl_FragColor = vec4(texColor.rgb, finalAlpha);
  }
`;

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function compileShader(gl: WebGLRenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error('Unable to create WebGL shader');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`Shader compile error: ${info}`);
  }
  return shader;
}

/**
 * Live2D 3x3 Quadratic Bezier Parent Warp Cage for the Head.
 * Keeps head_base, facial features, bangs, and accessories locked in one unified
 * deformation coordinate system so eyes/brows never detach from cheeks or bangs.
 */
interface HeadWarpCage {
  x0: number;
  y0: number;
  w: number;
  h: number;
  dx: Float32Array;
  dy: Float32Array;
}

function buildHeadWarpCage(
  lm: AvatarLandmarks,
  ax: number,
  ay: number,
  intensity: number
): HeadWarpCage {
  const Rx = Math.max(0.04, lm.faceRadius.rx);
  const Ry = Math.max(0.045, lm.faceRadius.ry);

  const cageRx = Rx * 1.68;
  const cageRyTop = Ry * 1.55;
  const cageRyBot = Ry * 1.25;

  const x0 = lm.headCenter.x - cageRx;
  const y0 = lm.headCenter.y - cageRyTop;
  const w = cageRx * 2;
  const h = cageRyTop + cageRyBot;

  // Live2D Synthesize-Corners damping: prevent X+Y diagonal extremes from stacking linearly
  const cornerDamp = 1.0 - 0.18 * Math.abs(ax * ay);
  const ex = ax * cornerDamp * intensity;
  const ey = ay * cornerDamp * intensity;

  const dx = new Float32Array(9);
  const dy = new Float32Array(9);

  const rowYawScale = [0.84, 1.0, 0.72];
  const rowPitchShift = [0.135, 0.21, 0.12];
  const rowPitchWidth = [-0.045, 0.0, 0.042];

  for (let row = 0; row < 3; row++) {
    const yawW = rowYawScale[row];
    for (let col = 0; col < 3; col++) {
      const idx = row * 3 + col;

      let colShiftX = 0;
      if (col === 1) {
        colShiftX = ex * 0.28 * Rx;
      } else {
        const isFar = (ex >= 0 && col === 2) || (ex < 0 && col === 0);
        colShiftX = isFar ? -ex * 0.045 * Rx : ex * 0.095 * Rx;
      }

      const colNorm = col - 1;
      const pitchTaperX = colNorm * ey * rowPitchWidth[row] * Rx;
      let shiftY = -ey * rowPitchShift[row] * Ry;

      if (col !== 1) {
        shiftY += ey * 0.025 * Ry;
      }

      if (row === 2 && col !== 1) {
        const isFar = (ex >= 0 && col === 2) || (ex < 0 && col === 0);
        shiftY += (isFar ? -0.025 : 0.015) * Math.abs(ex) * Ry;
      }

      dx[idx] = colShiftX * yawW + pitchTaperX;
      dy[idx] = shiftY;
    }
  }

  return { x0, y0, w, h, dx, dy };
}

function evalHeadWarpCage(
  cage: HeadWarpCage,
  x: number,
  y: number,
  outVec: [number, number]
): void {
  const uRaw = (x - cage.x0) / cage.w;
  const vRaw = (y - cage.y0) / cage.h;

  const u = Math.max(0, Math.min(1, uRaw));
  const v = Math.max(0, Math.min(1, vRaw));

  const du = uRaw < 0 ? -uRaw : uRaw > 1 ? uRaw - 1 : 0;
  const dv = vRaw < 0 ? -vRaw : vRaw > 1 ? vRaw - 1 : 0;
  const falloff = du === 0 && dv === 0 ? 1.0 : Math.exp(-(du * du * 0.55 + dv * dv * 0.42));

  const bu0 = (1 - u) * (1 - u);
  const bu1 = 2 * u * (1 - u);
  const bu2 = u * u;

  const bv0 = (1 - v) * (1 - v);
  const bv1 = 2 * v * (1 - v);
  const bv2 = v * v;

  const bu = [bu0, bu1, bu2];
  const bv = [bv0, bv1, bv2];

  let offX = 0;
  let offY = 0;
  for (let row = 0; row < 3; row++) {
    const wv = bv[row];
    const baseIdx = row * 3;
    for (let col = 0; col < 3; col++) {
      const weight = wv * bu[col];
      offX += weight * cage.dx[baseIdx + col];
      offY += weight * cage.dy[baseIdx + col];
    }
  }

  outVec[0] = offX * falloff;
  outVec[1] = offY * falloff;
}

/**
 * Aspect-correct 2D rotation around a pivot so non-square portraits (3:4, 9:16) never shear.
 */
function rotateIsotropic(
  x: number,
  y: number,
  px: number,
  py: number,
  cosA: number,
  sinA: number,
  aspect: number
): [number, number] {
  const rx = (x - px) * aspect;
  const ry = y - py;
  const nx = rx * cosA - ry * sinA;
  const ny = rx * sinA + ry * cosA;
  return [px + nx / aspect, py + ny];
}

/**
 * Exact 2D Euclidean rigid bone transform in pixel-aspect-corrected normalized coordinates.
 * Preserves bone lengths, widths, and internal angles 100% (det === 1, zero shear/squash).
 */
function applyRigidBone2D(
  x: number,
  y: number,
  pivLocalX: number,
  pivLocalY: number,
  pivWorldX: number,
  pivWorldY: number,
  angleRad: number,
  aspect: number
): [number, number] {
  const dx = (x - pivLocalX) * aspect;
  const dy = y - pivLocalY;
  const c = Math.cos(angleRad);
  const s = Math.sin(angleRad);
  return [pivWorldX + (dx * c - dy * s) / aspect, pivWorldY + (dx * s + dy * c)];
}

interface ArmFkChain {
  shRest: [number, number];
  elRest: [number, number];
  wrRest: [number, number];
  shWorld: [number, number];
  elWorld: [number, number];
  wrWorld: [number, number];
  thetaUpper: number;
  thetaFore: number;
  thetaHand: number;
}

interface FrameBodySkeleton {
  cx: number;
  shoulderY: number;
  bustY: number;
  waistJointY: number;
  ribcageBottomY: number;
  pelvisTopY: number;
  ankleY: number;
  torsoRx: number;
  tX: number;
  tZ: number;
  bow: number;
  leanBack: number;
  inhale: number;
  thetaRib: number;
  evalBody: (x: number, y: number, withChestBell: boolean) => [number, number];
  armL: ArmFkChain | null;
  armR: ArmFkChain | null;
}

function buildFrameBodySkeleton(
  model: AvatarModel,
  partBoundsLookup: (part: RigPart) => RectNorm,
  p: RigParams,
  aspect: number
): FrameBodySkeleton {
  const lm = model.landmarks;
  const Rx = Math.max(0.04, lm.faceRadius.rx);
  const Ry = Math.max(0.045, lm.faceRadius.ry);
  const cx = lm.headPivot.x;
  const shoulderY = lm.headPivot.y + Math.max(0.025, Ry * 0.45);
  const bustY = lm.bustCenter.y;
  const waistJointY = lm.bustCenter.y + Math.max(0.055, lm.bustCenter.h * 0.68);
  const lumbarHalf = Math.max(0.022, lm.bustCenter.h * 0.24);
  const ribcageBottomY = Math.max(shoulderY + 0.035, waistJointY - lumbarHalf);
  const pelvisTopY = Math.min(0.92, Math.max(ribcageBottomY + 0.04, waistJointY + lumbarHalf));
  const ankleY = Math.min(0.97, Math.max(pelvisTopY + 0.14, pelvisTopY + lm.bustCenter.h * 2.4));
  const torsoRx = Math.max(lm.bustCenter.w * 0.6, Rx * 1.45, 0.075);
  const bodyFaceWY = 2 * Rx * aspect;

  const tX = Math.max(-1, Math.min(1, p.bodyAngleX / 10.0));
  const rawBodyY = p.bodyAngleY ?? 0;
  const tY = rawBodyY >= 0 ? Math.min(1, rawBodyY / 10.0) : Math.max(-1, rawBodyY / 15.0);
  const tZ = Math.max(-1, Math.min(1, p.bodyAngleZ / 10.0));
  const bow = Math.max(0, -tY);
  const leanBack = Math.max(0, tY);
  const inhale = p.breath;

  const dxRib = tX * torsoRx * 0.085;
  const bowDrop = bow * Math.max(0.024, bodyFaceWY * 0.3);
  const backLift = leanBack * Math.max(0.013, bodyFaceWY * 0.14);
  const dyRib = bowDrop - backLift - 0.002 * inhale;
  const thetaRib = tZ * ((3.8 * Math.PI) / 180.0);

  const evalBody = (x: number, y: number, withChestBell: boolean): [number, number] => {
    const wRib = 1.0 - smoothstep(ribcageBottomY, pelvisTopY, y);
    const [rxOut, ryOut] = applyRigidBone2D(
      x,
      y,
      cx,
      pelvisTopY,
      cx + dxRib * wRib,
      pelvisTopY + dyRib * wRib,
      thetaRib * wRib,
      aspect
    );
    if (!withChestBell || inhale <= 1e-5) return [rxOut, ryOut];
    const chestBell = Math.exp(-(((y - bustY) / Math.max(0.07, lm.bustCenter.h * 0.85)) ** 2)) * wRib;
    return [rxOut + (x - cx) * 0.012 * chestBell * inhale, ryOut - 0.0018 * chestBell * inhale];
  };

  const solveArmSide = (isLeft: boolean): ArmFkChain | null => {
    const sideSign = isLeft ? -1 : 1;
    const upperRole = isLeft ? 'arm_upper_l' : 'arm_upper_r';
    const foreRole = isLeft ? 'arm_forearm_l' : 'arm_forearm_r';
    const handRole = isLeft ? 'hand_l' : 'hand_r';
    const wholeRole = isLeft ? 'arm_l' : 'arm_r';

    const upperPart = model.parts.find((pt) => pt.visible && pt.followHead <= 0.1 && pt.role === upperRole);
    const forePart = model.parts.find((pt) => pt.visible && pt.followHead <= 0.1 && pt.role === foreRole);
    const handPart = model.parts.find((pt) => pt.visible && pt.followHead <= 0.1 && pt.role === handRole);
    const wholePart = model.parts.find((pt) => pt.visible && pt.followHead <= 0.1 && !pt.rigid && pt.role === wholeRole);

    if (!upperPart && !forePart && !handPart && !wholePart) return null;

    const boxOf = (pt: RigPart) => {
      const b = partBoundsLookup(pt);
      return { l: b.x, r: b.x + b.w, t: b.y, b: b.y + b.h };
    };

    let shRest: [number, number];
    let elRest: [number, number];
    let wrRest: [number, number];

    if (upperPart) {
      const u = boxOf(upperPart);
      shRest = [
        isLeft ? u.l + (u.r - u.l) * 0.72 : u.l + (u.r - u.l) * 0.28,
        Math.min(ribcageBottomY - 0.005, u.t + (u.b - u.t) * 0.14),
      ];
      if (forePart) {
        const f = boxOf(forePart);
        const ovL = Math.max(u.l, f.l);
        const ovR = Math.min(u.r, f.r);
        const ovT = Math.max(u.t, f.t);
        const ovB = Math.min(u.b, f.b);
        elRest = [
          ovR > ovL ? (ovL + ovR) * 0.5 : (u.l + u.r) * 0.5,
          ovB > ovT ? (ovT + ovB) * 0.5 : u.b - (u.b - u.t) * 0.08,
        ];
        if (handPart) {
          const h = boxOf(handPart);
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
      const a = wholePart
        ? boxOf(wholePart)
        : { l: cx + sideSign * 0.08, r: cx + sideSign * 0.18, t: shoulderY, b: pelvisTopY };
      shRest = [
        isLeft ? a.l + (a.r - a.l) * 0.78 : a.l + (a.r - a.l) * 0.22,
        Math.min(ribcageBottomY - 0.005, a.t + (a.b - a.t) * 0.1),
      ];
      elRest = [(a.l + a.r) * 0.5, a.t + (a.b - a.t) * 0.5];
      wrRest = [isLeft ? a.l + (a.r - a.l) * 0.25 : a.l + (a.r - a.l) * 0.75, a.t + (a.b - a.t) * 0.85];
    }

    const shWorld = evalBody(shRest[0], shRest[1], true);
    const thetaUpper = thetaRib * 0.3 + ((-sideSign * bow * 1.4 + tX * 1.2) * Math.PI) / 180.0;
    const elWorld = applyRigidBone2D(elRest[0], elRest[1], shRest[0], shRest[1], shWorld[0], shWorld[1], thetaUpper, aspect);
    const thetaFore = thetaUpper - thetaRib * 0.15 + ((-sideSign * bow * 1.8) * Math.PI) / 180.0;
    const wrWorld = applyRigidBone2D(wrRest[0], wrRest[1], elRest[0], elRest[1], elWorld[0], elWorld[1], thetaFore, aspect);
    const thetaHand = thetaFore + ((-sideSign * bow * 0.6) * Math.PI) / 180.0;

    return { shRest, elRest, wrRest, shWorld, elWorld, wrWorld, thetaUpper, thetaFore, thetaHand };
  };

  return {
    cx,
    shoulderY,
    bustY,
    waistJointY,
    ribcageBottomY,
    pelvisTopY,
    ankleY,
    torsoRx,
    tX,
    tZ,
    bow,
    leanBack,
    inhale,
    thetaRib,
    evalBody,
    armL: solveArmSide(true),
    armR: solveArmSide(false),
  };
}

/**
 * Compute tight alpha bounding box and non-empty cell occupancy so the ArtMesh
 * hugs painted Live2D parts tightly (making deformation & wireframe display crisp).
 */
function analyzePartTexture(
  img: HTMLImageElement,
  cols: number,
  rows: number
): { bounds: RectNorm; activeCells: Uint8Array } {
  const sampleW = 192;
  const sampleH = Math.max(64, Math.round((img.height / Math.max(1, img.width)) * sampleW));
  const c = document.createElement('canvas');
  c.width = sampleW;
  c.height = sampleH;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    return {
      bounds: { x: 0, y: 0, w: 1, h: 1 },
      activeCells: new Uint8Array(cols * rows).fill(1),
    };
  }
  ctx.clearRect(0, 0, sampleW, sampleH);
  ctx.drawImage(img, 0, 0, sampleW, sampleH);
  const data = ctx.getImageData(0, 0, sampleW, sampleH).data;

  let minX = sampleW;
  let minY = sampleH;
  let maxX = 0;
  let maxY = 0;
  let found = false;

  for (let y = 0; y < sampleH; y++) {
    for (let x = 0; x < sampleW; x++) {
      const a = data[(y * sampleW + x) * 4 + 3];
      if (a > 12) {
        found = true;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (!found) {
    return {
      bounds: { x: 0, y: 0, w: 1, h: 1 },
      activeCells: new Uint8Array(cols * rows),
    };
  }

  const padX = Math.max(2, Math.round(sampleW * 0.015));
  const padY = Math.max(2, Math.round(sampleH * 0.015));
  minX = Math.max(0, minX - padX);
  minY = Math.max(0, minY - padY);
  maxX = Math.min(sampleW - 1, maxX + padX);
  maxY = Math.min(sampleH - 1, maxY + padY);

  const bounds: RectNorm = {
    x: minX / sampleW,
    y: minY / sampleH,
    w: Math.max(0.02, (maxX - minX + 1) / sampleW),
    h: Math.max(0.02, (maxY - minY + 1) / sampleH),
  };

  const rawCells = new Uint8Array(cols * rows);
  for (let r = 0; r < rows; r++) {
    const sy0 = Math.floor((bounds.y + (r / rows) * bounds.h) * sampleH);
    const sy1 = Math.min(sampleH, Math.ceil((bounds.y + ((r + 1) / rows) * bounds.h) * sampleH));
    for (let col = 0; col < cols; col++) {
      const sx0 = Math.floor((bounds.x + (col / cols) * bounds.w) * sampleW);
      const sx1 = Math.min(sampleW, Math.ceil((bounds.x + ((col + 1) / cols) * bounds.w) * sampleW));
      let hasPixel = false;
      for (let py = sy0; py < sy1 && !hasPixel; py++) {
        for (let px = sx0; px < sx1; px++) {
          if (data[(py * sampleW + px) * 4 + 3] > 8) {
            hasPixel = true;
            break;
          }
        }
      }
      if (hasPixel) rawCells[r * cols + col] = 1;
    }
  }

  const activeCells = new Uint8Array(cols * rows);
  for (let r = 0; r < rows; r++) {
    for (let col = 0; col < cols; col++) {
      let on = 0;
      for (let dr = -1; dr <= 1 && !on; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
          const nr = r + dr;
          const nc = col + dc;
          if (nr >= 0 && nr < rows && nc >= 0 && nc < cols && rawCells[nr * cols + nc]) {
            on = 1;
            break;
          }
        }
      }
      activeCells[r * cols + col] = on;
    }
  }

  return { bounds, activeCells };
}

export class Live2DWebGLRenderer {
  private canvas: HTMLCanvasElement;
  private gl: WebGLRenderingContext;
  private program: WebGLProgram;
  private locPos: number;
  private locUv: number;
  private locAlpha: number;
  private uResolution: WebGLUniformLocation | null;
  private uModelSize: WebGLUniformLocation | null;
  private uPan: WebGLUniformLocation | null;
  private uZoom: WebGLUniformLocation | null;
  private uOpacity: WebGLUniformLocation | null;
  private uMode: WebGLUniformLocation | null;
  private uColor: WebGLUniformLocation | null;
  private uTex: WebGLUniformLocation | null;
  private uMaskTex: WebGLUniformLocation | null;
  private uUseMask: WebGLUniformLocation | null;
  private uMaskOffset: WebGLUniformLocation | null;

  private partCache = new Map<string, LoadedPartGPU>();
  private loadingKeys = new Set<string>();

  private blushPosBuf: WebGLBuffer;
  private blushUvBuf: WebGLBuffer;
  private blushAlphaBuf: WebGLBuffer;
  private blushIdxBuf: WebGLBuffer;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;
    const gl = canvas.getContext('webgl', {
      alpha: true,
      premultipliedAlpha: false,
      antialias: true,
      preserveDrawingBuffer: false,
    });
    if (!gl) {
      throw new Error('WebGL is not supported in this browser.');
    }
    this.gl = gl;

    const vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
    const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
    const program = gl.createProgram()!;
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(`Program link error: ${gl.getProgramInfoLog(program)}`);
    }
    this.program = program;
    gl.useProgram(program);

    this.locPos = gl.getAttribLocation(program, 'a_pos');
    this.locUv = gl.getAttribLocation(program, 'a_uv');
    this.locAlpha = gl.getAttribLocation(program, 'a_alpha');

    this.uResolution = gl.getUniformLocation(program, 'u_resolution');
    this.uModelSize = gl.getUniformLocation(program, 'u_modelSize');
    this.uPan = gl.getUniformLocation(program, 'u_pan');
    this.uZoom = gl.getUniformLocation(program, 'u_zoom');
    this.uOpacity = gl.getUniformLocation(program, 'u_opacity');
    this.uMode = gl.getUniformLocation(program, 'u_mode');
    this.uColor = gl.getUniformLocation(program, 'u_color');
    this.uTex = gl.getUniformLocation(program, 'u_tex');
    this.uMaskTex = gl.getUniformLocation(program, 'u_maskTex');
    this.uUseMask = gl.getUniformLocation(program, 'u_useMask');
    this.uMaskOffset = gl.getUniformLocation(program, 'u_maskOffset');

    this.blushPosBuf = gl.createBuffer()!;
    this.blushUvBuf = gl.createBuffer()!;
    this.blushAlphaBuf = gl.createBuffer()!;
    this.blushIdxBuf = gl.createBuffer()!;

    gl.bindBuffer(gl.ARRAY_BUFFER, this.blushUvBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.blushAlphaBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.blushIdxBuf);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array([0, 1, 2, 1, 3, 2]), gl.STATIC_DRAW);

    gl.enable(gl.BLEND);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }

  public syncParts(parts: RigPart[]): void {
    const neededKeys = new Set(parts.map((p) => `${p.id}::${p.imageUrl}`));

    for (const [key, gpu] of this.partCache.entries()) {
      if (!neededKeys.has(key)) {
        this.disposePartGPU(gpu);
        this.partCache.delete(key);
      }
    }

    for (const part of parts) {
      const key = `${part.id}::${part.imageUrl}`;
      if (this.partCache.has(key) || this.loadingKeys.has(key)) continue;
      this.loadingKeys.add(key);

      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        this.loadingKeys.delete(key);
        const gpu = this.createPartGPU(part, img);
        this.partCache.set(key, gpu);
      };
      img.onerror = () => {
        this.loadingKeys.delete(key);
      };
      img.src = part.imageUrl;
    }
  }

  private createPartGPU(part: RigPart, img: HTMLImageElement): LoadedPartGPU {
    const gl = this.gl;
    const cols = Math.max(4, Math.min(28, part.meshCols || 14));
    const rows = Math.max(4, Math.min(28, part.meshRows || 14));
    const { bounds, activeCells } = analyzePartTexture(img, cols, rows);

    const numVerts = (cols + 1) * (rows + 1);
    const basePos = new Float32Array(numVerts * 2);
    const deformedPos = new Float32Array(numVerts * 2);
    const uvs = new Float32Array(numVerts * 2);
    const vertexAlphas = new Float32Array(numVerts);
    vertexAlphas.fill(1.0);

    let vi = 0;
    for (let r = 0; r <= rows; r++) {
      const v = bounds.y + (r / rows) * bounds.h;
      for (let c = 0; c <= cols; c++) {
        const u = bounds.x + (c / cols) * bounds.w;
        basePos[vi * 2] = u;
        basePos[vi * 2 + 1] = v;
        deformedPos[vi * 2] = u;
        deformedPos[vi * 2 + 1] = v;
        uvs[vi * 2] = u;
        uvs[vi * 2 + 1] = v;
        vi++;
      }
    }

    const triList: number[] = [];
    const lineList: number[] = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        if (!activeCells[r * cols + c]) continue;
        const tl = r * (cols + 1) + c;
        const tr = tl + 1;
        const bl = (r + 1) * (cols + 1) + c;
        const br = bl + 1;
        triList.push(tl, tr, bl, tr, br, bl);
        lineList.push(tl, tr, tr, br, br, bl, bl, tl, tl, br);
      }
    }

    const texture = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);

    const posBuffer = gl.createBuffer()!;
    const uvBuffer = gl.createBuffer()!;
    const alphaBuffer = gl.createBuffer()!;
    const triIndexBuffer = gl.createBuffer()!;
    const lineIndexBuffer = gl.createBuffer()!;

    gl.bindBuffer(gl.ARRAY_BUFFER, uvBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, uvs, gl.STATIC_DRAW);

    const triIndices = new Uint16Array(triList);
    const lineIndices = new Uint16Array(lineList);

    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, triIndexBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, triIndices, gl.STATIC_DRAW);

    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, lineIndexBuffer);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, lineIndices, gl.STATIC_DRAW);

    return {
      partId: part.id,
      role: part.role,
      imageUrl: part.imageUrl,
      texture,
      imgWidth: img.naturalWidth || 864,
      imgHeight: img.naturalHeight || 1152,
      bounds,
      cols,
      rows,
      uvs,
      basePos,
      deformedPos,
      vertexAlphas,
      triIndices,
      lineIndices,
      posBuffer,
      uvBuffer,
      alphaBuffer,
      triIndexBuffer,
      lineIndexBuffer,
    };
  }

  private disposePartGPU(gpu: LoadedPartGPU): void {
    const gl = this.gl;
    gl.deleteTexture(gpu.texture);
    gl.deleteBuffer(gpu.posBuffer);
    gl.deleteBuffer(gpu.uvBuffer);
    gl.deleteBuffer(gpu.alphaBuffer);
    gl.deleteBuffer(gpu.triIndexBuffer);
    gl.deleteBuffer(gpu.lineIndexBuffer);
  }

  public resize(width: number, height: number, dpr: number): void {
    const targetW = Math.max(1, Math.round(width * dpr));
    const targetH = Math.max(1, Math.round(height * dpr));
    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
    }
    this.gl.viewport(0, 0, targetW, targetH);
  }

  public render(
    model: AvatarModel,
    params: RigParams,
    physics: PhysicsState,
    camera: CameraTransform,
    options: { showMesh: boolean; highlightedPartId: string | null }
  ): void {
    const gl = this.gl;
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(this.program);

    const w = this.canvas.width;
    const h = this.canvas.height;
    const mw = model.width || 864;
    const mh = model.height || 1152;
    const aspect = mw / Math.max(1, mh);

    gl.uniform2f(this.uResolution, w, h);
    gl.uniform2f(this.uModelSize, mw, mh);
    gl.uniform2f(this.uPan, camera.panX, camera.panY);
    gl.uniform1f(this.uZoom, camera.zoom);
    gl.uniform1i(this.uTex, 0);
    gl.uniform1i(this.uMaskTex, 1);

    gl.enableVertexAttribArray(this.locPos);
    gl.enableVertexAttribArray(this.locUv);
    gl.enableVertexAttribArray(this.locAlpha);

    // Lookup sclera textures for Live2D Clipping Mask (eye_l_pupil -> eye_l, eye_r_pupil -> eye_r)
    let eyeLTex: WebGLTexture | null = null;
    let eyeRTex: WebGLTexture | null = null;
    for (const gpu of this.partCache.values()) {
      if (gpu.role === 'eye_l') eyeLTex = gpu.texture;
      else if (gpu.role === 'eye_r') eyeRTex = gpu.texture;
    }

    // Build unified Atelier 3x3 Live2D Parent Warp Cage (restrained, zero-distortion head curve)
    const ax = params.angleX / 30.0;
    const ay = params.angleY / 30.0;
    const headCage = buildHeadWarpCage(model.landmarks, ax, ay, 0.62);
    const bodySkel = buildFrameBodySkeleton(
      model,
      (pt) => this.partCache.get(`${pt.id}::${pt.imageUrl}`)?.bounds ?? pt.bounds,
      params,
      aspect
    );

    const sortedParts = [...model.parts].sort((a, b) => a.zIndex - b.zIndex);
    let blushDrawn = false;

    for (const part of sortedParts) {
      const shouldDrawBlush =
        model.createdWith === 'local-smart' ? params.cheekBlush > 0.25 : params.cheekBlush > 0.02;
      if (!blushDrawn && part.zIndex > 45 && shouldDrawBlush) {
        this.drawCheekBlush(model.landmarks, params, physics, headCage, bodySkel, aspect);
        blushDrawn = true;
      }

      if (!part.visible || part.opacity <= 0.005) continue;

      const key = `${part.id}::${part.imageUrl}`;
      const gpu = this.partCache.get(key);
      if (!gpu || gpu.triIndices.length === 0) continue;

      const { opacity: partOpacity, maskOffset } = this.computePartDeformation(
        gpu,
        part,
        model.landmarks,
        params,
        physics,
        headCage,
        bodySkel,
        aspect
      );
      if (partOpacity <= 0.004) continue;

      gl.bindBuffer(gl.ARRAY_BUFFER, gpu.posBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, gpu.deformedPos, gl.DYNAMIC_DRAW);
      gl.vertexAttribPointer(this.locPos, 2, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, gpu.uvBuffer);
      gl.vertexAttribPointer(this.locUv, 2, gl.FLOAT, false, 0, 0);

      gl.bindBuffer(gl.ARRAY_BUFFER, gpu.alphaBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, gpu.vertexAlphas, gl.DYNAMIC_DRAW);
      gl.vertexAttribPointer(this.locAlpha, 1, gl.FLOAT, false, 0, 0);

      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, gpu.texture);

      // Clip pupils cleanly inside sclera alpha mask (Live2D ID Clipping Mask)
      const useMask =
        (part.role === 'eye_l_pupil' && eyeLTex !== null) ||
        (part.role === 'eye_r_pupil' && eyeRTex !== null);

      if (useMask) {
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_2D, part.role === 'eye_l_pupil' ? eyeLTex : eyeRTex);
        gl.uniform1i(this.uUseMask, 1);
        gl.uniform2f(this.uMaskOffset, maskOffset[0], maskOffset[1]);
      } else {
        gl.uniform1i(this.uUseMask, 0);
        gl.uniform2f(this.uMaskOffset, 0, 0);
      }

      gl.uniform1i(this.uMode, 0);
      gl.uniform1f(this.uOpacity, partOpacity);
      if (part.blendMode === 'multiply') {
        gl.blendFuncSeparate(gl.DST_COLOR, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE);
      } else if (part.blendMode === 'additive') {
        gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE, gl.ZERO, gl.ONE);
      }
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gpu.triIndexBuffer);
      gl.drawElements(gl.TRIANGLES, gpu.triIndices.length, gl.UNSIGNED_SHORT, 0);
      if (part.blendMode === 'multiply' || part.blendMode === 'additive') {
        gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      }

      const isHighlighted = options.highlightedPartId === part.id;
      if (options.showMesh || isHighlighted) {
        gl.uniform1i(this.uUseMask, 0);
        gl.uniform1i(this.uMode, 1);
        gl.uniform1f(this.uOpacity, 1.0);
        if (isHighlighted) {
          gl.uniform4f(this.uColor, 0.91, 0.36, 0.16, 0.85);
        } else if (part.depth < -0.25) {
          gl.uniform4f(this.uColor, 0.05, 0.58, 0.53, 0.36);
        } else if (part.role === 'body') {
          gl.uniform4f(this.uColor, 0.85, 0.39, 0.18, 0.34);
        } else {
          gl.uniform4f(this.uColor, 0.15, 0.31, 0.86, 0.42);
        }
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gpu.lineIndexBuffer);
        gl.drawElements(gl.LINES, gpu.lineIndices.length, gl.UNSIGNED_SHORT, 0);
      }
    }

    const shouldDrawBlushEnd =
      model.createdWith === 'local-smart' ? params.cheekBlush > 0.25 : params.cheekBlush > 0.02;
    if (!blushDrawn && shouldDrawBlushEnd) {
      this.drawCheekBlush(model.landmarks, params, physics, headCage, bodySkel, aspect);
    }
  }

  /**
   * Core Live2D ArtMesh vertex deformer (Unified 3x3 Head Cage + True FK Rigid Body & Limb Skeleton).
   */
  private computePartDeformation(
    gpu: LoadedPartGPU,
    part: RigPart,
    lm: AvatarLandmarks,
    p: RigParams,
    phys: PhysicsState,
    headCage: HeadWarpCage,
    bodySkel: FrameBodySkeleton,
    aspect: number
  ): { opacity: number; maskOffset: [number, number] } {
    const base = gpu.basePos;
    const out = gpu.deformedPos;
    const vAlpha = gpu.vertexAlphas;
    const count = base.length / 2;

    const ax = p.angleX / 30.0;
    const ay = p.angleY / 30.0;
    const azRad = ((p.angleZ * Math.PI) / 180.0) * 0.78;

    const headBlend = part.followHead;
    const sinH = Math.sin(azRad * headBlend);
    const cosH = Math.cos(azRad * headBlend);

    let hairAngle = 0;
    let isSkirt = false;
    if (part.role === 'twin_tail_l') hairAngle = phys.hairL.angle;
    else if (part.role === 'twin_tail_r') hairAngle = phys.hairR.angle;
    else if (part.role === 'front_hair') hairAngle = phys.bangs.angle;
    else if (part.role === 'back_hair') hairAngle = phys.backHair.angle;
    else if (part.role === 'accessory') hairAngle = phys.accessory.angle;
    else if (part.role === 'skirt_front') {
      hairAngle = phys.skirtFront.angle;
      isSkirt = true;
    } else if (part.role === 'skirt_back') {
      hairAngle = phys.skirtBack.angle;
      isSkirt = true;
    }

    let layerOpacity = part.opacity;
    if (part.toggleParam) {
      const toggleVal = p.toggleValues?.[part.toggleParam] ?? part.toggleDefault ?? 0;
      layerOpacity *= Math.max(0, Math.min(1, toggleVal));
    }
    if (part.hideOnToggleParams?.length) {
      for (const hid of part.hideOnToggleParams) {
        const hv = p.toggleValues?.[hid] ?? 0;
        layerOpacity *= 1.0 - Math.max(0, Math.min(1, hv));
      }
    }
    if (part.role === 'mouth') {
      layerOpacity *= 1.0 - smoothstep(0.05, 0.15, p.mouthOpenY);
    } else if (part.role === 'mouth_open') {
      layerOpacity *= smoothstep(0.1, 0.24, p.mouthOpenY);
    } else if (part.role === 'eye_l_pupil') {
      layerOpacity *= smoothstep(0.12, 0.3, p.eyeLOpen);
    } else if (part.role === 'eye_r_pupil') {
      layerOpacity *= smoothstep(0.12, 0.3, p.eyeROpen);
    } else if (part.role === 'eye_l') {
      layerOpacity *= smoothstep(0.03, 0.22, p.eyeLOpen);
    } else if (part.role === 'eye_r') {
      layerOpacity *= smoothstep(0.03, 0.22, p.eyeROpen);
    }

    if (layerOpacity <= 0.004) return { opacity: 0, maskOffset: [0, 0] };

    const bounceY = phys.bounce.offsetY * 0.042;
    const bounceSquash = 1.0 + phys.bounce.offsetY * 0.032;
    const headScale = Math.max(0.28, Math.min(1.25, lm.faceRadius.rx / 0.15));
    const neckRadiusX = Math.max(0.035, lm.faceRadius.rx * 1.15);
    const neckRadiusY = Math.max(0.04, lm.faceRadius.ry * 0.95);

    // Subtle upper-eyelid follow when looking down (authentic VTuber / anime lobby softness)
    const lidFollowDown = Math.max(0, -p.eyeBallY) * 0.14;
    const effEyeLOpen = Math.max(0, p.eyeLOpen * (1 - lidFollowDown));
    const effEyeROpen = Math.max(0, p.eyeROpen * (1 - lidFollowDown));

    // Lively gaze tracking protected inside sclera by WebGL Clipping Mask
    let maskOffset: [number, number] = [0, 0];
    if (part.role === 'eye_l_pupil') {
      maskOffset = [p.eyeBallX * lm.leftEye.w * 0.17, -p.eyeBallY * lm.leftEye.h * 0.13];
    } else if (part.role === 'eye_r_pupil') {
      maskOffset = [p.eyeBallX * lm.rightEye.w * 0.17, -p.eyeBallY * lm.rightEye.h * 0.13];
    }

    const cageDelta: [number, number] = [0, 0];
    const Rx = Math.max(0.04, lm.faceRadius.rx);
    const Ry = Math.max(0.045, lm.faceRadius.ry);
    const cornerDamp = 1.0 - 0.18 * Math.abs(ax * ay);

    const isFaceFeature =
      part.role === 'eye_l' ||
      part.role === 'eye_r' ||
      part.role === 'eye_l_pupil' ||
      part.role === 'eye_r_pupil' ||
      part.role === 'eye_closed' ||
      part.role === 'eyebrows' ||
      part.role === 'mouth' ||
      part.role === 'mouth_open';

    for (let i = 0; i < count; i++) {
      const ux = base[i * 2];
      const uy = base[i * 2 + 1];
      let x = ux;
      let y = uy;
      let alphaMul = 1.0;

      // 1) Local part expression deformations (in head-local space before warp cage)
      if (part.role === 'eye_l') {
        const ey = lm.leftEye.y + lm.leftEye.h * 0.14;
        const openScale = 0.08 + 0.92 * effEyeLOpen;
        y = ey + (y - ey) * openScale;
      } else if (part.role === 'eye_r') {
        const ey = lm.rightEye.y + lm.rightEye.h * 0.14;
        const openScale = 0.08 + 0.92 * effEyeROpen;
        y = ey + (y - ey) * openScale;
      } else if (part.role === 'eye_l_pupil') {
        const ey = lm.leftEye.y + lm.leftEye.h * 0.14;
        const openScale = 0.08 + 0.92 * effEyeLOpen;
        x += maskOffset[0];
        y = ey + (y + maskOffset[1] - ey) * openScale;
      } else if (part.role === 'eye_r_pupil') {
        const ey = lm.rightEye.y + lm.rightEye.h * 0.14;
        const openScale = 0.08 + 0.92 * effEyeROpen;
        x += maskOffset[0];
        y = ey + (y + maskOffset[1] - ey) * openScale;
      } else if (part.role === 'eye_closed') {
        const isLeft = ux < lm.headCenter.x;
        const openVal = isLeft ? p.eyeLOpen : p.eyeROpen;
        alphaMul = 1.0 - smoothstep(0.06, 0.34, openVal);
        y += (1.0 - openVal) * 0.003 * headScale;
      } else if (part.role === 'eyebrows') {
        const isLeft = ux < lm.headCenter.x;
        const browCenter = isLeft ? lm.leftBrow : lm.rightBrow;
        const localX = ux - browCenter.x;
        y -= p.browY * 0.014 * headScale;
        const tiltSlope = p.browY * 0.18 * (isLeft ? -1 : 1);
        y += localX * tiltSlope;
      } else if (part.role === 'mouth_open') {
        const my = lm.mouth.y;
        const openT = smoothstep(0.1, 1.0, p.mouthOpenY);
        const scaleY = 0.48 + 0.68 * openT;
        const scaleX = 0.92 + 0.14 * openT;
        x = lm.mouth.x + (x - lm.mouth.x) * scaleX;
        y = my + (y - my) * scaleY;
      } else if (part.role === 'mouth') {
        y += p.mouthOpenY * 0.002 * headScale;
      }

      // 2) Hair, Skirt & Accessory spring-damper pendulum bend (skipped for rigid torso ornaments!)
      if (!part.rigid && part.physicsWeight > 0.01 && (Math.abs(hairAngle) > 0.0001 || (isSkirt && p.wind > 0.04))) {
        const dyRoot = Math.max(0, y - part.pivot.y);
        const span = Math.max(0.22, (isSkirt ? 0.94 : 0.85) - part.pivot.y);
        const tLen = Math.min(1.28, dyRoot / span);
        const bend = tLen * tLen;

        if (isSkirt) {
          const sideDist = x - part.pivot.x;
          const phaseOff = part.role === 'skirt_back' ? 1.4 : 0.0;
          const hemWaveX =
            Math.sin(phys.windPhase * 2.1 + x * 11.0 + y * 5.0 + phaseOff) *
            (0.0045 + 0.009 * p.wind) *
            bend;
          const hemWaveY =
            Math.cos(phys.windPhase * 2.4 + x * 9.5 + phaseOff) *
            (0.0022 + 0.0045 * p.wind) *
            bend;
          const flare = (Math.abs(hairAngle) * 0.045 + Math.max(0, -phys.bounce.velY) * 0.025) * bend;
          x += (hairAngle * 0.072 * bend + hemWaveX + sideDist * flare) * part.physicsWeight;
          y += (-Math.abs(hairAngle) * 0.014 * bend + hemWaveY) * part.physicsWeight;
        } else {
          const swayScale = 0.45 + 0.55 * headScale;
          const windRipple =
            p.wind > 0.05
              ? Math.sin(phys.windPhase * 1.9 + y * 9.0 + (part.role === 'twin_tail_r' ? 1.1 : 0)) *
                0.0045 *
                p.wind *
                bend *
                swayScale
              : 0;
          x += (hairAngle * 0.095 * bend * swayScale + windRipple) * part.physicsWeight;
          y -= Math.abs(hairAngle) * 0.016 * bend * swayScale * part.physicsWeight;
        }
      }

      // 3) Unified Live2D 3x3 Parent Warp Cage + Calibrated Micro-Parallax + Isotropic Head Roll
      if (headBlend > 0.001) {
        evalHeadWarpCage(headCage, x, y, cageDelta);
        x += cageDelta[0] * headBlend;
        y += cageDelta[1] * headBlend;

        const microScale = 0.55;
        if (part.role === 'front_hair' || part.role === 'accessory') {
          x += ax * 0.055 * Rx * cornerDamp * microScale * headBlend;
          y += -ay * 0.032 * Ry * cornerDamp * microScale * headBlend;
        } else if (part.role === 'back_hair') {
          const upperWeight = smoothstep(lm.headPivot.y + 0.35, lm.headCenter.y - 0.02, uy);
          x -= ax * 0.17 * Rx * cornerDamp * microScale * (0.35 + 0.65 * upperWeight);
          y += ay * 0.09 * Ry * cornerDamp * microScale * upperWeight;
        } else if (isFaceFeature) {
          x += ax * 0.028 * Rx * cornerDamp * microScale * headBlend;
          y += -ay * 0.018 * Ry * cornerDamp * microScale * headBlend;
        }

        const [rx, ry] = rotateIsotropic(x, y, lm.headPivot.x, lm.headPivot.y, cosH, sinH, aspect);
        x = rx;
        y = ry;
      }

      // 4) Forward-Kinematics (FK) Rigid Limb & Torso Skeletal Hierarchy (四肢与躯干刚性骨骼规范)
      const role = part.role;
      if (headBlend <= 0.001 && (role === 'leg_l' || role === 'leg_r')) {
        // Rigid Left/Right Leg Bone: 100% stationary isometric leg bone anchored at pelvis (0% squash, 0% bend)
        x = ux;
        y = uy;
      } else if (
        headBlend <= 0.001 &&
        (role === 'arm_upper_l' || role === 'arm_forearm_l' || role === 'hand_l' ||
         role === 'arm_upper_r' || role === 'arm_forearm_r' || role === 'hand_r')
      ) {
        const isLeftArm = role.endsWith('_l');
        const fk = isLeftArm ? bodySkel.armL : bodySkel.armR;
        if (fk) {
          if (role === 'arm_upper_l' || role === 'arm_upper_r') {
            [x, y] = applyRigidBone2D(ux, uy, fk.shRest[0], fk.shRest[1], fk.shWorld[0], fk.shWorld[1], fk.thetaUpper, aspect);
          } else if (role === 'arm_forearm_l' || role === 'arm_forearm_r') {
            [x, y] = applyRigidBone2D(ux, uy, fk.elRest[0], fk.elRest[1], fk.elWorld[0], fk.elWorld[1], fk.thetaFore, aspect);
          } else {
            [x, y] = applyRigidBone2D(ux, uy, fk.wrRest[0], fk.wrRest[1], fk.wrWorld[0], fk.wrWorld[1], fk.thetaHand, aspect);
          }
        }
      } else if (headBlend <= 0.001 && !part.rigid && (role === 'arm_l' || role === 'arm_r')) {
        const fk = role === 'arm_l' ? bodySkel.armL : bodySkel.armR;
        if (fk) {
          const wFore = smoothstep(fk.elRest[1] - 0.018, fk.elRest[1] + 0.018, uy);
          const [uxOut, uyOut] = applyRigidBone2D(ux, uy, fk.shRest[0], fk.shRest[1], fk.shWorld[0], fk.shWorld[1], fk.thetaUpper, aspect);
          if (wFore <= 1e-4) {
            x = uxOut;
            y = uyOut;
          } else {
            const [fxOut, fyOut] = applyRigidBone2D(ux, uy, fk.elRest[0], fk.elRest[1], fk.elWorld[0], fk.elWorld[1], fk.thetaFore, aspect);
            x = uxOut + (fxOut - uxOut) * wFore;
            y = uyOut + (fyOut - uyOut) * wFore;
          }
        }
      } else if (headBlend <= 0.001 && part.rigid) {
        // Rigid Torso Ornament (brooch, waist buckle, medallion): pure 2D Euclidean rigid bone welded to host anchor!
        const ax0 = part.pivot.x;
        const ay0 = part.pivot.y;
        const isChestLevel = ay0 < bodySkel.waistJointY - 0.015;
        const outerFollow =
          smoothstep(bodySkel.shoulderY + 0.035, bodySkel.bustY + 0.05, ay0) *
          (1.0 - smoothstep(bodySkel.pelvisTopY + 0.05, bodySkel.ankleY, ay0));
        const skirtFollow =
          smoothstep(bodySkel.waistJointY, bodySkel.pelvisTopY + 0.08, ay0) *
          (1.0 - smoothstep(bodySkel.ankleY - 0.04, bodySkel.ankleY + 0.04, ay0));
        const hostX = isChestLevel
          ? ax0 + bodySkel.tX * bodySkel.torsoRx * 0.026 * outerFollow + bodySkel.tZ * 0.002 * outerFollow
          : ax0 +
            bodySkel.tX * bodySkel.torsoRx * 0.025 * skirtFollow +
            (ax0 - bodySkel.cx) * 0.014 * bodySkel.bow * skirtFollow +
            bodySkel.tZ * 0.0025 * skirtFollow;
        const hostY = isChestLevel
          ? ay0 + bodySkel.bow * 0.003 * outerFollow
          : ay0 + bodySkel.bow * 0.004 * skirtFollow;
        const eps = 0.02;
        const [anchorX, anchorY] = bodySkel.evalBody(hostX, hostY, true);
        const [pRx, pRy] = bodySkel.evalBody(hostX + eps, hostY, true);
        const [pLx, pLy] = bodySkel.evalBody(hostX - eps, hostY, true);
        const tx = ((pRx - pLx) / (2 * eps)) * aspect;
        const ty = (pRy - pLy) / (2 * eps);
        const theta = Math.max(-0.2, Math.min(0.2, Math.atan2(ty, tx)));
        [x, y] = applyRigidBone2D(ux, uy, ax0, ay0, anchorX, anchorY, theta, aspect);
      } else {
        // Soft Neck Plug, Legacy Single-Piece Body, Garments, and Head-Following Meshes (mounted on Rigid Ribcage Bone)
        if (role === 'neck') {
          const neckY = lm.headPivot.y - Ry * 0.16;
          const upperFollow = 1.0 - smoothstep(neckY - 0.1 * Ry, bodySkel.bustY, uy);
          const rollRad = ((p.angleZ / 30.0) * (10.0 * Math.PI) / 180.0) * upperFollow;
          const [nx, ny] = applyRigidBone2D(x, y, lm.headPivot.x, neckY, lm.headPivot.x, neckY, rollRad, aspect);
          x = nx + ax * 0.14 * Rx * upperFollow;
          y = ny + (ay >= 0 ? -0.02 * ay : 0.05 * -ay) * Ry * upperFollow;
        } else if (role === 'body') {
          const ndx = (ux - lm.headPivot.x) / neckRadiusX;
          const ndy = (uy - (lm.headPivot.y - neckRadiusY * 0.15)) / neckRadiusY;
          const nDist2 = ndx * ndx + ndy * ndy;
          if (nDist2 < 2.6 && uy < lm.headPivot.y + neckRadiusY * 0.65) {
            const neckInf =
              Math.exp(-nDist2 * 1.35) *
              smoothstep(lm.headPivot.y + neckRadiusY * 0.6, lm.headPivot.y - neckRadiusY * 0.35, uy);
            x += ax * 0.009 * headScale * neckInf * 0.65;
            y -= ay * 0.007 * headScale * neckInf * 0.65;
          }
          const bx = (ux - lm.bustCenter.x) / Math.max(0.06, lm.bustCenter.w * 0.65);
          const by = (uy - lm.bustCenter.y) / Math.max(0.06, lm.bustCenter.h * 0.65);
          const bDist2 = bx * bx + by * by;
          if (bDist2 < 2.8) {
            const bInf = Math.exp(-bDist2 * 1.45);
            x += phys.bust.offsetX * 0.08 * bInf;
            y += phys.bust.offsetY * 0.095 * bInf;
          }
        } else if (headBlend <= 0.001) {
          // Coherent 2.5D Garment Sub-Parallax welded to the Rigid Ribcage Bone
          if (role === 'skirt_back') {
            const backDepth =
              smoothstep(bodySkel.shoulderY + 0.03, bodySkel.bustY + 0.04, uy) *
              (1.0 - smoothstep(bodySkel.ribcageBottomY, bodySkel.pelvisTopY, uy));
            x -= bodySkel.tX * bodySkel.torsoRx * 0.025 * backDepth;
            y -= bodySkel.bow * 0.003 * backDepth;
          } else if (role === 'outfit_inner') {
            const chestH = Math.max(0.06, bodySkel.waistJointY - bodySkel.shoulderY);
            const shoulderLock = smoothstep(bodySkel.shoulderY + 0.015, bodySkel.shoulderY + chestH * 0.35, uy);
            const hemLock = smoothstep(bodySkel.bustY + chestH * 0.2, bodySkel.waistJointY + 0.01, uy);
            const chestCore = Math.exp(-(((uy - bodySkel.bustY) / (chestH * 0.75)) ** 2));
            const parallaxEnv = chestCore * shoulderLock * (1.0 - 0.9 * hemLock);
            const stress = Math.min(1.0, Math.abs(bodySkel.tX) * 0.7 + bodySkel.bow * 0.8);
            const seamBleed = hemLock * stress;
            x += bodySkel.tX * bodySkel.torsoRx * 0.024 * parallaxEnv + (x - bodySkel.cx) * (0.01 * seamBleed);
            y += bodySkel.bow * 0.003 * parallaxEnv + 0.002 * seamBleed;
          } else if (role === 'outfit_outer') {
            const outerFollow =
              smoothstep(bodySkel.shoulderY + 0.035, bodySkel.bustY + 0.05, uy) *
              (1.0 - smoothstep(bodySkel.pelvisTopY + 0.05, bodySkel.ankleY, uy));
            x += bodySkel.tX * bodySkel.torsoRx * 0.026 * outerFollow + bodySkel.tZ * 0.002 * outerFollow;
            y += bodySkel.bow * 0.003 * outerFollow;
          } else if (role === 'skirt_front') {
            const hemWeight =
              smoothstep(bodySkel.waistJointY, bodySkel.pelvisTopY + 0.08, uy) *
              (1.0 - smoothstep(bodySkel.ankleY - 0.04, bodySkel.ankleY + 0.04, uy));
            x +=
              bodySkel.tX * bodySkel.torsoRx * 0.025 * hemWeight +
              (x - bodySkel.cx) * 0.014 * bodySkel.bow * hemWeight +
              bodySkel.tZ * 0.0025 * hemWeight;
            y += bodySkel.bow * 0.004 * hemWeight;
          }
        }

        [x, y] = bodySkel.evalBody(x, y, headBlend <= 0.001);
      }

      // 6) Click Bounce ("ぴょん") global hop & elastic stretch
      y = 0.98 + (y - 0.98) * bounceSquash + bounceY;

      out[i * 2] = x;
      out[i * 2 + 1] = y;
      vAlpha[i] = alphaMul;
    }

    return { opacity: layerOpacity, maskOffset };
  }

  /**
   * Renders soft rosy anime cheek blush patches right over the deformed cheek landmarks.
   */
  private drawCheekBlush(
    lm: AvatarLandmarks,
    p: RigParams,
    phys: PhysicsState,
    headCage: HeadWarpCage,
    bodySkel: FrameBodySkeleton,
    aspect: number
  ): void {
    const gl = this.gl;
    const azRad = ((p.angleZ * Math.PI) / 180.0) * 0.78;
    const cosH = Math.cos(azRad);
    const sinH = Math.sin(azRad);

    const cheeks = [lm.leftCheek, lm.rightCheek];
    const rx = Math.max(0.015, Math.min(0.052, lm.faceRadius.rx * 0.29));
    const ry = Math.max(0.008, Math.min(0.028, lm.faceRadius.ry * 0.17));

    gl.uniform1i(this.uUseMask, 0);
    gl.uniform1i(this.uMode, 2);
    gl.uniform1f(this.uOpacity, Math.min(1, p.cheekBlush * 0.52));
    gl.uniform4f(this.uColor, 1.0, 0.44, 0.56, 1.0);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.blushUvBuf);
    gl.vertexAttribPointer(this.locUv, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.blushAlphaBuf);
    gl.vertexAttribPointer(this.locAlpha, 1, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, this.blushIdxBuf);

    const cageDelta: [number, number] = [0, 0];
    const bounceY = phys.bounce.offsetY * 0.042;
    const bounceSquash = 1.0 + phys.bounce.offsetY * 0.032;

    for (const c of cheeks) {
      evalHeadWarpCage(headCage, c.x, c.y, cageDelta);
      let cx = c.x + cageDelta[0];
      let cy = c.y + cageDelta[1];

      const [rxH, ryH] = rotateIsotropic(cx, cy, lm.headPivot.x, lm.headPivot.y, cosH, sinH, aspect);
      const [bx, by] = bodySkel.evalBody(rxH, ryH, false);
      cx = bx;
      cy = 0.98 + (by - 0.98) * bounceSquash + bounceY;

      const quad = new Float32Array([
        cx - rx, cy - ry,
        cx + rx, cy - ry,
        cx - rx, cy + ry,
        cx + rx, cy + ry,
      ]);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.blushPosBuf);
      gl.bufferData(gl.ARRAY_BUFFER, quad, gl.DYNAMIC_DRAW);
      gl.vertexAttribPointer(this.locPos, 2, gl.FLOAT, false, 0, 0);
      gl.drawElements(gl.TRIANGLES, 6, gl.UNSIGNED_SHORT, 0);
    }
  }

  public dispose(): void {
    for (const gpu of this.partCache.values()) {
      this.disposePartGPU(gpu);
    }
    this.partCache.clear();
    this.gl.deleteBuffer(this.blushPosBuf);
    this.gl.deleteBuffer(this.blushUvBuf);
    this.gl.deleteBuffer(this.blushAlphaBuf);
    this.gl.deleteBuffer(this.blushIdxBuf);
    this.gl.deleteProgram(this.program);
  }
}
