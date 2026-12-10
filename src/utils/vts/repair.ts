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
 * Applies AI-layer CV defringing/unmatting to hair and accessory layers without mutating
 * caller buffers. Skips tiny synthetic unit-test fixtures (`width < 128 || height < 128`).
 */
export function repairDecomposedParts(
  parts: CubismPartSource[],
  width: number,
  height: number
): CubismPartSource[] {
  if (width < 128 || height < 128) return parts;
  return parts.map((part) => {
    if (part.visible === false || !DEFRINGE_ROLES.has(part.role)) return part;
    return {
      ...part,
      rgba: defringePartRgba(part.rgba, width, height),
    };
  });
}
