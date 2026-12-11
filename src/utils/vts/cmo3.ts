/**
 * Native Live2D Cubism Editor (.cmo3) CAFF Project Builder for PrismRig.
 *
 * Clean-room TypeScript implementation of the CAFF binary container and Cubism `main.xml`
 * serialization schema, informed by open-source format research from `Eatgrapes/moc2cmo` (MIT)
 * and `wader/fq` (`format/caff`, MIT), adapted directly to PrismRig's `RuntimeRig` & named layers.
 */
import JSZip from 'jszip';
import { sanitizeCubismModelId, type CubismPackageInput } from '../cubismBuilder';
import { normalizeLandmarks } from '../rigArchive';
import { drawAtlasPage, packAtlas, visibleLayers, type Layer } from './atlas';
import type { ArtMesh, Parameter, RuntimeRig, Warp } from './moc3';
import { repairDecomposedParts } from './repair';
import { buildRuntimeRig } from './rig';
import { expandVolumetricSubparts } from './subparts';

export type EncodeCmo3Png = (pixels: Uint8ClampedArray<ArrayBuffer>, size: number) => Promise<Uint8Array>;

const PARAMETER_GROUP_ROOT_UUID = 'e9fe6eff-953b-4ce2-be7c-4a7c3913686b';
const DEFORMER_ROOT_UUID = '71fae776-e218-4aee-873e-78e8ac0cb48a';
const FILTER_SELECTOR_UUID = '5e9fe1ea-0ec3-4d68-a5fa-018fc7abe301';
const FILTER_LAYER_UUID = '4083cd1f-40ba-4eda-8400-379019d55ed8';

const VERSION_INSTRUCTIONS: ReadonlyArray<readonly [string, string]> = [
  ['CArtMeshSource', '4'],
  ['CRotationDeformerForm', '1'],
  ['KeyformGridSource', '1'],
  ['CParameterGroup', '4'],
  ['SerializeFormatVersion', '2'],
  ['CModelSource', '4'],
  ['CFloatColor', '1'],
  ['CLabelColor', '0'],
  ['CModelImage', '3'],
];

const IMPORT_INSTRUCTIONS: readonly string[] = [
  'com.live2d.cubism.doc.model.ACForm',
  'com.live2d.cubism.doc.model.ACParameterControllableSource',
  'com.live2d.cubism.doc.model.CModelInfo',
  'com.live2d.cubism.doc.model.CModelSource',
  'com.live2d.cubism.doc.model.affecter.ACAffecterForm',
  'com.live2d.cubism.doc.model.affecter.ACAffecterSource',
  'com.live2d.cubism.doc.model.affecter.CAffecterSourceSet',
  'com.live2d.cubism.doc.model.affecter.glue.CGlueForm',
  'com.live2d.cubism.doc.model.affecter.glue.CGlueSource',
  'com.live2d.cubism.doc.model.deformer.ACDeformerForm',
  'com.live2d.cubism.doc.model.deformer.ACDeformerSource',
  'com.live2d.cubism.doc.model.deformer.CDeformerSourceSet',
  'com.live2d.cubism.doc.model.deformer.rotation.CRotationDeformerForm',
  'com.live2d.cubism.doc.model.deformer.rotation.CRotationDeformerSource',
  'com.live2d.cubism.doc.model.deformer.warp.CWarpDeformerForm',
  'com.live2d.cubism.doc.model.deformer.warp.CWarpDeformerSource',
  'com.live2d.cubism.doc.model.drawable.ACDrawableForm',
  'com.live2d.cubism.doc.model.drawable.ACDrawableSource',
  'com.live2d.cubism.doc.model.drawable.CDrawableSourceSet',
  'com.live2d.cubism.doc.model.drawable.ColorComposition',
  'com.live2d.cubism.doc.model.drawable.TextureState',
  'com.live2d.cubism.doc.model.drawable.artMesh.CArtMeshForm',
  'com.live2d.cubism.doc.model.drawable.artMesh.CArtMeshSource',
  'com.live2d.cubism.doc.model.extension.ACExtension',
  'com.live2d.cubism.doc.model.extension.editableMesh.CEditableMeshExtension',
  'com.live2d.cubism.doc.model.extension.meshGenerator.CMeshGeneratorExtension',
  'com.live2d.cubism.doc.model.extension.meshGenerator.MeshGenerateSetting',
  'com.live2d.cubism.doc.model.extension.textureInput.ACTextureInput',
  'com.live2d.cubism.doc.model.extension.textureInput.CTextureInputExtension',
  'com.live2d.cubism.doc.model.extension.textureInput.CTextureInput_ModelImage',
  'com.live2d.cubism.doc.model.extension.textureInput.CTextureInput_TextureAtlasRegion',
  'com.live2d.cubism.doc.model.extension.textureInput.inputFilter.CLayerInputData',
  'com.live2d.cubism.doc.model.extension.textureInput.inputFilter.CLayerSelectorMap',
  'com.live2d.cubism.doc.model.extension.textureInput.inputFilter.ModelImageFilterEnv',
  'com.live2d.cubism.doc.model.extension.textureInput.inputFilter.ModelImageFilterSet',
  'com.live2d.cubism.doc.model.id.CAffecterId',
  'com.live2d.cubism.doc.model.id.CDeformerId',
  'com.live2d.cubism.doc.model.id.CDrawableId',
  'com.live2d.cubism.doc.model.id.CParameterId',
  'com.live2d.cubism.doc.model.id.CPartId',
  'com.live2d.cubism.doc.model.interpolator.InterpolationType',
  'com.live2d.cubism.doc.model.interpolator.KeyOnParameter',
  'com.live2d.cubism.doc.model.interpolator.KeyformBindingSource',
  'com.live2d.cubism.doc.model.interpolator.KeyformGridAccessKey',
  'com.live2d.cubism.doc.model.interpolator.KeyformGridSource',
  'com.live2d.cubism.doc.model.interpolator.KeyformOnGrid',
  'com.live2d.cubism.doc.model.interpolator.extendedInterpolation.ExtendedInterpolationType',
  'com.live2d.cubism.doc.model.morphTarget.KeyFormMorphTargetSet',
  'com.live2d.cubism.doc.model.morphTarget.MorphTargetBlendWeightConstraintSet',
  'com.live2d.cubism.doc.model.options.edition.EditorEdition',
  'com.live2d.cubism.doc.model.param.CParameterSource',
  'com.live2d.cubism.doc.model.param.CParameterSource$Type',
  'com.live2d.cubism.doc.model.param.CParameterSourceSet',
  'com.live2d.cubism.doc.model.param.group.CParameterGroup',
  'com.live2d.cubism.doc.model.param.group.CParameterGroupSet',
  'com.live2d.cubism.doc.model.parts.CPartForm',
  'com.live2d.cubism.doc.model.parts.CPartSource',
  'com.live2d.cubism.doc.model.parts.CPartSourceSet',
  'com.live2d.cubism.doc.model.texture.CTextureManager',
  'com.live2d.cubism.doc.model.texture.textureAtlas.CTextureAtlas',
  'com.live2d.cubism.doc.model.texture.textureAtlas.CTextureAtlas$ModelImageEntry',
  'com.live2d.cubism.doc.model.texture.LayeredImageWrapper',
  'com.live2d.cubism.doc.model.texture.TextureImageGroup',
  'com.live2d.cubism.doc.model.texture.modelImage.CModelImage',
  'com.live2d.cubism.doc.model.texture.modelImage.CModelImageGroup',
  'com.live2d.doc.resources.ACImageLayer',
  'com.live2d.doc.resources.ACLayerEntry',
  'com.live2d.doc.resources.ACLayerGroup',
  'com.live2d.doc.resources.CLayer',
  'com.live2d.doc.resources.CLayerGroup',
  'com.live2d.doc.resources.CLayerIdentifier',
  'com.live2d.doc.resources.CLayeredImage',
  'com.live2d.doc.resources.LayerSet',
  'com.live2d.doc.CoordType',
  'com.live2d.graphics.CImageCanvas',
  'com.live2d.graphics.CImageResource',
  'com.live2d.graphics.cachedImage.CCachedImage',
  'com.live2d.graphics.cachedImage.CCachedImageManager',
  'com.live2d.graphics.cachedImage.CachedImageType',
  'com.live2d.graphics.filter.AValueConnector',
  'com.live2d.graphics.filter.FilterEnv',
  'com.live2d.graphics.filter.FilterEnv$EnvValueSet',
  'com.live2d.graphics.filter.FilterSet',
  'com.live2d.graphics.filter.FilterSet$EnvConnection',
  'com.live2d.graphics.filter.FilterValue',
  'com.live2d.graphics.filter.concreteConnector.EnvValueConnector',
  'com.live2d.graphics.filter.concreteConnector.FilterOutputValueConnector',
  'com.live2d.graphics.filter.filterInstance.FilterInstance',
  'com.live2d.graphics.filter.id.FilterInstanceId',
  'com.live2d.graphics.filter.id.FilterValueId',
  'com.live2d.graphics.psd.blend.ACBlend',
  'com.live2d.graphics.psd.blend.CBlend_Normal',
  'com.live2d.graphics3d.editableMesh.GEditableMesh2',
  'com.live2d.graphics3d.component.GTransform2',
  'com.live2d.graphics3d.texture.Anisotropy',
  'com.live2d.graphics3d.texture.GTexture',
  'com.live2d.graphics3d.texture.GTexture$FilterMode',
  'com.live2d.graphics3d.texture.GTexture2D',
  'com.live2d.graphics3d.texture.MagFilter',
  'com.live2d.graphics3d.texture.MinFilter',
  'com.live2d.graphics3d.texture.WrapMode',
  'com.live2d.graphics3d.type.GVector2',
  'com.live2d.type.CAffine',
  'com.live2d.type.CAffecterGuid',
  'com.live2d.type.CColor',
  'com.live2d.type.CDeformerGuid',
  'com.live2d.type.CDrawableGuid',
  'com.live2d.type.CExtensionGuid',
  'com.live2d.type.CFloatColor',
  'com.live2d.type.CFormGuid',
  'com.live2d.type.CLayerGuid',
  'com.live2d.type.CLayeredImageGuid',
  'com.live2d.type.CModelGuid',
  'com.live2d.type.CModelImageGuid',
  'com.live2d.type.CParameterGroupGuid',
  'com.live2d.type.CParameterGuid',
  'com.live2d.type.CPartGuid',
  'com.live2d.type.CPoint',
  'com.live2d.type.CRect',
  'com.live2d.type.CSize',
  'com.live2d.type.CTextureAtlasGuid',
  'com.live2d.type.GEditableMeshGuid',
  'com.live2d.type.GTextureGuid',
  'com.live2d.type.StaticFilterDefGuid',
];

