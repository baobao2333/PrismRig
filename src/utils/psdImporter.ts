import { initializeCanvas, readPsd, type Layer } from 'ag-psd';
import type { AvatarLandmarks, AvatarModel, PartRole, RigPart } from '../types/rig';
import { DEFAULT_LANDMARKS, PART_ROLE_META } from '../engine/presets';

let nodeCanvasReady = false;
function ensureNodeCanvasIfNeeded() {
  if (nodeCanvasReady || typeof document !== 'undefined') return;
  nodeCanvasReady = true;
  initializeCanvas(
    () => {
      throw new Error('canvas unused in headless PSD decode');
    },
    (width: number, height: number) =>
      ({ width, height, data: new Uint8ClampedArray(width * height * 4) }) as unknown as ImageData
  );
}

interface BoundsPx {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  w: number;
  h: number;
  cx: number;
  cy: number;
  pixels: number;
}

function measureAlphaBounds(buf: Uint8ClampedArray, w: number, h: number): BoundsPx {
  let minX = w;
  let maxX = -1;
  let minY = h;
  let maxY = -1;
  let pixels = 0;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (buf[(row + x) * 4 + 3] > 20) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        pixels++;
      }
    }
  }
  if (pixels === 0) {
    return { minX: 0, maxX: 0, minY: 0, maxY: 0, w: 0, h: 0, cx: w * 0.5, cy: h * 0.5, pixels: 0 };
  }
  return {
    minX,
    maxX,
    minY,
    maxY,
    w: maxX - minX + 1,
    h: maxY - minY + 1,
    cx: (minX + maxX) * 0.5,
    cy: (minY + maxY) * 0.5,
    pixels,
  };
}

function compositeLeafArea(
  dst: Uint8ClampedArray,
  dw: number,
  dh: number,
  sxScale: number,
  syScale: number,
  layer: Layer,
  parentOp: number,
  clip: Float32Array | null,
  forceMul: boolean
) {
  const img = layer.imageData;
  if (!img) return;
  const op = (layer.opacity ?? 1) * parentOp;
  if (op <= 0.004) return;
  const isMul = forceMul || layer.blendMode === 'multiply';
  const lx = layer.left ?? 0;
  const ly = layer.top ?? 0;
  const lw = img.width;
  const lh = img.height;
  const src = img.data;

  const x0 = Math.max(0, Math.floor(lx / sxScale));
  const x1 = Math.min(dw - 1, Math.ceil((lx + lw) / sxScale));
  const y0 = Math.max(0, Math.floor(ly / syScale));
  const y1 = Math.min(dh - 1, Math.ceil((ly + lh) / syScale));

  for (let py = y0; py <= y1; py++) {
    const sy0 = Math.max(0, Math.floor(py * syScale - ly));
    const sy1 = Math.min(lh - 1, Math.floor((py + 1) * syScale - ly));
    if (sy1 < sy0) continue;
    for (let px = x0; px <= x1; px++) {
      const sx0 = Math.max(0, Math.floor(px * sxScale - lx));
      const sx1 = Math.min(lw - 1, Math.floor((px + 1) * sxScale - lx));
      if (sx1 < sx0) continue;

      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let aSum = 0;
      let n = 0;
      for (let sy = sy0; sy <= sy1; sy++) {
        const row = sy * lw;
        for (let sx = sx0; sx <= sx1; sx++) {
          const si = (row + sx) * 4;
          const a = src[si + 3];
          rSum += src[si] * a;
          gSum += src[si + 1] * a;
          bSum += src[si + 2] * a;
          aSum += a;
          n++;
        }
      }
      if (aSum <= 0 || n <= 0) continue;
      let sa = (aSum / (n * 255)) * op;
      if (clip) sa *= clip[py * dw + px];
      if (sa <= 0.003) continue;
      const sr = rSum / aSum;
      const sg = gSum / aSum;
      const sb = bSum / aSum;
      const di = (py * dw + px) * 4;
      const da = dst[di + 3] / 255;
      if (isMul && da > 0.01) {
        const inv = 1 - sa;
        dst[di] = Math.round(dst[di] * (inv + (sr / 255) * sa));
        dst[di + 1] = Math.round(dst[di + 1] * (inv + (sg / 255) * sa));
        dst[di + 2] = Math.round(dst[di + 2] * (inv + (sb / 255) * sa));
      } else {
        const outA = sa + da * (1 - sa);
        if (outA > 1e-4) {
          dst[di] = Math.round((sr * sa + dst[di] * da * (1 - sa)) / outA);
          dst[di + 1] = Math.round((sg * sa + dst[di + 1] * da * (1 - sa)) / outA);
          dst[di + 2] = Math.round((sb * sa + dst[di + 2] * da * (1 - sa)) / outA);
          dst[di + 3] = Math.round(Math.min(1, outA) * 255);
        }
      }
    }
  }
}

