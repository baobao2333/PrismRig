import type { AvatarLandmarks, PartRole, RectNorm } from '../types/rig';

/**
 * Facial & head-local roles that benefit from 1:1 Head ROI extraction on
 * full-body / small-head illustrations so generative models never zoom/recenter them.
 * Including `front_hair` prevents small-head full-body bangs from zooming 2-3x.
 */
export const HEAD_ROI_ROLES: ReadonlySet<PartRole> = new Set<PartRole>([
  'head_base',
  'eye_l',
  'eye_r',
  'eye_closed',
  'eyebrows',
  'mouth',
  'mouth_open',
  'front_hair',
]);

export interface HeadRoiCrop {
  roiImageUrl: string;
  /** Normalized crop rect in full-image [0..1] space (may extend slightly <0 or >1 for square padding). */
  roiBox: RectNorm;
  fullWidth: number;
  fullHeight: number;
  roiSizePx: number;
}

export interface PartRegistrationCheck {
  ok: boolean;
  /** 0 = ideal alignment, > 1 = failed registration; lower is always better when comparing retries. */
  score: number;
  reason?: string;
  measured?: {
    x0: number;
    y0: number;
    x1: number;
    y1: number;
    w: number;
    h: number;
    cx: number;
    cy: number;
    pixelCount: number;
  };
}

const STANDARD_ASPECT_RATIOS: Array<{ label: string; value: number }> = [
  { label: '1:1', value: 1 },
  { label: '3:4', value: 3 / 4 },
  { label: '2:3', value: 2 / 3 },
  { label: '9:16', value: 9 / 16 },
  { label: '4:3', value: 4 / 3 },
  { label: '3:2', value: 3 / 2 },
  { label: '16:9', value: 16 / 9 },
];

export function computeNearestAspectRatio(width: number, height: number): string | undefined {
  if (!width || !height || width <= 0 || height <= 0) return undefined;
  const ratio = width / height;
  let best = STANDARD_ASPECT_RATIOS[0];
  let bestDiff = Math.abs(Math.log(ratio / best.value));
  for (const item of STANDARD_ASPECT_RATIOS) {
    const diff = Math.abs(Math.log(ratio / item.value));
    if (diff < bestDiff) {
      bestDiff = diff;
      best = item;
    }
  }
  // Only lock aspect_ratio when the input image genuinely matches a standard ratio (within ~5%);
  // otherwise let the model preserve the original input canvas framing without cropping/stretching.
  return bestDiff <= 0.05 ? best.label : undefined;
}

/**
 * Enable 1:1 Head ROI only when landmarks are genuine (not fallback defaults)
 * AND the character's face occupies a small fraction of the full canvas (full-body / knee-up).
 * Bust-up portraits (e.g. gothic preset with rx=0.19) bypass ROI and keep crisp full-canvas passes.
 */
export function shouldUseHeadRoi(
  landmarks: AvatarLandmarks,
  isFallback = false
): boolean {
  if (isFallback) return false;
  const rx = landmarks?.faceRadius?.rx ?? 0.15;
  const ry = landmarks?.faceRadius?.ry ?? 0.15;
  return rx < 0.145 || ry < 0.15;
}

export function isHeadRoiRole(role: PartRole): boolean {
  return HEAD_ROI_ROLES.has(role);
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('无法加载图片进行对齐处理'));
    img.src = src;
  });
}

/**
 * Build a strictly 1:1 square ROI crop centered around the character's head
 * (with transparent padding if the square extends slightly past canvas edges).
 * Strict 1:1 guarantees exact aspect-ratio locking with `aspectRatio: '1:1'`.
 */