const PARAM_DISPLAY_NAMES: Record<string, string> = {
  ParamAngleX: '角度 X',
  ParamAngleY: '角度 Y',
  ParamAngleZ: '角度 Z',
  ParamEyeLOpen: '左眼　开闭',
  ParamEyeLSmile: '左眼　微笑',
  ParamEyeROpen: '右眼　开闭',
  ParamEyeRSmile: '右眼　微笑',
  ParamEyeBallX: '眼珠 X',
  ParamEyeBallY: '眼珠 Y',
  ParamBrowLY: '左眉　上下',
  ParamBrowRY: '右眉　上下',
  ParamMouthForm: '嘴　变形',
  ParamMouthOpenY: '嘴　开闭',
  ParamBodyAngleX: '身体旋转　X',
  ParamBodyAngleY: '身体旋转　Y',
  ParamBodyAngleZ: '身体旋转　Z',
  ParamBreath: '呼吸',
  ParamHairFront: '摇动　前发',
  ParamHairFrontY: '摇动　前发Y',
  ParamHairSide: '摇动　侧发',
  ParamHairBack: '摇动　后发',
  ParamHairBackY: '摇动　后发Y',
  ParamEarL: '摇动　左耳',
  ParamEarR: '摇动　右耳',
  ParamEyePhysics: '眼部果冻物理',
};

type RefId = number;
const refStr = (id: RefId) => `#${id}`;

function makeUuidFactory(seed = 0x51a9c3d7) {
  let state = seed >>> 0 || 1;
  const nextU32 = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };
  return () => {
    const b = new Uint8Array(16);
    const dv = new DataView(b.buffer);
    dv.setUint32(0, nextU32(), false);
    dv.setUint32(4, nextU32(), false);
    dv.setUint32(8, nextU32(), false);
    dv.setUint32(12, nextU32(), false);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    const hex = Array.from(b, (v) => v.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  };
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function fmtFloat(value: number): string {
  if (!Number.isFinite(value)) return '0.0';
  if (Object.is(value, -0)) return '0.0';
  const s = Math.fround(value).toString();
  return s.includes('.') || s.includes('e') || s.includes('E') ? s : `${s}.0`;
}

function fmtFloatArray(values: ArrayLike<number>): string {
  const parts = new Array<string>(values.length);
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    parts[i] = Number.isFinite(v) ? (Object.is(v, -0) ? '0' : String(Math.fround(v))) : '0';
  }
  return parts.join(' ');
}

type XmlAttr = readonly [string, string | number | boolean];

class XmlWriter {
  private chunks: string[] = [];
  private depth = 0;

  declaration(line: string): void {
    this.chunks.push(line, '\n');
  }

  private writeIndent(): void {
    if (this.depth > 0) this.chunks.push('  '.repeat(this.depth));
  }

  private writeAttrs(attrs: readonly XmlAttr[]): void {
    for (const [k, v] of attrs) {
      this.chunks.push(' ', k, '="', escapeXml(String(v)), '"');
    }
  }

  start(tag: string, attrs: readonly XmlAttr[] = []): void {
    this.writeIndent();
    this.chunks.push('<', tag);
    this.writeAttrs(attrs);
    this.chunks.push('>\n');
    this.depth++;
  }

  end(tag: string): void {
    this.depth--;
    this.writeIndent();
    this.chunks.push('</', tag, '>\n');
  }

  empty(tag: string, attrs: readonly XmlAttr[] = []): void {
    this.writeIndent();
    this.chunks.push('<', tag);
    this.writeAttrs(attrs);
    this.chunks.push(' />\n');
  }

  text(tag: string, attrs: readonly XmlAttr[], content: string): void {
    this.writeIndent();
    this.chunks.push('<', tag);
    this.writeAttrs(attrs);
    this.chunks.push('>', escapeXml(content), '</', tag, '>\n');
  }

  finishBytes(): Uint8Array {
    return new TextEncoder().encode(this.chunks.join(''));
  }
}

interface Affine2 {
  m00: number;
  m01: number;
  m02: number;
  m10: number;
  m11: number;
  m12: number;
}

const IDENTITY_AFFINE: Affine2 = { m00: 1, m01: 0, m02: 0, m10: 0, m11: 1, m12: 0 };

function fitPageToCanvas(
  uvFlat: Float32Array,
  canvasFlat: Float32Array,
  pageWidth: number,
  pageHeight: number
): Affine2 {
  const vertexCount = Math.min(uvFlat.length, canvasFlat.length) >> 1;
  if (vertexCount <= 0) return IDENTITY_AFFINE;

  let meanPx = 0;
  let meanPy = 0;
  let meanCx = 0;
  let meanCy = 0;
  for (let i = 0; i < vertexCount; i++) {
    meanPx += uvFlat[i * 2] * pageWidth;
    meanPy += uvFlat[i * 2 + 1] * pageHeight;
    meanCx += canvasFlat[i * 2];
    meanCy += canvasFlat[i * 2 + 1];
  }
  meanPx /= vertexCount;
  meanPy /= vertexCount;
  meanCx /= vertexCount;
  meanCy /= vertexCount;

  let pXX = 0;
  let pXY = 0;
  let pYY = 0;
  let cpX0 = 0;
  let cpX1 = 0;
  let cpY0 = 0;
  let cpY1 = 0;
  for (let i = 0; i < vertexCount; i++) {
    const px = uvFlat[i * 2] * pageWidth - meanPx;
    const py = uvFlat[i * 2 + 1] * pageHeight - meanPy;
    const cx = canvasFlat[i * 2] - meanCx;
    const cy = canvasFlat[i * 2 + 1] - meanCy;
    pXX += px * px;
    pXY += px * py;
    pYY += py * py;
    cpX0 += px * cx;
    cpY0 += py * cx;
    cpX1 += px * cy;
    cpY1 += py * cy;
  }

  const det = pXX * pYY - pXY * pXY;
  const hasArea = det > 1e-12 * pXX * pYY;
  let l00 = 1, l01 = 0, l10 = 0, l11 = 1;
  if (hasArea) {
    l00 = (cpX0 * pYY - cpY0 * pXY) / det;
    l01 = (cpY0 * pXX - cpX0 * pXY) / det;
    l10 = (cpX1 * pYY - cpY1 * pXY) / det;
    l11 = (cpY1 * pXX - cpX1 * pXY) / det;
  } else if (pXX >= pYY && pXX > 0) {
    l00 = cpX0 / pXX;
    l01 = 0;
    l10 = cpX1 / pXX;
    l11 = 1;
  } else if (pYY > 0) {
    l00 = 1;
    l01 = cpY0 / pYY;
    l10 = 0;
    l11 = cpY1 / pYY;
  }

  if (Math.abs(l00 - 1) < 1e-3 && Math.abs(l01) < 1e-3 && Math.abs(l10) < 1e-3 && Math.abs(l11 - 1) < 1e-3) {
    l00 = 1; l01 = 0; l10 = 0; l11 = 1;
  } else {
    if (Math.abs(l00) < 1e-4) l00 = 0;
    if (Math.abs(l01) < 1e-4) l01 = 0;
    if (Math.abs(l10) < 1e-4) l10 = 0;
    if (Math.abs(l11) < 1e-4) l11 = 0;
  }

  return {
    m00: l00,
    m01: l01,
    m02: meanCx - l00 * meanPx - l01 * meanPy,
    m10: l10,
    m11: l11,
    m12: meanCy - l10 * meanPx - l11 * meanPy,
  };
}

function evalAxisWeights(axes: Parameter[]): Array<[number, number]> {
  let acc: Array<[number, number]> = [[0, 1]];
  let stride = 1;
  for (const ax of axes) {
    const v = ax.initial;
    const ks = ax.keys;
    let aw: Array<[number, number]> = [[0, 1]];
    if (ks.length <= 1 || v <= ks[0]) {
      aw = [[0, 1]];
    } else if (v >= ks[ks.length - 1]) {
      aw = [[ks.length - 1, 1]];
    } else {
      for (let i = 0; i < ks.length - 1; i++) {
        if (v >= ks[i] && v <= ks[i + 1]) {
          const span = ks[i + 1] - ks[i];
          const t = span > 1e-6 ? (v - ks[i]) / span : 0;
          aw = t < 1e-6 ? [[i, 1]] : t > 1 - 1e-6 ? [[i + 1, 1]] : [[i, 1 - t], [i + 1, t]];
          break;
        }
      }
    }
    const next: Array<[number, number]> = [];
    for (const [idx, w] of acc) {
      for (const [ki, kw] of aw) {
        if (w * kw > 1e-7) next.push([idx + ki * stride, w * kw]);
      }
    }
    acc = next;
    stride *= Math.max(1, ks.length);
  }
  return acc;
}

function blendFramesAtDefault(axes: Parameter[], frames: Float32Array[]): Float32Array {
  if (frames.length === 0) return new Float32Array(0);
  if (axes.length === 0 || frames.length === 1) return new Float32Array(frames[0]);
  const out = new Float32Array(frames[0].length);
  for (const [idx, w] of evalAxisWeights(axes)) {
    const f = frames[idx] ?? frames[0];
    for (let i = 0; i < out.length; i++) out[i] += f[i] * w;
  }
  return out;
}

function sampleWarpTriangle(
  controlFlat: Float32Array,
  columns: number,
  rows: number,
  px: number,
  py: number
): [number, number] {
  const gx = px * columns;
  const gy = py * rows;
  const col = gx <= 0 ? 0 : gx >= columns ? columns - 1 : Math.floor(gx);
  const row = gy <= 0 ? 0 : gy >= rows ? rows - 1 : Math.floor(gy);
  const u = gx - col;
  const v = gy - row;
  const rowWidth = columns + 1;
  const tl = (row * rowWidth + col) * 2;
  const tr = tl + 2;
  const bl = tl + rowWidth * 2;
  const br = bl + 2;

  if (u + v <= 1) {
    const w0 = 1 - u - v;
    return [
      controlFlat[tl] * w0 + controlFlat[tr] * u + controlFlat[bl] * v,
      controlFlat[tl + 1] * w0 + controlFlat[tr + 1] * u + controlFlat[bl + 1] * v,
    ];
  }
  const w0 = u + v - 1;
  const w1 = 1 - u;
  const w2 = 1 - v;
  return [
    controlFlat[br] * w0 + controlFlat[bl] * w1 + controlFlat[tr] * w2,
    controlFlat[br + 1] * w0 + controlFlat[bl + 1] * w1 + controlFlat[tr + 1] * w2,
  ];
}

