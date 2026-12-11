import type { AvatarLandmarks } from '../../types/rig';
import type { CubismPartSource } from '../cubismBuilder';

function createBlank(width: number, height: number) {
  return new Uint8ClampedArray(width * height * 4);
}

function copyPixel(dst: Uint8ClampedArray, src: Uint8ClampedArray, idx: number, alphaScale = 1) {
  dst[idx] = src[idx];
  dst[idx + 1] = src[idx + 1];
  dst[idx + 2] = src[idx + 2];
  dst[idx + 3] = Math.round(src[idx + 3] * alphaScale);
}

function hasVisiblePixels(rgba: Uint8ClampedArray, minPixels = 64): boolean {
  let count = 0;
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i] > 20) {
      count++;
      if (count >= minPixels) return true;
    }
  }
  return false;
}

/**
 * Creates a subtly darker, cooler-shaded copy of an existing part's exact pixels
 * to act as a commercial Live2D 3D thickness / side-wall layer (zero color mismatch).
 */
function shadeSilhouette(
  src: Uint8ClampedArray,
  width: number,
  height: number,
  rMul: number,
  gMul: number,
  bMul: number,
  softenOutline = false
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < src.length; i += 4) {
    const a = src[i + 3];
    if (a <= 10) continue;
    let r = src[i];
    let g = src[i + 1];
    let b = src[i + 2];
    if (softenOutline) {
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      if (lum < 210) {
        r = 235; g = 232; b = 244;
      }
    }
    out[i] = Math.round(r * rMul);
    out[i + 1] = Math.round(g * gMul);
    out[i + 2] = Math.round(b * bMul);
    out[i + 3] = a;
  }
  return out;
}

/**
 * Generates a soft, warm-tinted bangs drop-shadow texture from `front_hair`'s alpha mask
 * (commercial Live2D "内阴影 / 额头投影" technique). Placed on the face depth plane and
 * clipped to `head_base`, it automatically creates floating 3D air-gap parallax under the bangs!
 */
function synthesizeHairCastShadow(
  frontBangs: Uint8ClampedArray,
  headPart: CubismPartSource | undefined,
  width: number,
  height: number,
  lm: AvatarLandmarks,
  zIndex: number
): CubismPartSource {
  const cx = lm.headCenter.x * width;
  const cy = lm.headCenter.y * height;
  const rx = Math.max(8, lm.faceRadius.rx * width);
  const ry = Math.max(8, lm.faceRadius.ry * height);

  // Sample warm shadow tint directly from head_base cheek/skin pixels (zero color mismatch)
  let sr = 216, sg = 172, sb = 182;
  if (headPart) {
    let rSum = 0, gSum = 0, bSum = 0, n = 0;
    const hSrc = headPart.rgba;
    for (let y = Math.max(0, Math.round(cy - 0.4 * ry)); y <= Math.min(height - 1, Math.round(cy + 0.4 * ry)); y += 3) {
      for (let x = Math.max(0, Math.round(cx - 0.6 * rx)); x <= Math.min(width - 1, Math.round(cx + 0.6 * rx)); x += 3) {
        const idx = (y * width + x) * 4;
        if (hSrc[idx + 3] > 200) {
          rSum += hSrc[idx]; gSum += hSrc[idx + 1]; bSum += hSrc[idx + 2]; n++;
        }
      }
    }
    if (n > 0) {
      sr = Math.round((rSum / n) * 0.86);
      sg = Math.round((gSum / n) * 0.74);
      sb = Math.round((bSum / n) * 0.82);
    }
  }

  // Offset slightly downward (+0.11 * ry) and apply fast 2-pass separable box blur over the face ROI
  const shiftY = Math.max(3, Math.round(ry * 0.11));
  const x0 = Math.max(0, Math.floor(cx - rx * 1.4));
  const x1 = Math.min(width - 1, Math.ceil(cx + rx * 1.4));
  const y0 = Math.max(0, Math.floor(cy - ry * 1.6));
  const y1 = Math.min(height - 1, Math.ceil(cy + ry * 1.3));
  const roiW = x1 - x0 + 1;
  const roiH = y1 - y0 + 1;

  const alphaA = new Float32Array(roiW * roiH);
  for (let y = 0; y < roiH; y++) {
    const sy = y0 + y - shiftY;
    if (sy < 0 || sy >= height) continue;
    for (let x = 0; x < roiW; x++) {
      const sx = x0 + x;
      alphaA[y * roiW + x] = frontBangs[(sy * width + sx) * 4 + 3] / 255;
    }
  }

  // Horizontal + vertical soft blur (radius ~6px scaled to canvas)
  const rad = Math.max(2, Math.min(8, Math.round(rx * 0.055)));
  const alphaB = new Float32Array(roiW * roiH);
  for (let y = 0; y < roiH; y++) {
    let acc = 0;
    let cnt = 0;
    for (let k = 0; k <= Math.min(rad, roiW - 1); k++) { acc += alphaA[y * roiW + k]; cnt++; }
    for (let x = 0; x < roiW; x++) {
      alphaB[y * roiW + x] = acc / cnt;
      if (x + rad + 1 < roiW) { acc += alphaA[y * roiW + x + rad + 1]; cnt++; }
      if (x - rad >= 0) { acc -= alphaA[y * roiW + x - rad]; cnt--; }
    }
  }
  const rgba = createBlank(width, height);
  // Multiply (乘算/正片叠底) shadow color: soft warm mauve tint that darkens skin cleanly without muddy grey
  const mr = Math.min(255, Math.max(175, Math.round(sr * 1.06)));
  const mg = Math.min(255, Math.max(155, Math.round(sg * 1.04)));
  const mb = Math.min(255, Math.max(175, Math.round(sb * 1.08)));
  for (let x = 0; x < roiW; x++) {
    let acc = 0;
    let cnt = 0;
    for (let k = 0; k <= Math.min(rad, roiH - 1); k++) { acc += alphaB[k * roiW + x]; cnt++; }
    for (let y = 0; y < roiH; y++) {
      const blurred = acc / cnt;
      if (blurred > 0.03) {
        const idx = ((y0 + y) * width + (x0 + x)) * 4;
        rgba[idx] = mr;
        rgba[idx + 1] = mg;
        rgba[idx + 2] = mb;
        rgba[idx + 3] = Math.round(Math.min(1, blurred) * 108); // soft multiply-blended cast shadow
      }
      if (y + rad + 1 < roiH) { acc += alphaB[(y + rad + 1) * roiW + x]; cnt++; }
      if (y - rad >= 0) { acc -= alphaB[(y - rad) * roiW + x]; cnt--; }
    }
  }

  return {
    id: 'part_front_hair_cast_shadow',
    name: '前发投影(内阴影)',
    role: 'custom',
    zIndex,
    rgba,
    opacity: 1,
    visible: true,
    followHead: 1,
    physicsWeight: 0,
    view: 'front',
  };
}

/**
 * Splits lateral human ears cleanly off `head_base` so `head_base` becomes a pure
 * smooth anime face oval suitable for 3D cheek-dip silhouette sculpting, while the
 * ears rotate independently in 3D behind/beside the jawline.
 */
function splitHeadHumanEars(
  headPart: CubismPartSource,
  width: number,
  height: number,
  lm: AvatarLandmarks
): CubismPartSource[] {
  const cx = lm.headCenter.x * width;
  const cy = lm.headCenter.y * height;
  const rx = Math.max(8, lm.faceRadius.rx * width);
  const ry = Math.max(8, lm.faceRadius.ry * height);
  const src = headPart.rgba;

  // Measure the smooth face half-width above and below the ear band to locate ear roots accurately
  const measureRowHalfWidth = (dyNorm: number) => {
    const y = Math.max(0, Math.min(height - 1, Math.round(cy + dyNorm * ry)));
    let minX = width;
    let maxX = 0;
    for (let x = 0; x < width; x++) {
      if (src[(y * width + x) * 4 + 3] > 20) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
      }
    }
    return minX < maxX ? [cx - minX, maxX - cx] : [0, 0];
  };

  const [aboveL, aboveR] = measureRowHalfWidth(-0.22);
  const [midL, midR] = measureRowHalfWidth(0.02);
  const [belowL, belowR] = measureRowHalfWidth(0.36);

  // Only split ears when there is a genuine lateral protrusion (> 5% of rx beyond smooth cheek interpolation)
  const expectedMidL = aboveL * 0.62 + belowL * 0.38;
  const expectedMidR = aboveR * 0.62 + belowR * 0.38;
  if (midL < expectedMidL + rx * 0.05 && midR < expectedMidR + rx * 0.05) {
    return [headPart];
  }

  const headClean = new Uint8ClampedArray(src);
  const earL = createBlank(width, height);
  const earR = createBlank(width, height);
  const yStart = Math.max(0, Math.floor(cy - 0.16 * ry));
  const yEnd = Math.min(height - 1, Math.ceil(cy + 0.36 * ry));

  for (let y = yStart; y <= yEnd; y++) {
    const t = (y - yStart) / Math.max(1, yEnd - yStart);
    // Smooth cubic taper of the jawline cheek edge from temple (aboveL) down to cheek (belowL)
    const smoothT = t * t * (3 - 2 * t);
    const cutL = cx - (aboveL * (1 - smoothT) + belowL * smoothT);
    const cutR = cx + (aboveR * (1 - smoothT) + belowR * smoothT);

    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      if (src[idx + 3] <= 10) continue;

      if (x < cutL + 3) {
        copyPixel(earL, src, idx, 1);
        if (x < cutL - 1) {
          headClean[idx + 3] = 0;
        }
      } else if (x > cutR - 3) {
        copyPixel(earR, src, idx, 1);
        if (x > cutR + 1) {
          headClean[idx + 3] = 0;
        }
      }
    }
  }

  if (!hasVisiblePixels(earL, 30) && !hasVisiblePixels(earR, 30)) {
    return [headPart];
  }

  const out: CubismPartSource[] = [];
  if (hasVisiblePixels(earL, 30)) {
    out.push({
      id: `${headPart.id}_ear_human_l`,
      name: `${headPart.name}_左耳`,
      role: 'custom',
      zIndex: headPart.zIndex - 2,
      rgba: earL,
      opacity: headPart.opacity ?? 1,
      visible: true,
      followHead: 1,
      physicsWeight: 0,
      view: 'front',
    });
  }
  if (hasVisiblePixels(earR, 30)) {
    out.push({
      id: `${headPart.id}_ear_human_r`,
      name: `${headPart.name}_右耳`,
      role: 'custom',
      zIndex: headPart.zIndex - 1,
      rgba: earR,
      opacity: headPart.opacity ?? 1,
      visible: true,
      followHead: 1,
      physicsWeight: 0,
      view: 'front',
    });
  }
  out.push({ ...headPart, rgba: headClean });
  return out;
}

/**
 * Splits tall crown animal ears (bunny/cat/fox ears) cleanly off `back_hair` into
 * independent 3D `ear_l` and `ear_r` parts while preserving the solid pink hair dome
 * and removing any duplicate floating halo ghost above the crown.
 */