function blendRgbaBuffers(
  dst: Uint8ClampedArray,
  src: Uint8ClampedArray,
  op = 1,
  clip: Float32Array | null = null,
  isMul = false
) {
  const total = dst.length / 4;
  for (let p = 0; p < total; p++) {
    const i = p * 4;
    let sa = (src[i + 3] / 255) * op;
    if (clip) sa *= clip[p];
    if (sa <= 0.003) continue;
    const da = dst[i + 3] / 255;
    if (isMul && da > 0.01) {
      const inv = 1 - sa;
      dst[i] = Math.round(dst[i] * (inv + (src[i] / 255) * sa));
      dst[i + 1] = Math.round(dst[i + 1] * (inv + (src[i + 1] / 255) * sa));
      dst[i + 2] = Math.round(dst[i + 2] * (inv + (src[i + 2] / 255) * sa));
    } else {
      const outA = sa + da * (1 - sa);
      if (outA > 1e-4) {
        dst[i] = Math.round((src[i] * sa + dst[i] * da * (1 - sa)) / outA);
        dst[i + 1] = Math.round((src[i + 1] * sa + dst[i + 1] * da * (1 - sa)) / outA);
        dst[i + 2] = Math.round((src[i + 2] * sa + dst[i + 2] * da * (1 - sa)) / outA);
        dst[i + 3] = Math.round(Math.min(1, outA) * 255);
      }
    }
  }
}

function renderSubtree(
  layers: Layer[],
  dw: number,
  dh: number,
  sx: number,
  sy: number,
  includeHiddenTop = false,
  parentOp = 1,
  parentMul = false
): Uint8ClampedArray {
  const buf = new Uint8ClampedArray(dw * dh * 4);
  let lastBase: Float32Array | null = null;
  for (const l of layers) {
    if (l.hidden && !includeHiddenTop) continue;
    const op = includeHiddenTop && l.hidden ? 1 : (l.opacity ?? 1);
    const isMul = parentMul || l.blendMode === 'multiply';
    const clip = l.clipping ? lastBase : null;
    if (Array.isArray(l.children)) {
      const sub = renderSubtree(l.children, dw, dh, sx, sy, false, 1, isMul && l.blendMode === 'multiply');
      const newBase = !l.clipping ? new Float32Array(dw * dh) : null;
      if (newBase) {
        const eff = op * parentOp;
        for (let p = 0; p < dw * dh; p++) newBase[p] = (sub[p * 4 + 3] / 255) * eff;
      }
      blendRgbaBuffers(buf, sub, op * parentOp, clip, isMul);
      if (newBase) lastBase = newBase;
    } else {
      if (!l.clipping) {
        const tmp = new Uint8ClampedArray(dw * dh * 4);
        compositeLeafArea(tmp, dw, dh, sx, sy, l, op * parentOp, null, false);
        const ba = new Float32Array(dw * dh);
        for (let p = 0; p < dw * dh; p++) ba[p] = tmp[p * 4 + 3] / 255;
        lastBase = ba;
      }
      compositeLeafArea(buf, dw, dh, sx, sy, l, parentOp, clip, isMul);
    }
  }
  return buf;
}

interface Classification {
  role: PartRole;
  followHead: number;
  physicsWeight: number;
  blendMode?: 'normal' | 'additive' | 'multiply';
  rigid?: boolean;
  toggleParam?: string;
  toggleLabel?: string;
  toggleDefault?: number;
  isExprMouth?: boolean;
}