function evaluateDefaultCanvasMeshes(rig: RuntimeRig): {
  meshCanvasPositions: Float32Array[];
  ppu: number;
  originX: number;
  originY: number;
} {
  const ppu = Math.max(rig.width, rig.height) / 2;
  const originX = rig.width / 2;
  const originY = rig.height / 2;

  const warpWorlds: Array<Float32Array | null> = new Array(rig.warps.length).fill(null);
  const buildWarpWorld = (wIdx: number): Float32Array => {
    const cached = warpWorlds[wIdx];
    if (cached) return cached;
    const w = rig.warps[wIdx];
    const blended = blendFramesAtDefault(w.axes, w.frames);
    const world = new Float32Array(blended.length);
    if (w.parent >= 0) {
      const parentWorld = buildWarpWorld(w.parent);
      const pw = rig.warps[w.parent];
      for (let i = 0; i < blended.length; i += 2) {
        const [wx, wy] = sampleWarpTriangle(parentWorld, pw.columns, pw.rows, blended[i], blended[i + 1]);
        world[i] = wx;
        world[i + 1] = wy;
      }
    } else {
      for (let i = 0; i < blended.length; i += 2) {
        world[i] = blended[i] * ppu + originX;
        world[i + 1] = blended[i + 1] * ppu + originY;
      }
    }
    warpWorlds[wIdx] = world;
    return world;
  };

  for (let i = 0; i < rig.warps.length; i++) buildWarpWorld(i);

  const meshCanvasPositions = rig.meshes.map((m) => {
    const localRest = blendFramesAtDefault(m.axes, m.frames);
    const out = new Float32Array(localRest.length);
    if (m.parent >= 0) {
      const pw = rig.warps[m.parent];
      const pWorld = buildWarpWorld(m.parent);
      for (let i = 0; i < localRest.length; i += 2) {
        const [cx, cy] = sampleWarpTriangle(pWorld, pw.columns, pw.rows, localRest[i], localRest[i + 1]);
        out[i] = cx;
        out[i + 1] = cy;
      }
    } else {
      for (let i = 0; i < localRest.length; i += 2) {
        out[i] = localRest[i] * ppu + originX;
        out[i + 1] = localRest[i + 1] * ppu + originY;
      }
    }
    return out;
  });

  return { meshCanvasPositions, ppu, originX, originY };
}

function extractTriangleEdges(indices: readonly number[]): number[] {
  const edgeKeys = new Set<number>();
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const a = indices[i];
    const b = indices[i + 1];
    const c = indices[i + 2];
    const pairs: Array<[number, number]> = [
      [a, b],
      [b, c],
      [c, a],
    ];
    for (const [u, v] of pairs) {
      const lo = u <= v ? u : v;
      const hi = u <= v ? v : u;
      edgeKeys.add((lo << 16) | (hi & 0xffff));
    }
  }
  const sorted = Array.from(edgeKeys).sort((x, y) => x - y);
  const edges = new Array<number>(sorted.length * 2);
  for (let i = 0; i < sorted.length; i++) {
    edges[i * 2] = sorted[i] >>> 16;
    edges[i * 2 + 1] = sorted[i] & 0xffff;
  }
  return edges;
}

interface GridPlan {
  grid: RefId;
  bindings: RefId[];
  forms: RefId[];
}

interface PartPlan {
  guid: RefId;
  source: RefId;
  grid: GridPlan;
}

interface DeformerPlan {
  guid: RefId;
  source: RefId;
  grid: GridPlan;
}

interface MeshPlan {
  guid: RefId;
  source: RefId;
  grid: GridPlan;
  editableMeshGuid: RefId;
  editableExtGuid: RefId;
  generatorExtGuid: RefId;
  textureExtGuid: RefId;
  textureExt: RefId;
  textureInput: RefId;
  textureAtlasInput: RefId;
}

interface PagePlan {
  modelImageGuid: RefId;
  textureGuid: RefId;
  imageResource: RefId;
  layer: RefId;
  filterSet: RefId;
  filterInstanceIds: [RefId, RefId];
  filterInstances: [RefId, RefId];
  filterOutput: RefId;
  texture: RefId;
  textureAtlasGuid: RefId;
  textureAtlas: RefId;
}

export interface Cmo3AtlasTexture {
  width: number;
  height: number;
  png: Uint8Array;
}