function splitBackHairCrownEars(
  backPart: CubismPartSource,
  width: number,
  height: number,
  lm: AvatarLandmarks,
  hasFrontHalo: boolean
): CubismPartSource[] {
  const cx = lm.headCenter.x * width;
  const cy = lm.headCenter.y * height;
  const rx = Math.max(8, lm.faceRadius.rx * width);
  const ry = Math.max(8, lm.faceRadius.ry * height);
  const src = backPart.rgba;

  // Check if there are tall appendages well above the hair crown
  const crownTopY = Math.max(0, Math.round(cy - 1.78 * ry));
  const earFloorY = Math.min(height - 1, Math.round(cy - 0.12 * ry));
  let aboveCount = 0;
  for (let y = 0; y < crownTopY; y++) {
    for (let x = 0; x < width; x++) {
      if (src[(y * width + x) * 4 + 3] > 20) aboveCount++;
    }
  }
  if (aboveCount < 200) return [backPart];

  // Sample average hair-dome color right below the crown (center of back hair dome)
  let hr = 0, hg = 0, hb = 0, hCount = 0;
  for (let y = Math.max(0, Math.round(cy - 1.15 * ry)); y <= Math.min(height - 1, Math.round(cy - 0.35 * ry)); y += 2) {
    for (let x = Math.max(0, Math.round(cx - 0.65 * rx)); x <= Math.min(width - 1, Math.round(cx + 0.65 * rx)); x += 2) {
      const idx = (y * width + x) * 4;
      if (src[idx + 3] > 200) {
        hr += src[idx]; hg += src[idx + 1]; hb += src[idx + 2]; hCount++;
      }
    }
  }
  const hairR = hCount > 0 ? hr / hCount : 245;
  const hairG = hCount > 0 ? hg / hCount : 195;
  const hairB = hCount > 0 ? hb / hCount : 220;

  // Color distance from the main hair dome color (ears are typically distinct or extending outside crown ellipse)
  const isHairDomeColor = (r: number, g: number, b: number) => {
    const dr = r - hairR;
    const dg = g - hairG;
    const db = b - hairB;
    return dr * dr + dg * dg + db * db < 42 * 42;
  };

  // Flood-fill left & right ears starting from opaque pixels well above the crown or outside the hair dome
  // Left ear seed zone: x < cx - 0.22 * rx, y < crownTopY
  // Right ear seed zone: x > cx + 0.22 * rx, y < crownTopY (skipping small central halo pieces if front hair already has halo)
  const label = new Uint8Array(width * height); // 1 = earL, 2 = earR, 3 = duplicate halo to remove
  const queue = new Int32Array(width * height);

  const runFlood = (seedCheck: (x: number, y: number) => boolean, mark: number, sideSign: -1 | 1) => {
    let head = 0;
    let tail = 0;
    for (let y = 0; y < crownTopY; y++) {
      for (let x = 0; x < width; x++) {
        const p = y * width + x;
        if (label[p] !== 0) continue;
        if (src[p * 4 + 3] <= 18) continue;
        if (seedCheck(x, y)) {
          label[p] = mark;
          queue[tail++] = p;
        }
      }
    }
    while (head < tail) {
      const p = queue[head++];
      const px = p % width;
      const py = (p - px) / width;
      const neighbors = [p - 1, p + 1, p - width, p + width];
      for (const np of neighbors) {
        if (np < 0 || np >= width * height || label[np] !== 0) continue;
        const nx = np % width;
        const ny = (np - nx) / width;
        if (Math.abs(nx - px) > 1) continue;
        if (ny > earFloorY) continue;
        const idx = np * 4;
        if (src[idx + 3] <= 16) continue;

        // Prevent crossing to the opposite side across the center line
        if (sideSign < 0 && nx > cx - 0.12 * rx) continue;
        if (sideSign > 0 && nx < cx + 0.12 * rx) continue;

        // Avoid grabbing faint duplicate halo bubbles next to the ears
        if (hasFrontHalo && ny < cy - 1.62 * ry && nx > cx - 0.25 * rx && nx < cx + 0.72 * rx && src[idx + 3] < 210) {
          continue;
        }

        // Stop whenever we hit the pink hair dome (either its interior OR its outer silhouette strands!)
        const r = src[idx], g = src[idx + 1], b = src[idx + 2];
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        const sat = Math.max(r, g, b) - Math.min(r, g, b);
        const absU = Math.abs(nx - cx) / rx;
        // Pom-poms are bright low-saturation white fluff sitting right at ear roots (ny < cy - 1.15 * ry)
        const isPomPom = lum > 220 && sat < 28 && ny < cy - 1.14 * ry && absU > 0.22 && absU < 0.95;
        // Below ny = cy - 1.58*ry, pink hair-dome pixels (and hair outline below pom-poms inside |u| < 1.55) stay on back_hair!
        const isPinkish = r - g > 14 && r > 170;
        const isDarkOutline = lum < 175 && absU < 1.15;
        const inHairZone = ny > cy - 1.62 * ry && absU < 1.48;
        if (!isPomPom && inHairZone && (isHairDomeColor(r, g, b) || (ny > cy - 1.14 * ry && (isPinkish || isDarkOutline)))) {
          continue;
        }
        // Below cy - 1.12 * ry, only long drooping outer ear tips (outside |u| > 1.16, non-pink) belong to ears
        if (ny > cy - 1.12 * ry && (absU < 1.16 || isPinkish)) {
          continue;
        }
        label[np] = mark;
        queue[tail++] = np;
      }
    }
  };

  // Seed left ear from left high pixels (x < cx - 0.22*rx, y < crownTopY)
  runFlood((x, y) => x < cx - 0.22 * rx && y < crownTopY, 1, -1);
  // Seed right ear from far-right pixels (x > cx + 0.85*rx, y < crownTopY) so it doesn't grab the central halo first
  runFlood((x, y) => x > cx + 0.85 * rx && y < crownTopY, 2, 1);
  // Also allow right ear pixels inside [0.30*rx, 0.85*rx] if below halo or connected to right ear
  // Absorb 2px anti-aliased outer rim + any disconnected non-pink outer ear outline slivers into earL/earR
  const labelExpanded = new Uint8Array(label);
  for (let pass = 0; pass < 3; pass++) {
    const prev = pass === 0 ? label : new Uint8Array(labelExpanded);
    for (let y = 1; y < Math.min(height - 1, earFloorY + 4); y++) {
      for (let x = 1; x < width - 1; x++) {
        const p = y * width + x;
        if (labelExpanded[p] !== 0) continue;
        const idx = p * 4;
        if (src[idx + 3] === 0) continue;
        const absU = Math.abs(x - cx) / rx;
        const r = src[idx], g = src[idx + 1], b = src[idx + 2];
        const isPinkHair = (r - g > 14 && r > 170) || isHairDomeColor(r, g, b);
        if (isPinkHair && y > cy - 1.55 * ry && absU < 1.35) continue;
        const m = prev[p - 1] || prev[p + 1] || prev[p - width] || prev[p + width];
        if (m) {
          labelExpanded[p] = m;
        } else if (pass === 0 && !isPinkHair && y < cy - 0.25 * ry && absU > 1.22) {
          // Catch thin disconnected dark/grey outer ear-edge slivers left outside the hair silhouette
          labelExpanded[p] = x < cx ? 1 : 2;
        }
      }
    }
  }

  // Any remaining pixels strictly above crownTopY between [-0.25*rx, +0.90*rx] are the duplicate halo ghost
  const earL = createBlank(width, height);
  const earR = createBlank(width, height);
  const dome = new Uint8ClampedArray(src);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      const idx = p * 4;
      if (src[idx + 3] <= 0) continue;
      if (labelExpanded[p] === 1) {
        copyPixel(earL, src, idx, 1);
        dome[idx + 3] = 0;
      } else if (labelExpanded[p] === 2) {
        copyPixel(earR, src, idx, 1);
        dome[idx + 3] = 0;
      } else if (hasFrontHalo && y < cy - 1.62 * ry && x > cx - 0.35 * rx && x < cx + 1.05 * rx) {
        // Strip duplicate faint halo from back_hair when front_hair already carries the crisp halo
        dome[idx + 3] = 0;
      }
    }
  }

  if (!hasVisiblePixels(earL, 120) || !hasVisiblePixels(earR, 120)) {
    return [backPart];
  }

  return [
    {
      id: `${backPart.id}_ear_l_depth`,
      name: `${backPart.name}_左兽耳厚度`,
      role: 'custom',
      zIndex: backPart.zIndex - 4,
      rgba: shadeSilhouette(earL, width, height, 0.91, 0.90, 0.96, true),
      opacity: backPart.opacity ?? 1,
      visible: true,
      followHead: 1,
      physicsWeight: 0.45,
      view: 'front',
    },
    {
      id: `${backPart.id}_ear_r_depth`,
      name: `${backPart.name}_右兽耳厚度`,
      role: 'custom',
      zIndex: backPart.zIndex - 3,
      rgba: shadeSilhouette(earR, width, height, 0.91, 0.90, 0.96, true),
      opacity: backPart.opacity ?? 1,
      visible: true,
      followHead: 1,
      physicsWeight: 0.45,
      view: 'front',
    },
    {
      id: `${backPart.id}_ear_l`,
      name: `${backPart.name}_左兽耳`,
      role: 'custom',
      zIndex: backPart.zIndex - 2,
      rgba: earL,
      opacity: backPart.opacity ?? 1,
      visible: true,
      followHead: 1,
      physicsWeight: 0.45,
      view: 'front',
    },
    {
      id: `${backPart.id}_ear_r`,
      name: `${backPart.name}_右兽耳`,
      role: 'custom',
      zIndex: backPart.zIndex - 1,
      rgba: earR,
      opacity: backPart.opacity ?? 1,
      visible: true,
      followHead: 1,
      physicsWeight: 0.45,
      view: 'front',
    },
    { ...backPart, rgba: dome },
  ];
}

/**
 * Splits a floating crown halo/ahoge ornament above the bangs crown cleanly off `front_hair`
 * so the halo can orbit independently in 3D space above the head.
 */
function splitFrontHairHalo(
  frontPart: CubismPartSource,
  width: number,
  height: number,
  lm: AvatarLandmarks
): { parts: CubismPartSource[]; hasHalo: boolean } {
  const cy = lm.headCenter.y * height;
  const ry = Math.max(8, lm.faceRadius.ry * height);
  const src = frontPart.rgba;
  const splitY = Math.max(0, Math.round(cy - 1.84 * ry));

  let abovePixels = 0;
  for (let y = 0; y < splitY; y++) {
    for (let x = 0; x < width; x++) {
      if (src[(y * width + x) * 4 + 3] > 20) abovePixels++;
    }
  }
  if (abovePixels < 150) return { parts: [frontPart], hasHalo: false };

  const halo = createBlank(width, height);
  const bangs = new Uint8ClampedArray(src);
  const feather = 6;
  for (let y = 0; y < splitY + feather; y++) {
    const t = y < splitY ? 1 : 1 - (y - splitY) / feather;
    for (let x = 0; x < width; x++) {
      const idx = (y * width + x) * 4;
      if (src[idx + 3] <= 10) continue;
      copyPixel(halo, src, idx, t);
      bangs[idx + 3] = Math.round(src[idx + 3] * (1 - t));
    }
  }

  return {
    hasHalo: true,
    parts: [
      { ...frontPart, rgba: bangs },
      {
        id: `${frontPart.id}_halo`,
        name: `${frontPart.name}_头顶光环`,
        role: 'accessory',
        zIndex: frontPart.zIndex + 2,
        rgba: halo,
        opacity: frontPart.opacity ?? 1,
        visible: true,
        followHead: 1,
        physicsWeight: 0.3,
        view: 'front',
      },
    ],
  };
}

/**
 * Synthesizes delicate, 100% skin-color-matched anime 3/4 nose contour layers
 * (left-turn `<` and right-turn `>`) directly from `head_base`'s jawline stroke & blush colors.
 */