export async function buildHeadRoiCrop(
  sourceImageUrl: string,
  landmarks: AvatarLandmarks
): Promise<HeadRoiCrop> {
  const img = await loadImageElement(sourceImageUrl);
  const fullW = img.naturalWidth || 1024;
  const fullH = img.naturalHeight || 1536;

  const faceWpx = Math.max(40, landmarks.faceRadius.rx * 2 * fullW);
  const faceHpx = Math.max(40, landmarks.faceRadius.ry * 2 * fullH);
  const headCxPx = landmarks.headCenter.x * fullW;
  const headCyPx = landmarks.headCenter.y * fullH;

  // Generous square covering head, ears/headgear, forehead crown, bangs, cheek locks, and upper neck
  const minSide = Math.min(fullW, fullH) * 0.28;
  const maxSide = Math.min(fullW, fullH) * 0.66;
  const desiredSide = Math.max(faceWpx * 3.0, faceHpx * 2.2, minSide);
  const sidePx = Math.round(Math.min(maxSide, Math.max(128, desiredSide)));

  // Center square around the head so crown accessories/ahoge above and cheek locks/jaw below stay inside
  let x0 = Math.round(headCxPx - sidePx * 0.5);
  let y0 = Math.round(headCyPx - sidePx * 0.5);

  // Nudge inside image horizontally if it doesn't cut off the face, while keeping square shape
  if (x0 < 0 && x0 + sidePx <= fullW) {
    x0 = Math.min(0, Math.round(headCxPx - faceWpx * 1.15));
  }
  if (x0 + sidePx > fullW && x0 >= 0) {
    x0 = Math.max(fullW - sidePx, Math.round(headCxPx + faceWpx * 1.15 - sidePx));
  }
  // Allow slight negative y0 (transparent padding above top of canvas) if the crown is right at y=0,
  // so the head stays comfortably centered inside the 1:1 ROI instead of crammed against the top edge.
  if (y0 < -sidePx * 0.18) {
    y0 = Math.round(-sidePx * 0.18);
  }
  if (y0 + sidePx > fullH + sidePx * 0.18) {
    y0 = Math.round(fullH - sidePx * 0.82);
  }

  // Output at crisp 768..1024 square resolution for high-fidelity facial extraction
  const roiSizePx = Math.min(1024, Math.max(768, sidePx));
  const canvas = document.createElement('canvas');
  canvas.width = roiSizePx;
  canvas.height = roiSizePx;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法创建 Canvas 2D 上下文');

  ctx.clearRect(0, 0, roiSizePx, roiSizePx);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  // Compute source intersection with [0..fullW, 0..fullH] so transparent padding works cleanly in every browser
  const sx0 = Math.max(0, x0);
  const sy0 = Math.max(0, y0);
  const sx1 = Math.min(fullW, x0 + sidePx);
  const sy1 = Math.min(fullH, y0 + sidePx);

  if (sx1 > sx0 && sy1 > sy0) {
    const scale = roiSizePx / sidePx;
    const dx = (sx0 - x0) * scale;
    const dy = (sy0 - y0) * scale;
    const dw = (sx1 - sx0) * scale;
    const dh = (sy1 - sy0) * scale;
    ctx.drawImage(img, sx0, sy0, sx1 - sx0, sy1 - sy0, dx, dy, dw, dh);
  }

  return {
    roiImageUrl: canvas.toDataURL('image/png'),
    roiBox: {
      x: x0 / fullW,
      y: y0 / fullH,
      w: sidePx / fullW,
      h: sidePx / fullH,
    },
    fullWidth: fullW,
    fullHeight: fullH,
    roiSizePx,
  };
}

function clampNorm(v: number): number {
  return Math.min(0.98, Math.max(0.02, v));
}

/**
 * Map high-precision facial landmarks detected on the 1:1 head ROI back into
 * full-canvas normalized coordinates while keeping body/hair-root landmarks from the full image.
 */