export function generateCubismMainXml(
  rig: RuntimeRig,
  layers: readonly Layer[],
  textures: readonly Cmo3AtlasTexture[],
  modelName: string
): Uint8Array {
  const nextUuid = makeUuidFactory(0x7c3e9a21);
  let nextRef = 0;
  const alloc = (): RefId => nextRef++;
  const allocGrid = (axisCount: number, formCount: number): GridPlan => ({
    grid: alloc(),
    bindings: Array.from({ length: axisCount }, () => alloc()),
    forms: Array.from({ length: Math.max(1, formCount) }, () => alloc()),
  });

  // Allocate sequential shared reference IDs in deterministic topological order
  const parameterGroupGuid = alloc();
  const modelGuid = alloc();
  const rootDeformerGuid = alloc();
  const coordType = alloc();
  const canvasCoordType = alloc();
  const blendNormal = alloc();
  const layeredImageGuid = alloc();
  const layeredImage = alloc();
  const layerGroup = alloc();
  const filterSelectorDef = alloc();
  const filterLayerDef = alloc();
  const filterValueIds = Array.from({ length: 8 }, () => alloc());
  const filterValues = Array.from({ length: 9 }, () => alloc());

  const paramPlans = rig.parameters.map(() => ({ guid: alloc() }));
  const paramIndexMap = new Map<Parameter, number>();
  rig.parameters.forEach((p, idx) => paramIndexMap.set(p, idx));

  const pagePlans: PagePlan[] = textures.map(() => ({
    modelImageGuid: alloc(),
    textureGuid: alloc(),
    imageResource: alloc(),
    layer: alloc(),
    filterSet: alloc(),
    filterInstanceIds: [alloc(), alloc()],
    filterInstances: [alloc(), alloc()],
    filterOutput: alloc(),
    texture: alloc(),
    textureAtlasGuid: alloc(),
    textureAtlas: alloc(),
  }));

  const rootPart: PartPlan = { guid: alloc(), source: alloc(), grid: allocGrid(0, 1) };
  const partPlans: PartPlan[] = rig.meshes.map(() => ({
    guid: alloc(),
    source: alloc(),
    grid: allocGrid(0, 1),
  }));
  const deformerPlans: DeformerPlan[] = rig.warps.map((w) => ({
    guid: alloc(),
    source: alloc(),
    grid: allocGrid(w.axes.length, w.frames.length),
  }));
  const meshPlans: MeshPlan[] = rig.meshes.map((m) => ({
    guid: alloc(),
    source: alloc(),
    grid: allocGrid(m.axes.length, m.frames.length),
    editableMeshGuid: alloc(),
    editableExtGuid: alloc(),
    generatorExtGuid: alloc(),
    textureExtGuid: alloc(),
    textureExt: alloc(),
    textureInput: alloc(),
    textureAtlasInput: alloc(),
  }));
  const imageGroup = alloc();

  // Collect custom toggle display names from layers
  const toggleLabels = new Map<string, string>();
  for (const l of layers) {
    if (l.part.toggleParam && l.part.toggleLabel) {
      const id = l.part.toggleParam.startsWith('Param') ? l.part.toggleParam : `Param${l.part.toggleParam}`;
      if (!toggleLabels.has(id)) toggleLabels.set(id, l.part.toggleLabel.trim());
    }
  }

  const { meshCanvasPositions, ppu, originX, originY } = evaluateDefaultCanvasMeshes(rig);

  const xml = new XmlWriter();
  const startShared = (tag: string, id: RefId, extra: XmlAttr[] = []) =>
    xml.start(tag, [...extra, ['xs.id', refStr(id)], ['xs.idx', id]]);
  const emptyShared = (tag: string, id: RefId, extra: XmlAttr[] = []) =>
    xml.empty(tag, [...extra, ['xs.id', refStr(id)], ['xs.idx', id]]);
  const ref = (tag: string, name: string, id: RefId) =>
    xml.empty(tag, [['xs.n', name], ['xs.ref', refStr(id)]]);
  const refAnon = (tag: string, id: RefId) => xml.empty(tag, [['xs.ref', refStr(id)]]);
  const writeGuid = (tag: string, id: RefId, uuid: string, note: string) =>
    emptyShared(tag, id, [['uuid', uuid], ['note', note]]);
  const writeAffine = (name: string, a: Affine2 = IDENTITY_AFFINE) =>
    xml.empty('CAffine', [
      ['xs.n', name],
      ['m00', fmtFloat(a.m00)],
      ['m01', fmtFloat(a.m01)],
      ['m02', fmtFloat(a.m02)],
      ['m10', fmtFloat(a.m10)],
      ['m11', fmtFloat(a.m11)],
      ['m12', fmtFloat(a.m12)],
    ]);
  const writeColor = (name: string, r: number, g: number, b: number) =>
    xml.empty('CFloatColor', [
      ['xs.n', name],
      ['red', fmtFloat(r)],
      ['green', fmtFloat(g)],
      ['blue', fmtFloat(b)],
      ['alpha', '1.0'],
    ]);
  const writeFormHeader = (formGuid: RefId, sourceTag: string, sourceId: RefId) => {
    xml.start('ACForm', [['xs.n', 'super']]);
    ref('CFormGuid', 'guid', formGuid);
    xml.text('b', [['xs.n', 'isAnimatedForm']], 'false');
    xml.text('b', [['xs.n', 'isLocalAnimatedForm']], 'false');
    ref(sourceTag, '_source', sourceId);
    xml.empty('null', [['xs.n', 'name']]);
    xml.empty('s', [['xs.n', 'notes']]);
    xml.end('ACForm');
  };
  const startParamControllable = (localName: string, parentPart: RefId | null, gridId: RefId) => {
    xml.start('ACParameterControllableSource', [['xs.n', 'super']]);
    xml.text('s', [['xs.n', 'localName']], localName);
    xml.text('b', [['xs.n', 'isVisible']], 'true');
    xml.text('b', [['xs.n', 'isLocked']], 'false');
    if (parentPart !== null) {
      ref('CPartGuid', 'parentGuid', parentPart);
    } else {
      xml.empty('null', [['xs.n', 'parentGuid']]);
    }
    ref('KeyformGridSource', 'keyformGridSource', gridId);
    xml.start('KeyFormMorphTargetSet', [['xs.n', 'keyformMorphTargetSet']]);
    xml.empty('carray_list', [['xs.n', '_morphTargets'], ['count', 0]]);
    xml.start('MorphTargetBlendWeightConstraintSet', [['xs.n', 'blendWeightConstraintSet']]);
    xml.empty('carray_list', [['xs.n', '_constraints'], ['count', 0]]);
    xml.end('MorphTargetBlendWeightConstraintSet');
    xml.end('KeyFormMorphTargetSet');
  };

  const writeGrid = (gridPlan: GridPlan, axes: readonly Parameter[], desc: string) => {
    startShared('KeyformGridSource', gridPlan.grid);
    xml.start('array_list', [['xs.n', 'keyformsOnGrid'], ['count', gridPlan.forms.length]]);
    for (let fi = 0; fi < gridPlan.forms.length; fi++) {
      xml.start('KeyformOnGrid');
      xml.start('KeyformGridAccessKey', [['xs.n', 'accessKey']]);
      xml.start('array_list', [['xs.n', '_keyOnParameterList'], ['count', axes.length]]);
      let stride = 1;
      for (let bi = 0; bi < axes.length; bi++) {
        const keyLen = axes[bi].keys.length;
        const keyIndex = keyLen > 0 ? Math.floor(fi / stride) % keyLen : 0;
        xml.start('KeyOnParameter');
        ref('KeyformBindingSource', 'binding', gridPlan.bindings[bi]);
        xml.text('i', [['xs.n', 'keyIndex']], String(keyIndex));
        xml.end('KeyOnParameter');
        stride *= Math.max(1, keyLen);
      }
      xml.end('array_list');
      xml.end('KeyformGridAccessKey');
      ref('CFormGuid', 'keyformGuid', gridPlan.forms[fi]);
      xml.end('KeyformOnGrid');
    }
    xml.end('array_list');
    xml.start('array_list', [['xs.n', 'keyformBindings'], ['count', gridPlan.bindings.length]]);
    for (const bId of gridPlan.bindings) refAnon('KeyformBindingSource', bId);
    xml.end('array_list');
    xml.end('KeyformGridSource');

    for (let bi = 0; bi < axes.length; bi++) {
      const axis = axes[bi];
      const pIdx = paramIndexMap.get(axis) ?? 0;
      startShared('KeyformBindingSource', gridPlan.bindings[bi]);
      ref('KeyformGridSource', '_gridSource', gridPlan.grid);
      ref('CParameterGuid', 'parameterGuid', paramPlans[pIdx].guid);
      xml.start('array_list', [['xs.n', 'keys'], ['count', axis.keys.length]]);
      for (const k of axis.keys) xml.text('f', [], fmtFloat(k));
      xml.end('array_list');
      xml.empty('InterpolationType', [['xs.n', 'interpolationType'], ['v', 'LINEAR']]);
      xml.empty('ExtendedInterpolationType', [['xs.n', 'extendedInterpolationType'], ['v', 'LINEAR']]);
      xml.text('i', [['xs.n', 'insertPointCount']], '1');
      xml.text('f', [['xs.n', 'extendedInterpolationScale']], '1.0');
      xml.text('s', [['xs.n', 'description']], desc);
      xml.end('KeyformBindingSource');
    }
  };

  // XML header & imports
  xml.declaration('<?xml version="1.0" encoding="UTF-8"?>');
  for (const [cls, ver] of VERSION_INSTRUCTIONS) xml.declaration(`<?version ${cls}:${ver}?>`);
  for (const imp of IMPORT_INSTRUCTIONS) xml.declaration(`<?import ${imp}?>`);

  xml.start('root', [['fileFormatVersion', '402030000']]);
  xml.start('shared');

  // 1. Common Identifiers
  writeGuid('CParameterGroupGuid', parameterGroupGuid, PARAMETER_GROUP_ROOT_UUID, 'Parameter root');
  writeGuid('CModelGuid', modelGuid, nextUuid(), modelName);
  writeGuid('CDeformerGuid', rootDeformerGuid, DEFORMER_ROOT_UUID, 'ROOT');

  startShared('CoordType', coordType);
  xml.text('s', [['xs.n', 'coordName']], 'DeformerLocal');
  xml.end('CoordType');
  startShared('CoordType', canvasCoordType);
  xml.text('s', [['xs.n', 'coordName']], 'Canvas');
  xml.end('CoordType');

  startShared('CBlend_Normal', blendNormal);
  xml.start('ACBlend', [['xs.n', 'super']]);
  xml.text('s', [['xs.n', 'displayName']], 'Normal');
  xml.end('ACBlend');
  xml.end('CBlend_Normal');

  rig.parameters.forEach((p, idx) => writeGuid('CParameterGuid', paramPlans[idx].guid, nextUuid(), p.id));

  writeGuid('CPartGuid', rootPart.guid, nextUuid(), '__RootPart__');
  rootPart.grid.forms.forEach((f, idx) => writeGuid('CFormGuid', f, nextUuid(), `Root Part keyform ${idx}`));

  rig.meshes.forEach((m, idx) => {
    const partIdStr = `Part${m.id}`;
    writeGuid('CPartGuid', partPlans[idx].guid, nextUuid(), partIdStr);
    partPlans[idx].grid.forms.forEach((f, fi) => writeGuid('CFormGuid', f, nextUuid(), `${partIdStr} keyform ${fi}`));
  });

  rig.warps.forEach((w, idx) => {
    writeGuid('CDeformerGuid', deformerPlans[idx].guid, nextUuid(), w.id);
    deformerPlans[idx].grid.forms.forEach((f, fi) => writeGuid('CFormGuid', f, nextUuid(), `${w.id} keyform ${fi}`));
  });

  rig.meshes.forEach((m, idx) => {
    const mp = meshPlans[idx];
    const drawId = `ArtMesh${m.id}`;
    writeGuid('CDrawableGuid', mp.guid, nextUuid(), drawId);
    writeGuid('GEditableMeshGuid', mp.editableMeshGuid, nextUuid(), drawId);
    writeGuid('CExtensionGuid', mp.editableExtGuid, nextUuid(), `${drawId} editable mesh`);
    writeGuid('CExtensionGuid', mp.generatorExtGuid, nextUuid(), `${drawId} mesh generator`);
    writeGuid('CExtensionGuid', mp.textureExtGuid, nextUuid(), `${drawId} texture input`);
    mp.grid.forms.forEach((f, fi) => writeGuid('CFormGuid', f, nextUuid(), `${drawId} keyform ${fi}`));
  });

  // 2. Parts (Root Part + one named Part per layer/ArtMesh)
  const writePartSource = (
    pPlan: PartPlan,
    localName: string,
    idStr: string,
    parentGuid: RefId | null,
    children: ReadonlyArray<readonly [string, RefId]>,
    drawOrder: number
  ) => {
    startShared('CPartSource', pPlan.source);
    startParamControllable(localName, parentGuid, pPlan.grid.grid);
    xml.empty('carray_list', [['xs.n', '_extensions'], ['count', 0]]);
    xml.empty('null', [['xs.n', 'internalColor_direct_argb']]);
    xml.end('ACParameterControllableSource');
    ref('CPartGuid', 'guid', pPlan.guid);
    xml.empty('CPartId', [['xs.n', 'id'], ['idstr', idStr]]);
    xml.text('b', [['xs.n', 'enableDrawOrderGroup']], 'false');
    xml.text('i', [['xs.n', 'defaultOrder_forEditor']], '500');
    xml.text('b', [['xs.n', 'isSketch']], 'false');
    xml.empty('CColor', [['xs.n', 'partsEditColor']]);
    xml.start('carray_list', [['xs.n', '_childGuids'], ['count', children.length]]);
    for (const [cTag, cGuid] of children) refAnon(cTag, cGuid);
    xml.end('carray_list');
    ref('CDeformerGuid', 'targetDeformerGuid', rootDeformerGuid);
    xml.start('carray_list', [['xs.n', 'keyforms'], ['count', pPlan.grid.forms.length]]);
    for (const formGuid of pPlan.grid.forms) {
      xml.start('CPartForm');
      writeFormHeader(formGuid, 'CPartSource', pPlan.source);
      xml.text('i', [['xs.n', 'drawOrder']], String(Math.round(drawOrder)));
      xml.end('CPartForm');
    }
    xml.end('carray_list');
    xml.end('CPartSource');
  };

  writeGrid(rootPart.grid, [], '__RootPart__');
  const rootChildren: Array<readonly [string, RefId]> = [
    ...partPlans.map((p) => ['CPartGuid', p.guid] as const),
    ...deformerPlans.map((d) => ['CDeformerGuid', d.guid] as const),
  ];
  writePartSource(rootPart, 'Root Part', '__RootPart__', null, rootChildren, 500);

  rig.meshes.forEach((m, idx) => {
    const pPlan = partPlans[idx];
    const partIdStr = `Part${m.id}`;
    const partDisplayName = layers[idx]?.part.name?.trim() || partIdStr;
    writeGrid(pPlan.grid, [], partIdStr);
    writePartSource(
      pPlan,
      partDisplayName,
      partIdStr,
      rootPart.guid,
      [['CDrawableGuid', meshPlans[idx].guid]],
      100 + idx
    );
  });

  // 3. Warp Deformers
  rig.warps.forEach((w: Warp, idx: number) => {
    const dPlan = deformerPlans[idx];
    const isCanvas = w.parent < 0;
    writeGrid(dPlan.grid, w.axes, w.id);
    startShared('CWarpDeformerSource', dPlan.source);
    xml.start('ACDeformerSource', [['xs.n', 'super']]);
    startParamControllable(w.id, rootPart.guid, dPlan.grid.grid);
    xml.empty('carray_list', [['xs.n', '_extensions'], ['count', 0]]);
    xml.empty('null', [['xs.n', 'internalColor_direct_argb']]);
    xml.empty('null', [['xs.n', 'internalColor_indirect_argb']]);
    xml.end('ACParameterControllableSource');
    ref('CDeformerGuid', 'guid', dPlan.guid);
    xml.empty('CDeformerId', [['xs.n', 'id'], ['idstr', w.id]]);
    const targetDef = w.parent >= 0 ? deformerPlans[w.parent].guid : rootDeformerGuid;
    ref('CDeformerGuid', 'targetDeformerGuid', targetDef);
    xml.end('ACDeformerSource');

    xml.text('i', [['xs.n', 'col']], String(w.columns));
    xml.text('i', [['xs.n', 'row']], String(w.rows));
    xml.text('b', [['xs.n', 'isQuadTransform']], 'false');
    xml.start('carray_list', [['xs.n', 'keyforms'], ['count', dPlan.grid.forms.length]]);
    for (let fi = 0; fi < dPlan.grid.forms.length; fi++) {
      const frame = w.frames[fi] ?? w.frames[0];
      xml.start('CWarpDeformerForm');
      xml.start('ACDeformerForm', [['xs.n', 'super']]);
      writeFormHeader(dPlan.grid.forms[fi], 'CWarpDeformerSource', dPlan.source);
      xml.text('f', [['xs.n', 'opacity']], '1.0');
      writeColor('multiplyColor', 1, 1, 1);
      writeColor('screenColor', 0, 0, 0);
      ref('CoordType', 'coordType', isCanvas ? canvasCoordType : coordType);
      xml.end('ACDeformerForm');
      let outPos = frame;
      if (isCanvas) {
        outPos = new Float32Array(frame.length);
        for (let k = 0; k < frame.length; k += 2) {
          outPos[k] = frame[k] * ppu + originX;
          outPos[k + 1] = frame[k + 1] * ppu + originY;
        }
      }
      xml.text('float-array', [['xs.n', 'positions'], ['count', outPos.length]], fmtFloatArray(outPos));
      xml.end('CWarpDeformerForm');
    }
    xml.end('carray_list');
    xml.end('CWarpDeformerSource');
  });

  // 4. ArtMeshes
  rig.meshes.forEach((m: ArtMesh, idx: number) => {
    const mPlan = meshPlans[idx];
    const page = pagePlans[m.texture] ?? pagePlans[0];
    const tex = textures[m.texture] ?? textures[0];
    const canvasPos = meshCanvasPositions[idx];
    const atlasToCanvas = fitPageToCanvas(m.uv, canvasPos, tex.width, tex.height);
    const drawId = `ArtMesh${m.id}`;
    const displayName = layers[idx]?.part.name?.trim() || drawId;
    const isCanvas = m.parent < 0;

    // 4a. TextureInput extensions
    startShared('CTextureInput_ModelImage', mPlan.textureInput);
    xml.start('ACTextureInput', [['xs.n', 'super']]);
    writeAffine('optionalTransformOnCanvas');
    ref('CTextureInputExtension', '_owner', mPlan.textureExt);
    xml.end('ACTextureInput');
    ref('CModelImageGuid', '_modelImageGuid', page.modelImageGuid);
    xml.end('CTextureInput_ModelImage');

    startShared('CTextureInput_TextureAtlasRegion', mPlan.textureAtlasInput);
    xml.start('ACTextureInput', [['xs.n', 'super']]);
    writeAffine('optionalTransformOnCanvas');
    ref('CTextureInputExtension', '_owner', mPlan.textureExt);
    xml.end('ACTextureInput');
    ref('CTextureAtlasGuid', 'textureAtlasGuid', page.textureAtlasGuid);
    writeAffine('inputImageLocalToCanvasTransform', atlasToCanvas);
    xml.end('CTextureInput_TextureAtlasRegion');

    startShared('CTextureInputExtension', mPlan.textureExt);
    xml.start('ACExtension', [['xs.n', 'super']]);
    ref('CExtensionGuid', 'guid', mPlan.textureExtGuid);
    ref('CArtMeshSource', '_owner', mPlan.source);
    xml.end('ACExtension');
    xml.start('carray_list', [['xs.n', '_textureInputs'], ['count', 2]]);
    refAnon('CTextureInput_ModelImage', mPlan.textureInput);
    refAnon('CTextureInput_TextureAtlasRegion', mPlan.textureAtlasInput);
    xml.end('carray_list');
    ref('CTextureInput_TextureAtlasRegion', 'currentTextureInputData', mPlan.textureAtlasInput);
    xml.end('CTextureInputExtension');

    // 4b. Keyform Grid
    writeGrid(mPlan.grid, m.axes, drawId);

    // 4c. CArtMeshSource
    const edges = extractTriangleEdges(m.indices);
    const pointCount = canvasPos.length >> 1;
    startShared('CArtMeshSource', mPlan.source);
    xml.start('ACDrawableSource', [['xs.n', 'super']]);
    startParamControllable(displayName, partPlans[idx].guid, mPlan.grid.grid);
    xml.start('carray_list', [['xs.n', '_extensions'], ['count', 3]]);

    // EditableMeshExtension
    xml.start('CEditableMeshExtension');
    xml.start('ACExtension', [['xs.n', 'super']]);
    ref('CExtensionGuid', 'guid', mPlan.editableExtGuid);
    ref('CArtMeshSource', '_owner', mPlan.source);
    xml.end('ACExtension');
    xml.start('GEditableMesh2', [
      ['xs.n', 'editableMesh'],
      ['nextPointUid', pointCount],
      ['useDelaunayTriangulation', 'true'],
    ]);
    xml.text('float-array', [['xs.n', 'point'], ['count', canvasPos.length]], fmtFloatArray(canvasPos));
    xml.text('byte-array', [['xs.n', 'pointPriority'], ['count', pointCount]], new Array(pointCount).fill('20').join(' '));
    xml.text('short-array', [['xs.n', 'edge'], ['count', edges.length]], edges.join(' '));
    xml.text('byte-array', [['xs.n', 'edgePriority'], ['count', edges.length >> 1]], new Array(edges.length >> 1).fill('30').join(' '));
    xml.text(
      'int-array',
      [['xs.n', 'pointUid'], ['count', pointCount]],
      Array.from({ length: pointCount }, (_, k) => String(k)).join(' ')
    );
    ref('GEditableMeshGuid', 'meshGuid', mPlan.editableMeshGuid);
    ref('CoordType', 'coordType', coordType);
    xml.end('GEditableMesh2');
    xml.text('b', [['xs.n', 'isLocked']], 'false');
    xml.end('CEditableMeshExtension');

    refAnon('CTextureInputExtension', mPlan.textureExt);

    // CMeshGeneratorExtension
    xml.start('CMeshGeneratorExtension');
    xml.start('ACExtension', [['xs.n', 'super']]);
    ref('CExtensionGuid', 'guid', mPlan.generatorExtGuid);
    ref('CArtMeshSource', '_owner', mPlan.source);
    xml.end('ACExtension');
    xml.start('MeshGenerateSetting', [['xs.n', 'meshGenerateSetting']]);
    for (const [settingName, settingVal] of [
      ['polygonOuterDensity', 100],
      ['polygonInnerDensity', 100],
      ['polygonMargin', 20],
      ['polygonInnerMargin', 20],
      ['polygonMinMargin', 5],
      ['polygonMinBoundsPt', 5],
      ['thresholdAlpha', 0],
    ] as const) {
      xml.text('i', [['xs.n', settingName]], String(settingVal));
    }
    xml.end('MeshGenerateSetting');
    xml.end('CMeshGeneratorExtension');

    xml.end('carray_list');
    xml.empty('null', [['xs.n', 'internalColor_direct_argb']]);
    xml.end('ACParameterControllableSource');

    xml.empty('CDrawableId', [['xs.n', 'id'], ['idstr', drawId]]);
    ref('CDrawableGuid', 'guid', mPlan.guid);
    ref('CDeformerGuid', 'targetDeformerGuid', m.parent >= 0 ? deformerPlans[m.parent].guid : rootDeformerGuid);

    const hasValidMask = m.mask >= 0 && m.mask < meshPlans.length;
    xml.start('carray_list', [['xs.n', 'clipGuidList'], ['count', hasValidMask ? 1 : 0]]);
    if (hasValidMask) refAnon('CDrawableGuid', meshPlans[m.mask].guid);
    xml.end('carray_list');
    xml.text('b', [['xs.n', 'invertClippingMask']], 'false');
    xml.end('ACDrawableSource');

    xml.text('int-array', [['xs.n', 'indices'], ['count', m.indices.length]], m.indices.join(' '));

    // Keyforms
    xml.start('carray_list', [['xs.n', 'keyforms'], ['count', mPlan.grid.forms.length]]);
    for (let fi = 0; fi < mPlan.grid.forms.length; fi++) {
      const frame = m.frames[fi] ?? m.frames[0];
      const op = m.opacity[fi] ?? m.opacity[0] ?? 1;
      const ord = m.drawOrder ? (m.drawOrder[fi] ?? 100 + idx) : 100 + idx;
      xml.start('CArtMeshForm');
      xml.start('ACDrawableForm', [['xs.n', 'super']]);
      writeFormHeader(mPlan.grid.forms[fi], 'CArtMeshSource', mPlan.source);
      xml.text('i', [['xs.n', 'drawOrder']], String(Math.round(ord)));
      xml.text('f', [['xs.n', 'opacity']], fmtFloat(op));
      writeColor('multiplyColor', 1, 1, 1);
      writeColor('screenColor', 0, 0, 0);
      ref('CoordType', 'coordType', isCanvas ? canvasCoordType : coordType);
      xml.end('ACDrawableForm');

      let outPos = frame;
      if (isCanvas) {
        outPos = new Float32Array(frame.length);
        for (let k = 0; k < frame.length; k += 2) {
          outPos[k] = frame[k] * ppu + originX;
          outPos[k + 1] = frame[k + 1] * ppu + originY;
        }
      }
      xml.text('float-array', [['xs.n', 'positions'], ['count', outPos.length]], fmtFloatArray(outPos));
      xml.end('CArtMeshForm');
    }
    xml.end('carray_list');

    xml.text('float-array', [['xs.n', 'positions'], ['count', canvasPos.length]], fmtFloatArray(canvasPos));
    xml.text('float-array', [['xs.n', 'uvs'], ['count', m.uv.length]], fmtFloatArray(m.uv));
    ref('GTexture2D', 'texture', page.texture);
    const comp = m.blendMode === 'multiply' ? 'MULTIPLY' : m.blendMode === 'additive' ? 'ADD' : 'NORMAL';
    xml.empty('ColorComposition', [['xs.n', 'colorComposition'], ['v', comp]]);
    xml.text('b', [['xs.n', 'culling']], 'false');
    xml.empty('TextureState', [['xs.n', 'textureState'], ['v', 'TEXTURE_ATLAS']]);
    xml.empty('s', [['xs.n', 'userData']]);
    xml.end('CArtMeshSource');
  });

  // 5. Texture Shared Graph (Filters, Atlases, Layers, ModelImages)
  writeGuid('StaticFilterDefGuid', filterSelectorDef, FILTER_SELECTOR_UUID, 'CLayerSelector');
  writeGuid('StaticFilterDefGuid', filterLayerDef, FILTER_LAYER_UUID, 'CLayerFilter');
  const filterValueIdNames = [
    'ilf_outputLayerData',
    'mi_input_layerInputData',
    'ilf_inputLayerData',
    'mi_currentImageGuid',
    'ilf_currentImageGuid',
    'mi_output_image',
    'mi_output_transform',
    'ilf_inputLayer',
  ] as const;
  filterValueIdNames.forEach((idstr, i) => emptyShared('FilterValueId', filterValueIds[i], [['idstr', idstr]]));

  const filterValueSpecs: ReadonlyArray<readonly [string, RefId | null, string | null]> = [
    ['Select Layer', filterValueIds[0], null],
    ['Import Layer', filterValueIds[1], null],
    ['Import Layer selection', filterValueIds[2], null],
    ['Current GUID', filterValueIds[3], null],
    ['GUID of Selected Source Image', filterValueIds[4], null],
    ['Output image', filterValueIds[5], null],
    ['Output Image (Resource Format)', null, 'ilf_outputImageRes'],
    ['LayerToCanvas transform', filterValueIds[6], null],
    ['LayerToCanvas transform', null, 'ilf_outputTransform'],
  ];
  filterValueSpecs.forEach(([vName, refId, inlineId], i) => {
    startShared('FilterValue', filterValues[i]);
    xml.text('s', [['xs.n', 'name']], vName);
    if (refId !== null) {
      ref('FilterValueId', 'id', refId);
    } else {
      xml.empty('FilterValueId', [['xs.n', 'id'], ['idstr', inlineId ?? '']]);
    }
    xml.empty('null', [['xs.n', 'defaultValueInitializer']]);
    xml.end('FilterValue');
  });

  writeGuid('CLayeredImageGuid', layeredImageGuid, nextUuid(), `${modelName} source layers`);

  const writeCachedImageManager = (name: string, imgRes: RefId, tex: Cmo3AtlasTexture) => {
    xml.start('CCachedImageManager', [['xs.n', name]]);
    xml.empty('CachedImageType', [['xs.n', 'defaultCacheType'], ['v', 'SCALE_1']]);
    ref('CImageResource', 'rawImage', imgRes);
    xml.start('array_list', [['xs.n', 'cachedImages'], ['count', 1]]);
    xml.start('CCachedImage');
    ref('CImageResource', '_cachedImageResource', imgRes);
    xml.text('b', [['xs.n', 'isSharedImage']], 'true');
    xml.empty('CSize', [['xs.n', 'rawImageSize'], ['width', tex.width], ['height', tex.height]]);
    xml.text('i', [['xs.n', 'reductionRatio']], '1');
    xml.text('i', [['xs.n', 'mipmapLevel']], '64');
    xml.text('b', [['xs.n', 'hasMargin']], 'false');
    xml.text('b', [['xs.n', 'isCleaned']], 'false');
    writeAffine('transformRawImageToCachedImage');
    xml.end('CCachedImage');
    xml.end('array_list');
    xml.text('i', [['xs.n', 'requiredMipmapLevel']], '64');
    xml.end('CCachedImageManager');
  };

  pagePlans.forEach((page, pIdx) => {
    const tex = textures[pIdx];
    writeGuid('CModelImageGuid', page.modelImageGuid, nextUuid(), `Texture ${pIdx}`);
    writeGuid('GTextureGuid', page.textureGuid, nextUuid(), `Texture ${pIdx}`);
    startShared('CImageResource', page.imageResource, [
      ['width', tex.width],
      ['height', tex.height],
      ['type', 'INT_ARGB'],
      ['imageFileBuf_size', tex.png.byteLength],
      ['previewFileBuf_size', 0],
    ]);
    xml.empty('file', [['xs.n', 'imageFileBuf'], ['path', `imageFileBuf_${pIdx}.png`]]);
    xml.end('CImageResource');

    // CTextureAtlas
    writeGuid('CTextureAtlasGuid', page.textureAtlasGuid, nextUuid(), `Texture atlas ${pIdx + 1}`);
    startShared('CTextureAtlas', page.textureAtlas);
    xml.text('s', [['xs.n', 'name']], `TextureAtlas${pIdx + 1}`);
    xml.text('i', [['xs.n', 'width']], String(tex.width));
    xml.text('i', [['xs.n', 'height']], String(tex.height));
    ref('CImageResource', 'cachedAtlasImage', page.imageResource);
    xml.text('b', [['xs.n', 'lockCachedAtlasImage']], 'false');
    ref('CTextureAtlasGuid', 'guid', page.textureAtlasGuid);
    xml.start('carray_list', [['xs.n', 'modelImages'], ['count', 1]]);
    xml.start('ModelImageEntry');
    ref('CTextureAtlas', 'atlas', page.textureAtlas);
    ref('CModelImageGuid', 'modelImageGuid', page.modelImageGuid);
    writeAffine('atlasLocalToCanvasTransform');
    xml.start('GTransform2', [['xs.n', 'materialLocalToAtlasTransform']]);
    xml.start('GVector2', [['xs.n', 'position']]);
    xml.text('f', [['xs.n', 'x']], '0.0');
    xml.text('f', [['xs.n', 'y']], '0.0');
    xml.end('GVector2');
    xml.start('GVector2', [['xs.n', 'scale']]);
    xml.text('f', [['xs.n', 'x']], '1.0');
    xml.text('f', [['xs.n', 'y']], '1.0');
    xml.end('GVector2');
    xml.text('f', [['xs.n', 'eulerAngle']], '0.0');
    xml.end('GTransform2');
    xml.end('ModelImageEntry');
    xml.end('carray_list');
    writeCachedImageManager('cachedImageManager', page.imageResource, tex);
    xml.end('CTextureAtlas');

    // CLayer
    startShared('CLayer', page.layer);
    xml.start('ACImageLayer', [['xs.n', 'super']]);
    xml.start('ACLayerEntry', [['xs.n', 'super']]);
    xml.text('s', [['xs.n', 'name']], `Texture ${pIdx}`);
    xml.empty('s', [['xs.n', 'memo']]);
    xml.text('b', [['xs.n', 'isVisible']], 'true');
    xml.text('b', [['xs.n', 'isClipping']], 'false');
    ref('CBlend_Normal', 'blend', blendNormal);
    xml.empty('CLayerGuid', [['xs.n', 'guid'], ['uuid', nextUuid()], ['note', `Texture ${pIdx}`]]);
    ref('CLayerGroup', 'group', layerGroup);
    xml.text('i', [['xs.n', 'opacity255']], '255');
    xml.empty('hash_map', [['xs.n', '_optionOfIOption'], ['count', 0], ['keyType', 'string']]);
    ref('CLayeredImage', '_layeredImage', layeredImage);
    xml.end('ACLayerEntry');
    xml.end('ACImageLayer');
    ref('CImageResource', 'imageResource', page.imageResource);
    xml.start('CRect', [['xs.n', 'boundsOnImageDoc']]);
    xml.text('i', [['xs.n', 'x']], '0');
    xml.text('i', [['xs.n', 'y']], '0');
    xml.text('i', [['xs.n', 'width']], String(tex.width));
    xml.text('i', [['xs.n', 'height']], String(tex.height));
    xml.end('CRect');
    xml.start('CLayerIdentifier', [['xs.n', 'layerIdentifier']]);
    xml.text('s', [['xs.n', 'layerName']], `Texture ${pIdx}`);
    xml.text('s', [['xs.n', 'layerId']], `00-00-${String(pIdx).padStart(2, '0')}-01`);
    xml.text('i', [['xs.n', 'layerIdValue_testImpl']], String(pIdx + 1));
    xml.end('CLayerIdentifier');
    xml.empty('null', [['xs.n', 'icon16']]);
    xml.empty('null', [['xs.n', 'icon64']]);
    xml.empty('linked_map', [['xs.n', 'layerInfo'], ['count', 0], ['keyType', 'string']]);
    xml.empty('hash_map', [['xs.n', '_optionOfIOption'], ['count', 0], ['keyType', 'string']]);
    xml.end('CLayer');

    // Page Filters
    emptyShared('FilterInstanceId', page.filterInstanceIds[0], [['idstr', `filter0_${pIdx}`]]);
    emptyShared('FilterInstanceId', page.filterInstanceIds[1], [['idstr', `filter1_${pIdx}`]]);
    startShared('FilterOutputValueConnector', page.filterOutput);
    xml.empty('AValueConnector', [['xs.n', 'super']]);
    ref('FilterInstance', 'instance', page.filterInstances[0]);
    ref('FilterValueId', 'id', filterValueIds[0]);
    ref('FilterValue', 'valueDef', filterValues[0]);
    xml.end('FilterOutputValueConnector');

    // CLayerSelector
    startShared('FilterInstance', page.filterInstances[0], [['filterName', 'CLayerSelector']]);
    ref('StaticFilterDefGuid', 'filterDefGuid', filterSelectorDef);
    xml.empty('null', [['xs.n', 'filterDef']]);
    ref('FilterInstanceId', 'filterId', page.filterInstanceIds[0]);
    xml.start('hash_map', [['xs.n', 'inputConnectors'], ['count', 2]]);
    for (const [kId, eId] of [[filterValueIds[2], filterValueIds[1]], [filterValueIds[4], filterValueIds[3]]] as const) {
      xml.start('entry');
      ref('FilterValueId', 'key', kId);
      xml.start('EnvValueConnector', [['xs.n', 'value']]);
      xml.empty('AValueConnector', [['xs.n', 'super']]);
      ref('FilterValueId', 'envValueId', eId);
      xml.end('EnvValueConnector');
      xml.end('entry');
    }
    xml.end('hash_map');
    xml.start('hash_map', [['xs.n', 'outputConnectors'], ['count', 1]]);
    xml.start('entry');
    ref('FilterValueId', 'key', filterValueIds[0]);
    ref('FilterOutputValueConnector', 'value', page.filterOutput);
    xml.end('entry');
    xml.end('hash_map');
    ref('ModelImageFilterSet', 'ownerFilterSet', page.filterSet);
    xml.end('FilterInstance');

    // CLayerFilter
    startShared('FilterInstance', page.filterInstances[1], [['filterName', 'CLayerFilter']]);
    ref('StaticFilterDefGuid', 'filterDefGuid', filterLayerDef);
    xml.empty('null', [['xs.n', 'filterDef']]);
    ref('FilterInstanceId', 'filterId', page.filterInstanceIds[1]);
    xml.start('hash_map', [['xs.n', 'inputConnectors'], ['count', 1]]);
    xml.start('entry');
    ref('FilterValueId', 'key', filterValueIds[7]);
    ref('FilterOutputValueConnector', 'value', page.filterOutput);
    xml.end('entry');
    xml.end('hash_map');
    xml.empty('hash_map', [['xs.n', 'outputConnectors'], ['count', 0], ['keyType', 'string']]);
    ref('ModelImageFilterSet', 'ownerFilterSet', page.filterSet);
    xml.end('FilterInstance');

    // ModelImageFilterSet
    startShared('ModelImageFilterSet', page.filterSet);
    xml.start('FilterSet', [['xs.n', 'super']]);
    xml.start('linked_map', [['xs.n', 'filterMap'], ['count', 2]]);
    for (let fi = 0; fi < 2; fi++) {
      xml.start('entry');
      ref('FilterInstanceId', 'key', page.filterInstanceIds[fi]);
      ref('FilterInstance', 'value', page.filterInstances[fi]);
      xml.end('entry');
    }
    xml.end('linked_map');
    const writeEnvConn = (keyId: RefId, envVal: RefId, inst: RefId, fVal: RefId) => {
      xml.start('entry');
      ref('FilterValueId', 'key', keyId);
      xml.start('EnvConnection', [['xs.n', 'value']]);
      ref('FilterValue', '_envValueDef', envVal);
      ref('FilterInstance', 'filter', inst);
      ref('FilterValue', 'filterValueDef', fVal);
      xml.end('EnvConnection');
      xml.end('entry');
    };
    xml.start('linked_map', [['xs.n', '_externalInputs'], ['count', 2]]);
    writeEnvConn(filterValueIds[1], filterValues[1], page.filterInstances[0], filterValues[2]);
    writeEnvConn(filterValueIds[3], filterValues[3], page.filterInstances[0], filterValues[4]);
    xml.end('linked_map');
    xml.start('linked_map', [['xs.n', '_externalOutputs'], ['count', 2]]);
    writeEnvConn(filterValueIds[5], filterValues[5], page.filterInstances[1], filterValues[6]);
    writeEnvConn(filterValueIds[6], filterValues[7], page.filterInstances[1], filterValues[8]);
    xml.end('linked_map');
    xml.end('FilterSet');
    xml.end('ModelImageFilterSet');

    // GTexture2D
    startShared('GTexture2D', page.texture);
    xml.start('GTexture', [['xs.n', 'super']]);
    xml.text('s', [['xs.n', 'name']], `Texture ${pIdx}`);
    xml.empty('WrapMode', [['xs.n', 'wrapMode'], ['v', 'CLAMP_TO_BORDER']]);
    xml.start('FilterMode', [['xs.n', 'filterMode']]);
    ref('GTexture2D', 'owner', page.texture);
    xml.empty('MinFilter', [['xs.n', 'minFilter'], ['v', 'LINEAR_MIPMAP_LINEAR']]);
    xml.empty('MagFilter', [['xs.n', 'magFilter'], ['v', 'LINEAR']]);
    xml.end('FilterMode');
    ref('GTextureGuid', 'guid', page.textureGuid);
    xml.empty('Anisotropy', [['xs.n', 'anisotropy'], ['v', 'ON']]);
    xml.end('GTexture');
    ref('CImageResource', 'srcImageResource', page.imageResource);
    writeAffine('transformImageResource01toLogical01');
    xml.text('i', [['xs.n', 'mipmapLevel']], '64');
    xml.text('b', [['xs.n', 'isPremultiplied']], 'true');
    xml.end('GTexture2D');
  });

  // CLayerGroup
  startShared('CLayerGroup', layerGroup);
  xml.start('ACLayerGroup', [['xs.n', 'super']]);
  xml.start('ACLayerEntry', [['xs.n', 'super']]);
  xml.text('s', [['xs.n', 'name']], 'root');
  xml.empty('s', [['xs.n', 'memo']]);
  xml.text('b', [['xs.n', 'isVisible']], 'true');
  xml.text('b', [['xs.n', 'isClipping']], 'false');
  ref('CBlend_Normal', 'blend', blendNormal);
  xml.empty('CLayerGuid', [['xs.n', 'guid'], ['uuid', nextUuid()], ['note', 'root']]);
  xml.empty('null', [['xs.n', 'group']]);
  xml.text('i', [['xs.n', 'opacity255']], '255');
  xml.empty('hash_map', [['xs.n', '_optionOfIOption'], ['count', 0], ['keyType', 'string']]);
  ref('CLayeredImage', '_layeredImage', layeredImage);
  xml.end('ACLayerEntry');
  xml.start('carray_list', [['xs.n', '_children'], ['count', pagePlans.length]]);
  for (const page of pagePlans) refAnon('CLayer', page.layer);
  xml.end('carray_list');
  xml.end('ACLayerGroup');
  xml.empty('null', [['xs.n', 'layerIdentifier']]);
  xml.end('CLayerGroup');

  // CLayeredImage
  const psdName = `${sanitizeCubismModelId(modelName)}_atlas.psd`;
  startShared('CLayeredImage', layeredImage);
  xml.text('s', [['xs.n', 'name']], psdName);
  xml.empty('s', [['xs.n', 'memo']]);
  xml.text('i', [['xs.n', 'width']], String(Math.round(rig.width)));
  xml.text('i', [['xs.n', 'height']], String(Math.round(rig.height)));
  xml.text('file', [['xs.n', 'psdFile']], psdName);
  xml.empty('s', [['xs.n', 'description']]);
  ref('CLayeredImageGuid', 'guid', layeredImageGuid);
  xml.empty('null', [['xs.n', 'psdBytes']]);
  xml.text('l', [['xs.n', 'psdFileLastModified']], '0');
  ref('CLayerGroup', '_rootLayer', layerGroup);
  xml.start('LayerSet', [['xs.n', 'layerSet']]);
  ref('CLayeredImage', '_layeredImage', layeredImage);
  xml.start('carray_list', [['xs.n', '_layerEntryList'], ['count', pagePlans.length + 1]]);
  refAnon('CLayerGroup', layerGroup);
  for (const page of pagePlans) refAnon('CLayer', page.layer);
  xml.end('carray_list');
  xml.end('LayerSet');
  xml.empty('null', [['xs.n', 'icon16']]);
  xml.empty('null', [['xs.n', 'icon64']]);
  xml.end('CLayeredImage');

  // CModelImageGroup
  startShared('CModelImageGroup', imageGroup);
  xml.empty('s', [['xs.n', 'memo']]);
  xml.text('s', [['xs.n', 'groupName']], `${sanitizeCubismModelId(modelName)}_atlas`);
  xml.start('carray_list', [['xs.n', '_linkedRawImageGuids'], ['count', 1]]);
  refAnon('CLayeredImageGuid', layeredImageGuid);
  xml.end('carray_list');
  xml.start('carray_list', [['xs.n', '_modelImages'], ['count', pagePlans.length]]);
  pagePlans.forEach((page, pIdx) => {
    const tex = textures[pIdx];
    xml.start('CModelImage', [['modelImageVersion', 0]]);
    ref('CModelImageGuid', 'guid', page.modelImageGuid);
    xml.text('s', [['xs.n', 'name']], `Texture ${pIdx}`);
    ref('ModelImageFilterSet', 'inputFilter', page.filterSet);
    xml.start('ModelImageFilterEnv', [['xs.n', 'inputFilterEnv']]);
    xml.start('FilterEnv', [['xs.n', 'super']]);
    xml.empty('null', [['xs.n', 'parentEnv']]);
    xml.start('hash_map', [['xs.n', 'envValues'], ['count', 2]]);
    xml.start('entry');
    ref('FilterValueId', 'key', filterValueIds[3]);
    xml.start('EnvValueSet', [['xs.n', 'value']]);
    ref('FilterValueId', 'id', filterValueIds[3]);
    ref('CLayeredImageGuid', 'value', layeredImageGuid);
    xml.text('l', [['xs.n', 'updateTimeMs']], '0');
    xml.end('EnvValueSet');
    xml.end('entry');
    xml.start('entry');
    ref('FilterValueId', 'key', filterValueIds[1]);
    xml.start('EnvValueSet', [['xs.n', 'value']]);
    ref('FilterValueId', 'id', filterValueIds[1]);
    xml.start('CLayerSelectorMap', [['xs.n', 'value']]);
    xml.start('linked_map', [['xs.n', '_imageToLayerInput'], ['count', 1]]);
    xml.start('entry');
    ref('CLayeredImageGuid', 'key', layeredImageGuid);
    xml.start('array_list', [['xs.n', 'value'], ['count', 1]]);
    xml.start('CLayerInputData');
    ref('CLayer', 'layer', page.layer);
    writeAffine('affine');
    xml.empty('null', [['xs.n', 'clippingOnTexturePx']]);
    xml.end('CLayerInputData');
    xml.end('array_list');
    xml.end('entry');
    xml.end('linked_map');
    xml.end('CLayerSelectorMap');
    xml.text('l', [['xs.n', 'updateTimeMs']], '0');
    xml.end('EnvValueSet');
    xml.end('entry');
    xml.end('hash_map');
    xml.end('FilterEnv');
    xml.end('ModelImageFilterEnv');
    ref('CImageResource', '_filteredImage', page.imageResource);
    xml.empty('null', [['xs.n', 'icon16']]);
    writeAffine('_materialLocalToCanvasTransform');
    ref('CModelImageGroup', '_group', imageGroup);
    xml.start('carray_list', [['xs.n', 'linkedRawImageGuids'], ['count', 1]]);
    refAnon('CLayeredImageGuid', layeredImageGuid);
    xml.end('carray_list');
    writeCachedImageManager('cachedImageManager', page.imageResource, tex);
    xml.empty('s', [['xs.n', 'memo']]);
    xml.end('CModelImage');
  });
  xml.end('carray_list');
  xml.end('CModelImageGroup');

  xml.end('shared');

  // 6. <main><CModelSource>
  xml.start('main');
  xml.start('CModelSource', [['isDefaultKeyformLocked', 'false']]);
  ref('CModelGuid', 'guid', modelGuid);
  xml.text('s', [['xs.n', 'name']], modelName);
  xml.start('EditorEdition', [['xs.n', 'editorEdition']]);
  xml.text('i', [['xs.n', 'edition']], '15');
  xml.end('EditorEdition');

  xml.start('CImageCanvas', [['xs.n', 'canvas']]);
  xml.text('i', [['xs.n', 'pixelWidth']], String(Math.round(rig.width)));
  xml.text('i', [['xs.n', 'pixelHeight']], String(Math.round(rig.height)));
  xml.empty('CColor', [['xs.n', 'background']]);
  xml.end('CImageCanvas');

  xml.start('CParameterSourceSet', [['xs.n', 'parameterSourceSet']]);
  xml.start('carray_list', [['xs.n', '_sources'], ['count', rig.parameters.length]]);
  rig.parameters.forEach((p, idx) => {
    const minVal = p.keys[0] ?? 0;
    const maxVal = p.keys[p.keys.length - 1] ?? 1;
    const displayName = toggleLabels.get(p.id) || PARAM_DISPLAY_NAMES[p.id] || p.id;
    xml.start('CParameterSource');
    xml.text('i', [['xs.n', 'decimalPlaces']], '3');
    ref('CParameterGuid', 'guid', paramPlans[idx].guid);
    xml.text('f', [['xs.n', 'snapEpsilon']], '0.001');
    xml.text('f', [['xs.n', 'minValue']], fmtFloat(minVal));
    xml.text('f', [['xs.n', 'maxValue']], fmtFloat(maxVal));
    xml.text('f', [['xs.n', 'defaultValue']], fmtFloat(p.initial));
    xml.text('b', [['xs.n', 'isRepeat']], 'false');
    xml.empty('CParameterId', [['xs.n', 'id'], ['idstr', p.id]]);
    xml.empty('Type', [['xs.n', 'paramType'], ['v', 'NORMAL']]);
    xml.text('s', [['xs.n', 'name']], displayName);
    xml.empty('s', [['xs.n', 'description']]);
    xml.text('b', [['xs.n', 'combined']], 'false');
    ref('CParameterGroupGuid', 'parentGroupGuid', parameterGroupGuid);
    xml.end('CParameterSource');
  });
  xml.end('carray_list');
  xml.end('CParameterSourceSet');

  xml.start('CTextureManager', [['xs.n', 'textureManager']]);
  xml.start('TextureImageGroup', [['xs.n', 'textureList']]);
  xml.empty('carray_list', [['xs.n', 'children'], ['count', 0]]);
  xml.end('TextureImageGroup');
  xml.start('carray_list', [['xs.n', '_rawImages'], ['count', 1]]);
  xml.start('LayeredImageWrapper');
  ref('CLayeredImage', 'image', layeredImage);
  xml.text('l', [['xs.n', 'importedTimeMSec']], '0');
  xml.text('l', [['xs.n', 'lastModifiedTimeMSec']], '0');
  xml.text('b', [['xs.n', 'isReplaced']], 'false');
  xml.end('LayeredImageWrapper');
  xml.end('carray_list');
  xml.start('carray_list', [['xs.n', '_modelImageGroups'], ['count', 1]]);
  refAnon('CModelImageGroup', imageGroup);
  xml.end('carray_list');
  xml.start('carray_list', [['xs.n', '_textureAtlases'], ['count', pagePlans.length]]);
  for (const page of pagePlans) refAnon('CTextureAtlas', page.textureAtlas);
  xml.end('carray_list');
  xml.text('b', [['xs.n', 'isTextureInputModelImageMode']], 'false');
  xml.text('i', [['xs.n', 'previewReductionRatio']], '1');
  xml.empty('carray_list', [['xs.n', 'artPathBrushUsingLayeredImageIds'], ['count', 0]]);
  xml.end('CTextureManager');

  xml.text('b', [['xs.n', 'useLegacyDrawOrder__testImpl']], 'false');

  xml.start('CDrawableSourceSet', [['xs.n', 'drawableSourceSet']]);
  xml.start('carray_list', [['xs.n', '_sources'], ['count', meshPlans.length]]);
  for (const mp of meshPlans) refAnon('CArtMeshSource', mp.source);
  xml.end('carray_list');
  xml.end('CDrawableSourceSet');

  xml.start('CDeformerSourceSet', [['xs.n', 'deformerSourceSet']]);
  xml.start('carray_list', [['xs.n', '_sources'], ['count', deformerPlans.length]]);
  for (const dp of deformerPlans) refAnon('CWarpDeformerSource', dp.source);
  xml.end('carray_list');
  xml.end('CDeformerSourceSet');

  xml.start('CAffecterSourceSet', [['xs.n', 'affecterSourceSet']]);
  xml.empty('carray_list', [['xs.n', '_sources'], ['count', 0]]);
  xml.end('CAffecterSourceSet');

  xml.start('CPartSourceSet', [['xs.n', 'partSourceSet']]);
  xml.start('carray_list', [['xs.n', '_sources'], ['count', partPlans.length + 1]]);
  refAnon('CPartSource', rootPart.source);
  for (const pp of partPlans) refAnon('CPartSource', pp.source);
  xml.end('carray_list');
  xml.end('CPartSourceSet');

  ref('CPartSource', 'rootPart', rootPart.source);

  xml.start('CParameterGroupSet', [['xs.n', 'parameterGroupSet']]);
  xml.empty('carray_list', [['xs.n', '_groups'], ['count', 0]]);
  xml.end('CParameterGroupSet');

  xml.start('CModelInfo', [['xs.n', 'modelInfo']]);
  xml.text('f', [['xs.n', 'pixelsPerUnit']], fmtFloat(ppu));
  xml.start('CPoint', [['xs.n', 'originInPixels']]);
  xml.text('i', [['xs.n', 'x']], String(Math.round(originX)));
  xml.text('i', [['xs.n', 'y']], String(Math.round(originY)));
  xml.end('CPoint');
  xml.end('CModelInfo');

  xml.text('i', [['xs.n', 'targetVersionNo']], '3000');
  xml.text('i', [['xs.n', 'latestVersionOfLastModelerNo']], '5000000');
  xml.end('CModelSource');
  xml.end('main');
  xml.end('root');

  return xml.finishBytes();
}