function synthesizeColorMatchedNoseParts(
  headPart: CubismPartSource,
  width: number,
  height: number,
  lm: AvatarLandmarks
): CubismPartSource[] {
  const cx = lm.headCenter.x * width;
  const cy = lm.headCenter.y * height;
  const rx = Math.max(8, lm.faceRadius.rx * width);
  const ry = Math.max(8, lm.faceRadius.ry * height);
  const src = headPart.rgba;

  // Sample exact jawline stroke color near the chin edge (darkest warm opaque pixels near bottom of head_base)
  let lineR = 175, lineG = 122, lineB = 118, bestLum = 999;
  let skinR = 252, skinG = 236, skinB = 232, skinN = 0;
  for (let y = Math.max(0, Math.round(cy + 0.35 * ry)); y <= Math.min(height - 1, Math.round(cy + 0.92 * ry)); y++) {
    for (let x = Math.max(0, Math.round(cx - 0.55 * rx)); x <= Math.min(width - 1, Math.round(cx + 0.55 * rx)); x++) {
      const idx = (y * width + x) * 4;
      if (src[idx + 3] < 200) continue;
      const r = src[idx], g = src[idx + 1], b = src[idx + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      if (lum > 100 && lum < bestLum) {
        bestLum = lum;
        lineR = r; lineG = g; lineB = b;
      }
      if (lum > 220) {
        skinR += r; skinG += g; skinB += b; skinN++;
      }
    }
  }
  if (skinN > 0) {
    skinR /= skinN; skinG /= skinN; skinB /= skinN;
  }
  // Soft shadow color blended from exact skin + lineart
  const shadR = Math.round(skinR * 0.86 + lineR * 0.14);
  const shadG = Math.round(skinG * 0.84 + lineG * 0.16);
  const shadB = Math.round(skinB * 0.86 + lineB * 0.14);

  const makeNose = (dir: -1 | 1): CubismPartSource => {
    const rgba = createBlank(width, height);
    const nx = cx;
    const ny = cy + 0.16 * ry;
    const h = Math.max(10, ry * 0.22);
    const w = Math.max(5, rx * 0.085);
    const strokeR = Math.max(1.0, width / 950);

    // Draw a subtle soft anime 3/4 nose wedge: gentle shadow triangle on trailing side + crisp curved tip line
    const x0 = Math.max(0, Math.floor(nx - w * 2.5));
    const x1 = Math.min(width - 1, Math.ceil(nx + w * 2.5));
    const y0 = Math.max(0, Math.floor(ny - h * 0.7));
    const y1 = Math.min(height - 1, Math.ceil(ny + h * 0.7));

    for (let y = y0; y <= y1; y++) {
      const ty = (y - (ny - h * 0.45)) / h; // 0 = bridge top, 0.72 = tip, 1.0 = under-tip
      if (ty < -0.1 || ty > 1.15) continue;
      // Smooth anime nose curve profile X(ty)
      const tipX = ty < 0.72
        ? nx + dir * w * Math.pow(Math.max(0, ty / 0.72), 1.35)
        : nx + dir * w * Math.max(0, 1 - (ty - 0.72) / 0.28) * 0.92;

      for (let x = x0; x <= x1; x++) {
        const dx = x - tipX;
        const dist = Math.abs(dx);
        const idx = (y * width + x) * 4;

        // Soft triangular skin-matched shading on the inner side of the nose bridge
        const innerDist = -dir * dx;
        if (ty >= 0.08 && ty <= 0.95 && innerDist >= 0 && innerDist < w * 1.15) {
          const shadowFalloff = (1 - innerDist / (w * 1.15)) * Math.sin(Math.min(1, ty) * Math.PI);
          const sa = Math.min(0.45, shadowFalloff * 0.52);
          if (sa > 0.02) {
            rgba[idx] = shadR;
            rgba[idx + 1] = shadG;
            rgba[idx + 2] = shadB;
            rgba[idx + 3] = Math.round(sa * 255);
          }
        }

        // Crisp delicate anime nose-tip stroke (strongest near the tip ty ∈ [0.42, 0.92])
        const tipWeight = Math.exp(-(((ty - 0.68) / 0.24) ** 2));
        if (dist < strokeR * 1.6 && tipWeight > 0.15) {
          const lineAlpha = Math.max(0, 1 - dist / (strokeR * 1.5)) * tipWeight * 0.82;
          const prevA = rgba[idx + 3] / 255;
          const outA = Math.min(1, lineAlpha + prevA * (1 - lineAlpha));
          if (outA > 0.01) {
            rgba[idx] = Math.round((lineR * lineAlpha + rgba[idx] * prevA * (1 - lineAlpha)) / outA);
            rgba[idx + 1] = Math.round((lineG * lineAlpha + rgba[idx + 1] * prevA * (1 - lineAlpha)) / outA);
            rgba[idx + 2] = Math.round((lineB * lineAlpha + rgba[idx + 2] * prevA * (1 - lineAlpha)) / outA);
            rgba[idx + 3] = Math.round(outA * 255);
          }
        }
      }
    }

    return {
      id: `part_nose_3d_${dir < 0 ? 'l' : 'r'}`,
      name: dir < 0 ? '立体鼻影(左)' : '立体鼻影(右)',
      role: 'custom',
      zIndex: headPart.zIndex + 15,
      rgba,
      opacity: 1,
      visible: true,
      followHead: 1,
      physicsWeight: 0,
      view: 'front',
    };
  };

  return [makeNose(-1), makeNose(1)];
}

/**
 * Commercial Object-Based Front-Hair Decomposer (aligned directly with Aiduo 3.0's
 * real Cubism object hierarchy: 头顶 + 前中发 + 前两边L/R & 下两L/R + 刘海蝴蝶结 + 发夹 + 呆毛/光环):
 *   1. Discrete physical accessories (`headpiece` / 刘海蝴蝶结 & `hairpin` / 发夹) are extracted by
 *      connected-component + achromatic/non-hair color segmentation with crisp outlines — NEVER
 *      merged into hair or cut by blind coordinate boxes!
 *   2. Hair behind lifted accessories is cleanly reconstructed via hair-color-guided directional
 *      diffusion inpainting (along vertical hair flow) so zero ghosting or holes ever appear.
 *   3. `前中发` (center bangs) vs `前两边L/R + 下两L/R` (left/right side framing locks & dangling chin curls)
 *      are split by **Dynamic-Programming Minimum-Luminance Lineart Seam Tracing** starting from the
 *      exact inner-cheek silhouette arches and following the ACTUAL drawn dark hair strand strokes!
 *   4. `头顶` (`hair_crown`) forms a solid underlying skull dome behind the bangs so pitch-down glides
 *      all foreground hair pieces rigidly (sY = 1.000, ZERO vertical stretching, ZERO gaps!).
 */
function splitFrontHairCommercial(
  bangsInput: CubismPartSource,
  width: number,
  height: number,
  lm: AvatarLandmarks
): {
  crown?: CubismPartSource;
  sideL?: CubismPartSource;
  sideR?: CubismPartSource;
  bangs: CubismPartSource;
  headpieceShadow?: CubismPartSource;
  headpiece?: CubismPartSource;
  hairpinLShadow?: CubismPartSource;
  hairpinL?: CubismPartSource;
  hairpinRShadow?: CubismPartSource;
  hairpinR?: CubismPartSource;
} {
  const cx = lm.headCenter.x * width;
  const cy = lm.headCenter.y * height;
  const rx = Math.max(8, lm.faceRadius.rx * width);
  const ry = Math.max(8, lm.faceRadius.ry * height);
  const browY = lm.leftBrow.y * height;
  const eyeY = lm.leftEye.y * height;
  const src = bangsInput.rgba;

  // Measure opaque bounds and per-row horizontal extent of front_hair
  let topY = height;
  let botY = 0;
  let minXAll = width;
  let maxXAll = 0;
  const rowMinX = new Int32Array(height).fill(width);
  const rowMaxX = new Int32Array(height).fill(-1);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (src[(y * width + x) * 4 + 3] > 20) {
        if (y < topY) topY = y;
        if (y > botY) botY = y;
        if (x < minXAll) minXAll = x;
        if (x > maxXAll) maxXAll = x;
        if (x < rowMinX[y]) rowMinX[y] = x;
        if (x > rowMaxX[y]) rowMaxX[y] = x;
      }
    }
  }

  // Only split genuine anime front-hair portraits with sufficient crown height & width
  if (topY >= browY - 0.35 * ry || cy - topY < 0.9 * ry || maxXAll - minXAll < 1.35 * rx) {
    return { bangs: bangsInput };
  }

  // 1. Sample dominant hair color (excluding dark lineart and bright desaturated accessories)
  const rSamples: number[] = [];
  const gSamples: number[] = [];
  const bSamples: number[] = [];
  for (let y = topY + 2; y <= Math.min(height - 1, Math.round(eyeY + 0.4 * ry)); y += 2) {
    for (let x = Math.max(0, Math.round(cx - 1.2 * rx)); x <= Math.min(width - 1, Math.round(cx + 1.2 * rx)); x += 2) {
      const idx = (y * width + x) * 4;
      if (src[idx + 3] < 200) continue;
      const r = src[idx], g = src[idx + 1], b = src[idx + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const sat = Math.max(r, g, b) - Math.min(r, g, b);
      if (lum > 115 && !(lum > 212 && sat < 24)) {
        rSamples.push(r);
        gSamples.push(g);
        bSamples.push(b);
      }
    }
  }
  const median = (arr: number[], fallback: number) => {
    if (arr.length === 0) return fallback;
    arr.sort((a, b) => a - b);
    return arr[Math.floor(arr.length * 0.5)];
  };
  const domR = median(rSamples, 246);
  const domG = median(gSamples, 194);
  const domB = median(bSamples, 224);
  const domSat = Math.max(domR, domG, domB) - Math.min(domR, domG, domB);

  // 2. Object-based Connected-Component extraction of discrete non-hair accessories (headpiece/bow & hairpins)
  const xMinRoi = Math.max(1, minXAll);
  const xMaxRoi = Math.min(width - 2, maxXAll);
  const yMaxRoi = Math.min(height - 2, Math.min(botY, Math.round(eyeY + 1.6 * ry)));
  const ornSeed = new Uint8Array(width * height);
  if (domSat >= 18) {
    for (let y = topY; y <= yMaxRoi; y++) {
      for (let x = xMinRoi; x <= xMaxRoi; x++) {
        const p = y * width + x;
        const i = p * 4;
        if (src[i + 3] < 120) continue;
        const r = src[i], g = src[i + 1], b = src[i + 2];
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        const sat = Math.max(r, g, b) - Math.min(r, g, b);
        const dDom = Math.hypot(r - domR, g - domG, b - domB);
        if (lum > 195 && sat < Math.min(18, domSat * 0.44) && Math.abs(r - g) < 12 && dDom > 24) {
          ornSeed[p] = 1;
        }
      }
    }
  }

  // Disconnect thin vertical specular hair-shine streaks (< 16px wide below upper forehead) so they never merge into bow!
  const ornFiltered = new Uint8Array(ornSeed);
  const shineCutY = Math.round(cy - 0.92 * ry);
  for (let y = shineCutY; y <= yMaxRoi; y++) {
    let x = xMinRoi;
    while (x <= xMaxRoi) {
      if (!ornSeed[y * width + x]) {
        x++;
        continue;
      }
      const start = x;
      while (x <= xMaxRoi && ornSeed[y * width + x]) x++;
      const runLen = x - start;
      const midU = ((start + x) * 0.5 - cx) / rx;
      if (runLen < 18 && Math.abs(midU) < 0.48) {
        for (let k = start; k < x; k++) ornFiltered[y * width + k] = 0;
      }
    }
  }

  // Bridge 2px internal fold lines + include 2px dark/grey accessory outline rim
  const ornClosed = new Uint8Array(ornFiltered);
  for (let y = Math.max(2, topY); y <= yMaxRoi - 2; y++) {
    for (let x = Math.max(2, xMinRoi); x <= xMaxRoi - 2; x++) {
      const p = y * width + x;
      if (ornClosed[p] || src[p * 4 + 3] < 60) continue;
      const horiz = (ornFiltered[p - 1] || ornFiltered[p - 2]) && (ornFiltered[p + 1] || ornFiltered[p + 2]);
      const vert =
        (ornFiltered[p - width] || ornFiltered[p - 2 * width]) &&
        (ornFiltered[p + width] || ornFiltered[p + 2 * width]);
      if (horiz || vert) ornClosed[p] = 1;
    }
  }
  const ornMask = new Uint8Array(ornClosed);
  for (let y = Math.max(2, topY); y <= yMaxRoi - 2; y++) {
    for (let x = Math.max(2, xMinRoi); x <= xMaxRoi - 2; x++) {
      const p = y * width + x;
      if (ornClosed[p] || src[p * 4 + 3] < 40) continue;
      let adj = 0;
      for (let dy = -2; dy <= 2 && !adj; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          if (ornClosed[(y + dy) * width + (x + dx)]) {
            adj = 1;
            break;
          }
        }
      }
      if (!adj) continue;
      const i = p * 4;
      const r = src[i], g = src[i + 1], b = src[i + 2];
      const sat = Math.max(r, g, b) - Math.min(r, g, b);
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      // Only absorb genuinely achromatic lace/outline pixels into accessory mask (never pink-tinted hair bleed!)
      if (sat < Math.min(22, domSat * 0.55) && Math.abs(r - g) < 14 && lum < 225) ornMask[p] = 1;
    }
  }

  // Classify connected components into `headpiece` (刘海蝴蝶结), `hairpinL` (左发夹), `hairpinR` (右发夹)
  const cc = new Int32Array(width * height);
  const q = new Int32Array(width * height);
  let nextCc = 1;
  const bowMask = new Uint8Array(width * height);
  const pinLMask = new Uint8Array(width * height);
  const pinRMask = new Uint8Array(width * height);
  let bowTopY = -1;
  let bowBotY = -1;

  for (let y = topY; y <= yMaxRoi; y++) {
    for (let x = xMinRoi; x <= xMaxRoi; x++) {
      const p = y * width + x;
      if (!ornMask[p] || cc[p]) continue;
      const id = nextCc++;
      let qh = 0, qt = 0, minX = x, maxX = x, minY = y, maxY = y;
      cc[p] = id;
      q[qt++] = p;
      while (qh < qt) {
        const cp = q[qh++];
        const cpx = cp % width;
        const cpy = (cp - cpx) / width;
        if (cpx < minX) minX = cpx;
        if (cpx > maxX) maxX = cpx;
        if (cpy < minY) minY = cpy;
        if (cpy > maxY) maxY = cpy;
        for (const np of [cp - 1, cp + 1, cp - width, cp + width]) {
          if (np < 0 || np >= width * height || !ornMask[np] || cc[np]) continue;
          if (Math.abs((np % width) - cpx) > 1) continue;
          cc[np] = id;
          q[qt++] = np;
        }
      }
      const cw = maxX - minX + 1;
      const ch = maxY - minY + 1;
      const uMid = ((minX + maxX) * 0.5 - cx) / rx;
      const vMid = ((minY + maxY) * 0.5 - cy) / ry;
      const minPinArea = Math.max(120, Math.round(rx * ry * 0.022));
      if (qt < minPinArea) continue;
      // Reject tall narrow vertical hair-shine streaks inside center bangs
      if (ch > cw * 2.0 && Math.abs(uMid) < 0.5 && vMid > -1.05) continue;

      if (vMid < -0.9 && Math.abs(uMid) < 0.45 && cw > 0.58 * rx) {
        for (let k = 0; k < qt; k++) bowMask[q[k]] = 1;
        if (bowTopY < 0 || minY < bowTopY) bowTopY = minY;
        if (maxY > bowBotY) bowBotY = maxY;
      } else if (Math.abs(uMid) > 0.52 && cw >= 0.14 * rx && ch >= 0.1 * ry && cw < 0.72 * rx && ch < 0.6 * ry) {
        const targetPin = uMid < 0 ? pinLMask : pinRMask;
        for (let k = 0; k < qt; k++) targetPin[q[k]] = 1;
      }
    }
  }

  // Build discrete accessory RGBA layers with clean anti-aliased & chroma-decontaminated outer rims
  const bowRgba = createBlank(width, height);
  const pinLRgba = createBlank(width, height);
  const pinRRgba = createBlank(width, height);
  const toInpaint = new Uint8Array(width * height);
  const copyCleanAccessory = (dst: Uint8ClampedArray, mask: Uint8Array) => {
    for (let y = Math.max(1, topY); y < Math.min(height - 1, yMaxRoi + 1); y++) {
      for (let x = Math.max(1, xMinRoi); x < Math.min(width - 1, xMaxRoi + 1); x++) {
        const p = y * width + x;
        if (!mask[p]) continue;
        toInpaint[p] = 1;
        const i = p * 4;
        // Count 8-neighbors inside mask to feather & decontaminate outer 1px rim cleanly
        const n8 =
          mask[p - 1] + mask[p + 1] + mask[p - width] + mask[p + width] +
          mask[p - width - 1] + mask[p - width + 1] + mask[p + width - 1] + mask[p + width + 1];
        if (n8 < 8) {
          const r = src[i], g = src[i + 1], b = src[i + 2];
          const lum = 0.299 * r + 0.587 * g + 0.114 * b;
          // Drop stray hair-colored fringe pixels on the outer rim; neutralize subtle pink bleed on lace outline
          const pinkBleed = r - g;
          if (pinkBleed > 18 && lum < 225) continue;
          const neutralMix = pinkBleed > 8 ? 0.72 : 0;
          dst[i] = Math.round(r * (1 - neutralMix) + lum * neutralMix);
          dst[i + 1] = Math.round(g * (1 - neutralMix) + lum * neutralMix);
          dst[i + 2] = Math.round(b * (1 - neutralMix) + lum * neutralMix);
          const edgeAlpha = n8 <= 3 ? 0.55 : n8 <= 5 ? 0.78 : 0.92;
          dst[i + 3] = Math.round(src[i + 3] * edgeAlpha);
        } else {
          copyPixel(dst, src, i, 1);
        }
      }
    }
  };
  copyCleanAccessory(bowRgba, bowMask);
  copyCleanAccessory(pinLRgba, pinLMask);
  copyCleanAccessory(pinRRgba, pinRMask);

  // 3. Reconstruct 100% clean, artifact-free hair-only buffer behind lifted accessories!
  // Exact separable dilation (no stride skipping!) -> unconditional 4px core pad + selective outer fringe pad + closing!
  const hairOnly = new Uint8ClampedArray(src);
  const dilateExact = (mask: Uint8Array, radius: number): Uint8Array => {
    const tmp = new Uint8Array(width * height);
    const out = new Uint8Array(width * height);
    for (let y = topY; y <= yMaxRoi; y++) {
      let rem = 0;
      const row = y * width;
      for (let x = xMinRoi; x <= xMaxRoi; x++) {
        if (mask[row + x]) rem = radius + 1;
        if (rem > 0) { tmp[row + x] = 1; rem--; }
      }
      rem = 0;
      for (let x = xMaxRoi; x >= xMinRoi; x--) {
        if (mask[row + x]) rem = radius + 1;
        if (rem > 0) { tmp[row + x] = 1; rem--; }
      }
    }
    for (let x = xMinRoi; x <= xMaxRoi; x++) {
      let rem = 0;
      for (let y = topY; y <= yMaxRoi; y++) {
        if (tmp[y * width + x]) rem = radius + 1;
        if (rem > 0) { out[y * width + x] = 1; rem--; }
      }
      rem = 0;
      for (let y = yMaxRoi; y >= topY; y--) {
        if (tmp[y * width + x]) rem = radius + 1;
        if (rem > 0) { out[y * width + x] = 1; rem--; }
      }
    }
    return out;
  };

  const padUncond = Math.max(3, Math.round(ry * 0.032));
  const fringeR = Math.max(7, Math.min(16, Math.round(ry * 0.11)));
  const corePad = dilateExact(toInpaint, padUncond);
  const outerRing = dilateExact(toInpaint, fringeR);
  const inpaintDilated = new Uint8Array(corePad);
  for (let y = topY; y <= yMaxRoi; y++) {
    for (let x = xMinRoi; x <= xMaxRoi; x++) {
      const p = y * width + x;
      if (inpaintDilated[p] || !outerRing[p] || src[p * 4 + 3] < 20) continue;
      const i = p * 4;
      const r = src[i], g = src[i + 1], b = src[i + 2];
      const sat = Math.max(r, g, b) - Math.min(r, g, b);
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const dDom = Math.hypot(r - domR, g - domG, b - domB);
      // Swallow ALL non-hair dark/blue/grey lace outlines & drop shadows near lifted accessories!
      if (sat < domSat * 0.68 || lum < 172 || dDom > 50) inpaintDilated[p] = 1;
    }
  }
  // 2-pass morphological hole closing inside inpaintDilated so zero isolated fringe islands remain!
  for (let pass = 0; pass < 2; pass++) {
    const snap = new Uint8Array(inpaintDilated);
    for (let y = Math.max(1, topY); y < yMaxRoi; y++) {
      for (let x = Math.max(1, xMinRoi); x < xMaxRoi; x++) {
        const p = y * width + x;
        if (snap[p]) continue;
        const n4 = snap[p - 1] + snap[p + 1] + snap[p - width] + snap[p + width];
        if (n4 >= 3) inpaintDilated[p] = 1;
      }
    }
  }

  const known = new Uint8Array(width * height);
  const rF = new Float32Array(width * height);
  const gF = new Float32Array(width * height);
  const bF = new Float32Array(width * height);
  let hasAnyInpaint = false;
  for (let y = topY; y <= yMaxRoi; y++) {
    for (let x = xMinRoi; x <= xMaxRoi; x++) {
      const p = y * width + x;
      const i = p * 4;
      rF[p] = src[i];
      gF[p] = src[i + 1];
      bF[p] = src[i + 2];
      if (inpaintDilated[p]) {
        hasAnyInpaint = true;
      } else if (src[i + 3] > 180) {
        const r = src[i], g = src[i + 1], b = src[i + 2];
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        const dDom = Math.hypot(r - domR, g - domG, b - domB);
        // Seed strictly from clean hair-colored pixels (never dark outlines or pale-blue bow shadows!)
        if (lum > 142 && dDom < 56) known[p] = 1;
      }
    }
  }

  if (hasAnyInpaint) {
    // Multi-pass directional onion-peel inpaint favoring vertical hair-strand continuity (2.6x vertical weight)
    for (let pass = 0; pass < 110; pass++) {
      const newlyKnown: number[] = [];
      for (let y = topY; y <= yMaxRoi; y++) {
        for (let x = xMinRoi; x <= xMaxRoi; x++) {
          const p = y * width + x;
          if (!inpaintDilated[p] || known[p]) continue;
          let sr = 0, sg = 0, sb = 0, sw = 0;
          const nbs: Array<[number, number]> = [
            [p - width, 2.6],
            [p + width, 2.6],
            [p - 1, 1.0],
            [p + 1, 1.0],
          ];
          for (const [np, wt] of nbs) {
            if (np >= 0 && np < width * height && known[np]) {
              sr += rF[np] * wt;
              sg += gF[np] * wt;
              sb += bF[np] * wt;
              sw += wt;
            }
          }
          if (sw > 0) {
            rF[p] = sr / sw;
            gF[p] = sg / sw;
            bF[p] = sb / sw;
            newlyKnown.push(p);
          }
        }
      }
      for (const p of newlyKnown) known[p] = 1;
      if (newlyKnown.length === 0) break;
    }
    // Fill any unreached interior with dominant hair color before smoothing so no stale src pixels survive!
    for (let y = topY; y <= yMaxRoi; y++) {
      for (let x = xMinRoi; x <= xMaxRoi; x++) {
        const p = y * width + x;
        if (inpaintDilated[p] && !known[p]) {
          rF[p] = domR;
          gF[p] = domG;
          bF[p] = domB;
          known[p] = 1;
        }
      }
    }
    // 6-pass silky smoothing inside inpainted zone
    for (let s = 0; s < 6; s++) {
      for (let y = Math.max(1, topY); y < yMaxRoi; y++) {
        for (let x = Math.max(1, xMinRoi); x < xMaxRoi; x++) {
          const p = y * width + x;
          if (!inpaintDilated[p]) continue;
          rF[p] = (rF[p - width] * 2 + rF[p + width] * 2 + rF[p - 1] + rF[p + 1] + rF[p] * 2) / 8;
          gF[p] = (gF[p - width] * 2 + gF[p + width] * 2 + gF[p - 1] + gF[p + 1] + gF[p] * 2) / 8;
          bF[p] = (bF[p - width] * 2 + bF[p + width] * 2 + bF[p - 1] + bF[p + 1] + bF[p] * 2) / 8;
        }
      }
    }
    const maxScan = Math.max(48, Math.round(rx * 1.45));
    for (let y = topY; y <= yMaxRoi; y++) {
      for (let x = xMinRoi; x <= xMaxRoi; x++) {
        const p = y * width + x;
        if (!inpaintDilated[p]) continue;
        // Fill wherever hair actually existed underneath (scan wide enough to cross full forehead headband!)
        let hasL = false, hasR = false, hasU = false, hasD = false;
        for (let d = 1; d <= maxScan; d++) {
          if (!hasL && x - d >= 0 && !inpaintDilated[p - d] && src[(p - d) * 4 + 3] > 120) hasL = true;
          if (!hasR && x + d < width && !inpaintDilated[p + d] && src[(p + d) * 4 + 3] > 120) hasR = true;
          if (!hasU && y - d >= 0 && !inpaintDilated[p - d * width] && src[(p - d * width) * 4 + 3] > 120) hasU = true;
          if (!hasD && y + d < height && !inpaintDilated[p + d * width] && src[(p + d * width) * 4 + 3] > 120) hasD = true;
          if ((hasL && hasR) || (hasU && hasD)) break;
        }
        const i = p * 4;
        if ((hasL && hasR) || (hasU && hasD)) {
          hairOnly[i] = Math.round(rF[p]);
          hairOnly[i + 1] = Math.round(gF[p]);
          hairOnly[i + 2] = Math.round(bF[p]);
          hairOnly[i + 3] = 255;
        } else {
          hairOnly[i + 3] = 0;
        }
      }
    }
  }

  // 4. LINEART-GUIDED DP SEAM TRACING to separate `前中发` (center bangs) from `前两边L/R + 下两L/R` (side locks)!
  // Locate the exact inner-cheek hair arch on left & right at eyeY + 0.14*ry (outward from center face opening)
  const archScanY = Math.min(height - 2, Math.round(eyeY + 0.14 * ry));
  let leftArchX = Math.max(1, Math.round(cx - 0.68 * rx));
  let rightArchX = Math.min(width - 2, Math.round(cx + 0.68 * rx));
  for (let x = Math.round(cx); x >= Math.max(1, Math.round(cx - 1.25 * rx)); x--) {
    if (hairOnly[(archScanY * width + x) * 4 + 3] > 80) {
      leftArchX = x;
      break;
    }
  }
  for (let x = Math.round(cx); x <= Math.min(width - 2, Math.round(cx + 1.25 * rx)); x++) {
    if (hairOnly[(archScanY * width + x) * 4 + 3] > 80) {
      rightArchX = x;
      break;
    }
  }

  const traceLineartSeam = (startX: number, sideSign: -1 | 1): Int32Array => {
    const seamX = new Int32Array(height).fill(startX);
    const yTop = topY;
    const yBot = archScanY;
    const rows = yBot - yTop + 1;
    if (rows < 8) return seamX;
    const targetTopX = Math.round(cx + sideSign * 0.26 * rx);
    const halfBand = Math.max(8, Math.round(0.24 * rx));
    const cost = new Float32Array(rows * width).fill(1e9);
    const prev = new Int32Array(rows * width).fill(-1);

    for (let dx = -6; dx <= 6; dx++) {
      const x = Math.max(1, Math.min(width - 2, startX + dx));
      cost[(rows - 1) * width + x] = Math.abs(dx) * 8;
    }
    for (let r = rows - 2; r >= 0; r--) {
      const y = yTop + r;
      const t = r / Math.max(1, rows - 1);
      const guideX = targetTopX + (startX - targetTopX) * Math.pow(t, 0.75);
      const x0 = Math.max(1, Math.floor(guideX - halfBand));
      const x1 = Math.min(width - 2, Math.ceil(guideX + halfBand));
      for (let x = x0; x <= x1; x++) {
        const i = (y * width + x) * 4;
        const a = hairOnly[i + 3];
        // Follow dark drawn hair lineart strokes & transparent gaps (low cost), avoid slicing through flat bright locks!
        const lum = a < 40 ? 0 : 0.299 * hairOnly[i] + 0.587 * hairOnly[i + 1] + 0.114 * hairOnly[i + 2];
        const pxCost = lum + Math.abs(x - guideX) * 0.65;
        let bestC = 1e9;
        let bestPx = x;
        for (let step = -2; step <= 2; step++) {
          const nx = x + step;
          if (nx < 0 || nx >= width) continue;
          const c = cost[(r + 1) * width + nx] + Math.abs(step) * 14;
          if (c < bestC) {
            bestC = c;
            bestPx = nx;
          }
        }
        cost[r * width + x] = bestC + pxCost;
        prev[r * width + x] = bestPx;
      }
    }
    let bestTopX = targetTopX;
    let bestTopC = 1e9;
    for (let x = Math.max(1, targetTopX - halfBand); x <= Math.min(width - 2, targetTopX + halfBand); x++) {
      if (cost[x] < bestTopC) {
        bestTopC = cost[x];
        bestTopX = x;
      }
    }
    let curX = bestTopX;
    for (let r = 0; r < rows; r++) {
      seamX[yTop + r] = curX;
      const nextX = prev[r * width + curX];
      if (nextX >= 0) curX = nextX;
    }
    const smoothed = new Int32Array(seamX);
    for (let y = yTop; y <= yBot; y++) {
      let s = 0, c = 0;
      for (let k = Math.max(yTop, y - 4); k <= Math.min(yBot, y + 4); k++) {
        s += seamX[k];
        c++;
      }
      smoothed[y] = Math.round(s / c);
    }
    return smoothed;
  };

  const leftSeam = traceLineartSeam(leftArchX, -1);
  const rightSeam = traceLineartSeam(rightArchX, 1);

  // 5. Build seamless crown arch & 4 watertight hair layers (`hair_crown`, `side_hair_l`, `side_hair_r`, `bangs_center`)
  const crownCenterY =
    bowTopY > topY + 10
      ? Math.max(topY + 8, bowTopY - Math.round(0.14 * ry))
      : Math.round(topY + 0.18 * (browY - topY));
  const crownArchY = (x: number) => {
    const u = (x - cx) / rx;
    return crownCenterY + 0.14 * ry * Math.min(1.6, u * u);
  };

  // Smooth per-column crown color profile (strictly pure hair pixels near domR/G/B, excluding outlines & white/gray headband!)
  const colR = new Float32Array(width).fill(domR);
  const colG = new Float32Array(width).fill(domG);
  const colB = new Float32Array(width).fill(domB);
  const colHas = new Uint8Array(width);
  for (let x = minXAll; x <= maxXAll; x++) {
    const archY = Math.round(crownArchY(x));
    let sr = 0, sg = 0, sb = 0, sn = 0;
    for (let y = topY + 3; y < Math.min(height, archY); y++) {
      const idx = (y * width + x) * 4;
      if (hairOnly[idx + 3] < 220) continue;
      const r = hairOnly[idx], g = hairOnly[idx + 1], b = hairOnly[idx + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const dist = Math.hypot(r - domR, g - domG, b - domB);
      if (lum > 140 && dist < 72) {
        sr += r; sg += g; sb += b; sn++;
      }
    }
    if (sn >= 3) {
      colR[x] = sr / sn;
      colG[x] = sg / sn;
      colB[x] = sb / sn;
      colHas[x] = 1;
    }
  }
  const smoothR = new Float32Array(width);
  const smoothG = new Float32Array(width);
  const smoothB = new Float32Array(width);
  const smoothRad = Math.max(4, Math.round(rx * 0.12));
  for (let x = minXAll; x <= maxXAll; x++) {
    let ar = 0, ag = 0, ab = 0, aw = 0;
    for (let k = Math.max(minXAll, x - smoothRad); k <= Math.min(maxXAll, x + smoothRad); k++) {
      const wgt = colHas[k] ? 2 : 0.4;
      ar += colR[k] * wgt; ag += colG[k] * wgt; ab += colB[k] * wgt; aw += wgt;
    }
    smoothR[x] = aw > 0 ? ar / aw : domR;
    smoothG[x] = aw > 0 ? ag / aw : domG;
    smoothB[x] = aw > 0 ? ab / aw : domB;
  }

  const crownRgba = createBlank(width, height);
  const sideLRgba = createBlank(width, height);
  const sideRRgba = createBlank(width, height);
  const bangsRgba = createBlank(width, height);

  const crownFeather = Math.max(14, Math.round(ry * 0.22));
  const crownUnderFadeStart = browY - 0.22 * ry;
  const crownUnderFadeEnd = browY + 0.22 * ry;
  const bangsBottomCutY = archScanY + Math.round(0.1 * ry);
  const bangsBottomFeather = Math.max(6, Math.round(ry * 0.08));
  const seamFeatherPx = Math.max(3, Math.round(rx * 0.035));
  const sideTuckPx = Math.max(10, Math.round(rx * 0.14)); // Side locks tuck underneath center bangs along the real lineart seam!

  const smoothstep = (e0: number, e1: number, val: number) => {
    const t = Math.max(0, Math.min(1, (val - e0) / Math.max(1e-6, e1 - e0)));
    return t * t * (3 - 2 * t);
  };

  for (let y = topY; y <= botY; y++) {
    const rMin = rowMinX[y];
    const rMax = rowMaxX[y];
    if (rMax < rMin) continue;
    const ls = y <= archScanY ? leftSeam[y] : Math.round(cx);
    const rs = y <= archScanY ? rightSeam[y] : Math.round(cx);
    const bangsVertKeep = 1 - smoothstep(bangsBottomCutY - bangsBottomFeather, bangsBottomCutY + bangsBottomFeather, y);

    for (let x = rMin; x <= rMax; x++) {
      const idx = (y * width + x) * 4;
      const a = hairOnly[idx + 3];
      const archY = crownArchY(x);

      // A. hair_crown (头顶发包): solid upper dome + inset smooth color-matched under-fill behind bangs
      if (y <= crownUnderFadeEnd) {
        const underDepthT = smoothstep(archY, crownUnderFadeEnd, y);
        const horizInset = Math.round(rx * 0.12 * underDepthT);
        const insideSpan = x >= rMin + 2 + horizInset && x <= rMax - 2 - horizInset;
        if (y <= archY + Math.round(crownFeather * 0.5)) {
          if (a > 10) copyPixel(crownRgba, hairOnly, idx, 1);
        } else if (insideSpan) {
          const underFade = 1 - smoothstep(crownUnderFadeStart, crownUnderFadeEnd, y);
          const synthBlend = smoothstep(archY + crownFeather * 0.35, archY + crownFeather * 1.45, y);
          const depthShade = 1 - 0.04 * underDepthT;
          const sr = smoothR[x] * depthShade;
          const sg = smoothG[x] * depthShade;
          const sb = smoothB[x] * depthShade;
          const lumH = 0.299 * hairOnly[idx] + 0.587 * hairOnly[idx + 1] + 0.114 * hairOnly[idx + 2];
          const dDomH = Math.hypot(hairOnly[idx] - domR, hairOnly[idx + 1] - domG, hairOnly[idx + 2] - domB);
          // Suppress dark bangs lineart inside the smooth crown dome backing under bangs
          const origUse = a > 30 && lumH > 158 && dDomH < 52 ? 1 - synthBlend : 0;
          const baseAlpha = a > 10 ? a : 255;
          const edgeTaper = Math.min(1, Math.min(x - (rMin + horizInset), rMax - horizInset - x) / Math.max(4, rx * 0.06));
          const outA = Math.round(baseAlpha * underFade * edgeTaper);
          if (outA > 4) {
            crownRgba[idx] = Math.round(hairOnly[idx] * origUse + sr * (1 - origUse));
            crownRgba[idx + 1] = Math.round(hairOnly[idx + 1] * origUse + sg * (1 - origUse));
            crownRgba[idx + 2] = Math.round(hairOnly[idx + 2] * origUse + sb * (1 - origUse));
            crownRgba[idx + 3] = outA;
          }
        }
      }

      if (a <= 10) continue;

      const belowCrown = smoothstep(archY - crownFeather * 0.35, archY + crownFeather * 0.85, y);
      if (belowCrown <= 0.005) continue;

      // B. bangs_center (前中发): bounded cleanly by the drawn lineart seams [leftSeam[y] .. rightSeam[y]]!
      const inLeft = smoothstep(ls - seamFeatherPx, ls + seamFeatherPx, x);
      const inRight = 1 - smoothstep(rs - seamFeatherPx, rs + seamFeatherPx, x);
      const bangsMask = belowCrown * inLeft * inRight * bangsVertKeep;
      if (bangsMask > 0.005) {
        copyPixel(bangsRgba, hairOnly, idx, bangsMask);
      }

      // C. side_hair_l (左侧发/鬓角 + 左垂发): left of leftSeam[y] (+ inward overlap tuck underneath center bangs!)
      const sideLHoriz = 1 - smoothstep(ls + seamFeatherPx * 0.5, ls + sideTuckPx, x);
      const sideLChin = x < cx ? 1 - bangsVertKeep : 0;
      const sideLMask = belowCrown * Math.max(sideLHoriz, sideLChin);
      if (sideLMask > 0.005) {
        copyPixel(sideLRgba, hairOnly, idx, sideLMask);
      }

      // D. side_hair_r (右侧发/鬓角 + 右垂发): right of rightSeam[y] (+ inward overlap tuck underneath center bangs!)
      const sideRHoriz = smoothstep(rs - sideTuckPx, rs - seamFeatherPx * 0.5, x);
      const sideRChin = x >= cx ? 1 - bangsVertKeep : 0;
      const sideRMask = belowCrown * Math.max(sideRHoriz, sideRChin);
      if (sideRMask > 0.005) {
        copyPixel(sideRRgba, hairOnly, idx, sideRMask);
      }
    }
  }

  if (!hasVisiblePixels(crownRgba, 120) || !hasVisiblePixels(bangsRgba, 120)) {
    return { bangs: bangsInput };
  }

  const outCrown: CubismPartSource = {
    id: `${bangsInput.id}_crown`,
    name: `${bangsInput.name}_头顶发包`,
    role: 'hair_crown',
    zIndex: bangsInput.zIndex - 4,
    rgba: crownRgba,
    opacity: bangsInput.opacity ?? 1,
    visible: true,
    followHead: 1,
    physicsWeight: 0,
    view: 'front',
  };
  const outSideL: CubismPartSource | undefined = hasVisiblePixels(sideLRgba, 80)
    ? {
        id: `${bangsInput.id}_side_l`,
        name: `${bangsInput.name}_左侧发`,
        role: 'side_hair_l',
        zIndex: bangsInput.zIndex - 2,
        rgba: sideLRgba,
        opacity: bangsInput.opacity ?? 1,
        visible: true,
        followHead: 1,
        physicsWeight: bangsInput.physicsWeight ?? 0.55,
        view: 'front',
      }
    : undefined;
  const outSideR: CubismPartSource | undefined = hasVisiblePixels(sideRRgba, 80)
    ? {
        id: `${bangsInput.id}_side_r`,
        name: `${bangsInput.name}_右侧发`,
        role: 'side_hair_r',
        zIndex: bangsInput.zIndex - 1,
        rgba: sideRRgba,
        opacity: bangsInput.opacity ?? 1,
        visible: true,
        followHead: 1,
        physicsWeight: bangsInput.physicsWeight ?? 0.55,
        view: 'front',
      }
    : undefined;
  const buildContactShadow = (
    accRgba: Uint8ClampedArray,
    id: string,
    name: string,
    zIndex: number,
    maxAlpha = 0.34
  ): CubismPartSource => {
    const outRgba = createBlank(width, height);
    const shiftY = Math.max(2, Math.round(ry * 0.032));
    const blurR = Math.max(3, Math.min(8, Math.round(ry * 0.036)));
    const aBuf = new Float32Array(width * height);
    const tmp = new Float32Array(width * height);
    const blurred = new Float32Array(width * height);
    let minX = width, maxX = -1, minY = height, maxY = -1;
    for (let y = topY; y <= yMaxRoi; y++) {
      for (let x = xMinRoi; x <= xMaxRoi; x++) {
        const a = accRgba[(y * width + x) * 4 + 3] / 255;
        if (a <= 0.04) continue;
        const dy = Math.min(height - 1, y + shiftY);
        aBuf[dy * width + x] = Math.max(aBuf[dy * width + x], a);
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (dy < minY) minY = dy;
        if (dy > maxY) maxY = dy;
      }
    }
    if (maxX >= minX) {
      const bx0 = Math.max(0, minX - blurR - 2);
      const bx1 = Math.min(width - 1, maxX + blurR + 2);
      const by0 = Math.max(0, minY - blurR - 2);
      const by1 = Math.min(height - 1, maxY + blurR + 2);
      // 2-pass separable box blur for soft organic contact shadow
      for (let pass = 0; pass < 2; pass++) {
        const srcA = pass === 0 ? aBuf : blurred;
        for (let y = by0; y <= by1; y++) {
          const row = y * width;
          let sum = 0;
          let cnt = 0;
          for (let x = bx0; x <= Math.min(bx1, bx0 + blurR); x++) { sum += srcA[row + x]; cnt++; }
          for (let x = bx0; x <= bx1; x++) {
            tmp[row + x] = cnt > 0 ? sum / cnt : 0;
            const addX = x + blurR + 1;
            const remX = x - blurR;
            if (addX <= bx1) { sum += srcA[row + addX]; cnt++; }
            if (remX >= bx0) { sum -= srcA[row + remX]; cnt--; }
          }
        }
        for (let x = bx0; x <= bx1; x++) {
          let sum = 0;
          let cnt = 0;
          for (let y = by0; y <= Math.min(by1, by0 + blurR); y++) { sum += tmp[y * width + x]; cnt++; }
          for (let y = by0; y <= by1; y++) {
            blurred[y * width + x] = cnt > 0 ? sum / cnt : 0;
            const addY = y + blurR + 1;
            const remY = y - blurR;
            if (addY <= by1) { sum += tmp[addY * width + x]; cnt++; }
            if (remY >= by0) { sum -= tmp[remY * width + x]; cnt--; }
          }
        }
      }
      // Cool rose-plum multiply tint derived from dominant hair color, clipped strictly inside hairOnly silhouette!
      const sR = Math.round(Math.max(90, domR * 0.64));
      const sG = Math.round(Math.max(70, domG * 0.52));
      const sB = Math.round(Math.max(105, domB * 0.72));
      for (let y = by0; y <= by1; y++) {
        for (let x = bx0; x <= bx1; x++) {
          const p = y * width + x;
          const hairAlpha = hairOnly[p * 4 + 3] / 255;
          if (hairAlpha < 0.25) continue;
          const sa = blurred[p] * hairAlpha * maxAlpha;
          if (sa < 0.015) continue;
          const i = p * 4;
          outRgba[i] = sR;
          outRgba[i + 1] = sG;
          outRgba[i + 2] = sB;
          outRgba[i + 3] = Math.round(Math.min(1, sa) * 255);
        }
      }
    }
    return {
      id,
      name,
      role: 'custom',
      zIndex,
      rgba: outRgba,
      opacity: 1,
      visible: true,
      followHead: 1,
      physicsWeight: 0,
      blendMode: 'multiply',
      view: 'front',
    };
  };

  const outHeadpiece: CubismPartSource | undefined = hasVisiblePixels(bowRgba, 120)
    ? {
        id: `${bangsInput.id}_headpiece`,
        name: `${bangsInput.name}_刘海额饰`,
        role: 'headpiece',
        zIndex: bangsInput.zIndex + 2,
        rgba: bowRgba,
        opacity: bangsInput.opacity ?? 1,
        visible: true,
        followHead: 1,
        physicsWeight: 0.15,
        view: 'front',
      }
    : undefined;
  const outHeadpieceShadow: CubismPartSource | undefined = outHeadpiece
    ? buildContactShadow(bowRgba, `${bangsInput.id}_headpiece_shadow`, `${bangsInput.name}_额饰接触影`, bangsInput.zIndex + 1, 0.25)
    : undefined;
  const outPinL: CubismPartSource | undefined = hasVisiblePixels(pinLRgba, 60)
    ? {
        id: `${bangsInput.id}_hairpin_l`,
        name: `${bangsInput.name}_左发夹`,
        role: 'hairpin',
        zIndex: bangsInput.zIndex + 2,
        rgba: pinLRgba,
        opacity: bangsInput.opacity ?? 1,
        visible: true,
        followHead: 1,
        physicsWeight: 0.25,
        view: 'front',
      }
    : undefined;
  const outPinLShadow: CubismPartSource | undefined = outPinL
    ? buildContactShadow(pinLRgba, `${bangsInput.id}_hairpin_l_shadow`, `${bangsInput.name}_左发夹接触影`, bangsInput.zIndex + 1, 0.22)
    : undefined;
  const outPinR: CubismPartSource | undefined = hasVisiblePixels(pinRRgba, 60)
    ? {
        id: `${bangsInput.id}_hairpin_r`,
        name: `${bangsInput.name}_右发夹`,
        role: 'hairpin',
        zIndex: bangsInput.zIndex + 2,
        rgba: pinRRgba,
        opacity: bangsInput.opacity ?? 1,
        visible: true,
        followHead: 1,
        physicsWeight: 0.25,
        view: 'front',
      }
    : undefined;
  const outPinRShadow: CubismPartSource | undefined = outPinR
    ? buildContactShadow(pinRRgba, `${bangsInput.id}_hairpin_r_shadow`, `${bangsInput.name}_右发夹接触影`, bangsInput.zIndex + 1, 0.22)
    : undefined;

  return {
    crown: outCrown,
    sideL: outSideL,
    sideR: outSideR,
    bangs: { ...bangsInput, rgba: bangsRgba },
    headpieceShadow: outHeadpieceShadow,
    headpiece: outHeadpiece,
    hairpinLShadow: outPinLShadow,
    hairpinL: outPinL,
    hairpinRShadow: outPinRShadow,
    hairpinR: outPinR,
  };
}

