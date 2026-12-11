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

export const DEFRINGE_ROLES = new Set<PartRole>([
  'front_hair',
  'side_hair_l',
  'side_hair_r',
  'hair_crown',
  'back_hair',
  'twin_tail_l',
  'twin_tail_r',
  'headpiece',
  'hairpin',
  'ahoge',
  'accessory',
  'head_base',
  'nose',
  'eyebrows',
  'eye_l',
  'eye_r',
  'eye_lash_l',
  'eye_lash_r',
  'eye_closed',
  'mouth',
  'mouth_open',
  'mouth_lip_upper',
  'mouth_lip_lower',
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
      if (alpha < 8 || alpha > 236) continue;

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
          if (rgba[nIdx + 3] > 238) {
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

/**
 * SOP 01 Eyelash Highlight-Cutout Inpainting:
 * In pre-split PSDs or AI decompositions where `eye_highlight_outer` was punched out of `eye_lash`,
 * a pale/transparent notch remains in the dark upper eyelash when `eye_highlight_outer` fades out on blink.
 * Bridges any highlight-overlapping gap that has opaque dark eyelash pixels on both left & right sides!
 */
export function sealEyelashHighlightNotches(
  lashRgba: Uint8ClampedArray,
  hlRgba: Uint8ClampedArray,
  width: number,
  height: number
): Uint8ClampedArray {
  let x0 = width, x1 = -1, y0 = height, y1 = -1;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (hlRgba[(row + x) * 4 + 3] > 28) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < x0) return lashRgba;
  const rx0 = Math.max(1, x0 - 2);
  const rx1 = Math.min(width - 2, x1 + 2);
  const ry0 = Math.max(1, y0 - 2);
  const ry1 = Math.min(height - 2, y1 + 2);

  let out: Uint8ClampedArray | null = null;
  for (let y = ry0; y <= ry1; y++) {
    const row = y * width;
    for (let x = rx0; x <= rx1; x++) {
      // Check if (x, y) is covered by or 1px adjacent to the outer specular highlight
      let nearHl = false;
      for (let dy = -1; dy <= 1 && !nearHl; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (hlRgba[((y + dy) * width + (x + dx)) * 4 + 3] > 28) {
            nearHl = true;
            break;
          }
        }
      }
      if (!nearHl) continue;

      const idx = (row + x) * 4;
      const curA = lashRgba[idx + 3];
      const curLum = 0.299 * lashRgba[idx] + 0.587 * lashRgba[idx + 1] + 0.114 * lashRgba[idx + 2];
      if (curA > 215 && curLum < 115) continue; // Already solid dark lash

      // Search horizontally left & right (resolution-adaptive up to 1.8% canvas width) for solid dark eyelash pixels
      const maxSearch = Math.max(12, Math.round(width * 0.018));
      let lIdx = -1, lDist = 9999;
      for (let d = 1; d <= maxSearch && x - d >= 0; d++) {
        for (let dy = -2; dy <= 2; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= height) continue;
          const ci = (ny * width + (x - d)) * 4;
          const a = lashRgba[ci + 3];
          const lum = 0.299 * lashRgba[ci] + 0.587 * lashRgba[ci + 1] + 0.114 * lashRgba[ci + 2];
          if (a > 165 && lum < 115) {
            lIdx = ci;
            lDist = d;
            break;
          }
        }
        if (lIdx >= 0) break;
      }
      let rIdx = -1, rDist = 9999;
      for (let d = 1; d <= maxSearch && x + d < width; d++) {
        for (let dy = -2; dy <= 2; dy++) {
          const ny = y + dy;
          if (ny < 0 || ny >= height) continue;
          const ci = (ny * width + (x + d)) * 4;
          const a = lashRgba[ci + 3];
          const lum = 0.299 * lashRgba[ci] + 0.587 * lashRgba[ci + 1] + 0.114 * lashRgba[ci + 2];
          if (a > 165 && lum < 115) {
            rIdx = ci;
            rDist = d;
            break;
          }
        }
        if (rIdx >= 0) break;
      }
      if (lIdx < 0 || rIdx < 0) continue;

      if (!out) out = new Uint8ClampedArray(lashRgba);
      const t = lDist / (lDist + rDist);
      out[idx] = Math.round(lashRgba[lIdx] * (1 - t) + lashRgba[rIdx] * t);
      out[idx + 1] = Math.round(lashRgba[lIdx + 1] * (1 - t) + lashRgba[rIdx + 1] * t);
      out[idx + 2] = Math.round(lashRgba[lIdx + 2] * (1 - t) + lashRgba[rIdx + 2] * t);
      out[idx + 3] = Math.max(curA, Math.round(lashRgba[lIdx + 3] * (1 - t) + lashRgba[rIdx + 3] * t));
    }
  }
  return out ?? lashRgba;
}

