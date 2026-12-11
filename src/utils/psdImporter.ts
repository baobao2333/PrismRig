import { initializeCanvas, readPsd, type Layer } from 'ag-psd';
import type { AvatarLandmarks, AvatarModel, PartRole, RigPart } from '../types/rig';
import { DEFAULT_LANDMARKS, PART_ROLE_META } from '../engine/presets';
import {
  bleedAlphaBorderRgba,
  DEFRINGE_ROLES,
  defringePartRgba,
  featherLimbJointOverlapRgba,
  fillForeheadGapsUnderBangs,
  sealEyelashHighlightNotches,
} from './vts/repair';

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

function alphaMaskOf(buf: Uint8ClampedArray): Float32Array {
  const n = buf.length / 4;
  const m = new Float32Array(n);
  for (let p = 0; p < n; p++) m[p] = buf[p * 4 + 3] / 255;
  return m;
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

const DRAFT_OR_REF_RE = /^(参考|草稿|废稿|头部补全|补全|截图|背景|线稿备份|.*正向本体|sketch|draft|ref|reference|background|bg)$/i;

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
    const nm = (l.name || '').trim();
    if (DRAFT_OR_REF_RE.test(nm)) continue;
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
        lastBase = alphaMaskOf(tmp);
      }
      compositeLeafArea(buf, dw, dh, sx, sy, l, op * parentOp, clip, isMul);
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

const ROOT_CHARACTER_RE = /^(全身|人物|角色|立绘|模型|model|character|root)$/i;
const CONTAINER_RE =
  /^(全身|人物|角色|立绘|模型|model|character|root|头|头部|head|脸|脸部|face|表情|expression|躯干|身体|body|torso|左臂|右臂|双腿|腿部|arms?|legs?|服装|衣服|下层服装|outfit|clothes|前发|后发|侧发|双马尾|头发|hair|左眼|右眼|眼|眼睛|eyes?|嘴|嘴巴|口|mouth|嘴内|眼瞳|眼皮|兔耳|兽耳|腰间蝴蝶结)$/i;

const OPTIONAL_TOGGLE_RULES: Array<{ re: RegExp; param: string; label: string; isExpr?: boolean }> = [
  { re: /斗篷|披风|cloak|cape/i, param: 'ParamToggleCloak', label: '斗篷' },
  { re: /兔耳|兽耳|猫耳|狐耳|bunny.?ear|animal.?ear/i, param: 'ParamToggleAnimalEars', label: '兽耳' },
  { re: /哭泣|眼泪|泪|cry|tear/i, param: 'ParamExprCry', label: '哭泣表情', isExpr: true },
  { re: /嘲笑|坏笑|邪笑|smug/i, param: 'ParamExprSmug', label: '嘲笑表情', isExpr: true },
  { re: /生气|愤怒|angry/i, param: 'ParamExprAngry', label: '生气表情', isExpr: true },
  { re: /害羞|脸红|blush.?expr/i, param: 'ParamExprShy', label: '害羞表情', isExpr: true },
  { re: /眼镜|glasses/i, param: 'ParamToggleGlasses', label: '眼镜' },
  { re: /^(帽子|hat)$/i, param: 'ParamToggleHat', label: '帽子' },
  { re: /^(外套|大衣|coat|jacket)$/i, param: 'ParamToggleCoat', label: '外套' },
];