export interface CaffArchiveEntry {
  path: string;
  tag: string;
  bytes: Uint8Array;
  compression: 'raw' | 'fast';
}

export async function encodeCaffArchive(entries: readonly CaffArchiveEntry[], key = 42): Promise<Uint8Array> {
  const keyI32 = key | 0;
  const keyU8 = keyI32 & 0xff;
  const keyU32 = keyI32 >>> 0;
  const keyHi32 = keyI32 < 0 ? 0xffffffff : keyU32;

  const stored = await Promise.all(
    entries.map(async (entry) => {
      let payload = entry.bytes;
      if (entry.compression === 'fast') {
        const innerZip = new JSZip();
        innerZip.file('contents', entry.bytes, {
          compression: 'DEFLATE',
          compressionOptions: { level: 1 },
        });
        payload = await innerZip.generateAsync({ type: 'uint8array', platform: 'DOS' });
      }
      return {
        pathBytes: new TextEncoder().encode(entry.path),
        tagBytes: new TextEncoder().encode(entry.tag),
        bytes: payload,
        compByte: entry.compression === 'fast' ? 33 : 16,
      };
    })
  );

  const beb128Len = (v: number): number => (v < 128 ? 1 : v < 16384 ? 2 : v < 2097152 ? 3 : 4);
  let headerBytes = 54 + 4;
  for (const s of stored) {
    headerBytes += beb128Len(s.pathBytes.length) + s.pathBytes.length;
    headerBytes += beb128Len(s.tagBytes.length) + s.tagBytes.length;
    headerBytes += 8 + 4 + 1 + 1 + 8;
  }
  const totalPayload = stored.reduce((acc, s) => acc + s.bytes.length, 0);
  const out = new Uint8Array(headerBytes + totalPayload + 2);
  const dv = new DataView(out.buffer);
  let pos = 0;

  const writeRawBytes = (arr: ArrayLike<number>, obf: boolean) => {
    if (!obf || keyU8 === 0) {
      out.set(arr, pos);
    } else {
      for (let i = 0; i < arr.length; i++) out[pos + i] = arr[i] ^ keyU8;
    }
    pos += arr.length;
  };
  const writeBEB128 = (v: number) => {
    if (v < 128) {
      out[pos++] = (v & 0x7f) ^ keyU8;
    } else if (v < 16384) {
      out[pos++] = (((v >>> 7) & 0x7f) | 0x80) ^ keyU8;
      out[pos++] = (v & 0x7f) ^ keyU8;
    } else if (v < 2097152) {
      out[pos++] = (((v >>> 14) & 0x7f) | 0x80) ^ keyU8;
      out[pos++] = (((v >>> 7) & 0x7f) | 0x80) ^ keyU8;
      out[pos++] = (v & 0x7f) ^ keyU8;
    } else {
      out[pos++] = (((v >>> 21) & 0x7f) | 0x80) ^ keyU8;
      out[pos++] = (((v >>> 14) & 0x7f) | 0x80) ^ keyU8;
      out[pos++] = (((v >>> 7) & 0x7f) | 0x80) ^ keyU8;
      out[pos++] = (v & 0x7f) ^ keyU8;
    }
  };
  const writeStr = (strBytes: Uint8Array) => {
    writeBEB128(strBytes.length);
    writeRawBytes(strBytes, true);
  };

  // 54-byte CAFF Header
  writeRawBytes([0x43, 0x41, 0x46, 0x46, 0, 0, 0, 0x2d, 0x2d, 0x2d, 0x2d, 0, 0, 0], false); // "CAFF\0\0\0----\0\0\0"
  dv.setInt32(pos, keyI32, false);
  pos += 4;
  pos += 8; // unused0
  out[pos++] = 127; // preview image_format = NO_PREVIEW
  out[pos++] = 127; // preview color_type = NO_PREVIEW
  pos += 2 + 2 + 2 + 8 + 4 + 8; // unused(2) + w(2) + h(2) + start(8) + size(4) + unused1(8) -> pos === 54

  dv.setUint32(pos, (stored.length ^ keyU32) >>> 0, false);
  pos += 4;

  const patchOffsets: number[] = [];
  for (const s of stored) {
    writeStr(s.pathBytes);
    writeStr(s.tagBytes);
    patchOffsets.push(pos);
    pos += 8;
    dv.setUint32(pos, (s.bytes.length ^ keyU32) >>> 0, false);
    pos += 4;
    out[pos++] = 1 ^ keyU8; // is_obfuscated = true
    out[pos++] = s.compByte ^ keyU8;
    pos += 8; // unused0
  }

  for (let i = 0; i < stored.length; i++) {
    const startPos = pos;
    const pOff = patchOffsets[i];
    dv.setUint32(pOff, (0 ^ keyHi32) >>> 0, false);
    dv.setUint32(pOff + 4, ((startPos >>> 0) ^ keyU32) >>> 0, false);
    writeRawBytes(stored[i].bytes, true);
  }

  // Trailing CAFF guard bytes: "bc" (98, 99)
  out[pos++] = 98;
  out[pos++] = 99;
  return out;
}