export function mapRoiLandmarksToFull(
  roiLandmarks: AvatarLandmarks,
  roiBox: RectNorm,
  fullLandmarks: AvatarLandmarks
): AvatarLandmarks {
  const mapX = (rx: number) => clampNorm(roiBox.x + rx * roiBox.w);
  const mapY = (ry: number) => clampNorm(roiBox.y + ry * roiBox.h);
  const mapW = (rw: number) => Math.max(0.008, rw * roiBox.w);
  const mapH = (rh: number) => Math.max(0.006, rh * roiBox.h);

  const mappedCenterX = mapX(roiLandmarks.headCenter.x);
  const mappedCenterY = mapY(roiLandmarks.headCenter.y);

  // Sanity guard: if the ROI landmark somehow jumped wildly away from the original full-image headCenter,
  // keep the original full landmarks rather than corrupting them.
  const drift = Math.hypot(
    mappedCenterX - fullLandmarks.headCenter.x,
    mappedCenterY - fullLandmarks.headCenter.y
  );
  if (drift > Math.max(roiBox.w * 0.45, roiBox.h * 0.45)) {
    return fullLandmarks;
  }

  return {
    headPivot: {
      x: mapX(roiLandmarks.headPivot.x),
      y: mapY(roiLandmarks.headPivot.y),
    },
    headCenter: { x: mappedCenterX, y: mappedCenterY },
    faceRadius: {
      rx: Math.min(0.35, Math.max(0.03, roiLandmarks.faceRadius.rx * roiBox.w)),
      ry: Math.min(0.35, Math.max(0.03, roiLandmarks.faceRadius.ry * roiBox.h)),
    },
    leftEye: {
      x: mapX(roiLandmarks.leftEye.x),
      y: mapY(roiLandmarks.leftEye.y),
      w: mapW(roiLandmarks.leftEye.w),
      h: mapH(roiLandmarks.leftEye.h),
    },
    rightEye: {
      x: mapX(roiLandmarks.rightEye.x),
      y: mapY(roiLandmarks.rightEye.y),
      w: mapW(roiLandmarks.rightEye.w),
      h: mapH(roiLandmarks.rightEye.h),
    },
    mouth: {
      x: mapX(roiLandmarks.mouth.x),
      y: mapY(roiLandmarks.mouth.y),
      w: mapW(roiLandmarks.mouth.w),
      h: mapH(roiLandmarks.mouth.h),
    },
    leftBrow: {
      x: mapX(roiLandmarks.leftBrow.x),
      y: mapY(roiLandmarks.leftBrow.y),
      w: mapW(roiLandmarks.leftBrow.w),
    },
    rightBrow: {
      x: mapX(roiLandmarks.rightBrow.x),
      y: mapY(roiLandmarks.rightBrow.y),
      w: mapW(roiLandmarks.rightBrow.w),
    },
    leftCheek: {
      x: mapX(roiLandmarks.leftCheek.x),
      y: mapY(roiLandmarks.leftCheek.y),
    },
    rightCheek: {
      x: mapX(roiLandmarks.rightCheek.x),
      y: mapY(roiLandmarks.rightCheek.y),
    },
    bustCenter: fullLandmarks.bustCenter,
    hairRootL: fullLandmarks.hairRootL,
    hairRootR: fullLandmarks.hairRootR,
    bangsRoot: {
      x: mapX(roiLandmarks.bangsRoot.x),
      y: mapY(roiLandmarks.bangsRoot.y),
    },
  };
}