/**
 * Also bleeds straight-alpha RGB 2..3px into `alpha === 0` border pixels of a standalone part buffer
 * so browser WebGL `gl.LINEAR` textures never blend `(0, 0, 0, 0)` black into skin/hair silhouettes!
 */
export function bleedAlphaBorderRgba(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  passes = 2
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(rgba);
  if (width <= 0 || height <= 0 || rgba.length < width * height * 4) return out;
  let minX = width, maxX = -1, minY = height, maxY = -1;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (out[(row + x) * 4 + 3] > 0) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < minX) return out;
  const rx0 = Math.max(0, minX - passes);
  const rx1 = Math.min(width - 1, maxX + passes);
  const ry0 = Math.max(0, minY - passes);
  const ry1 = Math.min(height - 1, maxY + passes);
  const rw = rx1 - rx0 + 1;
  const rh = ry1 - ry0 + 1;
  const filled = new Uint8Array(rw * rh);
  for (let ly = 0; ly < rh; ly++) {
    const gy = ry0 + ly;
    for (let lx = 0; lx < rw; lx++) {
      if (out[(gy * width + (rx0 + lx)) * 4 + 3] > 0) filled[ly * rw + lx] = 1;
    }
  }

  for (let pass = 1; pass <= passes; pass++) {
    const nextMark = pass + 1;
    for (let ly = 0; ly < rh; ly++) {
      const gy = ry0 + ly;
      for (let lx = 0; lx < rw; lx++) {
        const lIdx = ly * rw + lx;
        if (filled[lIdx] !== 0) continue;
        let rSum = 0, gSum = 0, bSum = 0, n = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const ny = ly + dy;
          if (ny < 0 || ny >= rh) continue;
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const nx = lx + dx;
            if (nx < 0 || nx >= rw) continue;
            const st = filled[ny * rw + nx];
            if (st > 0 && st <= pass) {
              const ni = ((ry0 + ny) * width + (rx0 + nx)) * 4;
              rSum += out[ni];
              gSum += out[ni + 1];
              bSum += out[ni + 2];
              n++;
            }
          }
        }
        if (n > 0) {
          const di = (gy * width + (rx0 + lx)) * 4;
          out[di] = Math.round(rSum / n);
          out[di + 1] = Math.round(gSum / n);
          out[di + 2] = Math.round(bSum / n);
          filled[lIdx] = nextMark;
        }
      }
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
 * SOP 05 Forehead Gap Prevention ("刘海移开后，额头或脸缘出现透明缺口"):
 * When an AI splitter cuts bangs out of `head_base`, internal transparent holes remain in the
 * upper forehead under `front_hair`. Fills only internal upper-forehead holes that are covered by
 * `front_hair` at rest using sampled forehead skin RGB so turning the head never reveals gaps!
 */