const CONTAINER_RE =
  /^(全身|人物|角色|立绘|模型|model|character|root|头|头部|head|脸|脸部|face|表情|expression|躯干|身体|body|torso|服装|衣服|下层服装|outfit|clothes|前发|后发|侧发|双马尾|头发|hair|左眼|右眼|眼|眼睛|eyes?|嘴|嘴巴|口|mouth|腰间蝴蝶结)$/i;

const OPTIONAL_TOGGLE_RULES: Array<{ re: RegExp; param: string; label: string; isExpr?: boolean }> = [
  { re: /斗篷|披风|cloak|cape/i, param: 'ParamToggleCloak', label: '斗篷' },
  { re: /兔耳|兽耳|猫耳|狐耳|bunny.?ear|animal.?ear/i, param: 'ParamToggleAnimalEars', label: '兽耳' },
  { re: /哭泣|眼泪|泪|cry|tear/i, param: 'ParamExprCry', label: '哭泣表情', isExpr: true },
  { re: /嘲笑|坏笑|邪笑|smug/i, param: 'ParamExprSmug', label: '嘲笑表情', isExpr: true },
  { re: /生气|愤怒|angry/i, param: 'ParamExprAngry', label: '生气表情', isExpr: true },
  { re: /害羞|脸红|blush.?expr/i, param: 'ParamExprShy', label: '害羞表情', isExpr: true },
  { re: /眼镜|glasses/i, param: 'ParamToggleGlasses', label: '眼镜' },
  { re: /帽子|hat/i, param: 'ParamToggleHat', label: '帽子' },
  { re: /外套|大衣|coat|jacket/i, param: 'ParamToggleCoat', label: '外套' },
];

function detectToggle(name: string, pathStr: string, hidden: boolean): {
  toggleParam?: string;
  toggleLabel?: string;
  toggleDefault?: number;
  isExpr?: boolean;
} {
  for (const rule of OPTIONAL_TOGGLE_RULES) {
    if (rule.re.test(name) || (hidden && rule.re.test(pathStr))) {
      // Only turn into a toggle if hidden by default OR explicitly an expression toggle
      if (hidden || rule.isExpr) {
        return {
          toggleParam: rule.param,
          toggleLabel: rule.label,
          toggleDefault: 0,
          isExpr: rule.isExpr,
        };
      }
    }
  }
  return {};
}