export function mapFullLandmarksToRoi(
  fullLandmarks: AvatarLandmarks,
  roiBox: RectNorm
): AvatarLandmarks {
  const mapX = (fx: number) => clampNorm((fx - roiBox.x) / Math.max(0.01, roiBox.w));
  const mapY = (fy: number) => clampNorm((fy - roiBox.y) / Math.max(0.01, roiBox.h));
  const mapW = (fw: number) => Math.min(0.9, Math.max(0.015, fw / Math.max(0.01, roiBox.w)));
  const mapH = (fh: number) => Math.min(0.9, Math.max(0.012, fh / Math.max(0.01, roiBox.h)));

  return {
    headPivot: { x: mapX(fullLandmarks.headPivot.x), y: mapY(fullLandmarks.headPivot.y) },
    headCenter: { x: mapX(fullLandmarks.headCenter.x), y: mapY(fullLandmarks.headCenter.y) },
    faceRadius: {
      rx: Math.min(0.45, Math.max(0.05, fullLandmarks.faceRadius.rx / Math.max(0.01, roiBox.w))),
      ry: Math.min(0.45, Math.max(0.05, fullLandmarks.faceRadius.ry / Math.max(0.01, roiBox.h))),
    },
    leftEye: {
      x: mapX(fullLandmarks.leftEye.x),
      y: mapY(fullLandmarks.leftEye.y),
      w: mapW(fullLandmarks.leftEye.w),
      h: mapH(fullLandmarks.leftEye.h),
    },
    rightEye: {
      x: mapX(fullLandmarks.rightEye.x),
      y: mapY(fullLandmarks.rightEye.y),
      w: mapW(fullLandmarks.rightEye.w),
      h: mapH(fullLandmarks.rightEye.h),
    },
    mouth: {
      x: mapX(fullLandmarks.mouth.x),
      y: mapY(fullLandmarks.mouth.y),
      w: mapW(fullLandmarks.mouth.w),
      h: mapH(fullLandmarks.mouth.h),
    },
    leftBrow: {
      x: mapX(fullLandmarks.leftBrow.x),
      y: mapY(fullLandmarks.leftBrow.y),
      w: mapW(fullLandmarks.leftBrow.w),
    },
    rightBrow: {
      x: mapX(fullLandmarks.rightBrow.x),
      y: mapY(fullLandmarks.rightBrow.y),
      w: mapW(fullLandmarks.rightBrow.w),
    },
    leftCheek: { x: mapX(fullLandmarks.leftCheek.x), y: mapY(fullLandmarks.leftCheek.y) },
    rightCheek: { x: mapX(fullLandmarks.rightCheek.x), y: mapY(fullLandmarks.rightCheek.y) },
    bustCenter: {
      x: mapX(fullLandmarks.bustCenter.x),
      y: mapY(fullLandmarks.bustCenter.y),
      w: mapW(fullLandmarks.bustCenter.w),
      h: mapH(fullLandmarks.bustCenter.h),
    },
    hairRootL: { x: mapX(fullLandmarks.hairRootL.x), y: mapY(fullLandmarks.hairRootL.y) },
    hairRootR: { x: mapX(fullLandmarks.hairRootR.x), y: mapY(fullLandmarks.hairRootR.y) },
    bangsRoot: { x: mapX(fullLandmarks.bangsRoot.x), y: mapY(fullLandmarks.bangsRoot.y) },
  };
}

/**
 * Paste a 1:1 Head ROI extracted part PNG back onto a transparent full-canvas RGBA PNG
 * matching the original illustration's exact pixel coordinates.
 */
export async function compositeRoiPartToFullCanvas(
  roiPartImageUrl: string,
  roiBox: RectNorm,
  fullWidth: number,
  fullHeight: number
): Promise<string> {
  const img = await loadImageElement(roiPartImageUrl);
  // Keep full canvas output sharp but bounded to <= 1536px on longest edge to keep ZIP/IndexedDB brisk
  const maxDim = Math.max(fullWidth, fullHeight);
  const outScale = maxDim > 1536 ? 1536 / maxDim : 1;
  const outW = Math.max(64, Math.round(fullWidth * outScale));
  const outH = Math.max(64, Math.round(fullHeight * outScale));

  const canvas = document.createElement('canvas');
  canvas.width = outW;
  canvas.height = outH;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法创建全画布合成 Canvas');

  ctx.clearRect(0, 0, outW, outH);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  const dx = roiBox.x * outW;
  const dy = roiBox.y * outH;
  const dw = roiBox.w * outW;
  const dh = roiBox.h * outH;
  ctx.drawImage(img, dx, dy, dw, dh);

  return canvas.toDataURL('image/png');
}

function quantileFromHistogram(hist: Uint32Array, total: number, q: number): number {
  const target = Math.max(1, Math.round(total * q));
  let acc = 0;
  for (let i = 0; i < hist.length; i++) {
    acc += hist[i];
    if (acc >= target) return i;
  }
  return hist.length - 1;
}

/**
 * Measure robust 2%–98% quantile alpha bounding box and verify that an extracted part
 * aligns with the character's landmarks (catching zoom/recenter hallucinations and blank outputs
 * without being fooled by 1–2px semi-transparent edge noise).
 */