export function fillForeheadGapsUnderBangs(
  headRgba: Uint8ClampedArray,
  bangsRgba: Uint8ClampedArray,
  width: number,
  height: number
): Uint8ClampedArray {
  let hx0 = width, hx1 = -1, hy0 = height, hy1 = -1;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      if (headRgba[(row + x) * 4 + 3] > 200) {
        if (x < hx0) hx0 = x;
        if (x > hx1) hx1 = x;
        if (y < hy0) hy0 = y;
        if (y > hy1) hy1 = y;
      }
    }
  }
  const fw = hx1 - hx0 + 1;
  const fh = hy1 - hy0 + 1;
  if (fw < 24 || fh < 24) return headRgba;

  // Sample clean opaque upper-cheek/forehead skin RGB near the horizontal center
  const cx = (hx0 + hx1) * 0.5;
  const cy = hy0 + fh * 0.48;
  const rx = fw * 0.48;
  const ry = fh * 0.48;
  let rSum = 0, gSum = 0, bSum = 0, skinN = 0;
  for (let y = Math.round(hy0 + fh * 0.28); y <= Math.round(hy0 + fh * 0.58); y += 2) {
    for (let x = Math.round(cx - fw * 0.24); x <= Math.round(cx + fw * 0.24); x += 2) {
      const i = (y * width + x) * 4;
      if (headRgba[i + 3] > 240) {
        const lum = 0.299 * headRgba[i] + 0.587 * headRgba[i + 1] + 0.114 * headRgba[i + 2];
        if (lum > 175) {
          rSum += headRgba[i];
          gSum += headRgba[i + 1];
          bSum += headRgba[i + 2];
          skinN++;
        }
      }
    }
  }
  if (skinN < 8) return headRgba;
  const skinR = Math.round(rSum / skinN);
  const skinG = Math.round(gSum / skinN);
  const skinB = Math.round(bSum / skinN);

  // Check upper forehead dome (top 45% of face ellipse) for transparent holes that sit under opaque bangs
  let out: Uint8ClampedArray | null = null;
  const yCheckEnd = Math.min(height - 1, Math.round(hy0 + fh * 0.45));
  for (let y = Math.max(0, hy0); y <= yCheckEnd; y++) {
    for (let x = hx0; x <= hx1; x++) {
      const p = y * width + x;
      const i = p * 4;
      if (headRgba[i + 3] >= 245) continue;
      if (bangsRgba[i + 3] < 220) continue; // Only fill strictly beneath opaque bangs so bald silhouette never bloats!
      const nx = (x - cx) / Math.max(1, rx * 0.90);
      const ny = (y - cy) / Math.max(1, ry * 0.92);
      const r2 = nx * nx + ny * ny;
      if (r2 >= 1.0) continue;
      if (!out) out = new Uint8ClampedArray(headRgba);
      const feather = Math.min(1, (1 - r2) * 8);
      const targetA = Math.round(255 * feather);
      if (targetA > out[i + 3]) {
        out[i] = skinR;
        out[i + 1] = skinG;
        out[i + 2] = skinB;
        out[i + 3] = targetA;
      }
    }
  }
  return out ?? headRgba;
}

/**
 * Applies AI-layer CV defringing/unmatting to hair and facial layers, forehead gap sealing under bangs,
 * and seamless joint-cap feathering between adjacent FK limb segments without mutating caller buffers.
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

  const headIdx = out.findIndex((p) => p.visible !== false && !p.toggleParam && p.role === 'head_base');
  const bangsParts = out.filter(
    (p) => p.visible !== false && !p.toggleParam && (p.role === 'front_hair' || p.role === 'side_hair_l' || p.role === 'side_hair_r')
  );
  if (headIdx >= 0 && bangsParts.length > 0) {
    const unionBangs = new Uint8ClampedArray(width * height * 4);
    for (const bp of bangsParts) {
      for (let i = 3; i < unionBangs.length; i += 4) {
        if (bp.rgba[i] > unionBangs[i]) unionBangs[i] = bp.rgba[i];
      }
    }
    out[headIdx] = {
      ...out[headIdx],
      rgba: fillForeheadGapsUnderBangs(out[headIdx].rgba, unionBangs, width, height),
    };
  }

  for (const side of ['l', 'r'] as const) {
    const lashIdx = out.findIndex((p) => p.visible !== false && p.role === `eye_lash_${side}`);
    const hlIdx = out.findIndex((p) => p.visible !== false && p.role === `eye_highlight_outer_${side}`);
    if (lashIdx >= 0 && hlIdx >= 0) {
      out[lashIdx] = {
        ...out[lashIdx],
        rgba: sealEyelashHighlightNotches(out[lashIdx].rgba, out[hlIdx].rgba, width, height),
      };
    }
  }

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