function classifyLayer(name: string, ancestors: string[], hidden: boolean, layerMul: boolean): Classification {
  const full = [...ancestors, name].join('/');
  const inHead = /头|脸|眼|眉|鼻|嘴|前发|侧发|后发|兔耳|兽耳|呆毛|发卡|head|face|eye|brow|nose|mouth|hair|ear/i.test(full);
  const inBody = /躯干|身体|裙|胸|披肩|领子|臂|手|腿|鞋|斗篷|腰|body|torso|skirt|chest|bodice|shawl|collar|arm|leg|cloak|waist/i.test(full);
  const isLeft = /左|left|_l\b|\bl_/i.test(name) || (/左|left/i.test(full) && !/右|right/i.test(name));
  const isRight = /右|right|_r\b|\br_/i.test(name) || (/右|right/i.test(full) && !/左|left/i.test(name));
  const toggle = detectToggle(name, full, hidden);
  const isShadow = /阴影|投影|shadow/i.test(name);
  const blendMode = layerMul || isShadow ? ('multiply' as const) : undefined;

  // Toggle expressions on face
  if (toggle.isExpr) {
    const isExprMouth = /嘴|口|mouth/i.test(name);
    return {
      role: 'custom',
      followHead: 1,
      physicsWeight: 0,
      blendMode,
      ...toggle,
      isExprMouth,
    };
  }

  // Head & facial features
  if (inHead && !inBody) {
    if (/兔耳|兽耳|猫耳|狐耳|animal.?ear|bunny.?ear/i.test(full)) {
      return { role: isRight ? 'animal_ear_r' : 'animal_ear_l', followHead: 1, physicsWeight: 0.45, blendMode, ...toggle };
    }
    if (/呆毛|ahoge|光环|halo/i.test(name)) {
      return { role: 'ahoge', followHead: 1, physicsWeight: 0.78, blendMode, ...toggle };
    }
    if (/发卡|发夹|hairpin/i.test(name)) {
      return { role: isShadow ? 'custom' : 'hairpin', followHead: 1, physicsWeight: isShadow ? 0 : 0.15, blendMode, ...toggle };
    }
    if (/发饰|头饰|发箍|headpiece/i.test(name)) {
      return { role: 'headpiece', followHead: 1, physicsWeight: 0.1, blendMode, ...toggle };
    }
    if (/眼白|sclera/i.test(name)) {
      return { role: isRight ? 'eye_sclera_r' : 'eye_sclera_l', followHead: 1, physicsWeight: 0, ...toggle };
    }
    if (/高光|highlight/i.test(name) && /眼|eye/i.test(full)) {
      return { role: isRight ? 'eye_highlight_outer_r' : 'eye_highlight_outer_l', followHead: 1, physicsWeight: 0.3, ...toggle };
    }
    if (/眼瞳|虹膜|瞳|iris|pupil/i.test(name)) {
      return { role: isRight ? 'eye_iris_r' : 'eye_iris_l', followHead: 1, physicsWeight: 0, ...toggle };
    }
    if (/眼皮|睫毛|lash|lid/i.test(name) && /眼|eye/i.test(full)) {
      return { role: isRight ? 'eye_lash_r' : 'eye_lash_l', followHead: 1, physicsWeight: 0, ...toggle };
    }
    if (/闭眼|eye.?closed/i.test(name)) {
      return { role: 'eye_closed', followHead: 1, physicsWeight: 0, ...toggle };
    }
    if (/左眼|eye.?l/i.test(name)) {
      return { role: 'eye_l', followHead: 1, physicsWeight: 0, ...toggle };
    }
    if (/右眼|eye.?r/i.test(name)) {
      return { role: 'eye_r', followHead: 1, physicsWeight: 0, ...toggle };
    }
    if (/眉|brow/i.test(name)) {
      return { role: 'eyebrows', followHead: 1, physicsWeight: 0, ...toggle };
    }
    if (/鼻|nose/i.test(name)) {
      return { role: 'nose', followHead: 1, physicsWeight: 0, ...toggle };
    }
    if (/上嘴唇|upper.?lip/i.test(name)) return { role: 'mouth_lip_upper', followHead: 1, physicsWeight: 0, ...toggle };
    if (/下嘴唇|lower.?lip/i.test(name)) return { role: 'mouth_lip_lower', followHead: 1, physicsWeight: 0, ...toggle };
    if (/牙|teeth/i.test(name)) return { role: 'mouth_teeth', followHead: 1, physicsWeight: 0, ...toggle };
    if (/舌|tongue/i.test(name)) return { role: 'mouth_tongue', followHead: 1, physicsWeight: 0, ...toggle };
    if (/嘴内|口腔|cavity/i.test(name)) return { role: 'mouth_cavity', followHead: 1, physicsWeight: 0, ...toggle };
    if (/张嘴|mouth.?open/i.test(name)) return { role: 'mouth_open', followHead: 1, physicsWeight: 0, ...toggle };
    if (/嘴|mouth/i.test(name)) return { role: 'mouth', followHead: 1, physicsWeight: 0, ...toggle };
    if (/头顶|发包|crown/i.test(name)) return { role: 'hair_crown', followHead: 1, physicsWeight: 0, ...toggle };
    if (/双马尾|马尾|twin.?tail|ponytail/i.test(full)) {
      return { role: isRight ? 'twin_tail_r' : 'twin_tail_l', followHead: 0.85, physicsWeight: 0.82, ...toggle };
    }
    if (/侧发|鬓角|side.?hair/i.test(full)) {
      return { role: isRight ? 'side_hair_r' : 'side_hair_l', followHead: 1, physicsWeight: 0.62, ...toggle };
    }
    if (/前发阴影|刘海阴影|hair.?cast/i.test(name)) {
      return { role: 'custom', followHead: 1, physicsWeight: 0, blendMode: 'multiply', ...toggle };
    }
    if (/前发|刘海|bangs|front.?hair/i.test(full)) {
      return { role: 'front_hair', followHead: 1, physicsWeight: 0.52, blendMode, ...toggle };
    }
    if (/后发|后脑|垂发|back.?hair/i.test(full)) {
      return { role: 'back_hair', followHead: 0.88, physicsWeight: 0.62, blendMode, ...toggle };
    }
    if (/脸|face|head.?base/i.test(full)) {
      return { role: 'head_base', followHead: 1, physicsWeight: 0, blendMode, ...toggle };
    }
  }

  // Body & outfit parts (followHead = 0)
  if (/脖子|颈|neck/i.test(name)) {
    return { role: 'neck', followHead: 0, physicsWeight: 0, ...toggle };
  }
  if (/左臂|左手|arm.?l|left.?arm/i.test(name)) {
    return { role: 'arm_l', followHead: 0, physicsWeight: 0, ...toggle };
  }
  if (/右臂|右手|arm.?r|right.?arm/i.test(name)) {
    return { role: 'arm_r', followHead: 0, physicsWeight: 0, ...toggle };
  }
  if (/斗篷后|帽子未戴后|cloak.?back|cape.?back/i.test(name)) {
    return { role: 'skirt_back', followHead: 0, physicsWeight: 0.30, ...toggle };
  }
  if (/后侧|领子后|披肩后|back.?collar|outfit.?back/i.test(full)) {
    return { role: 'skirt_back', followHead: 0, physicsWeight: 0, ...toggle };
  }
  // Rigid-soft separation on bows/belts/brooches:
  // Soft hanging tails (左带, 右带, 飘带, ribbon tail) stay soft skirt_front; rigid emblems/buckles/brooches/bow centers stay rigid!
  if (/左带|右带|飘带|ribbon.?tail/i.test(name) && !inHead) {
    return { role: 'skirt_front', followHead: 0, physicsWeight: 0.62, ...toggle };
  }
  if (/胸针|徽章|勋章|兔头装饰|腰带|腰结|中心|左环|右环|brooch|emblem|buckle|belt/i.test(name) && !inHead) {
    return { role: 'accessory', followHead: 0, physicsWeight: 0, rigid: true, ...toggle };
  }
  if (/蝴蝶结|bow/i.test(name) && !inHead) {
    return { role: 'accessory', followHead: 0, physicsWeight: 0, rigid: true, ...toggle };
  }
  if (/裙|skirt/i.test(name)) {
    return { role: 'skirt_front', followHead: 0, physicsWeight: 0.65, ...toggle };
  }
  if (/胸部|胸衣|上身|bodice|corset/i.test(name)) {
    return { role: 'outfit_inner', followHead: 0, physicsWeight: 0, ...toggle };
  }
  if (/斗篷|披肩|领子|外套|shawl|collar|cloak|cape|coat|jacket/i.test(name)) {
    return { role: 'outfit_outer', followHead: 0, physicsWeight: 0, ...toggle };
  }
  if (/躯干|身体|素体|腿|鞋|body|torso/i.test(full)) {
    return { role: 'body_base', followHead: 0, physicsWeight: 0, ...toggle };
  }

  return {
    role: inHead ? 'custom' : 'body',
    followHead: inHead ? 1 : 0,
    physicsWeight: 0,
    blendMode,
    ...toggle,
  };
}

