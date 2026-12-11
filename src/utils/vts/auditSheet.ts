import type { CubismPackageInput } from '../cubismBuilder';
import { normalizeLandmarks } from '../rigArchive';
import { drawAtlasPage, packAtlas, visibleLayers } from './atlas';
import type { Parameter, RuntimeRig, Warp } from './moc3';
import { repairDecomposedParts } from './repair';
import { buildRuntimeRig } from './rig';
import { expandVolumetricSubparts } from './subparts';

export interface AuditImage {
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
}

export interface RigQaStats {
  layerCount: number;
  warpCount: number;
  bodyYKeys: number[];
  combosChecked: number;
  flippedTriangles: number;
  maxLegHorizDriftPx: number;
  maxShoulderSlipPx: number;
  maxLimbStrainPct: number;
  limbBoneCount: number;
  rigidWarpCount: number;
  eyeSubWarpCount: number;
  hasEyeSmileParams: boolean;
  toggleParams: string[];
}

export interface RigQaReport {
  grid12: AuditImage;
  seamZoom: AuditImage;
  head4Angle: AuditImage;
  eyesMouthZoom: AuditImage;
  bald9Axis: AuditImage;
  full9Axis: AuditImage;
  diagExpr: AuditImage;
  stats: RigQaStats;
}

function evalW(axes: Parameter[], vals: Record<string, number>) {
  let acc: Array<[number, number]> = [[0, 1]];
  let stride = 1;
  for (const ax of axes) {
    const v = vals[ax.id] ?? ax.initial;
    const k = ax.keys;
    let aw: Array<[number, number]> = [[0, 1]];
    if (v <= k[0]) aw = [[0, 1]];
    else if (v >= k[k.length - 1]) aw = [[k.length - 1, 1]];
    else {
      for (let i = 0; i < k.length - 1; i++) {
        if (v >= k[i] && v <= k[i + 1]) {
          const t = (v - k[i]) / (k[i + 1] - k[i]);
          aw = t < 1e-6 ? [[i, 1]] : t > 1 - 1e-6 ? [[i + 1, 1]] : [[i, 1 - t], [i + 1, t]];
          break;
        }
      }
    }
    const next: Array<[number, number]> = [];
    for (const [idx, w] of acc) {
      for (const [ki, kw] of aw) next.push([idx + ki * stride, w * kw]);
    }
    acc = next;
    stride *= k.length;
  }
  return acc;
}

function evalGeo(axes: Parameter[], frames: Float32Array[], vals: Record<string, number>) {
  const out = new Float32Array(frames[0].length);
  for (const [idx, w] of evalW(axes, vals)) {
    const f = frames[idx];
    for (let i = 0; i < out.length; i++) out[i] += f[i] * w;
  }
  return out;
}

function evalSc(axes: Parameter[], arr: number[] | number | undefined, vals: Record<string, number>, fb = 1) {
  if (arr === undefined) return fb;
  if (typeof arr === 'number') return arr;
  let s = 0;
  for (const [idx, w] of evalW(axes, vals)) s += (arr[idx] ?? fb) * w;
  return s;
}

function sampleWarp(g: Float32Array, cols: number, rows: number, u: number, v: number): [number, number] {
  const cu = Math.max(-0.5, Math.min(1.5, u)) * cols;
  const cv = Math.max(-0.5, Math.min(1.5, v)) * rows;
  const c0 = Math.max(0, Math.min(cols - 1, Math.floor(cu)));
  const r0 = Math.max(0, Math.min(rows - 1, Math.floor(cv)));
  const fx = cu - c0;
  const fy = cv - r0;
  const st = cols + 1;
  const i00 = (r0 * st + c0) * 2;
  const i10 = i00 + 2;
  const i01 = i00 + st * 2;
  const i11 = i01 + 2;
  const x0 = g[i00] + (g[i10] - g[i00]) * fx;
  const y0 = g[i00 + 1] + (g[i10 + 1] - g[i00 + 1]) * fx;
  const x1 = g[i01] + (g[i11] - g[i01]) * fx;
  const y1 = g[i01 + 1] + (g[i11 + 1] - g[i01 + 1]) * fx;
  return [x0 + (x1 - x0) * fy, y0 + (y1 - y0) * fy];
}

function mapChain(warps: Warp[], grids: Float32Array[], idx: number, x: number, y: number): [number, number] {
  let cx = x;
  let cy = y;
  let cur = idx;
  while (cur >= 0) {
    [cx, cy] = sampleWarp(grids[cur], warps[cur].columns, warps[cur].rows, cx, cy);
    cur = warps[cur].parent;
  }
  return [cx, cy];
}