/**
 * Automatically decomposes coarse front-view layers into finer Aiduo-3.0-aligned
 * object-level commercial sub-parts (skipping any object that is ALREADY provided as a dedicated layer!):
 *   - Discrete `headpiece` (刘海蝴蝶结), `hairpin` (发夹), `ahoge` (呆毛/光环)
 *   - Locked `hair_crown` (头顶发包) + lineart-seam-traced `front_hair` (前中发) & `side_hair_l/r` (左/右侧发)
 *   - Independent `animal_ear_l/r` (左右兔耳/兽耳), `human_ear_l/r`, `hair_cast_shadow`, and 3D `nose`
 */
/**
 * Commercial 3D Eye Highlight Extractor (涛姐ryla: "眼睛是重中之重，外高光是立体感的关键"):
 * Extracts the bright floating specular catchlights (`eye_highlight_outer_l/r`) from a single-layer
 * `eye_l`/`eye_r` texture using high-luminance iris-bounded connected components, and smoothly
 * inpaints the iris color behind them so the highlights can float & jiggle independently in 3D!
 */
function splitEyeOuterHighlight(
  eyePart: CubismPartSource,
  width: number,
  height: number,
  isLeft: boolean
): CubismPartSource[] {
  const src = eyePart.rgba;
  let minX = width, maxX = 0, minY = height, maxY = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (src[(y * width + x) * 4 + 3] > 60) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  const ew = maxX - minX + 1;
  const eh = maxY - minY + 1;
  if (ew < 16 || eh < 14) return [eyePart];

  // Focus inside the central iris zone (avoiding outer left/right white sclera corners!)
  const ix0 = Math.round(minX + ew * 0.18);
  const ix1 = Math.round(maxX - ew * 0.18);
  const iy0 = Math.round(minY + eh * 0.12);
  const iy1 = Math.round(maxY - eh * 0.18);

  const seed = new Uint8Array(width * height);
  for (let y = iy0; y <= iy1; y++) {
    for (let x = ix0; x <= ix1; x++) {
      const i = (y * width + x) * 4;
      if (src[i + 3] < 160) continue;
      const r = src[i], g = src[i + 1], b = src[i + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const sat = Math.max(r, g, b) - Math.min(r, g, b);
      // Bright glossy catchlight dot: near-pure white inside the colored iris
      if (lum > 236 && sat < 26) seed[y * width + x] = 1;
    }
  }

  // Connected components: keep compact catchlight dots surrounded by colored/darker iris (NOT the wide sclera!)
  const cc = new Int32Array(width * height);
  const q = new Int32Array(ew * eh + 16);
  const hlMask = new Uint8Array(width * height);
  let nextCc = 1;
  let totalHl = 0;

  for (let y = iy0; y <= iy1; y++) {
    for (let x = ix0; x <= ix1; x++) {
      const p = y * width + x;
      if (!seed[p] || cc[p]) continue;
      const id = nextCc++;
      let qh = 0, qt = 0, cMinX = x, cMaxX = x, cMinY = y, cMaxY = y;
      cc[p] = id;
      q[qt++] = p;
      while (qh < qt) {
        const cp = q[qh++];
        const cpx = cp % width;
        const cpy = (cp - cpx) / width;
        if (cpx < cMinX) cMinX = cpx;
        if (cpx > cMaxX) cMaxX = cpx;
        if (cpy < cMinY) cMinY = cpy;
        if (cpy > cMaxY) cMaxY = cpy;
        for (const np of [cp - 1, cp + 1, cp - width, cp + width]) {
          if (np < 0 || np >= width * height || !seed[np] || cc[np]) continue;
          const nx = np % width;
          const ny = (np - nx) / width;
          if (Math.abs(nx - cpx) > 1 || nx < ix0 || nx > ix1 || ny < iy0 || ny > iy1) continue;
          cc[np] = id;
          q[qt++] = np;
        }
      }
      const cw = cMaxX - cMinX + 1;
      const ch = cMaxY - cMinY + 1;
      // Reject tiny noise (< 6px) and overly large sclera slabs (> 35% of eye area)
      if (qt < 6 || qt > ew * eh * 0.16 || cw > ew * 0.42 || ch > eh * 0.45) continue;
      // Verify the dot sits surrounded by colored/darker iris pixels (not touching outer eye sclera margin)
      let coloredBorder = 0;
      let borderTotal = 0;
      for (let by = Math.max(minY, cMinY - 2); by <= Math.min(maxY, cMaxY + 2); by++) {
        for (let bx = Math.max(minX, cMinX - 2); bx <= Math.min(maxX, cMaxX + 2); bx++) {
          if (bx >= cMinX && bx <= cMaxX && by >= cMinY && by <= cMaxY) continue;
          const bi = (by * width + bx) * 4;
          if (src[bi + 3] < 120) continue;
          borderTotal++;
          const lum = 0.299 * src[bi] + 0.587 * src[bi + 1] + 0.114 * src[bi + 2];
          const sat = Math.max(src[bi], src[bi + 1], src[bi + 2]) - Math.min(src[bi], src[bi + 1], src[bi + 2]);
          if (lum < 215 || sat > 32) coloredBorder++;
        }
      }
      if (borderTotal > 0 && coloredBorder / borderTotal >= 0.45) {
        for (let k = 0; k < qt; k++) {
          hlMask[q[k]] = 1;
          totalHl++;
        }
      }
    }
  }

  if (totalHl < 8) return [eyePart];

  // Extract highlight with 1px soft halo and inpaint base iris behind it
  const hlRgba = createBlank(width, height);
  const baseEye = new Uint8ClampedArray(src);
  for (let y = Math.max(1, iy0 - 1); y <= Math.min(height - 2, iy1 + 1); y++) {
    for (let x = Math.max(1, ix0 - 1); x <= Math.min(width - 2, ix1 + 1); x++) {
      const p = y * width + x;
      const i = p * 4;
      if (hlMask[p]) {
        copyPixel(hlRgba, src, i, 1);
      } else {
        // 1px soft feather rim for anti-aliased catchlight glow
        if (hlMask[p - 1] || hlMask[p + 1] || hlMask[p - width] || hlMask[p + width]) {
          copyPixel(hlRgba, src, i, 0.45);
        }
      }
    }
  }

  // Onion-peel fill behind hlMask in baseEye from surrounding iris pixels
  const known = new Uint8Array(width * height);
  const rF = new Float32Array(width * height);
  const gF = new Float32Array(width * height);
  const bF = new Float32Array(width * height);
  for (let y = Math.max(0, minY); y <= Math.min(height - 1, maxY); y++) {
    for (let x = Math.max(0, minX); x <= Math.min(width - 1, maxX); x++) {
      const p = y * width + x;
      const i = p * 4;
      rF[p] = src[i]; gF[p] = src[i + 1]; bF[p] = src[i + 2];
      if (!hlMask[p] && src[i + 3] > 160) known[p] = 1;
    }
  }
  for (let pass = 0; pass < 16; pass++) {
    const newly: number[] = [];
    for (let y = iy0; y <= iy1; y++) {
      for (let x = ix0; x <= ix1; x++) {
        const p = y * width + x;
        if (!hlMask[p] || known[p]) continue;
        let sr = 0, sg = 0, sb = 0, n = 0;
        for (const np of [p - 1, p + 1, p - width, p + width]) {
          if (known[np]) { sr += rF[np]; sg += gF[np]; sb += bF[np]; n++; }
        }
        if (n > 0) {
          rF[p] = sr / n; gF[p] = sg / n; bF[p] = sb / n;
          newly.push(p);
        }
      }
    }
    for (const p of newly) known[p] = 1;
    if (newly.length === 0) break;
  }
  for (let y = iy0; y <= iy1; y++) {
    for (let x = ix0; x <= ix1; x++) {
      const p = y * width + x;
      if (!hlMask[p] || !known[p]) continue;
      const i = p * 4;
      baseEye[i] = Math.round(rF[p]);
      baseEye[i + 1] = Math.round(gF[p]);
      baseEye[i + 2] = Math.round(bF[p]);
    }
  }

  return [
    { ...eyePart, rgba: baseEye },
    {
      id: `${eyePart.id}_hl_outer`,
      name: isLeft ? '左眼外高光(悬浮)' : '右眼外高光(悬浮)',
      role: isLeft ? 'eye_highlight_outer_l' : 'eye_highlight_outer_r',
      zIndex: eyePart.zIndex + 3,
      rgba: hlRgba,
      opacity: eyePart.opacity ?? 1,
      visible: true,
      followHead: 1,
      physicsWeight: 0.45,
      view: 'front',
    },
  ];
}

/**
 * Separates a single-layer anime eye (`eye_l` / `eye_r`) into commercial non-compressing layers:
 *   - Optional floating `eyebrows` (if separated above the upper eyelid by a transparent gap)
 *   - `eye_sclera_l/r` (closing eyelid aperture clipping mask)
 *   - `eye_iris_l/r` (100% round unsquashed eyeball clipped to sclera)
 *   - `eye_lash_l/r` (rigid-thickness upper & lower eyelash stroke that sweeps down without squashing)
 *   - `eye_highlight_outer_l/r` (floating specular catchlights)
 */
function splitSingleLayerEyeCommercial(
  eyePart: CubismPartSource,
  width: number,
  height: number,
  isLeft: boolean,
  extractHighlight: boolean
): CubismPartSource[] {
  const hlSplit = extractHighlight ? splitEyeOuterHighlight(eyePart, width, height, isLeft) : [eyePart];
  const basePart = hlSplit[0];
  const hlParts = hlSplit.slice(1);
  const src = basePart.rgba;

  let minX = width, maxX = -1, minY = height, maxY = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (src[(y * width + x) * 4 + 3] > 24) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX - minX < 16 || maxY - minY < 14) return hlSplit;

  // 1) Detect optional floating eyebrow separated above the eye by >= 3 empty rows
  let eyeTopY = minY;
  let browCutY = -1;
  const searchLimitY = minY + Math.floor((maxY - minY) * 0.55);
  let seenTopStroke = false;
  let gapRun = 0;
  for (let y = minY; y <= searchLimitY; y++) {
    let rowVisible = false;
    for (let x = minX; x <= maxX; x++) {
      if (src[(y * width + x) * 4 + 3] > 24) {
        rowVisible = true;
        break;
      }
    }
    if (rowVisible) {
      if (seenTopStroke && gapRun >= 3) {
        browCutY = y - Math.ceil(gapRun * 0.5);
        eyeTopY = y;
        break;
      }
      seenTopStroke = true;
      gapRun = 0;
    } else if (seenTopStroke) {
      gapRun++;
    }
  }

  const eyeW = maxX - minX + 1;
  const eyeH = maxY - eyeTopY + 1;
  if (eyeH < 12) return hlSplit;

  // 2) Trace dark upper eyelash stroke vs brighter eyeball interior column-by-column
  const lashBotByCol = new Int32Array(eyeW).fill(-1);
  const colTopByCol = new Int32Array(eyeW).fill(-1);
  const colBotByCol = new Int32Array(eyeW).fill(-1);
  let lashCols = 0;
  let brightCols = 0;

  for (let cx = 0; cx < eyeW; cx++) {
    const x = minX + cx;
    let cTop = -1;
    let cBot = -1;
    for (let y = eyeTopY; y <= maxY; y++) {
      if (src[(y * width + x) * 4 + 3] > 35) {
        if (cTop < 0) cTop = y;
        cBot = y;
      }
    }
    if (cTop < 0 || cBot - cTop < 4) continue;
    colTopByCol[cx] = cTop;
    colBotByCol[cx] = cBot;
    const maxLashY = cTop + Math.max(3, Math.floor((cBot - cTop) * 0.52));
    let lastDarkY = -1;
    let hasBrightBelow = false;
    for (let y = cTop; y <= cBot; y++) {
      const i = (y * width + x) * 4;
      if (src[i + 3] <= 35) continue;
      const lum = 0.299 * src[i] + 0.587 * src[i + 1] + 0.114 * src[i + 2];
      if (y <= maxLashY && lum < 96 && !hasBrightBelow) {
        lastDarkY = y;
      } else if (lum > 112) {
        hasBrightBelow = true;
      }
    }
    if (lastDarkY >= cTop) {
      lashBotByCol[cx] = lastDarkY;
      lashCols++;
    }
    if (hasBrightBelow) brightCols++;
  }

  if (lashCols < eyeW * 0.35 || brightCols < eyeW * 0.30) {
    return hlSplit;
  }

  // Fill missing side columns & smooth lashBotByCol so the eyelid cut is silky smooth
  let lastValid = eyeTopY + Math.round(eyeH * 0.25);
  for (let cx = 0; cx < eyeW; cx++) {
    if (lashBotByCol[cx] >= 0) lastValid = lashBotByCol[cx];
    else if (colTopByCol[cx] >= 0) lashBotByCol[cx] = Math.min(colBotByCol[cx], Math.max(colTopByCol[cx] + 2, lastValid));
  }
  const smoothLashBot = new Float32Array(eyeW);
  for (let cx = 0; cx < eyeW; cx++) {
    let s = 0, n = 0;
    for (let k = -2; k <= 2; k++) {
      const nx = cx + k;
      if (nx >= 0 && nx < eyeW && lashBotByCol[nx] >= 0) {
        s += lashBotByCol[nx];
        n++;
      }
    }
    smoothLashBot[cx] = n > 0 ? s / n : eyeTopY + eyeH * 0.25;
  }

  const browRgba = browCutY > minY ? createBlank(width, height) : null;
  const scleraRgba = createBlank(width, height);
  const irisRgba = createBlank(width, height);
  const lashRgba = createBlank(width, height);

  if (browRgba) {
    for (let y = minY; y < browCutY; y++) {
      for (let x = minX; x <= maxX; x++) {
        const i = (y * width + x) * 4;
        if (src[i + 3] > 8) copyPixel(browRgba, src, i, 1);
      }
    }
  }

  for (let cx = 0; cx < eyeW; cx++) {
    const x = minX + cx;
    const cTop = colTopByCol[cx];
    const cBot = colBotByCol[cx];
    if (cTop < 0) continue;
    const cutY = Math.round(smoothLashBot[cx]);
    // Sample eyeball top RGB just below cutY to extend 2px under the upper eyelash (zero gap on gaze/smile!)
    const sampleY = Math.min(cBot, cutY + 2);
    const si = (sampleY * width + x) * 4;
    const fillR = src[si + 3] > 40 ? src[si] : 246;
    const fillG = src[si + 3] > 40 ? src[si + 1] : 238;
    const fillB = src[si + 3] > 40 ? src[si + 2] : 240;

    for (let y = eyeTopY; y <= maxY; y++) {
      const i = (y * width + x) * 4;
      const a = src[i + 3];
      if (a <= 8) continue;

      if (y <= cutY) {
        copyPixel(lashRgba, src, i, 1);
        // 2px overlap cushion under the inner rim of the upper lash so iris/sclera have zero gap
        if (y >= cutY - 2 && cBot > cutY + 1) {
          scleraRgba[i] = 250;
          scleraRgba[i + 1] = 246;
          scleraRgba[i + 2] = 248;
          scleraRgba[i + 3] = a;
          irisRgba[i] = fillR;
          irisRgba[i + 1] = fillG;
          irisRgba[i + 2] = fillB;
          irisRgba[i + 3] = a;
        }
      } else {
        if (y === cutY + 1) {
          copyPixel(lashRgba, src, i, 0.35);
        }
        scleraRgba[i] = 250;
        scleraRgba[i + 1] = 246;
        scleraRgba[i + 2] = 248;
        scleraRgba[i + 3] = a;
        copyPixel(irisRgba, src, i, 1);
      }
    }
  }

  if (!hasVisiblePixels(irisRgba, 24) || !hasVisiblePixels(lashRgba, 20)) {
    return hlSplit;
  }

  const out: CubismPartSource[] = [];
  if (browRgba && hasVisiblePixels(browRgba, 12)) {
    out.push({
      id: `${eyePart.id}_brow`,
      name: isLeft ? '左眉(分离)' : '右眉(分离)',
      role: 'eyebrows',
      zIndex: eyePart.zIndex + 4,
      rgba: browRgba,
      opacity: eyePart.opacity ?? 1,
      visible: true,
      followHead: 1,
      physicsWeight: 0,
      view: 'front',
    });
  }
  out.push(
    {
      id: `${eyePart.id}_sclera`,
      name: isLeft ? '左眼白遮罩' : '右眼白遮罩',
      role: isLeft ? 'eye_sclera_l' : 'eye_sclera_r',
      zIndex: eyePart.zIndex,
      rgba: scleraRgba,
      opacity: eyePart.opacity ?? 1,
      visible: true,
      followHead: 1,
      physicsWeight: 0,
      view: 'front',
    },
    {
      id: `${eyePart.id}_iris`,
      name: isLeft ? '左虹膜眼瞳' : '右虹膜眼瞳',
      role: isLeft ? 'eye_iris_l' : 'eye_iris_r',
      zIndex: eyePart.zIndex + 1,
      rgba: irisRgba,
      opacity: eyePart.opacity ?? 1,
      visible: true,
      followHead: 1,
      physicsWeight: 0,
      view: 'front',
    },
    {
      id: `${eyePart.id}_lash`,
      name: isLeft ? '左眼皮睫毛' : '右眼皮睫毛',
      role: isLeft ? 'eye_lash_l' : 'eye_lash_r',
      zIndex: eyePart.zIndex + 2,
      rgba: lashRgba,
      opacity: eyePart.opacity ?? 1,
      visible: true,
      followHead: 1,
      physicsWeight: 0,
      view: 'front',
    },
    ...hlParts
  );
  return out;
}