function shouldRecurseGroup(layer: Layer, depth: number): boolean {
  if (!Array.isArray(layer.children) || layer.children.length === 0) return false;
  const nm = (layer.name || '').trim();
  if (depth === 0 && layer.children.length > 1) return true;
  if (CONTAINER_RE.test(nm)) return true;
  // Recurse into outfit folders if they contain distinct semantic sub-parts (e.g. 披肩, 领子, 斗篷, 下层服装)
  const hasSemanticChildren = layer.children.some((c) =>
    /^(下层服装|裙子|胸部|披肩|领子|斗篷|腰间蝴蝶结|兔头装饰|左眼|右眼|嘴|脖子|左臂|右臂|刘海|前发|侧发|后发|头顶|呆毛|兔耳|哭泣表情|嘲笑表情|眼白|眼瞳|眼皮|脸)$/i.test(
      (c.name || '').trim()
    )
  );
  if (hasSemanticChildren) return true;
  return false;
}

export interface PsdImportOptions {
  /** Max longest edge in pixels after crisp area-box downsampling (default 1600). */
  maxDim?: number;
  /** Optional custom RGBA -> URL encoder (defaults to browser PNG Blob URL). */
  encodeRgbaUrl?: (rgba: Uint8ClampedArray, width: number, height: number) => Promise<string>;
}