export async function validatePartRegistration(
  imageUrl: string,
  role: PartRole,
  landmarks: AvatarLandmarks
): Promise<PartRegistrationCheck> {
  let img: HTMLImageElement;
  try {
    img = await loadImageElement(imageUrl);
  } catch {
    return { ok: false, score: 10, reason: '图片解码失败' };
  }

  const natW = img.naturalWidth || 512;
  const natH = img.naturalHeight || 512;
  // Keep analysis canvas >= 512px wide (or native) so tiny thin mouth lines never vanish when downsampled
  const sampleW = Math.min(natW, 512);
  const sampleH = Math.max(64, Math.round((natH / Math.max(1, natW)) * sampleW));

  const canvas = document.createElement('canvas');
  canvas.width = sampleW;
  canvas.height = sampleH;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return { ok: true, score: 0 };

  ctx.clearRect(0, 0, sampleW, sampleH);
  ctx.drawImage(img, 0, 0, sampleW, sampleH);
  const data = ctx.getImageData(0, 0, sampleW, sampleH).data;

  const alphaThreshold = role === 'mouth' || role === 'eyebrows' ? 16 : 32;
  const xHist = new Uint32Array(sampleW);
  const yHist = new Uint32Array(sampleH);
  let pixelCount = 0;

  for (let y = 0; y < sampleH; y++) {
    const rowOff = y * sampleW * 4;
    for (let x = 0; x < sampleW; x++) {
      if (data[rowOff + x * 4 + 3] > alphaThreshold) {
        xHist[x]++;
        yHist[y]++;
        pixelCount++;
      }
    }
  }

  const minPixels = role === 'mouth' || role === 'eyebrows' || role === 'eye_closed' ? 3 : 12;
  if (pixelCount < minPixels) {
    return {
      ok: false,
      score: 10,
      reason: '生成的图层几乎完全透明（未检测到有效部件像素）',
      measured: { x0: 0, y0: 0, x1: 0, y1: 0, w: 0, h: 0, cx: 0.5, cy: 0.5, pixelCount },
    };
  }

  // Use 2%–98% quantiles so isolated alpha noise pixels never blow up the bounding box
  const qLow = pixelCount > 40 ? 0.02 : 0;
  const qHigh = pixelCount > 40 ? 0.98 : 1;
  const x0 = quantileFromHistogram(xHist, pixelCount, qLow) / sampleW;
  const x1 = (quantileFromHistogram(xHist, pixelCount, qHigh) + 1) / sampleW;
  const y0 = quantileFromHistogram(yHist, pixelCount, qLow) / sampleH;
  const y1 = (quantileFromHistogram(yHist, pixelCount, qHigh) + 1) / sampleH;
  const w = Math.max(0, x1 - x0);
  const h = Math.max(0, y1 - y0);
  const cx = (x0 + x1) * 0.5;
  const cy = (y0 + y1) * 0.5;
  const measured = { x0, y0, x1, y1, w, h, cx, cy, pixelCount };

  const rx = Math.max(0.04, landmarks.faceRadius.rx);
  const ry = Math.max(0.04, landmarks.faceRadius.ry);

  const checkBox = (
    targetCx: number,
    targetCy: number,
    maxW: number,
    maxH: number,
    maxDist: number,
    label: string
  ): PartRegistrationCheck => {
    const dist = Math.hypot(cx - targetCx, cy - targetCy);
    const wRatio = w / Math.max(0.01, maxW);
    const hRatio = h / Math.max(0.01, maxH);
    const dRatio = dist / Math.max(0.01, maxDist);
    const score = Math.max(wRatio, hRatio, dRatio);

    if (wRatio > 1 || hRatio > 1 || dRatio > 1) {
      const reasons: string[] = [];
      if (wRatio > 1 || hRatio > 1) {
        reasons.push(
          `尺寸过大 (${Math.round(w * 100)}%×${Math.round(h * 100)}%，预期不超过 ${Math.round(maxW * 100)}%×${Math.round(maxH * 100)}%)`
        );
      }
      if (dRatio > 1) {
        reasons.push(
          `中心位置偏移 (${Math.round(dist * 100)}% 画布距离，预期接近 ${label})`
        );
      }
      return {
        ok: false,
        score,
        reason: reasons.join('，'),
        measured,
      };
    }

    return { ok: true, score, measured };
  };

  if (role === 'head_base') {
    const expectedW = rx * 2;
    const expectedH = ry * 2;
    return checkBox(
      landmarks.headCenter.x,
      landmarks.headCenter.y,
      Math.max(expectedW * 1.55, expectedW + 0.07),
      Math.max(expectedH * 1.55, expectedH + 0.07),
      Math.max(0.1, rx * 0.9, ry * 0.72),
      '头部中心'
    );
  }

  if (role === 'eye_l') {
    const expectedW = Math.max(landmarks.leftEye.w, rx * 0.52);
    const expectedH = Math.max(landmarks.leftEye.h, ry * 0.3);
    return checkBox(
      landmarks.leftEye.x,
      landmarks.leftEye.y,
      Math.max(expectedW * 2.3, rx * 1.15),
      Math.max(expectedH * 2.4, ry * 0.85),
      Math.max(0.085, rx * 0.95),
      '左眼锚点'
    );
  }

  if (role === 'eye_r') {
    const expectedW = Math.max(landmarks.rightEye.w, rx * 0.52);
    const expectedH = Math.max(landmarks.rightEye.h, ry * 0.3);
    return checkBox(
      landmarks.rightEye.x,
      landmarks.rightEye.y,
      Math.max(expectedW * 2.3, rx * 1.15),
      Math.max(expectedH * 2.4, ry * 0.85),
      Math.max(0.085, rx * 0.95),
      '右眼锚点'
    );
  }

  if (role === 'eye_closed') {
    const eyeSpan =
      Math.abs(landmarks.rightEye.x - landmarks.leftEye.x) +
      Math.max(landmarks.leftEye.w, landmarks.rightEye.w, rx * 0.45);
    return checkBox(
      (landmarks.leftEye.x + landmarks.rightEye.x) * 0.5,
      (landmarks.leftEye.y + landmarks.rightEye.y) * 0.5,
      Math.max(eyeSpan * 1.9, rx * 2.4),
      Math.max(ry * 1.25, 0.12),
      Math.max(0.09, rx * 0.95),
      '双眼中心'
    );
  }

  if (role === 'eyebrows') {
    const browSpan =
      Math.abs(landmarks.rightBrow.x - landmarks.leftBrow.x) +
      Math.max(landmarks.leftBrow.w, landmarks.rightBrow.w, rx * 0.45);
    return checkBox(
      (landmarks.leftBrow.x + landmarks.rightBrow.x) * 0.5,
      (landmarks.leftBrow.y + landmarks.rightBrow.y) * 0.5,
      Math.max(browSpan * 1.9, rx * 2.4),
      Math.max(ry * 1.15, 0.11),
      Math.max(0.09, rx * 0.95),
      '眉毛中心'
    );
  }

  if (role === 'mouth' || role === 'mouth_open') {
    return checkBox(
      landmarks.mouth.x,
      landmarks.mouth.y,
      Math.max(landmarks.mouth.w * 3.4, rx * 1.15, 0.08),
      Math.max(landmarks.mouth.h * 4.2, ry * 0.95, 0.075),
      Math.max(0.09, rx * 0.95),
      '嘴部锚点'
    );
  }

  if (role === 'front_hair') {
    return checkBox(
      landmarks.headCenter.x,
      landmarks.headCenter.y,
      Math.min(0.86, Math.max(rx * 4.2, 0.28)),
      Math.min(0.76, Math.max(ry * 4.2, 0.28)),
      Math.max(0.16, ry * 1.75),
      '头部前发区'
    );
  }

  if (role === 'back_hair') {
    return checkBox(
      landmarks.headCenter.x,
      Math.min(0.7, landmarks.headCenter.y + ry * 1.2),
      Math.min(0.95, Math.max(rx * 5.8, 0.42)),
      Math.min(0.95, Math.max(ry * 7.5, 0.55)),
      Math.max(0.28, ry * 3.0),
      '后发区域'
    );
  }

  return { ok: true, score: 0, measured };
}

export function buildRegistrationRetryInstruction(
  role: PartRole,
  check: PartRegistrationCheck
): string {
  return [
    `CRITICAL CORRECTION FOR RETRY (${role}): The previous extraction failed pixel registration (${check.reason || 'scale/position mismatch'}).`,
    'DO NOT zoom in, DO NOT enlarge the isolated feature, and DO NOT move it to the center of the canvas.',
    'Trace and keep ONLY the pixels of this exact part at their IDENTICAL original coordinates, scale, and framing from the input image, leaving everything else 100% transparent.',
  ].join(' ');
}
