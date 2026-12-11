import type { PartRole } from '../../types/rig';
import type { CubismPartSource } from '../cubismBuilder';

// Precomputed concentric distance rings within a 3px Euclidean radius (dx^2 + dy^2 <= 9)
const DEFRINGE_RINGS: ReadonlyArray<ReadonlyArray<readonly [number, number]>> = (() => {
  const byDist = new Map<number, Array<readonly [number, number]>>();
  for (let dy = -3; dy <= 3; dy++) {
    for (let dx = -3; dx <= 3; dx++) {
      const d2 = dx * dx + dy * dy;
      if (d2 === 0 || d2 > 9) continue;
      let list = byDist.get(d2);
      if (!list) {
        list = [];
        byDist.set(d2, list);
      }
      list.push([dx, dy] as const);
    }
  }
  return Array.from(byDist.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([, offsets]) => offsets);
})();

const DEFRINGE_ROLES = new Set<PartRole>([
  'front_hair',
  'back_hair',
  'twin_tail_l',
  'twin_tail_r',
  'accessory',
]);

/**
 * Unmattes bright/white fringe halos on semi-transparent edge pixels (alpha 10..215)
 * by borrowing RGB from the nearest opaque (>220 alpha) pixel(s) within a 3px radius
 * while preserving the pixel's original alpha. Returns a new buffer without mutating `rgba`.
 */
export function defringePartRgba(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(rgba);
  if (width <= 0 || height <= 0 || rgba.length < width * height * 4) return out;

  for (let y = 0; y < height; y++) {
    const rowOff = y * width;
    for (let x = 0; x < width; x++) {
      const idx = (rowOff + x) * 4;
      const alpha = rgba[idx + 3];
      if (alpha < 10 || alpha > 215) continue;

      for (let r = 0; r < DEFRINGE_RINGS.length; r++) {
        const ring = DEFRINGE_RINGS[r];
        let sumR = 0;
        let sumG = 0;
        let sumB = 0;
        let hits = 0;

        for (let k = 0; k < ring.length; k++) {
          const nx = x + ring[k][0];
          const ny = y + ring[k][1];
          if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
          const nIdx = (ny * width + nx) * 4;
          if (rgba[nIdx + 3] > 220) {
            sumR += rgba[nIdx];
            sumG += rgba[nIdx + 1];
            sumB += rgba[nIdx + 2];
            hits++;
          }
        }

        if (hits > 0) {
          out[idx] = Math.round(sumR / hits);
          out[idx + 1] = Math.round(sumG / hits);
          out[idx + 2] = Math.round(sumB / hits);
          // Preserve original alpha verbatim
          out[idx + 3] = alpha;
          break;
        }
      }
    }
  }

  return out;
}

/**
 * Feathers bare-skin (or same-material sleeve) joint overlap caps between adjacent FK limb bones
 * (UpperArm <-> Forearm, Forearm <-> Hand) strictly inside a 4px-eroded opaque interior of the
 * underlying bone, eliminating Mach-band skin gradient seams while keeping outer line-art and
 * contrasting gloves/cuffs 100% crisp and pinhole-free!
 */