async function defaultBrowserEncodeRgbaUrl(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): Promise<string> {
  if (typeof document === 'undefined') {
    return `data:application/octet-stream;base64,${rgba.byteLength}`;
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('浏览器 Canvas 2D 上下文初始化失败');
  const imgData = new ImageData(new Uint8ClampedArray(rgba), width, height);
  ctx.putImageData(imgData, 0, 0);
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PNG 编码失败'))), 'image/png');
  });
  return URL.createObjectURL(blob);
}

function deriveLandmarksFromExtracted(
  items: Array<{ cls: Classification; bounds: BoundsPx }>,
  dw: number,
  dh: number
): AvatarLandmarks {
  const pick = (roles: PartRole[]) => items.find((it) => roles.includes(it.cls.role) && it.bounds.pixels > 0)?.bounds;
  const face = pick(['head_base']);
  const eyeL = pick(['eye_sclera_l', 'eye_l', 'eye_iris_l']);
  const eyeR = pick(['eye_sclera_r', 'eye_r', 'eye_iris_r']);
  const mouth = pick(['mouth_cavity', 'mouth', 'mouth_open', 'mouth_lip_upper']);
  const neck = pick(['neck']);
  const chest = pick(['outfit_inner', 'body_base', 'body']);
  const bangs = pick(['front_hair']);

  if (!face) {
    return { ...DEFAULT_LANDMARKS };
  }

  const fCx = face.cx / dw;
  const fRx = Math.max(0.03, (face.w * 0.5) / dw);
  const fRy = Math.max(0.03, (face.h * 0.45) / dh);
  const headCenterY =
    eyeL && eyeR ? ((eyeL.cy + eyeR.cy) * 0.5) / dh : (face.minY + face.h * 0.52) / dh;
  const headPivotY = neck
    ? (face.maxY + neck.h * 0.12) / dh
    : Math.min(0.95, (face.maxY + face.h * 0.08) / dh);

  const lEye = eyeL
    ? { x: eyeL.cx / dw, y: eyeL.cy / dh, w: eyeL.w / dw, h: eyeL.h / dh }
    : { x: fCx - fRx * 0.52, y: headCenterY, w: fRx * 0.58, h: fRy * 0.36 };
  const rEye = eyeR
    ? { x: eyeR.cx / dw, y: eyeR.cy / dh, w: eyeR.w / dw, h: eyeR.h / dh }
    : { x: fCx + fRx * 0.52, y: headCenterY, w: fRx * 0.58, h: fRy * 0.36 };
  const mRect = mouth
    ? { x: mouth.cx / dw, y: mouth.cy / dh, w: mouth.w / dw, h: mouth.h / dh }
    : { x: fCx, y: (face.maxY - face.h * 0.22) / dh, w: fRx * 0.36, h: fRy * 0.18 };
  const bust = chest
    ? { x: chest.cx / dw, y: chest.cy / dh, w: Math.min(0.45, chest.w / dw), h: Math.min(0.32, chest.h / dh) }
    : { x: fCx, y: Math.min(0.85, headPivotY + fRy * 1.45), w: fRx * 2.1, h: fRy * 1.75 };

  return {
    headPivot: { x: fCx, y: headPivotY },
    headCenter: { x: fCx, y: headCenterY },
    faceRadius: { rx: fRx, ry: fRy },
    leftEye: lEye,
    rightEye: rEye,
    mouth: mRect,
    leftBrow: { x: lEye.x, y: Math.max(0.02, lEye.y - lEye.h * 1.05), w: lEye.w },
    rightBrow: { x: rEye.x, y: Math.max(0.02, rEye.y - rEye.h * 1.05), w: rEye.w },
    leftCheek: { x: fCx - fRx * 0.72, y: lEye.y + (mRect.y - lEye.y) * 0.55 },
    rightCheek: { x: fCx + fRx * 0.72, y: rEye.y + (mRect.y - rEye.y) * 0.55 },
    bustCenter: bust,
    hairRootL: { x: Math.max(0.02, face.minX / dw - fRx * 0.2), y: lEye.y },
    hairRootR: { x: Math.min(0.98, face.maxX / dw + fRx * 0.2), y: rEye.y },
    bangsRoot: { x: fCx, y: bangs ? bangs.minY / dh : Math.max(0.02, headCenterY - fRy * 1.55) },
  };
}

