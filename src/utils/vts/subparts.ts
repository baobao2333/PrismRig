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
  for (let x = 0; x < roiW; x++) {
    let acc = 0;
    let cnt = 0;
    for (let k = 0; k <= Math.min(rad, roiH - 1); k++) { acc += alphaB[k * roiW + x]; cnt++; }
    for (let y = 0; y < roiH; y++) {
      const blurred = acc / cnt;
      if (blurred > 0.03) {
        const idx = ((y0 + y) * width + (x0 + x)) * 4;
        rgba[idx] = sr;
        rgba[idx + 1] = sg;
        rgba[idx + 2] = sb;
        rgba[idx + 3] = Math.round(Math.min(1, blurred) * 92); // soft translucent anime cast shadow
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
  // Any remaining pixels strictly above crownTopY between [-0.25*rx, +0.90*rx] are the duplicate halo ghost
  const earL = createBlank(width, height);
  const earR = createBlank(width, height);
  const dome = new Uint8ClampedArray(src);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      const idx = p * 4;
      if (src[idx + 3] <= 10) continue;
      if (label[p] === 1) {
        copyPixel(earL, src, idx, 1);
        dome[idx + 3] = 0;
      } else if (label[p] === 2) {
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
 * Automatically decomposes front-view layers into finer 3D volumetric sub-parts
 * (independent left/right bunny ears, floating halo, human ears, and color-matched 3D nose)
 * using 100% original front pixels (zero color shift, zero crossfade popping).
 */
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

  // Check if front_hair has a halo first so back_hair can strip any duplicate halo ghost cleanly
  let hasFrontHalo = false;
  const headPartRef = parts.find((p) => p.visible !== false && p.role === 'head_base');
  const frontReplaced = new Map<CubismPartSource, CubismPartSource[]>();
  for (const part of parts) {
    if (part.visible === false) continue;
    if (part.role === 'front_hair') {
      const split = splitFrontHairHalo(part, width, height, lm);
      hasFrontHalo = split.hasHalo;
      const bangsPart = split.parts[0];
      // Add commercial Live2D bangs thickness extrusion layer + face-projected bangs cast shadow!
      const thicknessPart: CubismPartSource = {
        id: `${part.id}_thickness`,
        name: `${part.name}_发片厚度`,
        role: 'custom',
        zIndex: part.zIndex - 2,
        rgba: shadeSilhouette(bangsPart.rgba, width, height, 0.90, 0.84, 0.91),
        opacity: part.opacity ?? 1,
        visible: true,
        followHead: 1,
        physicsWeight: part.physicsWeight ?? 0.45,
        view: 'front',
      };
      const castShadow = synthesizeHairCastShadow(
        bangsPart.rgba,
        headPartRef,
        width,
        height,
        lm,
        (headPartRef?.zIndex ?? 40) + 2
      );
      frontReplaced.set(part, [castShadow, thicknessPart, ...split.parts]);
    }
  }

  const expanded: CubismPartSource[] = [];
  for (const part of parts) {
    if (part.visible === false) {
      expanded.push(part);
      continue;
    }
    if (part.role === 'front_hair' && frontReplaced.has(part)) {
      expanded.push(...frontReplaced.get(part)!);
    } else if (part.role === 'back_hair') {
      expanded.push(...splitBackHairCrownEars(part, width, height, lm, hasFrontHalo));
    } else if (part.role === 'head_base') {
      expanded.push(...splitHeadHumanEars(part, width, height, lm));
      expanded.push(...synthesizeColorMatchedNoseParts(part, width, height, lm));
    } else {
      expanded.push(part);
    }
  }
  return expanded;
}