function detectToggle(name: string, pathStr: string, hidden: boolean): {
  toggleParam?: string;
  toggleLabel?: string;
  toggleDefault?: number;
  isExpr?: boolean;
} {
  // Never treat帽子未戴后 (hood resting behind cloak) as a separate Hat toggle; bind it to Cloak!
  if (/帽子未戴/i.test(name) && hidden) {
    return { toggleParam: 'ParamToggleCloak', toggleLabel: '斗篷', toggleDefault: 0 };
  }
  for (const rule of OPTIONAL_TOGGLE_RULES) {
    if (rule.re.test(name) || (hidden && rule.re.test(pathStr))) {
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

function isStructuralContainerGroup(layer: Layer): boolean {
  if (!Array.isArray(layer.children) || layer.children.length === 0) return false;
  const nm = (layer.name || '').trim();
  if (CONTAINER_RE.test(nm)) return true;
  if (/前发|后发|侧发|双马尾|头顶|垂发|服装|衣服|后侧|衣装|outfit|hair|dress|costume/i.test(nm)) return true;
  return layer.children.some((c) =>
    /^(下层服装|裙子|胸部|披肩|领子|腰间蝴蝶结|兔头装饰|左眼|右眼|嘴|嘴内|脖子|左臂|右臂|刘海|前发|侧发|后发|后脑|头顶|呆毛|眼白|眼瞳|眼皮|脸|脸色|披肩后|领子后)$/i.test(
      (c.name || '').trim()
    )
  );
}

function shouldRecurseGroup(layer: Layer, depth: number): boolean {
  if (!Array.isArray(layer.children) || layer.children.length === 0) return false;
  const nm = (layer.name || '').trim();
  // Wrapper folder named 左手/右手 that actually wraps 大臂/小臂 segments (e.g. 左臂 -> 左手 -> [左大臂, 左小臂, 左手])
  if (/^(左手|右手|hand.?l|hand.?r)$/i.test(nm)) {
    return layer.children.some((c) => /大臂|小臂|上臂|前臂|upper.?arm|forearm/i.test((c.name || '').trim()));
  }
  // Keep atomic multi-piece objects unified (do NOT explode shoes, chest brooch, collar, shawl, skirt into tiny shards!)
  if (/^(左鞋|右鞋|裙子|胸部|披肩|领子|兔头装饰|欧派|头顶|呆毛|左兔耳|右兔耳|发卡|哭泣表情|嘲笑表情|魔女-联觉-后侧)$/i.test(nm)) {
    return false;
  }
  if (depth === 0 && ROOT_CHARACTER_RE.test(nm)) return true;
  if (CONTAINER_RE.test(nm)) return true;
  return layer.children.some((c) =>
    /^(下层服装|裙子|胸部|披肩|领子|斗篷|腰间蝴蝶结|兔头装饰|左眼|右眼|嘴|脖子|左臂|右臂|左大臂|右大臂|左小臂|右小臂|左腿|右腿|刘海|左侧|右侧|后脑|呆毛|左兔耳|右兔耳|眼白|眼瞳|眼皮)$/i.test(
      (c.name || '').trim()
    )
  );
}

function classifyLayer(name: string, ancestors: string[], hidden: boolean, layerMul: boolean): Classification {
  const full = [...ancestors, name].join('/');
  // Check body first when ancestors are explicitly inside an outfit/torso folder (so e.g. '兔头装饰' in outfit isn't misread as '头'!)
  const ancestorStr = ancestors.join('/');
  const strictlyInOutfitOrBody = /躯干|身体|服装|衣服|联觉|裙|胸|披肩|领子|腰|后侧|body|torso|outfit|clothes/i.test(ancestorStr);
  const inHead =
    !strictlyInOutfitOrBody &&
    /头|脸|眼|眉|鼻|嘴|前发|侧发|后发|兔耳|兽耳|呆毛|发卡|head|face|eye|brow|nose|mouth|hair|ear/i.test(full);
  const inBody =
    strictlyInOutfitOrBody ||
    /躯干|身体|裙|胸|披肩|领子|臂|手|腿|鞋|斗篷|腰|后侧|body|torso|skirt|chest|bodice|shawl|collar|arm|leg|cloak|waist/i.test(full);
  const isLeft = /左|left|_l\b|\bl_/i.test(name) || (/左|left/i.test(full) && !/右|right/i.test(name));
  const isRight = /右|right|_r\b|\br_/i.test(name) || (/右|right/i.test(full) && !/左|left/i.test(name));
  const toggle = detectToggle(name, full, hidden);
  const isShadow = /阴影|投影|shadow/i.test(name);
  const blendMode = layerMul || isShadow ? ('multiply' as const) : undefined;

  if (toggle.isExpr) {
    const isExprMouth = /嘴|口|mouth|嘲笑/i.test(name);
    return { role: 'custom', followHead: 1, physicsWeight: 0, blendMode, ...toggle, isExprMouth };
  }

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
    if (/眼白|眼睑阴影|眼球阴影|sclera/i.test(name) && /眼|eye/i.test(full)) {
      return { role: isRight ? 'eye_sclera_r' : 'eye_sclera_l', followHead: 1, physicsWeight: 0, ...toggle };
    }
    if (/高光|highlight/i.test(name) && /眼|eye/i.test(full)) {
      return { role: isRight ? 'eye_highlight_outer_r' : 'eye_highlight_outer_l', followHead: 1, physicsWeight: 0.3, ...toggle };
    }
    if (/眼瞳|虹膜|瞳|iris|pupil/i.test(full) && /眼|eye/i.test(full) && !/眼皮|上眼皮|下眼皮/i.test(full)) {
      return { role: isRight ? 'eye_iris_r' : 'eye_iris_l', followHead: 1, physicsWeight: 0, ...toggle };
    }
    if (/眼皮|睫毛|上眼皮|下眼皮|眼角|lash|lid/i.test(full) && /眼|eye/i.test(full)) {
      return { role: isRight ? 'eye_lash_r' : 'eye_lash_l', followHead: 1, physicsWeight: 0, ...toggle };
    }
    if (/闭眼|eye.?closed/i.test(name)) {
      return { role: 'eye_closed', followHead: 1, physicsWeight: 0, ...toggle };
    }
    if (/左眼|eye.?l/i.test(name)) return { role: 'eye_l', followHead: 1, physicsWeight: 0, ...toggle };
    if (/右眼|eye.?r/i.test(name)) return { role: 'eye_r', followHead: 1, physicsWeight: 0, ...toggle };
    if (/眉|brow/i.test(name)) return { role: 'eyebrows', followHead: 1, physicsWeight: 0, ...toggle };
    if (/鼻|nose/i.test(name)) return { role: 'nose', followHead: 1, physicsWeight: 0, ...toggle };
    if (/上嘴唇|upper.?lip/i.test(name)) return { role: 'mouth_lip_upper', followHead: 1, physicsWeight: 0, ...toggle };
    if (/下嘴唇|lower.?lip/i.test(name)) return { role: 'mouth_lip_lower', followHead: 1, physicsWeight: 0, ...toggle };
    if (/牙|teeth/i.test(name)) return { role: 'mouth_teeth', followHead: 1, physicsWeight: 0, ...toggle };
    if (/舌|tongue/i.test(name)) return { role: 'mouth_tongue', followHead: 1, physicsWeight: 0, ...toggle };
    if (/嘴内|口腔|cavity/i.test(name)) return { role: 'mouth_cavity', followHead: 1, physicsWeight: 0, ...toggle };
    if (/张嘴|mouth.?open/i.test(name)) return { role: 'mouth_open', followHead: 1, physicsWeight: 0, ...toggle };
    if (/嘴|mouth/i.test(name)) return { role: 'mouth', followHead: 1, physicsWeight: 0, ...toggle };
    if (/头顶|发包|crown/i.test(full)) return { role: 'hair_crown', followHead: 1, physicsWeight: 0, ...toggle };
    if ((/后发|双马尾|马尾|twin.?tail|ponytail/i.test(full)) && /^(左侧|右侧|左|右|left|right)$/i.test(name)) {
      return { role: isRight ? 'twin_tail_r' : 'twin_tail_l', followHead: 0.85, physicsWeight: 0.82, ...toggle };
    }
    if (/双马尾|twin.?tail/i.test(full)) {
      return { role: isRight ? 'twin_tail_r' : 'twin_tail_l', followHead: 0.85, physicsWeight: 0.82, ...toggle };
    }
    if (/前发阴影|刘海阴影|hair.?cast/i.test(name)) {
      return { role: 'custom', followHead: 1, physicsWeight: 0, blendMode: 'multiply', ...toggle };
    }
    if (/侧发|鬓角|side.?hair/i.test(full) || (/前发/i.test(full) && /^(左侧|右侧)$/i.test(name))) {
      return { role: isRight ? 'side_hair_r' : 'side_hair_l', followHead: 1, physicsWeight: 0.62, ...toggle };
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

  // Body, Skeletal Limbs (FK Rigid Bones), & Outfit parts (followHead = 0)
  if (/脖子|颈|neck/i.test(name)) return { role: 'neck', followHead: 0, physicsWeight: 0, ...toggle };
  if (!inHead && /大臂|上臂|upper.?arm/i.test(name)) {
    return { role: isRight ? 'arm_upper_r' : 'arm_upper_l', followHead: 0, physicsWeight: 0, ...toggle };
  }
  if (!inHead && /小臂|前臂|forearm|lower.?arm/i.test(name)) {
    return { role: isRight ? 'arm_forearm_r' : 'arm_forearm_l', followHead: 0, physicsWeight: 0, ...toggle };
  }
  if (!inHead && /^(左手|右手|手|掌|手掌|大拇指|拇指|食指.*|中指.*|无名指.*|小指.*|手指.*|hand|palm|thumb|finger.*)$/i.test(name)) {
    return { role: isRight ? 'hand_r' : 'hand_l', followHead: 0, physicsWeight: 0, ...toggle };
  }
  if (/左臂|arm.?l|left.?arm/i.test(name)) return { role: 'arm_l', followHead: 0, physicsWeight: 0, ...toggle };
  if (/右臂|arm.?r|right.?arm/i.test(name)) return { role: 'arm_r', followHead: 0, physicsWeight: 0, ...toggle };
  if (/斗篷后|帽子未戴后|cloak.?back|cape.?back/i.test(name)) {
    return { role: 'skirt_back', followHead: 0, physicsWeight: 0.3, ...toggle };
  }
  if (/后侧|领子后|披肩后|back.?collar|outfit.?back/i.test(full)) {
    return { role: 'skirt_back', followHead: 0, physicsWeight: 0, ...toggle };
  }
  if (!inHead && /^(左腿|左大腿|左小腿|左脚|左鞋|左袜|left.?leg|leg.?l|left.?shoe|shoe.?l)$/i.test(name)) {
    return { role: 'leg_l', followHead: 0, physicsWeight: 0, ...toggle };
  }
  if (!inHead && /^(右腿|右大腿|右小腿|右脚|右鞋|右袜|right.?leg|leg.?r|right.?shoe|shoe.?r)$/i.test(name)) {
    return { role: 'leg_r', followHead: 0, physicsWeight: 0, ...toggle };
  }
  if (/左带|右带|飘带|ribbon.?tail/i.test(name) && !inHead) {
    return { role: 'skirt_front', followHead: 0, physicsWeight: 0.62, ...toggle };
  }
  if (/胸针|徽章|勋章|兔头装饰|腰带|腰结|中心勋章|左环|右环|brooch|emblem|buckle|belt/i.test(name) && !inHead) {
    return { role: 'accessory', followHead: 0, physicsWeight: 0, rigid: true, ...toggle };
  }
  if (/蝴蝶结|bow/i.test(name) && !inHead && !isShadow) {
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
  if (/躯干|身体|素体|腿|鞋|屁股|肚子|肩膀|胯|胖次|欧派|body|torso|shoe|leg/i.test(full)) {
    return { role: 'body_base', followHead: 0, physicsWeight: 0, ...toggle };
  }

  return {
    role: inHead ? 'custom' : 'body_base',
    followHead: inHead ? 1 : 0,
    physicsWeight: 0,
    blendMode,
    ...toggle,
  };
}

export interface PsdImportOptions {
  maxDim?: number;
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

interface ExtractedItem {
  name: string;
  rgba: Uint8ClampedArray;
  bounds: BoundsPx;
  cls: Classification;
  zOrder: number;
}

/**
 * Coalesce fragmented skin/torso/hand/leg sub-pieces (e.g. 脸色+脸线+腮红 -> 1 unified head_base,
 * 左腿+左鞋 -> 1 rigid leg_l, 食指下+大拇指+左手 -> 1 rigid hand_l, 肩膀+肚子+胯+胖次+欧派 -> torso body_base,
 * 左环+右环+中心勋章 -> 1 rigid waist bow) while strictly preserving front/back limb occlusion order!
 */
function coalesceFragmentedParts(raw: ExtractedItem[], dw: number, dh: number): ExtractedItem[] {
  const mergeRoles = new Set<PartRole>([
    'head_base',
    'body_base',
    'leg_l',
    'leg_r',
    'hand_l',
    'hand_r',
    'eye_sclera_l',
    'eye_sclera_r',
    'eye_iris_l',
    'eye_iris_r',
    'eye_lash_l',
    'eye_lash_r',
    'eye_highlight_outer_l',
    'eye_highlight_outer_r',
    'eyebrows',
    'mouth_teeth',
  ]);
  const limbRoles = new Set<PartRole>([
    'leg_l',
    'leg_r',
    'arm_l',
    'arm_r',
    'arm_upper_l',
    'arm_forearm_l',
    'hand_l',
    'arm_upper_r',
    'arm_forearm_r',
    'hand_r',
  ]);
  const buckets = new Map<string, ExtractedItem>();
  const result: ExtractedItem[] = [];
  let seenLimb = false;

  for (const item of raw) {
    if (!item.cls.toggleParam && limbRoles.has(item.cls.role)) {
      seenLimb = true;
    }

    const canCoalesce =
      !item.cls.toggleParam &&
      (mergeRoles.has(item.cls.role) ||
        (item.cls.rigid && /左环|右环|中心勋章/.test(item.name)) ||
        (item.cls.role === 'skirt_front' && /左带|右带/.test(item.name)));

    if (!canCoalesce) {
      result.push(item);
      continue;
    }

    // Separate rear pelvis (屁股/胖次后 drawn behind legs) from front torso (肩膀/肚子/胯/胖次 drawn in front of upper-arm & hip joints!)
    const key = item.cls.rigid
      ? 'rigid_waist_bow'
      : item.cls.role === 'skirt_front' && /左带|右带/.test(item.name)
      ? 'soft_waist_ribbon'
      : item.cls.role === 'body_base'
      ? seenLimb
        ? 'role_body_base_front'
        : 'role_body_base_rear'
      : `role_${item.cls.role}`;

    const existing = buckets.get(key);
    if (!existing) {
      const clone: ExtractedItem = {
        ...item,
        name:
          key === 'rigid_waist_bow'
            ? '腰间蝴蝶结(刚体)'
            : key === 'soft_waist_ribbon'
            ? '腰结飘带(柔体)'
            : item.cls.role === 'head_base'
            ? '脸底与腮红'
            : key === 'role_body_base_rear'
            ? '后臀素体'
            : key === 'role_body_base_front'
            ? '躯干素体'
            : item.cls.role === 'leg_l'
            ? '左腿与左鞋(刚体骨)'
            : item.cls.role === 'leg_r'
            ? '右腿与右鞋(刚体骨)'
            : item.cls.role === 'hand_l'
            ? '左手(刚体骨)'
            : item.cls.role === 'hand_r'
            ? '右手(刚体骨)'
            : item.name,
        rgba: new Uint8ClampedArray(item.rgba),
      };
      buckets.set(key, clone);
      result.push(clone);
    } else {
      blendRgbaBuffers(existing.rgba, item.rgba, 1, null, item.cls.blendMode === 'multiply');
      existing.bounds = measureAlphaBounds(existing.rgba, dw, dh);
      // Hands sit above forearm wrist cuffs even when under-finger layers (食指下/大拇指) precede 左大臂 in the PSD!
      if (item.cls.role === 'hand_l' || item.cls.role === 'hand_r') {
        existing.zOrder = Math.max(existing.zOrder, item.zOrder);
      }
    }
  }
  result.sort((a, b) => a.zOrder - b.zOrder);
  return result;
}

function deriveLandmarksFromExtracted(
  items: ExtractedItem[],
  dw: number,
  dh: number
): AvatarLandmarks {
  const pick = (roles: PartRole[]) => items.find((it) => roles.includes(it.cls.role) && it.bounds.pixels > 0)?.bounds;
  const face = pick(['head_base']);
  const eyeL = pick(['eye_sclera_l', 'eye_l', 'eye_iris_l']);
  const eyeR = pick(['eye_sclera_r', 'eye_r', 'eye_iris_r']);
  const mouth = pick(['mouth_cavity', 'mouth', 'mouth_open', 'mouth_lip_upper', 'mouth_lip_lower']);
  const neck = pick(['neck']);
  // Strictly pick chest from outfit_inner (bodice/chest), NEVER from full-length body_base (legs)!
  const chest = pick(['outfit_inner']);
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
    ? { x: mouth.cx / dw, y: mouth.cy / dh, w: mouth.w / dw, h: Math.max(0.008, mouth.h / dh) }
    : { x: fCx, y: (face.maxY - face.h * 0.22) / dh, w: fRx * 0.36, h: fRy * 0.18 };
  const bust = chest
    ? { x: chest.cx / dw, y: chest.cy / dh, w: Math.min(0.45, chest.w / dw), h: Math.min(0.32, chest.h / dh) }
    : { x: fCx, y: Math.min(0.85, headPivotY + fRy * 1.45), w: fRx * 2.15, h: fRy * 1.75 };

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

  const rawExtracted: ExtractedItem[] = [];
  let zSeq = 10;
  let activeMouthMask: Float32Array | null = null;

  // If the PSD has an explicit main character group (e.g. 全身 / Model / Character), walk ONLY that group
  // so stray root-level reference screenshots or artist notes outside 全身 never pollute the rig!
  const charRoot = psd.children.find(
    (c) => Array.isArray(c.children) && c.children.length > 0 && ROOT_CHARACTER_RE.test((c.name || '').trim())
  );
  const topLayers = charRoot ? [charRoot] : psd.children;

  const walk = (layers: Layer[], ancestors: string[], depth: number, inheritedHidden: boolean) => {
    // Track the slice of rawExtracted produced by the immediately preceding non-clipping sibling (leaf OR recursed group!)
    let prevBaseRange: [number, number] | null = null;

    // Detect if this folder already has named semantic children so unlabeled pasteboard scraps ('图层7', 'Layer 8') are ignored
    const hasNamedSemanticSiblings = layers.some(
      (sib) => !sib.clipping && !/^(图层\s*\d+|Layer\s*\d+)$/i.test((sib.name || '').trim())
    );

    for (const layer of layers) {
      const nm = (layer.name || '图层').trim();
      if (DRAFT_OR_REF_RE.test(nm)) continue;
      if (hasNamedSemanticSiblings && /^(图层\s*\d+|Layer\s*\d+)$/i.test(nm)) continue;
      // Skip legacy unused backup layers or unrigged alternate arm-gesture sketches inside hair/torso
      if (layer.hidden && /^(图层\s*\d+|左大臂\d*|右大臂\d*|右手\d+|正向本体|.*正向本体|.*手势)$/i.test(nm)) {
        continue;
      }

      const fullPath = [...ancestors, nm].join('/');
      const isHidden = Boolean(layer.hidden);
      const effectiveHidden = inheritedHidden || isHidden;
      const toggleHint = detectToggle(nm, fullPath, effectiveHidden);
      const isStructGroup = isStructuralContainerGroup(layer);

      // Mouth / Eye helper mask layers (e.g. 嘴 -> 蒙版, 眼皮 -> 双眼皮蒙版): capture mouth mask, NEVER render pink blob!
      if (!layer.clipping && /^(蒙版|遮罩|双眼皮蒙版|mask)$/i.test(nm)) {
        if (/嘴|口|mouth/i.test(fullPath)) {
          const maskRgba = Array.isArray(layer.children)
            ? renderSubtree(layer.children, dw, dh, sx, sy, true)
            : renderSubtree([layer], dw, dh, sx, sy, true);
          activeMouthMask = alphaMaskOf(maskRgba);
        }
        continue;
      }

      // Clipping overlay (either a leaf OR a clipping group like 魔女-联觉-蒙版 [CLIP] clipped onto 躯干!):
      if (layer.clipping) {
        if (prevBaseRange && prevBaseRange[1] > prevBaseRange[0]) {
          const clipRgba = Array.isArray(layer.children)
            ? renderSubtree(layer.children, dw, dh, sx, sy, false, layer.opacity ?? 1, layer.blendMode === 'multiply')
            : renderSubtree([layer], dw, dh, sx, sy, true, layer.opacity ?? 1, layer.blendMode === 'multiply');
          for (let idx = prevBaseRange[0]; idx < prevBaseRange[1]; idx++) {
            const target = rawExtracted[idx];
            const mask = alphaMaskOf(target.rgba);
            blendRgbaBuffers(target.rgba, clipRgba, 1, mask, layer.blendMode === 'multiply');
          }
        }
        continue;
      }

      // Skip hidden layers that are neither optional toggles nor major structural costume/hair containers
      if (isHidden && !toggleHint.toggleParam && !isStructGroup) {
        continue;
      }

      const startIdx = rawExtracted.length;
      if (shouldRecurseGroup(layer, depth)) {
        const passHidden = Boolean(toggleHint.toggleParam) ? true : false;
        walk(layer.children!, [...ancestors, nm], depth + 1, passHidden);
        prevBaseRange = [startIdx, rawExtracted.length];
        continue;
      }

      const rgba = Array.isArray(layer.children)
        ? renderSubtree(layer.children, dw, dh, sx, sy, false, layer.opacity ?? 1, layer.blendMode === 'multiply')
        : renderSubtree([layer], dw, dh, sx, sy, true, 1, layer.blendMode === 'multiply');

      const cls = classifyLayer(nm, ancestors, Boolean(toggleHint.toggleParam) || effectiveHidden, layer.blendMode === 'multiply');

      // Clip mouth_cavity strictly inside the artist's mouth 蒙版 if present!
      if (cls.role === 'mouth_cavity' && activeMouthMask) {
        for (let p = 0; p < dw * dh; p++) {
          rgba[p * 4 + 3] = Math.round(rgba[p * 4 + 3] * activeMouthMask[p]);
        }
      }

      const bounds = measureAlphaBounds(rgba, dw, dh);
      if (bounds.pixels < 4) continue;

      rawExtracted.push({ name: nm, rgba, bounds, cls, zOrder: zSeq });
      zSeq += 2;
      prevBaseRange = [startIdx, rawExtracted.length];
    }
  };

  walk(topLayers, [], 0, false);

  if (rawExtracted.length === 0) {
    throw new Error('PSD 中未检测到可见的非空图层。');
  }

  const extracted = coalesceFragmentedParts(rawExtracted, dw, dh);

  // Enforce anatomical depth order for rear skull / back hair caps:
  // In some artist PSDs, 头顶 (hair_crown) and 后脑侧面 (back_hair) sit above 脸 in the folder list
  // expecting Cubism DrawOrder < Face; place them cleanly behind head_base so they never cover the eyes!
  const faceEntry = extracted.find((it) => it.cls.role === 'head_base');
  if (faceEntry) {
    for (const it of extracted) {
      if ((it.cls.role === 'hair_crown' || it.cls.role === 'back_hair') && it.zOrder > faceEntry.zOrder) {
        it.zOrder = Math.max(11, faceEntry.zOrder - (it.cls.role === 'back_hair' ? 3 : 1));
      }
    }
    extracted.sort((a, b) => a.zOrder - b.zOrder);
  }

  // Clip front_hair cast shadow cleanly to head_base mask so it never darkens background/hair!
  const headBaseItem = extracted.find((it) => it.cls.role === 'head_base');
  if (headBaseItem) {
    const faceMask = alphaMaskOf(headBaseItem.rgba);
    for (const it of extracted) {
      if (it.cls.blendMode === 'multiply' && /前发阴影|刘海阴影|hair.?cast/i.test(it.name)) {
        for (let p = 0; p < dw * dh; p++) {
          it.rgba[p * 4 + 3] = Math.round(it.rgba[p * 4 + 3] * faceMask[p] * 0.75);
        }
        it.bounds = measureAlphaBounds(it.rgba, dw, dh);
      }
    }
  }

  // Edge defringing, eyelash highlight-notch sealing, forehead gap protection, and FK limb joint feathering
  if (dw >= 128 && dh >= 128) {
    for (const it of extracted) {
      if (DEFRINGE_ROLES.has(it.cls.role)) {
        it.rgba = defringePartRgba(it.rgba, dw, dh);
      }
    }
    const headIt = extracted.find((it) => !it.cls.toggleParam && it.cls.role === 'head_base');
    const bangsIts = extracted.filter(
      (it) =>
        !it.cls.toggleParam &&
        (it.cls.role === 'front_hair' || it.cls.role === 'side_hair_l' || it.cls.role === 'side_hair_r')
    );
    if (headIt && bangsIts.length > 0) {
      const unionBangs = new Uint8ClampedArray(dw * dh * 4);
      for (const bp of bangsIts) {
        for (let i = 3; i < unionBangs.length; i += 4) {
          if (bp.rgba[i] > unionBangs[i]) unionBangs[i] = bp.rgba[i];
        }
      }
      headIt.rgba = fillForeheadGapsUnderBangs(headIt.rgba, unionBangs, dw, dh);
    }
    for (const side of ['l', 'r'] as const) {
      const lashIt = extracted.find((it) => !it.cls.toggleParam && it.cls.role === `eye_lash_${side}`);
      const hlIt = extracted.find((it) => !it.cls.toggleParam && it.cls.role === `eye_highlight_outer_${side}`);
      if (lashIt && hlIt) {
        lashIt.rgba = sealEyelashHighlightNotches(lashIt.rgba, hlIt.rgba, dw, dh);
      }
    }
    const limbPairs: Array<[PartRole, PartRole]> = [
      ['arm_upper_l', 'arm_forearm_l'],
      ['arm_forearm_l', 'hand_l'],
      ['arm_upper_r', 'arm_forearm_r'],
      ['arm_forearm_r', 'hand_r'],
    ];
    for (const [rA, rB] of limbPairs) {
      const a = extracted.find((it) => !it.cls.toggleParam && it.cls.role === rA);
      const b = extracted.find((it) => !it.cls.toggleParam && it.cls.role === rB);
      if (!a || !b) continue;
      const top = a.zOrder >= b.zOrder ? a : b;
      const bot = top === a ? b : a;
      top.rgba = featherLimbJointOverlapRgba(top.rgba, bot.rgba, dw, dh);
    }
  }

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
    if (it.bounds.pixels < 4) continue;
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
    let id =
      it.cls.blendMode === 'multiply' && /前发阴影|刘海阴影/i.test(it.name)
        ? 'part_front_hair_cast_shadow'
        : `psd_${it.cls.role}_${baseSlug}`;
    if (it.cls.isExprMouth && !id.endsWith('_expr_mouth')) id += '_expr_mouth';
    let suffix = 2;
    while (usedIds.has(id)) {
      id = `${id}_${suffix++}`;
    }
    usedIds.add(id);

    const gpuReadyRgba = dw >= 128 && dh >= 128 ? bleedAlphaBorderRgba(it.rgba, dw, dh, 2) : it.rgba;
    const imageUrl = await encodeUrl(gpuReadyRgba, dw, dh);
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
