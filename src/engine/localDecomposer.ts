import type { AvatarLandmarks, AvatarModel, RigPart } from '../types/rig';

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('无法加载图片'));
    img.src = src;
  });
}

/**
 * Remove uniform solid/green/white background via border flood-fill with soft anti-aliased edge despill.
 * If the image already contains substantial transparency, keeps its native alpha untouched.
 */
function ensureTransparentCanvas(img: HTMLImageElement): HTMLCanvasElement {
  const maxDim = 1024;
  const scale = Math.min(1, maxDim / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
  const W = Math.max(64, Math.round((img.naturalWidth || 768) * scale));
  const H = Math.max(64, Math.round((img.naturalHeight || 1024) * scale));

  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  ctx.drawImage(img, 0, 0, W, H);

  const imgData = ctx.getImageData(0, 0, W, H);
  const d = imgData.data;

  // Check if already transparent along borders
  let transparentBorder = 0;
  const borderSamples = 40;
  for (let i = 0; i < borderSamples; i++) {
    const x = Math.floor((i / borderSamples) * (W - 1));
    if (d[x * 4 + 3] < 30) transparentBorder++;
    if (d[((H - 1) * W + x) * 4 + 3] < 30) transparentBorder++;
  }
  if (transparentBorder > borderSamples * 0.65) {
    return c;
  }

  // Sample corner background color
  const corners = [
    [2, 2],
    [W - 3, 2],
    [2, H - 3],
    [W - 3, H - 3],
  ];
  let bgR = 0;
  let bgG = 0;
  let bgB = 0;
  for (const [cx, cy] of corners) {
    const idx = (cy * W + cx) * 4;
    bgR += d[idx];
    bgG += d[idx + 1];
    bgB += d[idx + 2];
  }
  bgR /= 4;
  bgG /= 4;
  bgB /= 4;

  let uniform = true;
  for (const [cx, cy] of corners) {
    const idx = (cy * W + cx) * 4;
    const dist = Math.hypot(d[idx] - bgR, d[idx + 1] - bgG, d[idx + 2] - bgB);
    if (dist > 55) uniform = false;
  }
  if (!uniform) return c;

  const visited = new Uint8Array(W * H);
  const isBg = new Uint8Array(W * H);
  const queue = new Int32Array(W * H);
  let head = 0;
  let tail = 0;

  const trySeed = (x: number, y: number) => {
    const p = y * W + x;
    if (visited[p]) return;
    const idx = p * 4;
    const dist = Math.hypot(d[idx] - bgR, d[idx + 1] - bgG, d[idx + 2] - bgB);
    if (dist < 62) {
      visited[p] = 1;
      isBg[p] = 1;
      queue[tail++] = p;
    }
  };

  for (let x = 0; x < W; x++) {
    trySeed(x, 0);
    trySeed(x, H - 1);
  }
  for (let y = 0; y < H; y++) {
    trySeed(0, y);
    trySeed(W - 1, y);
  }

  const dirs = [-1, 1, -W, W];
  while (head < tail) {
    const p = queue[head++];
    const px = p % W;
    for (const off of dirs) {
      const np = p + off;
      if (np < 0 || np >= W * H || visited[np]) continue;
      if (off === -1 && px === 0) continue;
      if (off === 1 && px === W - 1) continue;
      const idx = np * 4;
      const dist = Math.hypot(d[idx] - bgR, d[idx + 1] - bgG, d[idx + 2] - bgB);
      if (dist < 56) {
        visited[np] = 1;
        isBg[np] = 1;
        queue[tail++] = np;
      }
    }
  }

  const isGreenBg = bgG > bgR + 40 && bgG > bgB + 40;
  for (let p = 0; p < W * H; p++) {
    if (isBg[p]) {
      d[p * 4 + 3] = 0;
    } else if (isGreenBg) {
      const r = d[p * 4];
      const g = d[p * 4 + 1];
      const b = d[p * 4 + 2];
      if (g > Math.max(r, b) + 18) {
        d[p * 4 + 1] = Math.round(Math.max(r, b) * 1.02);
      }
    }
  }

  ctx.putImageData(imgData, 0, 0);
  return c;
}

interface SilhouetteProfile {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  headCx: number;
  headHalfW: number;
  neckY: number;
  isFullBody: boolean;
}

/**
 * Analyze the character's actual alpha silhouette to adapt automatically to
 * bust-up, half-body, OR full-body illustrations (detecting real head center & neck pinch).
 */
function analyzeCharacterSilhouette(canvas: HTMLCanvasElement): SilhouetteProfile {
  const W = canvas.width;
  const H = canvas.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  const data = ctx.getImageData(0, 0, W, H).data;

  let minX = W;
  let maxX = 0;
  let minY = H;
  let maxY = 0;
  const rowMinX = new Float32Array(H).fill(W);
  const rowMaxX = new Float32Array(H).fill(0);
  const rowCount = new Uint32Array(H);

  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (data[(y * W + x) * 4 + 3] > 28) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        if (x < rowMinX[y]) rowMinX[y] = x;
        if (x > rowMaxX[y]) rowMaxX[y] = x;
        rowCount[y]++;
      }
    }
  }

  if (maxX <= minX || maxY <= minY) {
    return {
      minX: 0.2,
      maxX: 0.8,
      minY: 0.08,
      maxY: 0.96,
      headCx: 0.5,
      headHalfW: 0.16,
      neckY: 0.46,
      isFullBody: false,
    };
  }

  const charW = maxX - minX;
  const charH = maxY - minY;
  // Full-body standing art typically has much narrower head/bottom feet & tall aspect
  const bottomWidthRatio =
    rowCount[Math.min(H - 1, Math.floor(maxY - charH * 0.04))] / Math.max(1, charW);
  const isFullBody = charH / Math.max(1, charW) > 1.55 || (maxY < H * 0.97 && bottomWidthRatio < 0.42);

  // Measure horizontal center & width of the head region (top 8%..18% for full-body, 12%..32% for bust-up)
  const headScanTop = Math.floor(minY + charH * (isFullBody ? 0.05 : 0.10));
  const headScanBot = Math.floor(minY + charH * (isFullBody ? 0.16 : 0.30));
  let cxSum = 0;
  let widthSum = 0;
  let samples = 0;
  for (let y = headScanTop; y <= headScanBot; y++) {
    if (rowCount[y] > 6) {
      cxSum += (rowMinX[y] + rowMaxX[y]) * 0.5;
      widthSum += rowMaxX[y] - rowMinX[y];
      samples++;
    }
  }
  const headCx = samples > 0 ? cxSum / samples / W : (minX + maxX) * 0.5 / W;
  const avgHeadSpan = samples > 0 ? widthSum / samples / W : (charW / W) * 0.45;
  const headHalfW = Math.max(0.06, Math.min(0.24, avgHeadSpan * 0.46));

  // Search for natural neck pinch point (minimum silhouette width between head & shoulders)
  const neckMinY = Math.floor(minY + charH * (isFullBody ? 0.14 : 0.34));
  const neckMaxY = Math.floor(minY + charH * (isFullBody ? 0.24 : 0.52));
  let bestNeckY = Math.floor(minY + charH * (isFullBody ? 0.185 : 0.43));
  let bestScore = Infinity;
  for (let y = neckMinY; y <= neckMaxY; y++) {
    if (rowCount[y] > 4) {
      const span = rowMaxX[y] - rowMinX[y];
      // Slight preference toward expected anatomical ratio
      const expected = minY + charH * (isFullBody ? 0.185 : 0.43);
      const score = span + Math.abs(y - expected) * 0.35;
      if (score < bestScore) {
        bestScore = score;
        bestNeckY = y;
      }
    }
  }

  return {
    minX: minX / W,
    maxX: maxX / W,
    minY: minY / H,
    maxY: maxY / H,
    headCx,
    headHalfW,
    neckY: bestNeckY / H,
    isFullBody,
  };
}