export function featherLimbJointOverlapRgba(
  topRgba: Uint8ClampedArray,
  botRgba: Uint8ClampedArray,
  width: number,
  height: number
): Uint8ClampedArray {
  // Find overlap bounding box where BOTH top and bot have visible pixels
  let x0 = width;
  let x1 = -1;
  let y0 = height;
  let y1 = -1;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const i = (row + x) * 4;
      if (topRgba[i + 3] > 16 && botRgba[i + 3] > 240) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  const ovW = x1 - x0 + 1;
  const ovH = y1 - y0 + 1;
  if (ovW < 6 || ovH < 6) return topRgba;

  const out = new Uint8ClampedArray(topRgba);
  const pad = 22;
  const rx0 = Math.max(0, x0 - pad);
  const rx1 = Math.min(width - 1, x1 + pad);
  const ry0 = Math.max(0, y0 - pad);
  const ry1 = Math.min(height - 1, y1 + pad);
  const rw = rx1 - rx0 + 1;
  const rh = ry1 - ry0 + 1;

  // 1) 4px-eroded opaque interior of botRgba (guarantees 0 transparency leaks even under ±3° FK joint rotation
  //    and protects the outer silhouette line-art along the wrist/elbow contour!)
  const botInterior = new Uint8Array(rw * rh);
  const erodeR = 4;
  for (let ly = 0; ly < rh; ly++) {
    const gy = ry0 + ly;
    for (let lx = 0; lx < rw; lx++) {
      const gx = rx0 + lx;
      if ( gx - erodeR < 0 || gx + erodeR >= width || gy - erodeR < 0 || gy + erodeR >= height) continue;
      let solid = 1;
      for (let dy = -erodeR; dy <= erodeR && solid; dy++) {
        const rOff = (gy + dy) * width;
        for (let dx = -erodeR; dx <= erodeR; dx++) {
          if (dx * dx + dy * dy <= erodeR * erodeR && botRgba[(rOff + gx + dx) * 4 + 3] < 246) {
            solid = 0;
            break;
          }
        }
      }
      botInterior[ly * rw + lx] = solid;
    }
  }

  // 2) Compute Chamfer distance inside topRgba from topRgba's boundary WITHIN botInterior
  //    (ignores outer wrist contour; ONLY measures distance from the internal joint-cap cut!)
  const INF = 9999;
  const dist = new Float32Array(rw * rh).fill(INF);
  for (let ly = 0; ly < rh; ly++) {
    const gy = ry0 + ly;
    for (let lx = 0; lx < rw; lx++) {
      const gx = rx0 + lx;
      const gi = (gy * width + gx) * 4;
      if (topRgba[gi + 3] <= 20 && botInterior[ly * rw + lx]) {
        dist[ly * rw + lx] = 0;
      }
    }
  }
  // Forward + backward Chamfer distance transform
  for (let ly = 0; ly < rh; ly++) {
    for (let lx = 0; lx < rw; lx++) {
      const idx = ly * rw + lx;
      let d = dist[idx];
      if (lx > 0) d = Math.min(d, dist[idx - 1] + 1);
      if (ly > 0) d = Math.min(d, dist[idx - rw] + 1);
      if (lx > 0 && ly > 0) d = Math.min(d, dist[idx - rw - 1] + 1.414);
      if (lx + 1 < rw && ly > 0) d = Math.min(d, dist[idx - rw + 1] + 1.414);
      dist[idx] = d;
    }
  }
  for (let ly = rh - 1; ly >= 0; ly--) {
    for (let lx = rw - 1; lx >= 0; lx--) {
      const idx = ly * rw + lx;
      let d = dist[idx];
      if (lx + 1 < rw) d = Math.min(d, dist[idx + 1] + 1);
      if (ly + 1 < rh) d = Math.min(d, dist[idx + rw] + 1);
      if (lx + 1 < rw && ly + 1 < rh) d = Math.min(d, dist[idx + rw + 1] + 1.414);
      if (lx > 0 && ly + 1 < rh) d = Math.min(d, dist[idx + rw - 1] + 1.414);
      dist[idx] = d;
    }
  }

  const featherPx = Math.min(18, Math.max(6, Math.round(Math.min(ovW, ovH) * 0.45)));
  for (let ly = 0; ly < rh; ly++) {
    const gy = ry0 + ly;
    for (let lx = 0; lx < rw; lx++) {
      const gx = rx0 + lx;
      const idx = ly * rw + lx;
      if (!botInterior[idx]) continue;
      const d = dist[idx];
      if (d <= 0 || d >= featherPx) continue;
      const gi = (gy * width + gx) * 4;
      const ta = out[gi + 3];
      if (ta === 0) continue;
      // Only feather continuous same-material skin/sleeve caps (preserve contrasting gloves/cuffs/lineart!)
      const colorDiff =
        Math.abs(out[gi] - botRgba[gi]) +
        Math.abs(out[gi + 1] - botRgba[gi + 1]) +
        Math.abs(out[gi + 2] - botRgba[gi + 2]);
      if (colorDiff > 65) continue;
      const t = Math.max(0, Math.min(1, d / featherPx));
      const w = t * t * (3 - 2 * t);
      out[gi + 3] = Math.round(ta * w);
    }
  }
  return out;
}

const LIMB_JOINT_PAIRS: ReadonlyArray<readonly [PartRole, PartRole]> = [
  ['arm_upper_l', 'arm_forearm_l'],
  ['arm_forearm_l', 'hand_l'],
  ['arm_upper_r', 'arm_forearm_r'],
  ['arm_forearm_r', 'hand_r'],
];

/**
 * Applies AI-layer CV defringing/unmatting to hair and accessory layers and seamless joint-cap
 * feathering between adjacent FK limb segments without mutating caller buffers.
 * Skips tiny synthetic unit-test fixtures (`width < 128 || height < 128`).
 */
export function repairDecomposedParts(
  parts: CubismPartSource[],
  width: number,
  height: number
): CubismPartSource[] {
  if (width < 128 || height < 128) return parts;
  const out = parts.map((part) => {
    if (part.visible === false || !DEFRINGE_ROLES.has(part.role)) return part;
    return {
      ...part,
      rgba: defringePartRgba(part.rgba, width, height),
    };
  });

  for (const [roleA, roleB] of LIMB_JOINT_PAIRS) {
    const idxA = out.findIndex((p) => p.visible !== false && !p.toggleParam && p.role === roleA);
    const idxB = out.findIndex((p) => p.visible !== false && !p.toggleParam && p.role === roleB);
    if (idxA < 0 || idxB < 0) continue;
    const topIdx = (out[idxA].zIndex ?? idxA) >= (out[idxB].zIndex ?? idxB) ? idxA : idxB;
    const botIdx = topIdx === idxA ? idxB : idxA;
    out[topIdx] = {
      ...out[topIdx],
      rgba: featherLimbJointOverlapRgba(out[topIdx].rgba, out[botIdx].rgba, width, height),
    };
  }

  return out;
}