/**
 * Parse a commercial or multi-layer Live2D `.psd` directly in the browser (or Node)
 * into a ready-to-rig PrismRig `AvatarModel` with auto-classified roles, rigid accents,
 * multiply shadows, optional VTS toggle expressions, and measured facial landmarks.
 */
export async function importPsdToAvatarModel(
  buffer: ArrayBuffer | Uint8Array,
  filename: string,
  options: PsdImportOptions = {}
): Promise<AvatarModel> {
  ensureNodeCanvasIfNeeded();
  const psd = readPsd(buffer, { skipCompositeImageData: true, useImageData: true });
  const sw = psd.width;
  const sh = psd.height;
  if (!sw || !sh || !Array.isArray(psd.children) || psd.children.length === 0) {
    throw new Error('PSD 文件不包含有效图层数据。');
  }

  const maxDim = options.maxDim ?? 1600;
  const scaleDown = Math.min(1, maxDim / Math.max(sw, sh));
  const dw = Math.max(32, Math.round(sw * scaleDown));
  const dh = Math.max(32, Math.round(sh * scaleDown));
  const sx = sw / dw;
  const sy = sh / dh;

  const extracted: Array<{
    name: string;
    rgba: Uint8ClampedArray;
    bounds: BoundsPx;
    cls: Classification;
    zOrder: number;
  }> = [];

  let zSeq = 10;
  let lastNonClipBuf: Uint8ClampedArray | null = null;
  let lastNonClipMask: Float32Array | null = null;

  const walk = (layers: Layer[], ancestors: string[], depth: number, inheritedHidden: boolean) => {
    for (const layer of layers) {
      const nm = (layer.name || '图层').trim();
      const isHidden = Boolean(layer.hidden);
      const effectiveHidden = inheritedHidden || isHidden;
      const toggleHint = detectToggle(nm, [...ancestors, nm].join('/'), effectiveHidden);

      // Skip hidden layers that are NOT recognized optional outfits/expressions
      if (isHidden && !toggleHint.toggleParam) {
        // Exception: top-level wrapper folder like `(H) 全身` or `(H) 躯干` in some artist PSDs where author hid root preview
        const isWrapper = depth <= 1 && Array.isArray(layer.children) && layer.children.length > 0 && CONTAINER_RE.test(nm);
        if (!isWrapper) continue;
      }

      // If this is a clipping overlay directly on the previous sibling, composite it cleanly into lastNonClipBuf!
      if (layer.clipping && lastNonClipBuf && lastNonClipMask) {
        const clipRgba = Array.isArray(layer.children)
          ? renderSubtree(layer.children, dw, dh, sx, sy, true, layer.opacity ?? 1, layer.blendMode === 'multiply')
          : renderSubtree([layer], dw, dh, sx, sy, true, 1, layer.blendMode === 'multiply');
        blendRgbaBuffers(lastNonClipBuf, clipRgba, 1, lastNonClipMask, layer.blendMode === 'multiply');
        continue;
      }

      if (shouldRecurseGroup(layer, depth)) {
        walk(layer.children!, [...ancestors, nm], depth + 1, effectiveHidden && !CONTAINER_RE.test(nm));
        continue;
      }

      const rgba = Array.isArray(layer.children)
        ? renderSubtree(layer.children, dw, dh, sx, sy, false, layer.opacity ?? 1, layer.blendMode === 'multiply')
        : renderSubtree([layer], dw, dh, sx, sy, true, 1, layer.blendMode === 'multiply');
      const bounds = measureAlphaBounds(rgba, dw, dh);
      if (bounds.pixels < 4) continue;

      const cls = classifyLayer(nm, ancestors, effectiveHidden, layer.blendMode === 'multiply');
      extracted.push({ name: nm, rgba, bounds, cls, zOrder: zSeq });
      zSeq += 2;
      lastNonClipBuf = rgba;
      const mask = new Float32Array(dw * dh);
      for (let p = 0; p < dw * dh; p++) mask[p] = rgba[p * 4 + 3] / 255;
      lastNonClipMask = mask;
    }
  };

  walk(psd.children, [], 0, false);

  if (extracted.length === 0) {
    throw new Error('PSD 中未检测到可见的非空图层。');
  }

  // Collect expression-mouth toggle IDs so normal mouth parts auto-hide when Cry/Smug mouth activates
  const exprMouthToggles = Array.from(
    new Set(
      extracted
        .filter((it) => it.cls.isExprMouth && it.cls.toggleParam)
        .map((it) => it.cls.toggleParam!)
    )
  );

  const encodeUrl = options.encodeRgbaUrl ?? defaultBrowserEncodeRgbaUrl;
  const previewBuf = new Uint8ClampedArray(dw * dh * 4);
  const parts: RigPart[] = [];
  const usedIds = new Set<string>();

  for (let i = 0; i < extracted.length; i++) {
    const it = extracted[i];
    const meta = PART_ROLE_META[it.cls.role];
    const isNormalMouth = [
      'mouth',
      'mouth_open',
      'mouth_cavity',
      'mouth_teeth',
      'mouth_tongue',
      'mouth_lip_upper',
      'mouth_lip_lower',
    ].includes(it.cls.role);
    const hideOnToggleParams =
      isNormalMouth && !it.cls.toggleParam && exprMouthToggles.length > 0 ? exprMouthToggles : undefined;

    if (!it.cls.toggleParam || (it.cls.toggleDefault ?? 0) > 0.5) {
      blendRgbaBuffers(previewBuf, it.rgba, 1, null, it.cls.blendMode === 'multiply');
    }

    const baseSlug = it.name.replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, '_').replace(/^_+|_+$/g, '') || `layer_${i}`;
    let id = `psd_${it.cls.role}_${baseSlug}`;
    if (it.cls.isExprMouth && !id.endsWith('_expr_mouth')) id += '_expr_mouth';
    let suffix = 2;
    while (usedIds.has(id)) {
      id = `psd_${it.cls.role}_${baseSlug}_${suffix++}`;
    }
    usedIds.add(id);

    const imageUrl = await encodeUrl(it.rgba, dw, dh);
    parts.push({
      id,
      name: it.name,
      role: it.cls.role,
      imageUrl,
      zIndex: it.zOrder,
      visible: true,
      opacity: 1,
      depth: meta.defaultDepth,
      pivot: { x: it.bounds.cx / dw, y: it.bounds.cy / dh },
      bounds: {
        x: it.bounds.minX / dw,
        y: it.bounds.minY / dh,
        w: it.bounds.w / dw,
        h: it.bounds.h / dh,
      },
      meshCols: 14,
      meshRows: 14,
      physicsWeight: it.cls.physicsWeight,
      followHead: it.cls.followHead,
      source: 'local-smart',
      ...(it.cls.blendMode ? { blendMode: it.cls.blendMode } : {}),
      ...(it.cls.rigid ? { rigid: true } : {}),
      ...(it.cls.toggleParam
        ? {
            toggleParam: it.cls.toggleParam,
            toggleLabel: it.cls.toggleLabel,
            toggleDefault: it.cls.toggleDefault ?? 0,
          }
        : {}),
      ...(hideOnToggleParams ? { hideOnToggleParams } : {}),
    });
  }

  const landmarks = deriveLandmarksFromExtracted(extracted, dw, dh);
  const sourceImageUrl = await encodeUrl(previewBuf, dw, dh);
  const displayName = filename.replace(/\.psd$/i, '').trim() || '导入 PSD 角色';

  return {
    id: `psd-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    name: displayName,
    sourceImageUrl,
    width: dw,
    height: dh,
    parts,
    landmarks,
    createdWith: 'local-smart',
    createdAt: Date.now(),
    modelNote: `从商业 PSD 直接导入 (${parts.length} 层 · 自动识别角色/刚体/乘算/开关)`,
  };
}