/**
 * Commercial 3D Occipital Cranium Completion (涛姐ryla SOP: "加个后脑勺"):
 * Many PSDs (or narrow crown caps) lack a full-width rear cranium hemisphere behind `head_base`,
 * causing a flat/hollow notch at the back of the head on diagonal turns (`左上 / 右上 / 左下 / 右下`).
 * Builds a color-matched, subtly shaded & outlined occipital hair sphere strictly inset inside the
 * rest-pose upper-hair union envelope (0px visible difference at rest; emerges smoothly as a round 3D 后脑勺 on turns!).
 */
function synthesizeOccipitalCrownDome(
  parts: CubismPartSource[],
  width: number,
  height: number,
  lm: AvatarLandmarks
): CubismPartSource | null {
  // Only synthesize when the model has NO explicit `hair_crown` (`后脑勺 / 头顶发包`) layer!
  const existingCrown = parts.find((p) => p.visible !== false && !p.toggleParam && p.role === 'hair_crown');
  if (existingCrown) return null;

  // Measure strictly from upper skull hair (`front_hair` + `side_hair`), NEVER from `back_hair` (which may contain wings/flared curls!)
  const hairSources = parts.filter(
    (p) =>
      p.visible !== false &&
      !p.toggleParam &&
      (p.role === 'front_hair' || p.role === 'side_hair_l' || p.role === 'side_hair_r')
  );
  if (hairSources.length === 0) return null;

  const cx = lm.headCenter.x * width;
  const cy = lm.headCenter.y * height;
  const rx = Math.max(12, lm.faceRadius.rx * width);
  const ry = Math.max(12, lm.faceRadius.ry * height);

  const scanTop = Math.max(2, Math.round(cy - 1.95 * ry));
  const scanBot = Math.min(height - 3, Math.round(cy + 0.52 * ry));
  let envTop = height;
  const rowLeft = new Int32Array(height).fill(width);
  const rowRight = new Int32Array(height).fill(-1);

  for (let y = scanTop; y <= scanBot; y++) {
    const rowOff = y * width;
    let lHit = width;
    let rHit = -1;
    for (const hp of hairSources) {
      const data = hp.rgba;
      for (let x = Math.max(2, Math.round(cx - 1.55 * rx)); x <= Math.min(width - 3, Math.round(cx + 1.55 * rx)); x++) {
        if (data[(rowOff + x) * 4 + 3] > 150) {
          if (x < lHit) lHit = x;
          if (x > rHit) rHit = x;
        }
      }
    }
    if (rHit - lHit >= Math.max(16, Math.round(0.45 * rx))) {
      if (y < envTop) envTop = y;
      rowLeft[y] = lHit;
      rowRight[y] = rHit;
    }
  }
  if (envTop >= scanBot - 16) return null;

  const colorSrc = parts.find((p) => p.visible !== false && p.role === 'front_hair') ?? hairSources[0];
  const fillSamplesR: number[] = [];
  const fillSamplesG: number[] = [];
  const fillSamplesB: number[] = [];
  let lineR = 95, lineG = 62, lineB = 82, lineLumBest = 999;

  for (let y = envTop + 6; y <= Math.min(scanBot, Math.round(cy)); y += 3) {
    const rowOff = y * width;
    for (let x = Math.max(0, Math.round(cx - 1.2 * rx)); x <= Math.min(width - 1, Math.round(cx + 1.2 * rx)); x += 3) {
      const i = (rowOff + x) * 4;
      if (colorSrc.rgba[i + 3] < 235) continue;
      const r = colorSrc.rgba[i], g = colorSrc.rgba[i + 1], b = colorSrc.rgba[i + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      if (lum > 145 && lum < 244) {
        fillSamplesR.push(r);
        fillSamplesG.push(g);
        fillSamplesB.push(b);
      } else if (lum > 35 && lum < lineLumBest) {
        lineLumBest = lum;
        lineR = r; lineG = g; lineB = b;
      }
    }
  }
  if (fillSamplesR.length < 12) return null;
  fillSamplesR.sort((a, b) => a - b);
  fillSamplesG.sort((a, b) => a - b);
  fillSamplesB.sort((a, b) => a - b);
  const mid = Math.floor(fillSamplesR.length * 0.48);
  const baseR = fillSamplesR[mid];
  const baseG = fillSamplesG[mid];
  const baseB = fillSamplesB[mid];
  if (lineLumBest > 140) {
    lineR = Math.round(baseR * 0.58);
    lineG = Math.round(baseG * 0.52);
    lineB = Math.round(baseB * 0.58);
  }

  // True round human cranium sphere (inset below main hair crown so narrow ahoge wisps or top parting never double-contour,
  // and tapering smoothly behind lower cheek/nape so zero mid-ear corner notch ever appears on left/right turns!)
  const domeTop = envTop + Math.max(4, Math.round(0.05 * ry));
  const domeBot = Math.min(scanBot, Math.round(cy + 0.48 * ry));
  const domeCy = domeTop + (domeBot - domeTop) * 0.46;
  const domeRy = Math.max(12, (domeBot - domeTop) * 0.54);
  const domeRx = rx * 1.14;

  const rgba = createBlank(width, height);
  let written = 0;
  for (let y = domeTop; y <= domeBot; y++) {
    const envL = rowLeft[y];
    const envR = rowRight[y];
    if (envR <= envL + 6) continue;
    const ny = (y - domeCy) / domeRy;
    if (Math.abs(ny) >= 1) continue;
    const ellipHalfW = domeRx * Math.sqrt(Math.max(0, 1 - ny * ny));
    const xL = Math.max(envL + 2, Math.round(cx - ellipHalfW));
    const xR = Math.min(envR - 2, Math.round(cx + ellipHalfW));
    if (xR <= xL + 4) continue;
    const rowSpanHalf = (xR - xL) * 0.5;
    const rowMid = (xL + xR) * 0.5;
    const rowOff = y * width;

    for (let x = xL; x <= xR; x++) {
      const u = (x - rowMid) / Math.max(1, rowSpanHalf);
      const rNorm = Math.hypot(u * 0.92, ny * 0.92);
      const shade = 0.98 - 0.06 * Math.min(1, rNorm * rNorm);
      const edgeDistPx = Math.min(x - xL, xR - x, y - domeTop, domeBot - y);
      const i = (rowOff + x) * 4;
      if (edgeDistPx <= 1.5) {
        const aa = edgeDistPx <= 0.5 ? 150 : 240;
        rgba[i] = Math.round(baseR * 0.4 + lineR * 0.6);
        rgba[i + 1] = Math.round(baseG * 0.4 + lineG * 0.6);
        rgba[i + 2] = Math.round(baseB * 0.4 + lineB * 0.6);
        rgba[i + 3] = aa;
      } else {
        rgba[i] = Math.min(255, Math.round(baseR * shade));
        rgba[i + 1] = Math.min(255, Math.round(baseG * shade));
        rgba[i + 2] = Math.min(255, Math.round(baseB * shade));
        rgba[i + 3] = 255;
      }
      written++;
    }
  }
  if (written < 120) return null;

  const headZ = parts.find((p) => p.visible !== false && p.role === 'head_base')?.zIndex ?? 40;
  return {
    id: 'part_occipital_crown',
    name: '立体后脑勺(补全)',
    role: 'hair_crown',
    zIndex: headZ - 4,
    rgba,
    opacity: 1,
    visible: true,
    followHead: 1,
    physicsWeight: 0,
    view: 'front',
  };
}

export function expandVolumetricSubparts(
  parts: CubismPartSource[],
  width: number,
  height: number,
  lm: AvatarLandmarks
): CubismPartSource[] {
  // Only expand real character portraits (skip tiny synthetic unit-test placeholders)
  if (width < 128 || height < 128) return parts;
  // Only expand when operating in continuous front-view volumetric mode (no external multi-view swap sheets)
  if (parts.some((p) => p.view === 'left' || p.view === 'right')) return parts;

  const hasExplicitCrown = parts.some((p) => p.visible !== false && p.role === 'hair_crown');
  const hasExplicitSideHair = parts.some(
    (p) => p.visible !== false && (p.role === 'side_hair_l' || p.role === 'side_hair_r')
  );
  const hasExplicitAnimalEars = parts.some(
    (p) => p.visible !== false && (p.role === 'animal_ear_l' || p.role === 'animal_ear_r')
  );
  const hasExplicitAhoge = parts.some((p) => p.visible !== false && p.role === 'ahoge');
  const hasExplicitEyeHL = parts.some(
    (p) => p.visible !== false && (p.role === 'eye_highlight_outer_l' || p.role === 'eye_highlight_outer_r')
  );
  const hasExplicitCastShadow = parts.some(
    (p) => p.visible !== false && p.id === 'part_front_hair_cast_shadow'
  );
  const hasExplicitNose = parts.some((p) => p.visible !== false && p.role === 'nose');
  const hasExplicitMultiEye = parts.some(
    (p) =>
      p.visible !== false &&
      (p.role === 'eye_sclera_l' ||
        p.role === 'eye_sclera_r' ||
        p.role === 'eye_iris_l' ||
        p.role === 'eye_iris_r' ||
        p.role === 'eye_l_pupil' ||
        p.role === 'eye_r_pupil')
  );

  let hasFrontHalo = hasExplicitAhoge;
  const headPartRef = parts.find((p) => p.visible !== false && p.role === 'head_base');
  const frontReplaced = new Map<CubismPartSource, CubismPartSource[]>();
  for (const part of parts) {
    if (part.visible === false) continue;
    if (part.role === 'front_hair') {
      const split = hasExplicitAhoge
        ? { parts: [part], hasHalo: true }
        : splitFrontHairHalo(part, width, height, lm);
      hasFrontHalo = hasFrontHalo || split.hasHalo;
      const bangsNoHalo = split.parts[0];
      const haloParts = split.parts.slice(1);

      // If caller already supplied native AI-decomposed hair_crown + side_hair_l/r, preserve them directly!
      const hairPieces =
        hasExplicitCrown || hasExplicitSideHair
          ? { bangs: bangsNoHalo }
          : splitFrontHairCommercial(bangsNoHalo, width, height, lm);

      const thicknessPart: CubismPartSource = {
        id: `${part.id}_thickness`,
        name: `${part.name}_发片厚度`,
        role: 'custom',
        zIndex: part.zIndex - 3,
        rgba: shadeSilhouette(hairPieces.bangs.rgba, width, height, 0.90, 0.84, 0.91),
        opacity: part.opacity ?? 1,
        visible: true,
        followHead: 1,
        physicsWeight: part.physicsWeight ?? 0.45,
        view: 'front',
      };
      const assembled: CubismPartSource[] = [];
      if (!hasExplicitCastShadow) {
        assembled.push(
          synthesizeHairCastShadow(
            bangsNoHalo.rgba,
            headPartRef,
            width,
            height,
            lm,
            (headPartRef?.zIndex ?? 40) + 2
          )
        );
      }
      if (hairPieces.crown) assembled.push(hairPieces.crown);
      assembled.push(thicknessPart);
      if (hairPieces.sideL) assembled.push(hairPieces.sideL);
      if (hairPieces.sideR) assembled.push(hairPieces.sideR);
      assembled.push(hairPieces.bangs);
      if (hairPieces.headpieceShadow) assembled.push(hairPieces.headpieceShadow);
      if (hairPieces.headpiece) assembled.push(hairPieces.headpiece);
      if (hairPieces.hairpinLShadow) assembled.push(hairPieces.hairpinLShadow);
      if (hairPieces.hairpinL) assembled.push(hairPieces.hairpinL);
      if (hairPieces.hairpinRShadow) assembled.push(hairPieces.hairpinRShadow);
      if (hairPieces.hairpinR) assembled.push(hairPieces.hairpinR);
      assembled.push(...haloParts);
      frontReplaced.set(part, assembled);
    }
  }

  const alreadySplitCrown = Array.from(frontReplaced.values()).some((arr) =>
    arr.some((p) => p.role === 'hair_crown')
  );
  const occipitalDome = alreadySplitCrown ? null : synthesizeOccipitalCrownDome(parts, width, height, lm);
  const expanded: CubismPartSource[] = [];
  let occipitalInserted = false;
  for (const part of parts) {
    if (!occipitalInserted && occipitalDome && part.zIndex >= occipitalDome.zIndex) {
      expanded.push(occipitalDome);
      occipitalInserted = true;
    }
    if (part.visible === false) {
      expanded.push(part);
      continue;
    }
    if (part.role === 'front_hair' && frontReplaced.has(part)) {
      expanded.push(...frontReplaced.get(part)!);
    } else if (part.role === 'back_hair' && !hasExplicitAnimalEars) {
      expanded.push(...splitBackHairCrownEars(part, width, height, lm, hasFrontHalo));
    } else if (!hasExplicitNose && part.role === 'head_base') {
      expanded.push(...splitHeadHumanEars(part, width, height, lm));
      expanded.push(...synthesizeColorMatchedNoseParts(part, width, height, lm));
    } else if (part.role === 'head_base') {
      expanded.push(...splitHeadHumanEars(part, width, height, lm));
    } else if (!hasExplicitMultiEye && (part.role === 'eye_l' || part.role === 'eye_r')) {
      expanded.push(...splitSingleLayerEyeCommercial(part, width, height, part.role === 'eye_l', !hasExplicitEyeHL));
    } else if (!hasExplicitEyeHL && (part.role === 'eye_l' || part.role === 'eye_r')) {
      expanded.push(...splitEyeOuterHighlight(part, width, height, part.role === 'eye_l'));
    } else {
      expanded.push(part);
    }
  }
  if (!occipitalInserted && occipitalDome) {
    expanded.push(occipitalDome);
  }
  return expanded;
}