export async function buildCubismCmo3Project(
  input: CubismPackageInput,
  encodePng: EncodeCmo3Png,
  name = input.name
): Promise<{ cmo3Bytes: Uint8Array; mainXmlBytes: Uint8Array; rig: RuntimeRig; pageCount: number }> {
  const { width, height } = input;
  const lm = normalizeLandmarks(input.landmarks);
  if (![width, height].every((n) => Number.isSafeInteger(n) && n > 0)) {
    throw new Error('模型画布尺寸无效。');
  }
  const repairedParts = repairDecomposedParts(input.parts, width, height);
  const expandedParts = expandVolumetricSubparts(repairedParts, width, height, lm);
  const layers = visibleLayers({ ...input, parts: expandedParts }, lm);
  const { tiles, size, pages } = packAtlas(layers);
  const rig = buildRuntimeRig(width, height, lm, tiles, size, {
    maxYawDeg: input.maxYawDeg,
    headTuning: input.headTuning,
  });

  const textures: Cmo3AtlasTexture[] = [];
  for (let page = 0; page < pages; page++) {
    const pixels = drawAtlasPage(tiles, page, size, width);
    const png = await encodePng(pixels, size);
    textures.push({ width: size, height: size, png });
  }

  const mainXmlBytes = generateCubismMainXml(rig, layers, textures, name);
  const entries: CaffArchiveEntry[] = textures.map((t, idx) => ({
    path: `imageFileBuf_${idx}.png`,
    tag: '',
    bytes: t.png,
    compression: 'raw',
  }));
  entries.push({
    path: 'main.xml',
    tag: 'main_xml',
    bytes: mainXmlBytes,
    compression: 'fast',
  });

  const cmo3Bytes = await encodeCaffArchive(entries, 42);
  return { cmo3Bytes, mainXmlBytes, rig, pageCount: pages };
}