const FONT5X7: Record<string, string[]> = {
  '0': ['01110', '10001', '10011', '10101', '11001', '10001', '01110'],
  '1': ['00100', '01100', '00100', '00100', '00100', '00100', '01110'],
  '2': ['01110', '10001', '00001', '00110', '01000', '10000', '11111'],
  '3': ['11110', '00001', '00001', '01110', '00001', '00001', '11110'],
  '4': ['00010', '00110', '01010', '10010', '11111', '00010', '00010'],
  '5': ['11111', '10000', '11110', '00001', '00001', '10001', '01110'],
  '6': ['00110', '01000', '10000', '11110', '10001', '10001', '01110'],
  '7': ['11111', '00001', '00010', '00100', '01000', '01000', '01000'],
  '8': ['01110', '10001', '10001', '01110', '10001', '10001', '01110'],
  '9': ['01110', '10001', '10001', '01111', '00001', '00010', '01100'],
  X: ['10001', '10001', '01010', '00100', '01010', '10001', '10001'],
  Y: ['10001', '10001', '01010', '00100', '00100', '00100', '00100'],
  Z: ['11111', '00001', '00010', '00100', '01000', '10000', '11111'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  W: ['10001', '10001', '10001', '10101', '10101', '11011', '10001'],
  I: ['01110', '00100', '00100', '00100', '00100', '00100', '01110'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  G: ['01110', '10001', '10000', '10111', '10001', '10001', '01110'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  C: ['01110', '10001', '10000', '10000', '10000', '10001', '01110'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  F: ['11111', '10000', '10000', '11110', '10000', '10000', '10000'],
  J: ['00111', '00010', '00010', '00010', '10010', '10010', '01100'],
  K: ['10001', '10010', '10100', '11000', '10100', '10010', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  M: ['10001', '11011', '10101', '10101', '10001', '10001', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  Q: ['01110', '10001', '10001', '10001', '10101', '10010', '01101'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  V: ['10001', '10001', '10001', '10001', '10001', '01010', '00100'],
  D: ['11110', '10001', '10001', '10001', '10001', '10001', '11110'],
  '.': ['00000', '00000', '00000', '00000', '00000', '01100', '01100'],
  '=': ['00000', '00000', '11111', '00000', '11111', '00000', '00000'],
  '+': ['00000', '00100', '00100', '11111', '00100', '00100', '00000'],
  '-': ['00000', '00000', '00000', '11111', '00000', '00000', '00000'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
};

function fillRect(
  dst: Uint8ClampedArray,
  fw: number,
  fh: number,
  x0: number,
  y0: number,
  w: number,
  h: number,
  r: number,
  g: number,
  b: number,
  a = 1
) {
  for (let y = Math.max(0, y0); y < Math.min(fh, y0 + h); y++) {
    for (let x = Math.max(0, x0); x < Math.min(fw, x0 + w); x++) {
      const i = (y * fw + x) * 4;
      dst[i] = Math.round(r * a + dst[i] * (1 - a));
      dst[i + 1] = Math.round(g * a + dst[i + 1] * (1 - a));
      dst[i + 2] = Math.round(b * a + dst[i + 2] * (1 - a));
      dst[i + 3] = 255;
    }
  }
}

function drawBadge(
  dst: Uint8ClampedArray,
  fw: number,
  fh: number,
  x0: number,
  y0: number,
  text: string,
  scale = 1,
  rgb: [number, number, number] = [255, 255, 255]
) {
  const up = text.toUpperCase();
  fillRect(dst, fw, fh, x0 - 3, y0 - 2, up.length * 6 * scale + 6, 7 * scale + 4, 20, 22, 34, 0.84);
  let cx = x0;
  for (const ch of up) {
    const g = FONT5X7[ch] ?? FONT5X7[' '];
    for (let row = 0; row < 7; row++) {
      for (let col = 0; col < 5; col++) {
        if (g[row][col] === '1') {
          fillRect(dst, fw, fh, cx + col * scale, y0 + row * scale, scale, scale, rgb[0], rgb[1], rgb[2], 1);
        }
      }
    }
    cx += 6 * scale;
  }
}

function renderRigCell(
  rig: RuntimeRig,
  pages: Uint8ClampedArray[],
  size: number,
  params: Record<string, number>,
  outW: number,
  outH: number,
  crop: { x0: number; y0: number; x1: number; y1: number },
  dst: Uint8ClampedArray,
  fullW: number,
  offX: number,
  offY: number,
  hideHair = false
) {
  const grids = rig.warps.map((w) => evalGeo(w.axes, w.frames, params));
  const canvasW = rig.width;
  const canvasH = rig.height;
  const sc = 2 / Math.max(canvasW, canvasH);
  // Strict isotropic 1:1 pixel aspect fit inside (outW, outH) so non-square portraits never squash!
  const cropPxW = Math.max(1, (crop.x1 - crop.x0) * canvasW);
  const cropPxH = Math.max(1, (crop.y1 - crop.y0) * canvasH);
  const fitScale = Math.min(outW / cropPxW, outH / cropPxH);
  const padX = (outW - cropPxW * fitScale) * 0.5;
  const padY = (outH - cropPxH * fitScale) * 0.5;
  const items = rig.meshes
    .map((m, mi) => {
      if (hideHair && /(hair|twin_tail|ahoge|hairpin|headpiece|cast_shadow|bunny_ear|animal_ear)/i.test(m.id)) {
        return { m, mi, op: 0, ord: 0, sx: new Float32Array(0), sy: new Float32Array(0) };
      }
      const op = evalSc(m.axes, m.opacity, params, 1);
      const ord = m.drawOrder ? evalSc(m.axes, m.drawOrder, params, 100 + mi) : 100 + mi;
      const lp = evalGeo(m.axes, m.frames, params);
      const sx = new Float32Array(lp.length / 2);
      const sy = new Float32Array(lp.length / 2);
      for (let v = 0; v < sx.length; v++) {
        const [wx, wy] = mapChain(rig.warps, grids, m.parent, lp[v * 2], lp[v * 2 + 1]);
        const nx = wx / (canvasW * sc) + 0.5;
        const ny = wy / (canvasH * sc) + 0.5;
        sx[v] = padX + (nx - crop.x0) * canvasW * fitScale;
        sy[v] = padY + (ny - crop.y0) * canvasH * fitScale;
      }
      return { m, mi, op, ord, sx, sy };
    })
    .filter((it) => it.op > 0.005)
    .sort((a, b) => a.ord - b.ord || a.mi - b.mi);

  const byIdx = new Map(items.map((it) => [it.mi, it]));
  const maskCache = new Map<number, Float32Array>();
  const getMask = (id: number) => {
    const hit = maskCache.get(id);
    if (hit) return hit;
    const buf = new Float32Array(outW * outH);
    const it = byIdx.get(id);
    if (it) {
      const page = pages[it.m.texture];
      for (let t = 0; t < it.m.indices.length; t += 3) {
        const i0 = it.m.indices[t];
        const i1 = it.m.indices[t + 1];
        const i2 = it.m.indices[t + 2];
        const x0 = it.sx[i0], y0 = it.sy[i0], x1 = it.sx[i1], y1 = it.sy[i1], x2 = it.sx[i2], y2 = it.sy[i2];
        const minX = Math.max(0, Math.floor(Math.min(x0, x1, x2)));
        const maxX = Math.min(outW - 1, Math.ceil(Math.max(x0, x1, x2)));
        const minY = Math.max(0, Math.floor(Math.min(y0, y1, y2)));
        const maxY = Math.min(outH - 1, Math.ceil(Math.max(y0, y1, y2)));
        const area = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0);
        if (Math.abs(area) < 1e-4) continue;
        const inv = 1 / area;
        const u0 = it.m.uv[i0 * 2] * size, v0 = it.m.uv[i0 * 2 + 1] * size;
        const u1 = it.m.uv[i1 * 2] * size, v1 = it.m.uv[i1 * 2 + 1] * size;
        const u2 = it.m.uv[i2 * 2] * size, v2 = it.m.uv[i2 * 2 + 1] * size;
        for (let py = minY; py <= maxY; py++) {
          for (let px = minX; px <= maxX; px++) {
            const w0 = ((x1 - (px + 0.5)) * (y2 - (py + 0.5)) - (y1 - (py + 0.5)) * (x2 - (px + 0.5))) * inv;
            const w1 = ((x2 - (px + 0.5)) * (y0 - (py + 0.5)) - (y2 - (py + 0.5)) * (x0 - (px + 0.5))) * inv;
            const w2 = 1 - w0 - w1;
            if (w0 < -1e-4 || w1 < -1e-4 || w2 < -1e-4) continue;
            const tu = Math.max(0, Math.min(size - 2, w0 * u0 + w1 * u1 + w2 * u2 - 0.5));
            const tv = Math.max(0, Math.min(size - 2, w0 * v0 + w1 * v1 + w2 * v2 - 0.5));
            const tx = tu | 0;
            const ty = tv | 0;
            const fx = tu - tx;
            const fy = tv - ty;
            const p00 = (ty * size + tx) * 4;
            const p10 = p00 + 4;
            const p01 = p00 + size * 4;
            const p11 = p01 + 4;
            const a0 = page[p00 + 3] * (1 - fx) + page[p10 + 3] * fx;
            const a1 = page[p01 + 3] * (1 - fx) + page[p11 + 3] * fx;
            const a = (a0 * (1 - fy) + a1 * fy) / 255;
            const pix = py * outW + px;
            if (a > buf[pix]) buf[pix] = a;
          }
        }
      }
    }
    maskCache.set(id, buf);
    return buf;
  };

  for (const it of items) {
    const page = pages[it.m.texture];
    const mask = it.m.mask >= 0 ? getMask(it.m.mask) : null;
    const isMul = it.m.blendMode === 'multiply';
    for (let t = 0; t < it.m.indices.length; t += 3) {
      const i0 = it.m.indices[t];
      const i1 = it.m.indices[t + 1];
      const i2 = it.m.indices[t + 2];
      const x0 = it.sx[i0], y0 = it.sy[i0], x1 = it.sx[i1], y1 = it.sy[i1], x2 = it.sx[i2], y2 = it.sy[i2];
      const minX = Math.max(0, Math.floor(Math.min(x0, x1, x2)));
      const maxX = Math.min(outW - 1, Math.ceil(Math.max(x0, x1, x2)));
      const minY = Math.max(0, Math.floor(Math.min(y0, y1, y2)));
      const maxY = Math.min(outH - 1, Math.ceil(Math.max(y0, y1, y2)));
      const area = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0);
      if (Math.abs(area) < 1e-4) continue;
      const inv = 1 / area;
      const u0 = it.m.uv[i0 * 2] * size, v0 = it.m.uv[i0 * 2 + 1] * size;
      const u1 = it.m.uv[i1 * 2] * size, v1 = it.m.uv[i1 * 2 + 1] * size;
      const u2 = it.m.uv[i2 * 2] * size, v2 = it.m.uv[i2 * 2 + 1] * size;
      for (let py = minY; py <= maxY; py++) {
        for (let px = minX; px <= maxX; px++) {
          const w0 = ((x1 - (px + 0.5)) * (y2 - (py + 0.5)) - (y1 - (py + 0.5)) * (x2 - (px + 0.5))) * inv;
          const w1 = ((x2 - (px + 0.5)) * (y0 - (py + 0.5)) - (y2 - (py + 0.5)) * (x0 - (px + 0.5))) * inv;
          const w2 = 1 - w0 - w1;
          if (w0 < -1e-4 || w1 < -1e-4 || w2 < -1e-4) continue;
          const tu = Math.max(0, Math.min(size - 2, w0 * u0 + w1 * u1 + w2 * u2 - 0.5));
          const tv = Math.max(0, Math.min(size - 2, w0 * v0 + w1 * v1 + w2 * v2 - 0.5));
          const tx = tu | 0;
          const ty = tv | 0;
          const fx = tu - tx;
          const fy = tv - ty;
          const p00 = (ty * size + tx) * 4;
          const p10 = p00 + 4;
          const p01 = p00 + size * 4;
          const p11 = p01 + 4;
          const cw00 = (1 - fx) * (1 - fy);
          const cw10 = fx * (1 - fy);
          const cw01 = (1 - fx) * fy;
          const cw11 = fx * fy;
          const aw00 = page[p00 + 3] * cw00;
          const aw10 = page[p10 + 3] * cw10;
          const aw01 = page[p01 + 3] * cw01;
          const aw11 = page[p11 + 3] * cw11;
          const aMix = aw00 + aw10 + aw01 + aw11;
          let sa = (aMix / 255) * it.op;
          if (mask) sa *= mask[py * outW + px];
          if (sa <= 0.004 || aMix <= 1e-4) continue;
          const invAw = 1 / aMix;
          const sr = (page[p00] * aw00 + page[p10] * aw10 + page[p01] * aw01 + page[p11] * aw11) * invAw;
          const sg = (page[p00 + 1] * aw00 + page[p10 + 1] * aw10 + page[p01 + 1] * aw01 + page[p11 + 1] * aw11) * invAw;
          const sb = (page[p00 + 2] * aw00 + page[p10 + 2] * aw10 + page[p01 + 2] * aw01 + page[p11 + 2] * aw11) * invAw;
          const di = ((offY + py) * fullW + offX + px) * 4;
          if (isMul) {
            dst[di] = Math.round(dst[di] * (1 - sa + (sr / 255) * sa));
            dst[di + 1] = Math.round(dst[di + 1] * (1 - sa + (sg / 255) * sa));
            dst[di + 2] = Math.round(dst[di + 2] * (1 - sa + (sb / 255) * sa));
          } else {
            const invA = 1 - sa;
            dst[di] = Math.round(sr * sa + dst[di] * invA);
            dst[di + 1] = Math.round(sg * sa + dst[di] * invA);
            dst[di + 2] = Math.round(sb * sa + dst[di + 2] * invA);
            dst[di + 3] = 255;
          }
        }
      }
    }
  }
}

function countFlippedTriangles(
  rig: RuntimeRig,
  bendPivotY: number,
  shoulderY: number,
  cxNorm: number
): {
  combos: number;
  flipped: number;
  maxLegHorizDriftPx: number;
  maxShoulderSlipPx: number;
  maxLimbStrainPct: number;
} {
  const baseGrids = rig.warps.map((w) => evalGeo(w.axes, w.frames, {}));
  const limbWarpRe = /^Warp(ArmUpper|ArmForearm|Hand|Leg)(L|R)$/;
  const bodyMeshes = rig.meshes.filter(
    (m) =>
      /(body|skirt|neck|arm|hand|leg|outfit|accessory)/i.test(m.id) ||
      (m.parent >= 0 && limbWarpRe.test(rig.warps[m.parent]?.id ?? ''))
  );
  const canvasW = rig.width;
  const canvasH = rig.height;
  const sc = 2 / Math.max(canvasW, canvasH);
  const legThresholdPx = (bendPivotY + 0.015) * canvasH;

  // Cache rest-pose triangle signed areas, bone edges, & vertex positions
  const restData = bodyMeshes.map((m) => {
    const parentId = m.parent >= 0 ? rig.warps[m.parent]?.id ?? '' : '';
    const isLimbBone = limbWarpRe.test(parentId);
    const isLegBone = /^WarpLeg(L|R)$/.test(parentId);
    const lp0 = evalGeo(m.axes, m.frames, {});
    const n = lp0.length / 2;
    const x0 = new Float32Array(n);
    const y0 = new Float32Array(n);
    for (let v = 0; v < n; v++) {
      const [wx, wy] = mapChain(rig.warps, baseGrids, m.parent, lp0[v * 2], lp0[v * 2 + 1]);
      x0[v] = (wx / (canvasW * sc) + 0.5) * canvasW;
      y0[v] = (wy / (canvasH * sc) + 0.5) * canvasH;
    }
    const areas = new Float32Array(m.indices.length / 3);
    const boneEdges: Array<[number, number, number]> = [];
    for (let t = 0; t < m.indices.length; t += 3) {
      const a = m.indices[t], b = m.indices[t + 1], c = m.indices[t + 2];
      areas[t / 3] = (x0[b] - x0[a]) * (y0[c] - y0[a]) - (y0[b] - y0[a]) * (x0[c] - x0[a]);
      if (isLimbBone) {
        for (const [u, v] of [[a, b], [b, c], [c, a]] as const) {
          const d0 = Math.hypot(x0[v] - x0[u], y0[v] - y0[u]);
          if (d0 >= 2.0) boneEdges.push([u, v, d0]);
        }
      }
    }
    return { x0, y0, areas, boneEdges, isLimbBone, isLegBone, isBaseBody: /body(_base|_rear|_front)?$/i.test(m.id) };
  });

  const bodyWarpIdx = rig.warps.findIndex((w) => w.id === 'WarpBody');
  const outerWarpIdx = rig.warps.findIndex((w) => w.id === 'WarpBodyOuter');

  let combos = 0;
  let flipped = 0;
  let maxLegHorizDriftPx = 0;
  let maxShoulderSlipPx = 0;
  let maxLimbStrainPct = 0;
  const xs = [-10, 0, 10];
  const ys = [-15, -10, 0, 10];
  for (const z of [10, -10]) {
    for (const x of xs) {
      for (const y of ys) {
        for (const hb of [-1, 0, 1]) {
          for (const br of [0, 1]) {
            combos++;
            const params = { ParamBodyAngleX: x, ParamBodyAngleY: y, ParamBodyAngleZ: z, ParamBreath: br, ParamHairBack: hb };
            const grids = rig.warps.map((w) => evalGeo(w.axes, w.frames, params));

            if (bodyWarpIdx >= 0 && outerWarpIdx >= 0) {
              const [bx] = mapChain(rig.warps, grids, bodyWarpIdx, cxNorm, shoulderY);
              const [ox] = mapChain(rig.warps, grids, outerWarpIdx, cxNorm, shoulderY);
              const slipPx = Math.abs(ox - bx) / sc;
              if (slipPx > maxShoulderSlipPx) maxShoulderSlipPx = slipPx;
            }

            for (let mi = 0; mi < bodyMeshes.length; mi++) {
              const m = bodyMeshes[mi];
              const lp = evalGeo(m.axes, m.frames, params);
              const n = lp.length / 2;
              const x1 = new Float32Array(n);
              const y1 = new Float32Array(n);
              const rd = restData[mi];
              for (let v = 0; v < n; v++) {
                const [wx, wy] = mapChain(rig.warps, grids, m.parent, lp[v * 2], lp[v * 2 + 1]);
                x1[v] = (wx / (canvasW * sc) + 0.5) * canvasW;
                y1[v] = (wy / (canvasH * sc) + 0.5) * canvasH;
                if (rd.isLegBone || (rd.isBaseBody && rd.y0[v] >= legThresholdPx)) {
                  const legDx = Math.abs(x1[v] - rd.x0[v]);
                  if (legDx > maxLegHorizDriftPx) maxLegHorizDriftPx = legDx;
                }
              }
              if (rd.isLimbBone) {
                for (let ei = 0; ei < rd.boneEdges.length; ei++) {
                  const [u, v, d0] = rd.boneEdges[ei];
                  const d1 = Math.hypot(x1[v] - x1[u], y1[v] - y1[u]);
                  const strainPct = Math.abs(d1 / d0 - 1) * 100;
                  if (strainPct > maxLimbStrainPct) maxLimbStrainPct = strainPct;
                }
              }
              const rA = rd.areas;
              for (let t = 0; t < m.indices.length; t += 3) {
                const a = m.indices[t], b = m.indices[t + 1], c = m.indices[t + 2];
                const area1 = (x1[b] - x1[a]) * (y1[c] - y1[a]) - (y1[b] - y1[a]) * (x1[c] - x1[a]);
                if (rA[t / 3] * area1 < -1e-4) flipped++;
              }
            }
          }
        }
      }
    }
  }
  return {
    combos,
    flipped,
    maxLegHorizDriftPx: +maxLegHorizDriftPx.toFixed(2),
    maxShoulderSlipPx: +maxShoulderSlipPx.toFixed(2),
    maxLimbStrainPct: +maxLimbStrainPct.toFixed(3),
  };
}

/**
 * Compile the exact production Cubism RuntimeRig and render:
 * 1) 12-Node Body XYZ Stress Grid (X ∈ {-10,0,+10} × Y ∈ {-15,-10,0,+10}, Z = +10)
 * 2) 4-Panel Torso/Bodice/Waist Seam Close-Ups (covering both X=-10 and symmetric X=+10!)
 * 3) 4-Panel Head Yaw/Pitch Audit (X=-30 | X=0 | X=+30 | Pitch Y=-30)
 */
export function generateRigQaAudit(
  input: CubismPackageInput,
  activeToggles: Record<string, number> = {}
): RigQaReport {
  const { width, height } = input;
  const lm = normalizeLandmarks(input.landmarks);
  const repaired = repairDecomposedParts(input.parts, width, height);
  const expanded = expandVolumetricSubparts(repaired, width, height, lm);
  const layers = visibleLayers({ ...input, parts: expanded }, lm);
  const { tiles, size, pages: pageCount } = packAtlas(layers);
  const pages = Array.from({ length: pageCount }, (_, p) => drawAtlasPage(tiles, p, size, width));
  const rig = buildRuntimeRig(width, height, lm, tiles, size, {
    maxYawDeg: input.maxYawDeg,
    headTuning: input.headTuning,
  });

  const shoulderY = lm.headPivot.y + Math.max(0.025, lm.faceRadius.ry * 0.45);
  const waistY = lm.bustCenter.y + Math.max(0.055, lm.bustCenter.h * 0.68);
  const lumbarHalf = Math.max(0.022, lm.bustCenter.h * 0.24);
  const ribcageBottomY = Math.max(shoulderY + 0.035, waistY - lumbarHalf);
  const pelvisTopY = Math.min(0.92, Math.max(ribcageBottomY + 0.04, waistY + lumbarHalf));
  const { combos, flipped, maxLegHorizDriftPx, maxShoulderSlipPx, maxLimbStrainPct } = countFlippedTriangles(
    rig,
    pelvisTopY,
    shoulderY,
    lm.headPivot.x
  );

  // Auto-frame crops from landmarks (seamCrop spans full upper-body & arms/hands so limb bone rigidity is visible!)
  const bodyCrop = {
    x0: Math.max(0, lm.headCenter.x - Math.max(0.28, lm.bustCenter.w * 2.0)),
    x1: Math.min(1, lm.headCenter.x + Math.max(0.28, lm.bustCenter.w * 2.0)),
    y0: Math.max(0, lm.headCenter.y - lm.faceRadius.ry * 2.0),
    y1: Math.min(1, Math.max(0.86, lm.bustCenter.y + lm.bustCenter.h * 4.2)),
  };
  const seamCrop = {
    x0: Math.max(0, lm.bustCenter.x - Math.max(0.26, lm.bustCenter.w * 1.95)),
    x1: Math.min(1, lm.bustCenter.x + Math.max(0.26, lm.bustCenter.w * 1.95)),
    y0: Math.max(0, lm.headPivot.y - lm.faceRadius.ry * 0.25),
    y1: Math.min(1, lm.bustCenter.y + Math.max(0.28, lm.bustCenter.h * 2.75)),
  };
  const headCrop = {
    x0: Math.max(0, lm.headCenter.x - Math.max(0.16, lm.faceRadius.rx * 2.55)),
    x1: Math.min(1, lm.headCenter.x + Math.max(0.16, lm.faceRadius.rx * 2.55)),
    y0: Math.max(0, lm.headCenter.y - Math.max(0.12, lm.faceRadius.ry * 2.15)),
    y1: Math.min(1, lm.headPivot.y + Math.max(0.10, lm.faceRadius.ry * 1.85)),
  };
  const faceZoomCrop = {
    x0: Math.max(0, lm.headCenter.x - lm.faceRadius.rx * 1.18),
    x1: Math.min(1, lm.headCenter.x + lm.faceRadius.rx * 1.18),
    y0: Math.max(0, lm.headCenter.y - lm.faceRadius.ry * 0.62),
    y1: Math.min(1, lm.mouth.y + lm.faceRadius.ry * 0.54),
  };

  // 1) 12-Node Body XYZ Grid (3x4 = 780x1360, aspect-true portrait cells)
  const cw = 260, ch = 340;
  const gW = cw * 3, gH = ch * 4;
  const gridRgba = new Uint8ClampedArray(gW * gH * 4);
  for (let i = 0; i < gridRgba.length; i += 4) {
    gridRgba[i] = 242; gridRgba[i + 1] = 240; gridRgba[i + 2] = 248; gridRgba[i + 3] = 255;
  }
  const xs = [-10, 0, 10];
  const ys = [-15, -10, 0, 10];
  for (let r = 0; r < ys.length; r++) {
    for (let c = 0; c < xs.length; c++) {
      renderRigCell(
        rig, pages, size,
        { ...activeToggles, ParamBodyAngleX: xs[c], ParamBodyAngleY: ys[r], ParamBodyAngleZ: 10, ParamBreath: 0, ParamHairBack: 0.75 },
        cw, ch, bodyCrop, gridRgba, gW, c * cw, r * ch
      );
      fillRect(gridRgba, gW, gH, c * cw, r * ch, cw, 1, 185, 180, 200, 1);
      fillRect(gridRgba, gW, gH, c * cw, r * ch, 1, ch, 185, 180, 200, 1);
      const lbl = `X=${xs[c] >= 0 ? '+' : ''}${xs[c]} Y=${ys[r] >= 0 ? '+' : ''}${ys[r]} Z=+10`;
      drawBadge(gridRgba, gW, gH, c * cw + 6, r * ch + 6, lbl, 1, xs[c] === -10 && ys[r] <= -10 ? [255, 215, 110] : [255, 255, 255]);
    }
  }

  // 2) 4-Panel Torso/Waist Seam Close-Ups (1280x360)
  const zw = 320, zh = 360, zW = zw * 4;
  const seamRgba = new Uint8ClampedArray(zW * zh * 4);
  for (let i = 0; i < seamRgba.length; i += 4) {
    seamRgba[i] = 238; seamRgba[i + 1] = 236; seamRgba[i + 2] = 245; seamRgba[i + 3] = 255;
  }
  const seamCases: Array<{ l1: string; l2: string; params: Record<string, number> }> = [
    { l1: 'X=-10 Y=-10 Z=+10', l2: 'STATIC', params: { ...activeToggles, ParamBodyAngleX: -10, ParamBodyAngleY: -10, ParamBodyAngleZ: 10 } },
    { l1: 'X=-10 Y=-15 Z=+10', l2: 'SWING=+1 BREATH=1', params: { ...activeToggles, ParamBodyAngleX: -10, ParamBodyAngleY: -15, ParamBodyAngleZ: 10, ParamBreath: 1, ParamHairBack: 1 } },
    { l1: 'X=+10 Y=-10 Z=-10', l2: 'SWING=-1 SYMMETRIC', params: { ...activeToggles, ParamBodyAngleX: 10, ParamBodyAngleY: -10, ParamBodyAngleZ: -10, ParamHairBack: -1 } },
    { l1: 'X=+10 Y=-15 Z=+10', l2: 'DEEP BOW', params: { ...activeToggles, ParamBodyAngleX: 10, ParamBodyAngleY: -15, ParamBodyAngleZ: 10, ParamHairBack: 0.5 } },
  ];
  for (let i = 0; i < seamCases.length; i++) {
    renderRigCell(rig, pages, size, seamCases[i].params, zw, zh, seamCrop, seamRgba, zW, i * zw, 0);
    fillRect(seamRgba, zW, zh, i * zw, 0, 1, zh, 170, 165, 190, 1);
    drawBadge(seamRgba, zW, zh, i * zw + 8, 8, seamCases[i].l1, 1, [255, 220, 120]);
    drawBadge(seamRgba, zW, zh, i * zw + 8, 22, seamCases[i].l2, 1, [220, 240, 255]);
  }

  // 3) 4-Panel Head Yaw/Pitch Audit (1280x340)
  const hw = 320, hh = 340, hW = hw * 4;
  const headRgba = new Uint8ClampedArray(hW * hh * 4);
  for (let i = 0; i < headRgba.length; i += 4) {
    headRgba[i] = 242; headRgba[i + 1] = 240; headRgba[i + 2] = 249; headRgba[i + 3] = 255;
  }
  const headCases: Array<{ l: string; params: Record<string, number> }> = [
    { l: 'HEAD X=-30', params: { ...activeToggles, ParamAngleX: -30, ParamEyeBallX: -0.6 } },
    { l: 'HEAD X=0', params: { ...activeToggles, ParamAngleX: 0 } },
    { l: 'HEAD X=+30', params: { ...activeToggles, ParamAngleX: 30, ParamEyeBallX: 0.6 } },
    { l: 'PITCH Y=-30', params: { ...activeToggles, ParamAngleY: -30, ParamBodyAngleY: -6, ParamEyeBallY: -0.6 } },
  ];
  for (let i = 0; i < headCases.length; i++) {
    renderRigCell(rig, pages, size, headCases[i].params, hw, hh, headCrop, headRgba, hW, i * hw, 0);
    fillRect(headRgba, hW, hh, i * hw, 0, 1, hh, 170, 165, 190, 1);
    drawBadge(headRgba, hW, hh, i * hw + 8, 8, headCases[i].l, 1, [255, 255, 255]);
  }

  // 4) SOP 01 & 02: 2.5x High-Zoom Eye Blink, Round Iris Half-Blink, Smile-Eye (⌒) & Mouth Seam Audit (1280x480)
  const ew = 320, eh = 240, eW = ew * 4, eH = eh * 2;
  const eyesMouthRgba = new Uint8ClampedArray(eW * eH * 4);
  for (let i = 0; i < eyesMouthRgba.length; i += 4) {
    eyesMouthRgba[i] = 242; eyesMouthRgba[i + 1] = 240; eyesMouthRgba[i + 2] = 248; eyesMouthRgba[i + 3] = 255;
  }
  const emCases: Array<[string, Record<string, number>]> = [
    ['01 OPEN=1', { ...activeToggles, ParamEyeLOpen: 1, ParamEyeROpen: 1, ParamMouthOpenY: 0, ParamMouthForm: 0 }],
    ['01 HALF=0.45', { ...activeToggles, ParamEyeLOpen: 0.45, ParamEyeROpen: 0.45, ParamMouthOpenY: 0, ParamMouthForm: 0 }],
    ['01 CALM CLOSE=0', { ...activeToggles, ParamEyeLOpen: 0, ParamEyeROpen: 0, ParamEyeLSmile: 0, ParamEyeRSmile: 0, ParamMouthOpenY: 0 }],
    ['01 OPEN SMILE=1', { ...activeToggles, ParamEyeLOpen: 1, ParamEyeROpen: 1, ParamEyeLSmile: 1, ParamEyeRSmile: 1, ParamMouthOpenY: 0, ParamMouthForm: 1 }],
    ['01 SMILE CLOSE=1', { ...activeToggles, ParamEyeLOpen: 0, ParamEyeROpen: 0, ParamEyeLSmile: 1, ParamEyeRSmile: 1, ParamMouthOpenY: 0, ParamMouthForm: 1 }],
    ['02 MOUTH SMILE', { ...activeToggles, ParamEyeLOpen: 1, ParamEyeROpen: 1, ParamEyeLSmile: 0.7, ParamEyeRSmile: 0.7, ParamMouthOpenY: 1, ParamMouthForm: 1 }],
    ['02 MOUTH FORM -1', { ...activeToggles, ParamEyeLOpen: 1, ParamEyeROpen: 1, ParamMouthOpenY: 0.75, ParamMouthForm: -1 }],
    ['01+02 WINK+TALK', { ...activeToggles, ParamEyeLOpen: 1, ParamEyeROpen: 0, ParamEyeRSmile: 1, ParamMouthOpenY: 0.85, ParamMouthForm: 0.6 }],
  ];
  for (let idx = 0; idx < emCases.length; idx++) {
    const r = Math.floor(idx / 4), c = idx % 4;
    renderRigCell(rig, pages, size, emCases[idx][1], ew, eh, faceZoomCrop, eyesMouthRgba, eW, c * ew, r * eh, false);
    fillRect(eyesMouthRgba, eW, eH, c * ew, r * eh, ew, 1, 180, 175, 198, 1);
    fillRect(eyesMouthRgba, eW, eH, c * ew, r * eh, 1, eh, 180, 175, 198, 1);
    drawBadge(eyesMouthRgba, eW, eH, c * ew + 6, r * eh + 6, emCases[idx][0], 1, [255, 228, 130]);
  }

  // 5) SOP 03 & 04: Bald Head 9-Axis 3x3 Matrix (`光头九轴`: Hair Hidden, Collar Stationary Reference, 840x840)
  const nw = 280, nh = 280, nW = nw * 3, nH = nh * 3;
  const bald9Rgba = new Uint8ClampedArray(nW * nH * 4);
  const full9Rgba = new Uint8ClampedArray(nW * nH * 4);
  for (let i = 0; i < bald9Rgba.length; i += 4) {
    bald9Rgba[i] = 242; bald9Rgba[i + 1] = 240; bald9Rgba[i + 2] = 248; bald9Rgba[i + 3] = 255;
    full9Rgba[i] = 242; full9Rgba[i + 1] = 240; full9Rgba[i + 2] = 248; full9Rgba[i + 3] = 255;
  }
  const hXs = [-30, 0, 30];
  const hYs = [30, 0, -30];
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      const p9 = { ...activeToggles, ParamAngleX: hXs[c], ParamAngleY: hYs[r] };
      renderRigCell(rig, pages, size, p9, nw, nh, headCrop, bald9Rgba, nW, c * nw, r * nh, true);
      renderRigCell(rig, pages, size, p9, nw, nh, headCrop, full9Rgba, nW, c * nw, r * nh, false);
      const badge = `X=${hXs[c] >= 0 ? '+' : ''}${hXs[c]} Y=${hYs[r] >= 0 ? '+' : ''}${hYs[r]}`;
      const col: [number, number, number] = hXs[c] !== 0 && hYs[r] !== 0 ? [255, 224, 125] : [255, 255, 255];
      fillRect(bald9Rgba, nW, nH, c * nw, r * nh, nw, 1, 180, 175, 198, 1);
      fillRect(bald9Rgba, nW, nH, c * nw, r * nh, 1, nh, 180, 175, 198, 1);
      drawBadge(bald9Rgba, nW, nH, c * nw + 6, r * nh + 6, badge, 1, col);
      fillRect(full9Rgba, nW, nH, c * nw, r * nh, nw, 1, 180, 175, 198, 1);
      fillRect(full9Rgba, nW, nH, c * nw, r * nh, 1, nh, 180, 175, 198, 1);
      drawBadge(full9Rgba, nW, nH, c * nw + 6, r * nh + 6, badge, 1, col);
    }
  }

  // 6) SOP 07 Final Acceptance: 4 Diagonal Corners + Simultaneous Blink / Smile-Eye / Gaze / Mouth Open (1200x300)
  const dw = 300, dh = 300, dW = dw * 4;
  const diagRgba = new Uint8ClampedArray(dW * dh * 4);
  for (let i = 0; i < diagRgba.length; i += 4) {
    diagRgba[i] = 242; diagRgba[i + 1] = 240; diagRgba[i + 2] = 248; diagRgba[i + 3] = 255;
  }
  const diagCases: Array<[string, Record<string, number>]> = [
    ['LU SMILE+OPEN', { ...activeToggles, ParamAngleX: -30, ParamAngleY: 30, ParamEyeLOpen: 0, ParamEyeROpen: 0, ParamEyeLSmile: 1, ParamEyeRSmile: 1, ParamMouthOpenY: 1, ParamMouthForm: 1 }],
    ['RU CALM CLOSE', { ...activeToggles, ParamAngleX: 30, ParamAngleY: 30, ParamEyeLOpen: 0, ParamEyeROpen: 0, ParamEyeLSmile: 0, ParamEyeRSmile: 0, ParamMouthOpenY: 0 }],
    ['LD HALF+GAZE', { ...activeToggles, ParamAngleX: -30, ParamAngleY: -30, ParamEyeLOpen: 0.45, ParamEyeROpen: 0.45, ParamEyeBallX: -0.8, ParamEyeBallY: -0.6, ParamMouthOpenY: 0.7, ParamMouthForm: -0.8 }],
    ['RD WINK+SMILE', { ...activeToggles, ParamAngleX: 30, ParamAngleY: -30, ParamEyeLOpen: 0, ParamEyeLSmile: 1, ParamEyeROpen: 1, ParamEyeRSmile: 0.6, ParamMouthOpenY: 0.85, ParamMouthForm: 1 }],
  ];
  for (let i = 0; i < diagCases.length; i++) {
    renderRigCell(rig, pages, size, diagCases[i][1], dw, dh, headCrop, diagRgba, dW, i * dw, 0, false);
    fillRect(diagRgba, dW, dh, i * dw, 0, 1, dh, 175, 170, 195, 1);
    drawBadge(diagRgba, dW, dh, i * dw + 6, 6, diagCases[i][0], 1, [255, 224, 125]);
  }

  const bodyYParam = rig.parameters.find((p) => p.id === 'ParamBodyAngleY');
  const toggleParams = Array.from(
    new Set(layers.map((l) => l.part.toggleParam).filter((s): s is string => Boolean(s)))
  );

  return {
    grid12: { width: gW, height: gH, rgba: gridRgba },
    seamZoom: { width: zW, height: zh, rgba: seamRgba },
    head4Angle: { width: hW, height: hh, rgba: headRgba },
    eyesMouthZoom: { width: eW, height: eH, rgba: eyesMouthRgba },
    bald9Axis: { width: nW, height: nH, rgba: bald9Rgba },
    full9Axis: { width: nW, height: nH, rgba: full9Rgba },
    diagExpr: { width: dW, height: dh, rgba: diagRgba },
    stats: {
      layerCount: layers.length,
      warpCount: rig.warps.length,
      bodyYKeys: bodyYParam ? [...bodyYParam.keys] : [],
      combosChecked: combos,
      flippedTriangles: flipped,
      maxLegHorizDriftPx,
      maxShoulderSlipPx,
      maxLimbStrainPct,
      limbBoneCount: rig.warps.filter((w) => /^Warp(ArmUpper|ArmForearm|Hand|Leg)(L|R)$/.test(w.id)).length,
      rigidWarpCount: rig.warps.filter((w) => w.id.startsWith('WarpBodyRigid')).length,
      eyeSubWarpCount: rig.warps.filter((w) => /^WarpEye(L|R)(Inner|Mid|Outer)$/.test(w.id)).length,
      hasEyeSmileParams:
        rig.parameters.some((p) => p.id === 'ParamEyeLSmile') &&
        rig.parameters.some((p) => p.id === 'ParamEyeRSmile'),
      toggleParams,
    },
  };
}