function countNonTransparentPixels(canvas: HTMLCanvasElement): number {
  const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
  const d = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  let count = 0;
  for (let i = 3; i < d.length; i += 16) {
    if (d[i] > 28) count++;
  }
  return count;
}

/**
 * Instant client-side silhouette-aware local Live2D slicer (no API key required).
 *
 * Key design guarantee:
 * - Adapts automatically to ANY framing (bust-up, half-body, or full-body standing art).
 * - NEVER stamps synthetic cartoon eyelashes (`eye_closed`) or synthetic pink mouths (`mouth_open`)
 *   at hardcoded coordinates, preventing phantom blinking eyes on arbitrary uploaded art!
 * - Splits cleanly into silhouette-aligned Head, Body, Front Crown Hair, and Side Hair layers
 *   with smooth overlap so head turn, tilt, breathing, bounce, and hair sway look natural.
 */
export async function localSmartDecompose(
  sourceUrl: string,
  name: string,
  customLandmarks?: AvatarLandmarks
): Promise<AvatarModel> {
  const img = await loadImage(sourceUrl);
  const srcCanvas = ensureTransparentCanvas(img);
  const W = srcCanvas.width;
  const H = srcCanvas.height;

  const sil = analyzeCharacterSilhouette(srcCanvas);
  const headH = Math.max(0.08, sil.neckY - sil.minY);
  const headCy = sil.minY + headH * 0.56;
  const charH = Math.max(0.2, sil.maxY - sil.minY);

  const lm: AvatarLandmarks = customLandmarks || {
    headPivot: { x: sil.headCx, y: sil.neckY },
    headCenter: { x: sil.headCx, y: headCy },
    faceRadius: { rx: sil.headHalfW, ry: headH * 0.48 },
    leftEye: {
      x: sil.headCx - sil.headHalfW * 0.46,
      y: sil.minY + headH * 0.57,
      w: sil.headHalfW * 0.55,
      h: headH * 0.14,
    },
    rightEye: {
      x: sil.headCx + sil.headHalfW * 0.46,
      y: sil.minY + headH * 0.57,
      w: sil.headHalfW * 0.55,
      h: headH * 0.14,
    },
    mouth: {
      x: sil.headCx,
      y: sil.minY + headH * 0.78,
      w: sil.headHalfW * 0.36,
      h: headH * 0.08,
    },
    leftBrow: {
      x: sil.headCx - sil.headHalfW * 0.46,
      y: sil.minY + headH * 0.46,
      w: sil.headHalfW * 0.5,
    },
    rightBrow: {
      x: sil.headCx + sil.headHalfW * 0.46,
      y: sil.minY + headH * 0.46,
      w: sil.headHalfW * 0.5,
    },
    leftCheek: {
      x: sil.headCx - sil.headHalfW * 0.5,
      y: sil.minY + headH * 0.68,
    },
    rightCheek: {
      x: sil.headCx + sil.headHalfW * 0.5,
      y: sil.minY + headH * 0.68,
    },
    bustCenter: {
      x: sil.headCx,
      y: Math.min(0.88, sil.neckY + charH * (sil.isFullBody ? 0.14 : 0.24)),
      w: Math.max(0.14, sil.headHalfW * 1.9),
      h: charH * (sil.isFullBody ? 0.14 : 0.22),
    },
    hairRootL: {
      x: Math.max(0.06, sil.headCx - sil.headHalfW * 1.05),
      y: sil.minY + headH * 0.28,
    },
    hairRootR: {
      x: Math.min(0.94, sil.headCx + sil.headHalfW * 1.05),
      y: sil.minY + headH * 0.28,
    },
    bangsRoot: {
      x: sil.headCx,
      y: sil.minY + headH * 0.14,
    },
  };

  const makeMaskedPart = (
    drawMask: (ctx: CanvasRenderingContext2D, w: number, h: number) => void
  ): { url: string; pixels: number } => {
    const out = document.createElement('canvas');
    out.width = W;
    out.height = H;
    const ctx = out.getContext('2d')!;
    ctx.drawImage(srcCanvas, 0, 0);
    ctx.globalCompositeOperation = 'destination-in';
    drawMask(ctx, W, H);
    ctx.globalCompositeOperation = 'source-over';
    return {
      url: out.toDataURL('image/png'),
      pixels: countNonTransparentPixels(out),
    };
  };

  const headLeft = Math.max(0.02, lm.headCenter.x - lm.faceRadius.rx * 1.25);
  const headRight = Math.min(0.98, lm.headCenter.x + lm.faceRadius.rx * 1.25);
  const neckY = lm.headPivot.y;
  const overlapY = headH * 0.08;
  const sideBottomY = Math.min(0.98, sil.neckY + charH * (sil.isFullBody ? 0.42 : 0.55));

  // 1) Left outer flowing hair / side silhouette (only kept if meaningful pixels exist)
  const leftSide = makeMaskedPart((ctx, w, h) => {
    ctx.filter = 'blur(4px)';
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    ctx.moveTo(0, h * Math.max(0, sil.minY - 0.02));
    ctx.lineTo(w * headLeft, h * Math.max(0, sil.minY - 0.02));
    ctx.lineTo(w * (headLeft - 0.015), h * (neckY + overlapY));
    ctx.lineTo(w * Math.max(0.02, headLeft - 0.05), h * sideBottomY);
    ctx.lineTo(0, h * sideBottomY);
    ctx.closePath();
    ctx.fill();
  });

  // 2) Right outer flowing hair / side silhouette
  const rightSide = makeMaskedPart((ctx, w, h) => {
    ctx.filter = 'blur(4px)';
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    ctx.moveTo(w, h * Math.max(0, sil.minY - 0.02));
    ctx.lineTo(w * headRight, h * Math.max(0, sil.minY - 0.02));
    ctx.lineTo(w * (headRight + 0.015), h * (neckY + overlapY));
    ctx.lineTo(w * Math.min(0.98, headRight + 0.05), h * sideBottomY);
    ctx.lineTo(w, h * sideBottomY);
    ctx.closePath();
    ctx.fill();
  });

  // 3) Body / Outfit layer (everything below neck with gentle upward overlap behind chin)
  const body = makeMaskedPart((ctx, w, h) => {
    ctx.filter = 'blur(3px)';
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    ctx.moveTo(0, h * Math.max(0, neckY - overlapY * 0.7));
    ctx.lineTo(w, h * Math.max(0, neckY - overlapY * 0.7));
    ctx.lineTo(w, h);
    ctx.lineTo(0, h);
    ctx.closePath();
    ctx.fill();
  });

  // 4) Intact Head & Face layer (complete face, eyes, mouth preserved cleanly — ZERO fake eye/mouth overlays!)
  const head = makeMaskedPart((ctx, w, h) => {
    ctx.filter = 'blur(3px)';
    ctx.fillStyle = '#fff';
    ctx.beginPath();
    ctx.moveTo(w * Math.max(0, headLeft - 0.02), h * Math.max(0, sil.minY - 0.03));
    ctx.lineTo(w * Math.min(1, headRight + 0.02), h * Math.max(0, sil.minY - 0.03));
    ctx.lineTo(w * Math.min(1, headRight + 0.015), h * (neckY + overlapY * 0.45));
    ctx.quadraticCurveTo(
      w * lm.headCenter.x,
      h * (neckY + overlapY * 1.05),
      w * Math.max(0, headLeft - 0.015),
      h * (neckY + overlapY * 0.45)
    );
    ctx.closePath();
    ctx.fill();
  });

  // 5) Soft Crown / Top Bangs highlight layer (sits smoothly above brow line for gentle hair sway)
  const crown = makeMaskedPart((ctx, w, h) => {
    ctx.filter = 'blur(4px)';
    ctx.fillStyle = '#fff';
    const browCutY = sil.minY + headH * 0.46;
    ctx.beginPath();
    ctx.moveTo(w * Math.max(0, headLeft - 0.01), h * Math.max(0, sil.minY - 0.03));
    ctx.lineTo(w * Math.min(1, headRight + 0.01), h * Math.max(0, sil.minY - 0.03));
    ctx.lineTo(w * Math.min(1, headRight + 0.01), h * browCutY);
    ctx.quadraticCurveTo(w * lm.headCenter.x, h * (browCutY + headH * 0.06), w * Math.max(0, headLeft - 0.01), h * browCutY);
    ctx.closePath();
    ctx.fill();
  });

  const parts: RigPart[] = [];

  if (leftSide.pixels > 80) {
    parts.push({
      id: 'local_twin_tail_l',
      name: '左侧飘发 / 轮廓',
      role: 'twin_tail_l',
      imageUrl: leftSide.url,
      zIndex: 14,
      visible: true,
      opacity: 1,
      depth: -0.45,
      pivot: lm.hairRootL,
      bounds: { x: 0, y: 0, w: 1, h: 1 },
      meshCols: 12,
      meshRows: 18,
      physicsWeight: 0.85,
      followHead: 0.85,
      source: 'local-smart',
    });
  }

  if (rightSide.pixels > 80) {
    parts.push({
      id: 'local_twin_tail_r',
      name: '右侧飘发 / 轮廓',
      role: 'twin_tail_r',
      imageUrl: rightSide.url,
      zIndex: 15,
      visible: true,
      opacity: 1,
      depth: -0.45,
      pivot: lm.hairRootR,
      bounds: { x: 0, y: 0, w: 1, h: 1 },
      meshCols: 12,
      meshRows: 18,
      physicsWeight: 0.85,
      followHead: 0.85,
      source: 'local-smart',
    });
  }

  parts.push(
    {
      id: 'local_body',
      name: '身体 / 服装',
      role: 'body',
      imageUrl: body.url,
      zIndex: 25,
      visible: true,
      opacity: 1,
      depth: -0.15,
      pivot: lm.headPivot,
      bounds: { x: 0, y: 0, w: 1, h: 1 },
      meshCols: 16,
      meshRows: 18,
      physicsWeight: 0.35,
      followHead: 0.06,
      source: 'local-smart',
    },
    {
      id: 'local_head_base',
      name: '头部 / 完整面部',
      role: 'head_base',
      imageUrl: head.url,
      zIndex: 45,
      visible: true,
      opacity: 1,
      depth: 0.2,
      pivot: lm.headPivot,
      bounds: { x: 0, y: 0, w: 1, h: 1 },
      meshCols: 16,
      meshRows: 16,
      physicsWeight: 0.0,
      followHead: 1.0,
      source: 'local-smart',
    }
  );

  if (crown.pixels > 60) {
    parts.push({
      id: 'local_front_hair',
      name: '发顶 / 前刘海',
      role: 'front_hair',
      imageUrl: crown.url,
      zIndex: 65,
      visible: true,
      opacity: 1,
      depth: 0.42,
      pivot: lm.bangsRoot,
      bounds: { x: 0, y: 0, w: 1, h: 1 },
      meshCols: 14,
      meshRows: 12,
      physicsWeight: 0.38,
      followHead: 1.0,
      source: 'local-smart',
    });
  }

  return {
    id: `local-${Date.now()}`,
    name,
    sourceImageUrl: srcCanvas.toDataURL('image/png'),
    width: W,
    height: H,
    parts,
    landmarks: lm,
    createdWith: 'local-smart',
    createdAt: Date.now(),
    modelNote: sil.isFullBody
      ? '已自动适配全身立绘轮廓（本地免 Key 模式支持头部摆动、呼吸与头发物理；精细独立眨眼与张嘴拆件请配置 Gemini API Key 使用 Nano Banana 3）'
      : '本地免 Key 基础轮廓拆件（精细独立眨眼、瞳孔与口型拆件请配置 Gemini API Key 使用 Nano Banana 3）',
  };
}
