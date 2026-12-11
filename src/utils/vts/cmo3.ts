/**
 * Native Live2D Cubism Editor (.cmo3) CAFF Project Builder for PrismRig.
 *
 * Clean-room TypeScript implementation of the CAFF binary container and Cubism `main.xml`
 * serialization schema, informed by open-source format documentation from `Eatgrapes/moc2cmo` (MIT)
 * and `wader/fq` (`format/caff`, MIT), and engineered to produce human-modeler-grade Cubism trees:
 *   - Semantic nested `CPartSource` (`部件`) folders matching commercial `.cmo3` conventions
 *   - Tight per-object deformer bounding boxes (zero full-canvas spiderweb grids)
 *   - True `CRotationDeformerSource` (`头-Z轴`) neck pivot rotation + orthogonal body carry
 *   - True nested FK limb deformer chains (`左大臂 -> 左小臂 -> 左手`, `右大臂 -> 右小臂 -> 右手`)
 *   - Orthogonal parameter decoupling (`<= 2` parameters on every deformer and every ArtMesh)
 *   - `CWarpDeformerBezierExtension` edit levels (2 & 3) and organized `CParameterGroup` folders
 */
import JSZip from 'jszip';
import type { AvatarLandmarks } from '../../types/rig';
import { type CubismPackageInput } from '../cubismBuilder';
import { normalizeLandmarks } from '../rigArchive';
import { drawAtlasPage, packAtlas, visibleLayers, type Layer } from './atlas';
import type { ArtMesh, Parameter, RuntimeRig } from './moc3';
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
  'com.live2d.cubism.doc.model.CLabelColor',
  'com.live2d.cubism.doc.model.CLabelColorType',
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
  'com.live2d.cubism.doc.model.extension.warpBezier.CWarpDeformerBezierExtension',
  'com.live2d.cubism.doc.model.id.CAffecterId',
  'com.live2d.cubism.doc.model.id.CDeformerId',
  'com.live2d.cubism.doc.model.id.CDrawableId',
  'com.live2d.cubism.doc.model.id.CParameterGroupId',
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
  'com.live2d.cubism.doc.resources.ACImageLayer',
  'com.live2d.cubism.doc.resources.ACLayerEntry',
  'com.live2d.cubism.doc.resources.ACLayerGroup',
  'com.live2d.cubism.doc.resources.CLayer',
  'com.live2d.cubism.doc.resources.CLayerGroup',
  'com.live2d.cubism.doc.resources.CLayerIdentifier',
  'com.live2d.cubism.doc.resources.CLayeredImage',
  'com.live2d.cubism.doc.resources.LayerSet',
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

const RIG_WARP_CHINESE_NAMES: Record<string, string> = {
  WarpDepthHead: '脸-九轴',
  WarpDepthFace: '五官面罩-九轴',
  WarpHairCrown: '后脑头顶-九轴',
  WarpEyeL: '左眼-九轴',
  WarpEyeLInner: '左眼白-九轴',
  WarpEyeLMid: '左眼瞳-九轴',
  WarpEyeLOuter: '左高光-九轴',
  WarpEyeR: '右眼-九轴',
  WarpEyeRInner: '右眼白-九轴',
  WarpEyeRMid: '右眼瞳-九轴',
  WarpEyeROuter: '右高光-九轴',
  WarpBrowL: '左眉毛-九轴',
  WarpBrowR: '右眉毛-九轴',
  WarpNose3D: '鼻子-九轴',
  WarpMouth: '嘴-九轴',
  WarpFrontHairMaster: '前发总控-九轴',
  WarpDepthFront: '前刘海-九轴',
  WarpFrontThickness: '前发厚度-九轴',
  WarpSideHairL: '左侧发-九轴',
  WarpSideHairR: '右侧发-九轴',
  WarpHeadpiece: '头饰-九轴',
  WarpHalo: '呆毛-九轴',
  WarpBunnyEarL: '左兔耳-九轴',
  WarpBunnyEarR: '右兔耳-九轴',
  WarpTwinTailL: '左双马尾-九轴',
  WarpTwinTailR: '右双马尾-九轴',
  WarpDepthBack: '后发-九轴',
};

function humanizeRigWarpName(id: string): string {
  if (RIG_WARP_CHINESE_NAMES[id]) return RIG_WARP_CHINESE_NAMES[id];
  const bangsMatch = /^WarpBangsStrand(\d+)$/.exec(id);
  if (bangsMatch) return `刘海分束${Number(bangsMatch[1]) + 1}-九轴`;
  const pinL = /^WarpHairpinL(\d+)$/.exec(id);
  if (pinL) return `左发卡${Number(pinL[1]) > 0 ? Number(pinL[1]) + 1 : ''}-九轴`;
  const pinR = /^WarpHairpinR(\d+)$/.exec(id);
  if (pinR) return `右发卡${Number(pinR[1]) > 0 ? Number(pinR[1]) + 1 : ''}-九轴`;
  const backLong = /^WarpBackHairLong(\d+)$/.exec(id);
  if (backLong) return `后垂发${Number(backLong[1]) > 0 ? Number(backLong[1]) + 1 : ''}-九轴`;
  return id;
}

function sanitizeAsciiId(raw: string, fallbackPrefix = 'Id'): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_]/g, '_').replace(/^([^A-Za-z_])/, `${fallbackPrefix}_$1`);
  return (cleaned || fallbackPrefix).slice(0, 62);
}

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

  let meanPx = 0, meanPy = 0, meanCx = 0, meanCy = 0;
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

  let pXX = 0, pXY = 0, pYY = 0, cpX0 = 0, cpX1 = 0, cpY0 = 0, cpY1 = 0;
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
    l00 = cpX0 / pXX; l01 = 0; l10 = cpX1 / pXX; l11 = 1;
  } else if (pYY > 0) {
    l00 = 1; l01 = cpY0 / pYY; l10 = 0; l11 = cpY1 / pYY;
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

function extractTriangleEdges(indices: readonly number[]): number[] {
  const edgeKeys = new Set<number>();
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const a = indices[i];
    const b = indices[i + 1];
    const c = indices[i + 2];
    for (const [u, v] of [[a, b], [b, c], [c, a]] as const) {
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

// ============================================================================
// Ground-Truth RuntimeRig Evaluator & 2D Bilinear Grid Inversion
// ============================================================================

type ParamState = Readonly<Record<string, number>>;

interface AxisSpec {
  paramIdx: number;
  id: string;
  keys: readonly number[];
}

function evalAxisWeightsForKeys(
  axes: ReadonlyArray<{ id: string; initial: number; keys: readonly number[] }>,
  state: ParamState
): Array<[number, number]> {
  let acc: Array<[number, number]> = [[0, 1]];
  let stride = 1;
  for (const ax of axes) {
    const v = state[ax.id] ?? ax.initial;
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

function blendFramesAtState(axes: readonly Parameter[], frames: readonly Float32Array[], state: ParamState): Float32Array {
  if (frames.length === 0) return new Float32Array(0);
  if (axes.length === 0 || frames.length === 1) return new Float32Array(frames[0]);
  const out = new Float32Array(frames[0].length);
  for (const [idx, w] of evalAxisWeightsForKeys(axes, state)) {
    const f = frames[idx] ?? frames[0];
    for (let i = 0; i < out.length; i++) out[i] += f[i] * w;
  }
  return out;
}

function blendScalarsAtState(axes: readonly Parameter[], values: readonly number[], state: ParamState, fallback = 1): number {
  if (values.length === 0) return fallback;
  if (axes.length === 0 || values.length === 1) return values[0] ?? fallback;
  let out = 0;
  for (const [idx, w] of evalAxisWeightsForKeys(axes, state)) {
    out += (values[idx] ?? values[0] ?? fallback) * w;
  }
  return out;
}

/** Smooth bilinear cell evaluation with clean linear extrapolation outside [0, 1]. */
function sampleBilinearGrid(
  grid: Float32Array,
  cols: number,
  rows: number,
  u: number,
  v: number
): [number, number] {
  const gx = u * cols;
  const gy = v * rows;
  const c = gx <= 0 ? 0 : gx >= cols - 1 ? Math.max(0, cols - 1) : Math.floor(gx);
  const r = gy <= 0 ? 0 : gy >= rows - 1 ? Math.max(0, rows - 1) : Math.floor(gy);
  const fu = gx - c;
  const fv = gy - r;
  const stride = cols + 1;
  const i00 = (r * stride + c) * 2;
  const i10 = i00 + 2;
  const i01 = i00 + stride * 2;
  const i11 = i01 + 2;

  const w00 = (1 - fu) * (1 - fv);
  const w10 = fu * (1 - fv);
  const w01 = (1 - fu) * fv;
  const w11 = fu * fv;

  return [
    grid[i00] * w00 + grid[i10] * w10 + grid[i01] * w01 + grid[i11] * w11,
    grid[i00 + 1] * w00 + grid[i10 + 1] * w10 + grid[i01 + 1] * w01 + grid[i11 + 1] * w11,
  ];
}

/** Damped 2D Newton-Raphson inversion of `sampleBilinearGrid(grid, cols, rows, u, v) = (tx, ty)`. */
function invertBilinearGrid(
  grid: Float32Array,
  cols: number,
  rows: number,
  tx: number,
  ty: number
): [number, number] {
  const stride = cols + 1;
  // Seed from nearest grid control point for guaranteed global basin convergence
  let bestDist2 = Infinity;
  let u = 0.5;
  let v = 0.5;
  for (let r = 0; r <= rows; r++) {
    for (let c = 0; c <= cols; c++) {
      const idx = (r * stride + c) * 2;
      const dx = grid[idx] - tx;
      const dy = grid[idx + 1] - ty;
      const d2 = dx * dx + dy * dy;
      if (d2 < bestDist2) {
        bestDist2 = d2;
        u = cols > 0 ? c / cols : 0;
        v = rows > 0 ? r / rows : 0;
      }
    }
  }

  for (let iter = 0; iter < 10; iter++) {
    const gx = u * cols;
    const gy = v * rows;
    const c = gx <= 0 ? 0 : gx >= cols - 1 ? Math.max(0, cols - 1) : Math.floor(gx);
    const r = gy <= 0 ? 0 : gy >= rows - 1 ? Math.max(0, rows - 1) : Math.floor(gy);
    const fu = gx - c;
    const fv = gy - r;
    const i00 = (r * stride + c) * 2;
    const i10 = i00 + 2;
    const i01 = i00 + stride * 2;
    const i11 = i01 + 2;

    const x00 = grid[i00], y00 = grid[i00 + 1];
    const x10 = grid[i10], y10 = grid[i10 + 1];
    const x01 = grid[i01], y01 = grid[i01 + 1];
    const x11 = grid[i11], y11 = grid[i11 + 1];

    const px = x00 * (1 - fu) * (1 - fv) + x10 * fu * (1 - fv) + x01 * (1 - fu) * fv + x11 * fu * fv;
    const py = y00 * (1 - fu) * (1 - fv) + y10 * fu * (1 - fv) + y01 * (1 - fu) * fv + y11 * fu * fv;
    const ex = tx - px;
    const ey = ty - py;
    if (ex * ex + ey * ey < 1e-8) break;

    const dPxDu = ((x10 - x00) * (1 - fv) + (x11 - x01) * fv) * cols;
    const dPyDu = ((y10 - y00) * (1 - fv) + (y11 - y01) * fv) * cols;
    const dPxDv = ((x01 - x00) * (1 - fu) + (x11 - x10) * fu) * rows;
    const dPyDv = ((y01 - y00) * (1 - fu) + (y11 - y10) * fu) * rows;

    const det = dPxDu * dPyDv - dPxDv * dPyDu;
    if (Math.abs(det) < 1e-9) break;

    const du = (ex * dPyDv - ey * dPxDv) / det;
    const dv = (dPxDu * ey - dPyDu * ex) / det;
    const step = Math.max(Math.abs(du), Math.abs(dv));
    const damp = step > 0.75 ? 0.75 / step : 1;
    u = Math.max(-2.5, Math.min(3.5, u + du * damp));
    v = Math.max(-2.5, Math.min(3.5, v + dv * damp));
  }
  return [u, v];
}

class RigGroundTruthEvaluator {
  readonly ppu: number;
  readonly originX: number;
  readonly originY: number;
  private restWarpCanvasGrids: Float32Array[];
  readonly restMeshCanvasPositions: Float32Array[];

  constructor(readonly rig: RuntimeRig) {
    this.ppu = Math.max(rig.width, rig.height) / 2;
    this.originX = rig.width / 2;
    this.originY = rig.height / 2;
    this.restWarpCanvasGrids = this.evalAllWarpCanvasGrids({});
    this.restMeshCanvasPositions = rig.meshes.map((_, idx) => this.evalMeshCanvas(idx, {}, this.restWarpCanvasGrids));
  }

  evalAllWarpCanvasGrids(state: ParamState): Float32Array[] {
    const out: Array<Float32Array | null> = new Array(this.rig.warps.length).fill(null);
    const build = (wIdx: number): Float32Array => {
      if (out[wIdx]) return out[wIdx]!;
      const w = this.rig.warps[wIdx];
      const blended = blendFramesAtState(w.axes, w.frames, state);
      const canvas = new Float32Array(blended.length);
      if (w.parent >= 0) {
        const pGrid = build(w.parent);
        const pw = this.rig.warps[w.parent];
        for (let i = 0; i < blended.length; i += 2) {
          const [cx, cy] = sampleBilinearGrid(pGrid, pw.columns, pw.rows, blended[i], blended[i + 1]);
          canvas[i] = cx;
          canvas[i + 1] = cy;
        }
      } else {
        for (let i = 0; i < blended.length; i += 2) {
          canvas[i] = blended[i] * this.ppu + this.originX;
          canvas[i + 1] = blended[i + 1] * this.ppu + this.originY;
        }
      }
      out[wIdx] = canvas;
      return canvas;
    };
    for (let i = 0; i < this.rig.warps.length; i++) build(i);
    return out as Float32Array[];
  }

  /** Maps any rest Canvas pixel `(cx, cy)` through `rig.warps[warpIdx]` at `state`. */
  evalPointUnderRigWarp(warpIdx: number, cx: number, cy: number, state: ParamState, warpGrids?: Float32Array[]): [number, number] {
    if (warpIdx < 0 || warpIdx >= this.rig.warps.length) return [cx, cy];
    const w = this.rig.warps[warpIdx];
    const restGrid = this.restWarpCanvasGrids[warpIdx];
    const [u0, v0] = invertBilinearGrid(restGrid, w.columns, w.rows, cx, cy);
    const defGrid = (warpGrids ?? this.evalAllWarpCanvasGrids(state))[warpIdx];
    return sampleBilinearGrid(defGrid, w.columns, w.rows, u0, v0);
  }

  evalMeshCanvas(meshIdx: number, state: ParamState, warpGrids?: Float32Array[]): Float32Array {
    const m = this.rig.meshes[meshIdx];
    const local = blendFramesAtState(m.axes, m.frames, state);
    const out = new Float32Array(local.length);
    if (m.parent >= 0) {
      const pw = this.rig.warps[m.parent];
      const pGrid = (warpGrids ?? this.evalAllWarpCanvasGrids(state))[m.parent];
      for (let i = 0; i < local.length; i += 2) {
        const [cx, cy] = sampleBilinearGrid(pGrid, pw.columns, pw.rows, local[i], local[i + 1]);
        out[i] = cx;
        out[i + 1] = cy;
      }
    } else {
      for (let i = 0; i < local.length; i += 2) {
        out[i] = local[i] * this.ppu + this.originX;
        out[i + 1] = local[i + 1] * this.ppu + this.originY;
      }
    }
    return out;
  }
}

// ============================================================================
// Commercial Authoring Scene Builder (Part Folders + Tight Deformers + <=2 Axes)
// ============================================================================

interface Box2D {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

function emptyBox(): Box2D {
  return { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
}

function unionBox(a: Box2D, b: Box2D): Box2D {
  return {
    x0: Math.min(a.x0, b.x0),
    y0: Math.min(a.y0, b.y0),
    x1: Math.max(a.x1, b.x1),
    y1: Math.max(a.y1, b.y1),
  };
}

function padBox(b: Box2D, padX: number, padY = padX): Box2D {
  if (!Number.isFinite(b.x0)) return { x0: 0, y0: 0, x1: 64, y1: 64 };
  const cx = (b.x0 + b.x1) * 0.5;
  const cy = (b.y0 + b.y1) * 0.5;
  const hw = Math.max(8, (b.x1 - b.x0) * 0.5 + padX);
  const hh = Math.max(8, (b.y1 - b.y0) * 0.5 + padY);
  return { x0: cx - hw, y0: cy - hh, x1: cx + hw, y1: cy + hh };
}

function meshBox(flat: Float32Array): Box2D {
  const b = emptyBox();
  for (let i = 0; i < flat.length; i += 2) {
    const x = flat[i], y = flat[i + 1];
    if (x < b.x0) b.x0 = x;
    if (x > b.x1) b.x1 = x;
    if (y < b.y0) b.y0 = y;
    if (y > b.y1) b.y1 = y;
  }
  return Number.isFinite(b.x0) ? b : { x0: 0, y0: 0, x1: 32, y1: 32 };
}

interface AuthoringPartNode {
  key: string;
  idStr: string;
  localName: string;
  parentKey: string | null;
  drawOrder: number;
  childPartKeys: string[];
  childDeformerIndices: number[];
  childMeshIndices: number[];
}

type DeformerEvalFn = (cx: number, cy: number, state: ParamState) => [number, number];
type OpacityEvalFn = (state: ParamState) => number;

interface AuthoringWarpDeformer {
  kind: 'warp';
  idStr: string;
  localName: string;
  partKey: string;
  parentIndex: number; // -1 for ROOT
  cols: number;
  rows: number;
  axes: AxisSpec[];
  restBox: Box2D;
  evalCanvasPoint: DeformerEvalFn;
  evalOpacity?: OpacityEvalFn;
  // Populated top-down during keyform synthesis:
  canvasFrames: Float32Array[];
  localFrames: Float32Array[];
  opacities: number[];
}

interface AuthoringRotationDeformer {
  kind: 'rotation';
  idStr: string;
  localName: string;
  partKey: string;
  parentIndex: number;
  axes: AxisSpec[];
  pivotCanvasX: number;
  pivotCanvasY: number;
  maxDeg: number;
  // Populated top-down during keyform synthesis:
  forms: Array<{ originX: number; originY: number; angleDeg: number; scale: number; pivotWorldX: number; pivotWorldY: number }>;
}

type AuthoringDeformer = AuthoringWarpDeformer | AuthoringRotationDeformer;

interface AuthoringMeshNode {
  meshIndex: number;
  idStr: string;
  localName: string;
  partKey: string;
  parentDeformerIndex: number;
  axes: AxisSpec[];
  visibleToggleState: ParamState;
  visibleBaseOp: number;
  rigQueryStateForAuthorState: (authorState: ParamState) => ParamState;
  localFrames: Float32Array[];
  opacities: number[];
  drawOrders: number[];
}

interface AuthoringParamGroup {
  idStr: string;
  name: string;
  paramIndices: number[];
}

interface AuthoringScene {
  parts: AuthoringPartNode[];
  rootPartIndex: number;
  deformers: AuthoringDeformer[];
  meshes: AuthoringMeshNode[];
  paramGroups: AuthoringParamGroup[];
}

const HEAD_9AXIS_KEYS = [-30, 0, 30] as const;
const BODY_X_KEYS = [-10, 0, 10] as const;
const BODY_Y_KEYS = [-15, -10, 0, 10] as const;
const BODY_Z_KEYS = [-10, 0, 10] as const;
const HEAD_Z_MAX_DEG = 13.5;

const SWAY_PARAM_IDS = new Set([
  'ParamHairFront',
  'ParamHairFrontY',
  'ParamHairSide',
  'ParamHairBack',
  'ParamHairBackY',
  'ParamEarL',
  'ParamEarR',
]);

function enumerateStates(axes: readonly AxisSpec[], rigParams: readonly Parameter[]): ParamState[] {
  if (axes.length === 0) return [{}];
  let total = 1;
  for (const a of axes) total *= Math.max(1, a.keys.length);
  const states: ParamState[] = [];
  for (let fi = 0; fi < total; fi++) {
    const st: Record<string, number> = {};
    let stride = 1;
    for (const a of axes) {
      const len = Math.max(1, a.keys.length);
      const ki = Math.floor(fi / stride) % len;
      st[a.id] = a.keys[ki] ?? rigParams[a.paramIdx]?.initial ?? 0;
      stride *= len;
    }
    states.push(st);
  }
  return states;
}

function evalStateIndexWeights(axes: readonly AxisSpec[], rigParams: readonly Parameter[], state: ParamState): Array<[number, number]> {
  const specs = axes.map((a) => ({
    id: a.id,
    initial: rigParams[a.paramIdx]?.initial ?? 0,
    keys: a.keys,
  }));
  return evalAxisWeightsForKeys(specs, state);
}

function buildAuthoringScene(
  rig: RuntimeRig,
  layers: readonly Layer[],
  lm: AvatarLandmarks
): { scene: AuthoringScene; gt: RigGroundTruthEvaluator } {
  const gt = new RigGroundTruthEvaluator(rig);
  const paramIdxById = new Map<string, number>();
  rig.parameters.forEach((p, idx) => paramIdxById.set(p.id, idx));

  const makeAxis = (id: string, customKeys?: readonly number[]): AxisSpec | null => {
    const pIdx = paramIdxById.get(id);
    if (pIdx === undefined) return null;
    const p = rig.parameters[pIdx];
    const pMin = Math.min(...p.keys, p.initial);
    const pMax = Math.max(...p.keys, p.initial);
    const keys = customKeys ?? (p.keys.length > 0 ? p.keys : [pMin, p.initial, pMax]);
    return { paramIdx: pIdx, id, keys };
  };
  const compactAxes = (list: Array<AxisSpec | null>): AxisSpec[] => list.filter((x): x is AxisSpec => x !== null);

  // Locate key RuntimeRig warps by ID
  const rigWarpIdx = new Map<string, number>();
  rig.warps.forEach((w, idx) => rigWarpIdx.set(w.id, idx));
  const bodyRigIdx = rigWarpIdx.get('WarpBody') ?? -1;
  const headRollRigIdx = rigWarpIdx.get('WarpHeadRoll') ?? -1;
  const neckRigIdx = rigWarpIdx.get('WarpNeck') ?? -1;

  // 1. Define Semantic Part Folder Hierarchy (matching `艾朵.cmo3`)
  const partMap = new Map<string, AuthoringPartNode>();
  const registerPart = (key: string, idStr: string, localName: string, parentKey: string | null, drawOrder = 500) => {
    const node: AuthoringPartNode = {
      key,
      idStr,
      localName,
      parentKey,
      drawOrder,
      childPartKeys: [],
      childDeformerIndices: [],
      childMeshIndices: [],
    };
    partMap.set(key, node);
    if (parentKey) partMap.get(parentKey)?.childPartKeys.push(key);
  };

  registerPart('root', '__RootPart__', 'Root Part', null, 500);
  registerPart('full', 'PartFullBody', '全身', 'root', 500);
  registerPart('head', 'PartHead', '头', 'full', 500);
  registerPart('headwear', 'PartHeadwear', '头饰与呆毛', 'head', 600);
  registerPart('ears', 'PartBunnyEars', '兔耳', 'head', 550);
  registerPart('ear_l', 'PartBunnyEarL', '左兔耳', 'ears', 550);
  registerPart('ear_r', 'PartBunnyEarR', '右兔耳', 'ears', 550);
  registerPart('front_hair', 'PartFrontHair', '前发', 'head', 580);
  registerPart('face', 'PartFace', '脸', 'head', 500);
  registerPart('eye_l', 'PartEyeL', '左眼', 'face', 520);
  registerPart('eye_l_lid', 'PartEyeLLid', '左眼皮', 'eye_l', 525);
  registerPart('eye_l_pupil', 'PartEyeLPupil', '左眼瞳', 'eye_l', 522);
  registerPart('eye_r', 'PartEyeR', '右眼', 'face', 520);
  registerPart('eye_r_lid', 'PartEyeRLid', '右眼皮', 'eye_r', 525);
  registerPart('eye_r_pupil', 'PartEyeRPupil', '右眼瞳', 'eye_r', 522);
  registerPart('mouth', 'PartMouth', '嘴', 'face', 515);
  registerPart('occipital', 'PartOccipital', '后脑', 'head', 440);
  registerPart('back_hair', 'PartBackHair', '后发-双马尾', 'head', 380);
  registerPart('twintail_l', 'PartTwinTailL', '左马尾', 'back_hair', 390);
  registerPart('twintail_r', 'PartTwinTailR', '右马尾', 'back_hair', 390);

  registerPart('body', 'PartBody', '身体', 'full', 450);
  registerPart('neck', 'PartNeck', '脖子', 'body', 460);
  registerPart('upper_cloth', 'PartUpperCloth', '上身服饰与斗篷', 'body', 480);
  registerPart('skirt', 'PartSkirt', '裙子与腰饰', 'body', 470);
  registerPart('arm_l', 'PartArmL', '左臂', 'body', 465);
  registerPart('arm_r', 'PartArmR', '右臂', 'body', 465);
  registerPart('legs', 'PartLegs', '双腿', 'body', 430);
  registerPart('torso', 'PartTorso', '躯干', 'body', 440);

  const midX = rig.width * lm.headCenter.x;
  const meshRestBoxes = gt.restMeshCanvasPositions.map(meshBox);

  const classifyMeshPartKey = (mIdx: number): string => {
    const layer = layers[mIdx];
    const role: string = layer?.part.role ?? 'custom';
    const name = layer?.part.name ?? '';
    const cx = (meshRestBoxes[mIdx].x0 + meshRestBoxes[mIdx].x1) * 0.5;
    const isLeft = cx < midX;

    if (role === 'ahoge' || role === 'headwear' || role === 'headpiece' || /呆毛|帽|光环/.test(name)) return 'headwear';
    if (role === 'animal_ear_l') return 'ear_l';
    if (role === 'animal_ear_r') return 'ear_r';
    if (role === 'front_hair' || role === 'side_hair_l' || role === 'side_hair_r' || role === 'hairpin' || /发卡|发夹|刘海/.test(name)) {
      if (role === 'front_hair_shadow') return 'face';
      return 'front_hair';
    }
    if (role === 'front_hair_shadow' || role === 'head_base' || role === 'nose_shadow' || role === 'ear_l' || role === 'ear_r' || /脸|腮红|鼻/.test(name)) {
      if (/泪/.test(name) && /眼/.test(name)) return isLeft ? 'eye_l_lid' : 'eye_r_lid';
      return 'face';
    }
    if (role === 'eyebrows') return 'face';
    if (role === 'eye_lash_l' || role === 'eye_sclera_l' || (role === 'eye_closed' && isLeft) || role === 'eye_l') return 'eye_l_lid';
    if (role === 'eye_iris_l' || role === 'eye_pupil_l' || role === 'eye_highlight_in_l' || role === 'eye_highlight_outer_l') return 'eye_l_pupil';
    if (role === 'eye_lash_r' || role === 'eye_sclera_r' || (role === 'eye_closed' && !isLeft) || role === 'eye_r') return 'eye_r_lid';
    if (role === 'eye_iris_r' || role === 'eye_pupil_r' || role === 'eye_highlight_in_r' || role === 'eye_highlight_outer_r') return 'eye_r_pupil';
    if (/泪/.test(name) && /眼/.test(name)) return isLeft ? 'eye_l_lid' : 'eye_r_lid';
    if (role.startsWith('mouth') || /嘴|牙|舌|口腔/.test(name)) return 'mouth';
    if (role === 'hair_crown' || /后脑|发包/.test(name)) return 'occipital';
    if (role === 'twin_tail_l') return 'twintail_l';
    if (role === 'twin_tail_r') return 'twintail_r';
    if (role === 'back_hair') return 'back_hair';
    if (role === 'neck') return 'neck';
    if (role === 'arm_upper_l' || role === 'arm_forearm_l' || role === 'hand_l') return 'arm_l';
    if (role === 'arm_upper_r' || role === 'arm_forearm_r' || role === 'hand_r') return 'arm_r';
    if (role === 'leg_l' || role === 'leg_r') return 'legs';
    if (role === 'body' || role === 'body_base') return 'torso';
    if (role === 'skirt' || role === 'skirt_front' || role === 'skirt_back' || /裙|腰/.test(name)) return 'skirt';
    if (role === 'chest_cloth' || role === 'collar_ribbon' || role === 'back_cloth' || role === 'accessory' || /斗篷|胸|领/.test(name)) {
      return /腰/.test(name) ? 'skirt' : 'upper_cloth';
    }
    if (role === 'body' || role === 'body_base') return 'torso';
    const parentWarpId = rig.meshes[mIdx].parent >= 0 ? rig.warps[rig.meshes[mIdx].parent].id : '';
    if (parentWarpId.startsWith('WarpEye')) return isLeft ? 'eye_l_lid' : 'eye_r_lid';
    if (parentWarpId === 'WarpMouth') return 'mouth';
    if (parentWarpId.startsWith('WarpBody')) return 'upper_cloth';
    return (layer?.part.followHead ?? 0) >= 0.5 ? 'head' : 'torso';
  };

  // Resolve clean display name for split layers (e.g. Left vs Right Eyebrow)
  const resolveMeshDisplayName = (mIdx: number): string => {
    const layer = layers[mIdx];
    const base = layer?.part.name?.trim() || `部件_${mIdx}`;
    const cx = (meshRestBoxes[mIdx].x0 + meshRestBoxes[mIdx].x1) * 0.5;
    const isLeft = cx < midX;
    if (layer?.part.role === 'eyebrows' && layer.side) {
      return isLeft ? '左眉毛' : '右眉毛';
    }
    if (layer?.part.role === 'eye_closed' && layer.side) {
      return isLeft ? '左闭眼线' : '右闭眼线';
    }
    if (layer?.part.role === 'hairpin' && layer.side && !/[左右]/.test(base)) {
      return `${isLeft ? '左' : '右'}${base}`;
    }
    return base;
  };

  // 2. Build Commercial Deformer Tree
  const deformers: AuthoringDeformer[] = [];
  const usedDeformerIds = new Set<string>();
  const uniqueDeformerId = (base: string): string => {
    const clean = sanitizeAsciiId(base, 'Warp');
    if (!usedDeformerIds.has(clean)) {
      usedDeformerIds.add(clean);
      return clean;
    }
    let n = 2;
    while (usedDeformerIds.has(`${clean}_${n}`)) n++;
    const res = `${clean}_${n}`.slice(0, 62);
    usedDeformerIds.add(res);
    return res;
  };

  const addWarp = (spec: {
    idStr: string;
    localName: string;
    partKey: string;
    parentIndex: number;
    cols: number;
    rows: number;
    axes: AxisSpec[];
    evalCanvasPoint: DeformerEvalFn;
    evalOpacity?: OpacityEvalFn;
    initialBox?: Box2D;
  }): number => {
    const idx = deformers.length;
    deformers.push({
      kind: 'warp',
      idStr: uniqueDeformerId(spec.idStr),
      localName: spec.localName,
      partKey: spec.partKey,
      parentIndex: spec.parentIndex,
      cols: spec.cols,
      rows: spec.rows,
      axes: spec.axes,
      restBox: spec.initialBox ?? emptyBox(),
      evalCanvasPoint: spec.evalCanvasPoint,
      evalOpacity: spec.evalOpacity,
      canvasFrames: [],
      localFrames: [],
      opacities: [],
    });
    return idx;
  };

  const addRotation = (spec: {
    idStr: string;
    localName: string;
    partKey: string;
    parentIndex: number;
    axes: AxisSpec[];
    pivotCanvasX: number;
    pivotCanvasY: number;
    maxDeg: number;
  }): number => {
    const idx = deformers.length;
    deformers.push({
      kind: 'rotation',
      idStr: uniqueDeformerId(spec.idStr),
      localName: spec.localName,
      partKey: spec.partKey,
      parentIndex: spec.parentIndex,
      axes: spec.axes,
      pivotCanvasX: spec.pivotCanvasX,
      pivotCanvasY: spec.pivotCanvasY,
      maxDeg: spec.maxDeg,
      forms: [],
    });
    return idx;
  };

  const hipCanvasY = Math.min(rig.height * 0.72, (lm.bustCenter.y + lm.bustCenter.h * 0.85) * rig.height);
  const pivotPxX = lm.headPivot.x * rig.width;
  const pivotPxY = lm.headPivot.y * rig.height;

  // 2a. Root Breath Deformer (`呼吸平面` - 1 param: ParamBreath, keeps legs/feet planted)
  const breathAxes = compactAxes([makeAxis('ParamBreath', [0, 1])]);
  const breathWarpIdx = addWarp({
    idStr: 'WarpBreathPlane',
    localName: '呼吸平面',
    partKey: 'root',
    parentIndex: -1,
    cols: 10,
    rows: 16,
    axes: breathAxes,
    evalCanvasPoint: (cx, cy, st) => {
      const b = st.ParamBreath ?? 0;
      if (Math.abs(b) < 1e-5 || bodyRigIdx < 0) return [cx, cy];
      const [bx, by] = gt.evalPointUnderRigWarp(bodyRigIdx, cx, cy, { ParamBreath: b });
      const weight = cy >= hipCanvasY ? 0 : cy <= pivotPxY ? 1 : 1 - (cy - pivotPxY) / Math.max(1, hipCanvasY - pivotPxY);
      return [cx + (bx - cx) * weight, cy + (by - cy) * weight];
    },
  });

  // 2b. Head Carry & Rotation Branch: `头-身体Z轴` (1 param) -> `头-Z轴` (CRotationDeformerSource, 1 param) -> `头-身体九轴` (2 params)
  const hasHeadMeshes = rig.meshes.some((m, idx) => {
    const pk = classifyMeshPartKey(idx);
    return pk === 'head' || pk === 'headwear' || pk.startsWith('ear') || pk === 'front_hair' || pk === 'face' || pk.startsWith('eye_') || pk === 'mouth' || pk === 'occipital' || pk === 'back_hair' || pk.startsWith('twintail');
  });

  let headBodyXYIdx = breathWarpIdx;
  if (hasHeadMeshes) {
    const headBodyZAxes = compactAxes([makeAxis('ParamBodyAngleZ', BODY_Z_KEYS)]);
    const headBodyZIdx = addWarp({
      idStr: 'WarpHeadBodyZ',
      localName: '头-身体Z轴',
      partKey: 'head',
      parentIndex: breathWarpIdx,
      cols: 2,
      rows: 2,
      axes: headBodyZAxes,
      evalCanvasPoint: (cx, cy, st) => {
        const bz = st.ParamBodyAngleZ ?? 0;
        if (Math.abs(bz) < 1e-5 || bodyRigIdx < 0) return [cx, cy];
        return gt.evalPointUnderRigWarp(bodyRigIdx, cx, cy, { ParamBodyAngleZ: bz });
      },
    });

    const headZAxes = compactAxes([makeAxis('ParamAngleZ', HEAD_9AXIS_KEYS)]);
    const headRotZIdx = addRotation({
      idStr: 'RotHeadZ',
      localName: '头-Z轴',
      partKey: 'full',
      parentIndex: headBodyZIdx,
      axes: headZAxes,
      pivotCanvasX: pivotPxX,
      pivotCanvasY: pivotPxY,
      maxDeg: HEAD_Z_MAX_DEG,
    });

    const headBodyXYAxes = compactAxes([
      makeAxis('ParamBodyAngleX', BODY_X_KEYS),
      makeAxis('ParamBodyAngleY', BODY_Y_KEYS),
    ]);
    headBodyXYIdx = addWarp({
      idStr: 'WarpHeadBodyXY',
      localName: '头-身体九轴',
      partKey: 'head',
      parentIndex: headRotZIdx,
      cols: 8,
      rows: 10,
      axes: headBodyXYAxes,
      evalCanvasPoint: (cx, cy, st) => {
        const bx = st.ParamBodyAngleX ?? 0;
        const by = st.ParamBodyAngleY ?? 0;
        if ((Math.abs(bx) < 1e-5 && Math.abs(by) < 1e-5) || bodyRigIdx < 0) return [cx, cy];
        return gt.evalPointUnderRigWarp(bodyRigIdx, cx, cy, { ParamBodyAngleX: bx, ParamBodyAngleY: by });
      },
    });
  }

  // Helper: detect whether a RuntimeRig warp belongs to the head subtree
  const isHeadRigWarp = (wIdx: number): boolean => {
    let cur = wIdx;
    while (cur >= 0) {
      if (cur === headRollRigIdx) return true;
      cur = rig.warps[cur].parent;
    }
    return false;
  };

  // Count descendant meshes of each RuntimeRig warp so empty warps (e.g. unused WarpDepthFace) are pruned
  const rigWarpHasMesh = new Array<boolean>(rig.warps.length).fill(false);
  for (const m of rig.meshes) {
    let cur = m.parent;
    while (cur >= 0) {
      rigWarpHasMesh[cur] = true;
      cur = rig.warps[cur].parent;
    }
  }

  // Map head RuntimeRig warps -> clean 3x3 9-axis Authoring Warps
  const headAxes9 = compactAxes([
    makeAxis('ParamAngleX', HEAD_9AXIS_KEYS),
    makeAxis('ParamAngleY', HEAD_9AXIS_KEYS),
  ]);
  const headZAxisOnly = compactAxes([makeAxis('ParamAngleZ', HEAD_9AXIS_KEYS)]);

  const mapRigWarpPartKey = (wId: string): string => {
    if (wId === 'WarpEyeL' || wId === 'WarpEyeLInner') return 'eye_l_lid';
    if (wId === 'WarpEyeLMid' || wId === 'WarpEyeLOuter') return 'eye_l_pupil';
    if (wId === 'WarpEyeR' || wId === 'WarpEyeRInner') return 'eye_r_lid';
    if (wId === 'WarpEyeRMid' || wId === 'WarpEyeROuter') return 'eye_r_pupil';
    if (wId === 'WarpMouth') return 'mouth';
    if (wId === 'WarpDepthHead' || wId === 'WarpDepthFace' || wId === 'WarpNose3D' || wId.startsWith('WarpBrow')) return 'face';
    if (wId === 'WarpHairCrown') return 'occipital';
    if (wId === 'WarpFrontHairMaster' || wId === 'WarpDepthFront' || wId === 'WarpFrontThickness' || wId.startsWith('WarpBangs') || wId.startsWith('WarpSideHair') || wId.startsWith('WarpHairpin')) return 'front_hair';
    if (wId === 'WarpBunnyEarL') return 'ear_l';
    if (wId === 'WarpBunnyEarR') return 'ear_r';
    if (wId === 'WarpTwinTailL') return 'twintail_l';
    if (wId === 'WarpTwinTailR') return 'twintail_r';
    if (wId === 'WarpDepthBack' || wId.startsWith('WarpBackHairLong')) return 'back_hair';
    if (wId === 'WarpHalo' || wId === 'WarpHeadpiece') return 'headwear';
    return 'head';
  };

  const gridSizeForHeadWarp = (wId: string): [number, number] => {
    if (wId === 'WarpNose3D') return [5, 5];
    if (wId.startsWith('WarpBrow') || wId.startsWith('WarpHairpin')) return [7, 6];
    if (wId.includes('Inner') || wId.includes('Mid') || wId.includes('Outer')) return [6, 6];
    if (wId === 'WarpEyeL' || wId === 'WarpEyeR' || wId === 'WarpMouth' || wId === 'WarpHalo') return [9, 9];
    if (wId === 'WarpDepthHead') return [16, 18];
    if (wId === 'WarpFrontHairMaster' || wId === 'WarpDepthFront' || wId === 'WarpFrontThickness') return [14, 16];
    if (wId === 'WarpDepthBack' || wId.startsWith('WarpBackHairLong') || wId.startsWith('WarpTwinTail')) return [12, 18];
    return [10, 12];
  };

  const authorHeadWarpByRigIdx = new Map<number, number>();
  const ensureHeadWarp = (rwIdx: number): number => {
    if (rwIdx === headRollRigIdx) return headBodyXYIdx;
    const cached = authorHeadWarpByRigIdx.get(rwIdx);
    if (cached !== undefined) return cached;
    const rw = rig.warps[rwIdx];
    let parentAuthorIdx = rw.parent >= 0 && isHeadRigWarp(rw.parent) ? ensureHeadWarp(rw.parent) : headBodyXYIdx;
    const partKey = mapRigWarpPartKey(rw.id);
    const cnName = humanizeRigWarpName(rw.id);

    // Long hanging hair gets a dedicated 1-param `*-Z轴` gravity counter-drape parent under `头-身体九轴`
    const isLongHangingHair =
      (rw.id === 'WarpDepthBack' || rw.id.startsWith('WarpBackHairLong') || rw.id.startsWith('WarpTwinTail')) &&
      parentAuthorIdx === headBodyXYIdx &&
      headZAxisOnly.length > 0;
    if (isLongHangingHair) {
      const zName = cnName.replace(/-九轴$/, '-Z轴');
      parentAuthorIdx = addWarp({
        idStr: `${rw.id}_Z`,
        localName: zName,
        partKey,
        parentIndex: headBodyXYIdx,
        cols: 8,
        rows: 14,
        axes: headZAxisOnly,
        evalCanvasPoint: (cx, cy, st) => {
          const az = st.ParamAngleZ ?? 0;
          if (Math.abs(az) < 1e-5 || headRollRigIdx < 0) return [cx, cy];
          return gt.evalPointUnderRigWarp(headRollRigIdx, cx, cy, { ParamAngleZ: az });
        },
      });
    }

    const [cols, rows] = gridSizeForHeadWarp(rw.id);
    const created = addWarp({
      idStr: rw.id,
      localName: cnName,
      partKey,
      parentIndex: parentAuthorIdx,
      cols,
      rows,
      axes: headAxes9,
      evalCanvasPoint: (cx, cy, st) => {
        const ax = st.ParamAngleX ?? 0;
        const ay = st.ParamAngleY ?? 0;
        if (Math.abs(ax) < 1e-5 && Math.abs(ay) < 1e-5) return [cx, cy];
        return gt.evalPointUnderRigWarp(rwIdx, cx, cy, { ParamAngleX: ax, ParamAngleY: ay });
      },
    });
    authorHeadWarpByRigIdx.set(rwIdx, created);
    return created;
  };

  for (let i = 0; i < rig.warps.length; i++) {
    if (i !== headRollRigIdx && isHeadRigWarp(i) && rigWarpHasMesh[i]) {
      ensureHeadWarp(i);
    }
  }

  // 2c. Body & True Nested FK Limb Subtree under `呼吸平面 -> 躯干总控`
  const bodyZAxis = compactAxes([makeAxis('ParamBodyAngleZ', BODY_Z_KEYS)]);
  const bodyXYAxes = compactAxes([
    makeAxis('ParamBodyAngleX', BODY_X_KEYS),
    makeAxis('ParamBodyAngleY', BODY_Y_KEYS),
  ]);

  const torsoRootIdx = addWarp({
    idStr: 'WarpTorsoRoot',
    localName: '躯干总控',
    partKey: 'body',
    parentIndex: breathWarpIdx,
    cols: 4,
    rows: 4,
    axes: [],
    evalCanvasPoint: (cx, cy) => [cx, cy],
  });

  // Neck (`脖子-Z轴 -> 脖子-九轴`)
  let neckAuthorIdx = torsoRootIdx;
  if (neckRigIdx >= 0 && rigWarpHasMesh[neckRigIdx]) {
    const neckZ = addWarp({
      idStr: 'WarpNeckZ',
      localName: '脖子-Z轴',
      partKey: 'neck',
      parentIndex: torsoRootIdx,
      cols: 6,
      rows: 8,
      axes: headZAxisOnly,
      evalCanvasPoint: (cx, cy, st) => {
        const az = st.ParamAngleZ ?? 0;
        if (Math.abs(az) < 1e-5) return [cx, cy];
        return gt.evalPointUnderRigWarp(neckRigIdx, cx, cy, { ParamAngleZ: az });
      },
    });
    neckAuthorIdx = addWarp({
      idStr: 'WarpNeckXY',
      localName: '脖子-九轴',
      partKey: 'neck',
      parentIndex: neckZ,
      cols: 8,
      rows: 10,
      axes: headAxes9,
      evalCanvasPoint: (cx, cy, st) => {
        const ax = st.ParamAngleX ?? 0;
        const ay = st.ParamAngleY ?? 0;
        if (Math.abs(ax) < 1e-5 && Math.abs(ay) < 1e-5) return [cx, cy];
        return gt.evalPointUnderRigWarp(neckRigIdx, cx, cy, { ParamAngleX: ax, ParamAngleY: ay });
      },
    });
  }

  // Main Torso (`身体-Z轴 -> 身体-九轴`)
  let mainBodyXYIdx = torsoRootIdx;
  if (bodyRigIdx >= 0) {
    const mainBodyZIdx = addWarp({
      idStr: 'WarpBodyZ',
      localName: '身体-Z轴',
      partKey: 'torso',
      parentIndex: torsoRootIdx,
      cols: 10,
      rows: 16,
      axes: bodyZAxis,
      evalCanvasPoint: (cx, cy, st) => {
        const bz = st.ParamBodyAngleZ ?? 0;
        if (Math.abs(bz) < 1e-5) return [cx, cy];
        return gt.evalPointUnderRigWarp(bodyRigIdx, cx, cy, { ParamBodyAngleZ: bz });
      },
    });
    mainBodyXYIdx = addWarp({
      idStr: 'WarpBodyXY',
      localName: '身体-九轴',
      partKey: 'torso',
      parentIndex: mainBodyZIdx,
      cols: 12,
      rows: 18,
      axes: bodyXYAxes,
      evalCanvasPoint: (cx, cy, st) => {
        const bx = st.ParamBodyAngleX ?? 0;
        const by = st.ParamBodyAngleY ?? 0;
        if (Math.abs(bx) < 1e-5 && Math.abs(by) < 1e-5) return [cx, cy];
        return gt.evalPointUnderRigWarp(bodyRigIdx, cx, cy, { ParamBodyAngleX: bx, ParamBodyAngleY: by });
      },
    });
  }

  // Cloth sub-warps under `身体-九轴`
  const clothWarpSpecs: Array<[string, string, string, number, number]> = [
    ['WarpBodyChest', '胸部-九轴', 'upper_cloth', 10, 12],
    ['WarpBodyOuter', '上身外层-九轴', 'upper_cloth', 10, 12],
    ['WarpBodyBack', '后侧服饰-九轴', 'upper_cloth', 10, 12],
    ['WarpBodySkirt', '裙子-九轴', 'skirt', 12, 14],
  ];
  const clothAuthorByRigIdx = new Map<number, number>();
  for (const [rigId, cnName, partKey, cols, rows] of clothWarpSpecs) {
    const rwIdx = rigWarpIdx.get(rigId);
    if (rwIdx !== undefined && rigWarpHasMesh[rwIdx]) {
      clothAuthorByRigIdx.set(
        rwIdx,
        addWarp({
          idStr: rigId,
          localName: cnName,
          partKey,
          parentIndex: mainBodyXYIdx,
          cols,
          rows,
          axes: bodyXYAxes,
          evalCanvasPoint: (cx, cy, st) => {
            const bx = st.ParamBodyAngleX ?? 0;
            const by = st.ParamBodyAngleY ?? 0;
            if (Math.abs(bx) < 1e-5 && Math.abs(by) < 1e-5) return [cx, cy];
            return gt.evalPointUnderRigWarp(rwIdx, cx, cy, { ParamBodyAngleX: bx, ParamBodyAngleY: by });
          },
        })
      );
    }
  }

  // Rigid body ornaments (`WarpBodyRigid*` -> `配饰-Z轴 -> 配饰-九轴`, 2x2 rigid under `躯干总控`)
  const rigidAuthorByRigIdx = new Map<number, number>();
  rig.warps.forEach((rw, rwIdx) => {
    if (!rw.id.startsWith('WarpBodyRigid') || !rigWarpHasMesh[rwIdx]) return;
    const firstMeshIdx = rig.meshes.findIndex((m) => m.parent === rwIdx);
    const meshName = firstMeshIdx >= 0 ? resolveMeshDisplayName(firstMeshIdx).replace(/\(.*\)$/, '') : rw.id;
    const partKey = firstMeshIdx >= 0 ? classifyMeshPartKey(firstMeshIdx) : 'upper_cloth';
    const rzIdx = addWarp({
      idStr: `${rw.id}_Z`,
      localName: `${meshName}-Z轴`,
      partKey,
      parentIndex: torsoRootIdx,
      cols: 2,
      rows: 2,
      axes: bodyZAxis,
      evalCanvasPoint: (cx, cy, st) => {
        const bz = st.ParamBodyAngleZ ?? 0;
        return Math.abs(bz) < 1e-5 ? [cx, cy] : gt.evalPointUnderRigWarp(rwIdx, cx, cy, { ParamBodyAngleZ: bz });
      },
    });
    const rxyIdx = addWarp({
      idStr: rw.id,
      localName: `${meshName}-九轴`,
      partKey,
      parentIndex: rzIdx,
      cols: 2,
      rows: 2,
      axes: bodyXYAxes,
      evalCanvasPoint: (cx, cy, st) => {
        const bx = st.ParamBodyAngleX ?? 0;
        const by = st.ParamBodyAngleY ?? 0;
        return Math.abs(bx) < 1e-5 && Math.abs(by) < 1e-5
          ? [cx, cy]
          : gt.evalPointUnderRigWarp(rwIdx, cx, cy, { ParamBodyAngleX: bx, ParamBodyAngleY: by });
      },
    });
    rigidAuthorByRigIdx.set(rwIdx, rxyIdx);
  });

  // True Nested FK Arm Chains (`左臂-Z轴 -> 左臂-九轴 -> 左大臂 -> 左小臂 -> 左手` & Right Arm)
  const buildFkArmChain = (side: 'L' | 'R') => {
    const cnSide = side === 'L' ? '左' : '右';
    const partKey = side === 'L' ? 'arm_l' : 'arm_r';
    const upperRig = rigWarpIdx.get(`WarpArmUpper${side}`);
    const foreRig = rigWarpIdx.get(`WarpArmForearm${side}`);
    const handRig = rigWarpIdx.get(`WarpHand${side}`);
    const leadRig = upperRig ?? foreRig ?? handRig;
    if (leadRig === undefined) return;
    if (![upperRig, foreRig, handRig].some((idx) => idx !== undefined && rigWarpHasMesh[idx])) return;

    const armZ = addWarp({
      idStr: `WarpArm${side}_Z`,
      localName: `${cnSide}臂-Z轴`,
      partKey,
      parentIndex: torsoRootIdx,
      cols: 2,
      rows: 2,
      axes: bodyZAxis,
      evalCanvasPoint: (cx, cy, st) => {
        const bz = st.ParamBodyAngleZ ?? 0;
        return Math.abs(bz) < 1e-5 ? [cx, cy] : gt.evalPointUnderRigWarp(leadRig, cx, cy, { ParamBodyAngleZ: bz });
      },
    });
    const armXY = addWarp({
      idStr: `WarpArm${side}_XY`,
      localName: `${cnSide}臂-九轴`,
      partKey,
      parentIndex: armZ,
      cols: 2,
      rows: 2,
      axes: bodyXYAxes,
      evalCanvasPoint: (cx, cy, st) => {
        const bx = st.ParamBodyAngleX ?? 0;
        const by = st.ParamBodyAngleY ?? 0;
        return Math.abs(bx) < 1e-5 && Math.abs(by) < 1e-5
          ? [cx, cy]
          : gt.evalPointUnderRigWarp(leadRig, cx, cy, { ParamBodyAngleX: bx, ParamBodyAngleY: by });
      },
    });

    let curParent = armXY;
    if (upperRig !== undefined && rigWarpHasMesh[upperRig]) {
      curParent = addWarp({
        idStr: `WarpArmUpper${side}`,
        localName: `${cnSide}大臂`,
        partKey,
        parentIndex: curParent,
        cols: 2,
        rows: 2,
        axes: [],
        evalCanvasPoint: (cx, cy) => [cx, cy],
      });
      rigidAuthorByRigIdx.set(upperRig, curParent);
    }
    if (foreRig !== undefined && rigWarpHasMesh[foreRig]) {
      curParent = addWarp({
        idStr: `WarpArmForearm${side}`,
        localName: `${cnSide}小臂`,
        partKey,
        parentIndex: curParent,
        cols: 2,
        rows: 2,
        axes: foreRig !== leadRig ? bodyXYAxes : [],
        evalCanvasPoint: (cx, cy, st) => {
          const bx = st.ParamBodyAngleX ?? 0;
          const by = st.ParamBodyAngleY ?? 0;
          return Math.abs(bx) < 1e-5 && Math.abs(by) < 1e-5
            ? [cx, cy]
            : gt.evalPointUnderRigWarp(foreRig, cx, cy, { ParamBodyAngleX: bx, ParamBodyAngleY: by });
        },
      });
      rigidAuthorByRigIdx.set(foreRig, curParent);
    }
    if (handRig !== undefined && rigWarpHasMesh[handRig]) {
      curParent = addWarp({
        idStr: `WarpHand${side}`,
        localName: `${cnSide}手`,
        partKey,
        parentIndex: curParent,
        cols: 2,
        rows: 2,
        axes: handRig !== foreRig && handRig !== leadRig ? bodyXYAxes : [],
        evalCanvasPoint: (cx, cy, st) => {
          const bx = st.ParamBodyAngleX ?? 0;
          const by = st.ParamBodyAngleY ?? 0;
          return Math.abs(bx) < 1e-5 && Math.abs(by) < 1e-5
            ? [cx, cy]
            : gt.evalPointUnderRigWarp(handRig, cx, cy, { ParamBodyAngleX: bx, ParamBodyAngleY: by });
        },
      });
      rigidAuthorByRigIdx.set(handRig, curParent);
    }
  };
  buildFkArmChain('L');
  buildFkArmChain('R');

  // Legs (`左腿-Z轴 -> 左腿-九轴`, `右腿-Z轴 -> 右腿-九轴`)
  for (const side of ['L', 'R'] as const) {
    const legRig = rigWarpIdx.get(`WarpLeg${side}`);
    if (legRig === undefined || !rigWarpHasMesh[legRig]) continue;
    const cnSide = side === 'L' ? '左' : '右';
    const lz = addWarp({
      idStr: `WarpLeg${side}_Z`,
      localName: `${cnSide}腿-Z轴`,
      partKey: 'legs',
      parentIndex: torsoRootIdx,
      cols: 2,
      rows: 2,
      axes: bodyZAxis,
      evalCanvasPoint: (cx, cy, st) => {
        const bz = st.ParamBodyAngleZ ?? 0;
        return Math.abs(bz) < 1e-5 ? [cx, cy] : gt.evalPointUnderRigWarp(legRig, cx, cy, { ParamBodyAngleZ: bz });
      },
    });
    const lxy = addWarp({
      idStr: `WarpLeg${side}_XY`,
      localName: `${cnSide}腿-九轴`,
      partKey: 'legs',
      parentIndex: lz,
      cols: 2,
      rows: 2,
      axes: compactAxes([makeAxis('ParamBodyAngleX', BODY_X_KEYS)]),
      evalCanvasPoint: (cx, cy, st) => {
        const bx = st.ParamBodyAngleX ?? 0;
        return Math.abs(bx) < 1e-5 ? [cx, cy] : gt.evalPointUnderRigWarp(legRig, cx, cy, { ParamBodyAngleX: bx });
      },
    });
    rigidAuthorByRigIdx.set(legRig, lxy);
  }

  // Resolve base Authoring Deformer for any RuntimeRig mesh
  const resolveBaseDeformerForMesh = (m: ArtMesh): number => {
    if (m.parent < 0) return breathWarpIdx;
    if (m.parent === neckRigIdx) return neckAuthorIdx;
    if (m.parent === bodyRigIdx) return mainBodyXYIdx;
    if (clothAuthorByRigIdx.has(m.parent)) return clothAuthorByRigIdx.get(m.parent)!;
    if (rigidAuthorByRigIdx.has(m.parent)) return rigidAuthorByRigIdx.get(m.parent)!;
    if (authorHeadWarpByRigIdx.has(m.parent)) return authorHeadWarpByRigIdx.get(m.parent)!;
    // Fallback for any other custom warp
    const rw = rig.warps[m.parent];
    const fallback = addWarp({
      idStr: rw.id,
      localName: humanizeRigWarpName(rw.id),
      partKey: 'torso',
      parentIndex: torsoRootIdx,
      cols: Math.min(14, Math.max(2, rw.columns)),
      rows: Math.min(18, Math.max(2, rw.rows)),
      axes: bodyXYAxes,
      evalCanvasPoint: (cx, cy, st) => gt.evalPointUnderRigWarp(m.parent, cx, cy, st),
    });
    rigidAuthorByRigIdx.set(m.parent, fallback);
    return fallback;
  };

  // 3. Decouple Mesh Parameters onto Dedicated Leaf Warps (Toggles, Eyeball XY, Physics Sway)
  //    Guarantees `<= 2` parameters on EVERY Deformer and EVERY ArtMesh!
  const toggleWarpCache = new Map<string, number>();
  const eyeballWarpCache = new Map<string, number>();
  const swayWarpCache = new Map<string, number>();
  const authorMeshes: AuthoringMeshNode[] = [];

  for (let mIdx = 0; mIdx < rig.meshes.length; mIdx++) {
    const m = rig.meshes[mIdx];
    const displayName = resolveMeshDisplayName(mIdx);
    const partKey = classifyMeshPartKey(mIdx);
    const cxCenter = (meshRestBoxes[mIdx].x0 + meshRestBoxes[mIdx].x1) * 0.5;
    const isViewerLeft = cxCenter < midX;

    let parentDefIdx = resolveBaseDeformerForMesh(m);

    // Map viewer-left eye/brow to ParamEyeL* / ParamBrowLY and viewer-right to ParamEyeR* / ParamBrowRY (matching `艾朵.cmo3`)
    const authorToRigAxisId = new Map<string, string>();
    const mapRigAxisToAuthorId = (rigAxisId: string): string => {
      if (rigAxisId === 'ParamEyeLOpen' || rigAxisId === 'ParamEyeROpen') {
        const target = isViewerLeft ? 'ParamEyeLOpen' : 'ParamEyeROpen';
        authorToRigAxisId.set(target, rigAxisId);
        return target;
      }
      if (rigAxisId === 'ParamEyeLSmile' || rigAxisId === 'ParamEyeRSmile') {
        const target = isViewerLeft ? 'ParamEyeLSmile' : 'ParamEyeRSmile';
        authorToRigAxisId.set(target, rigAxisId);
        return target;
      }
      if (rigAxisId === 'ParamBrowLY' || rigAxisId === 'ParamBrowRY') {
        const target = isViewerLeft ? 'ParamBrowLY' : 'ParamBrowRY';
        authorToRigAxisId.set(target, rigAxisId);
        return target;
      }
      authorToRigAxisId.set(rigAxisId, rigAxisId);
      return rigAxisId;
    };

    const toRigState = (authorSt: ParamState): ParamState => {
      const out: Record<string, number> = {};
      for (const [k, v] of Object.entries(authorSt)) {
        out[authorToRigAxisId.get(k) ?? k] = v;
      }
      return out;
    };

    // Separate m.axes into: (a) opacity toggle axes, (b) eyeball XY, (c) physics sway, (d) remaining mesh axes
    const toggleAxes: Parameter[] = [];
    const eyeballAxes: Parameter[] = [];
    const eyePhysAxes: Parameter[] = [];
    const swayAxes: Parameter[] = [];
    const meshKeepAxes: Parameter[] = [];

    const hasDynamicDrawOrder = Boolean(
      m.drawOrder && m.drawOrder.length > 1 && new Set(m.drawOrder.map((d) => Math.round(d))).size > 1
    );

    for (const ax of m.axes) {
      const isBinaryToggle =
        ax.keys.length === 2 &&
        ax.keys[0] === 0 &&
        ax.keys[1] === 1 &&
        (ax.id.startsWith('ParamToggle') || ax.id === 'ParamExprCry' || ax.id === 'ParamExprSmug');
      if (isBinaryToggle) {
        toggleAxes.push(ax);
      } else if (ax.id === 'ParamEyeBallX' || ax.id === 'ParamEyeBallY') {
        eyeballAxes.push(ax);
      } else if (ax.id === 'ParamEyePhysics') {
        eyePhysAxes.push(ax);
      } else if (SWAY_PARAM_IDS.has(ax.id)) {
        swayAxes.push(ax);
      } else if (ax.id === 'ParamAngleX' && !hasDynamicDrawOrder) {
        // AngleX was only attached for unused drawOrder; skip
      } else {
        meshKeepAxes.push(ax);
      }
    }

    // 3a. Wrap binary opacity toggles (both show-on-1 and hide-on-1 mutual exclusion!) into normalized 1-param Switch Warps
    let visibleToggleState: ParamState = {};
    let visibleBaseOp = blendScalarsAtState(m.axes, m.opacity, {}, 1.0);
    if (toggleAxes.length > 0) {
      visibleBaseOp = -1;
      const combos = 1 << toggleAxes.length;
      for (let mask = 0; mask < combos; mask++) {
        const probe: Record<string, number> = {};
        for (let bi = 0; bi < toggleAxes.length; bi++) {
          probe[toggleAxes[bi].id] = (mask >> bi) & 1;
        }
        const op = blendScalarsAtState(m.axes, m.opacity, probe, 1.0);
        if (op > visibleBaseOp + 1e-5) {
          visibleBaseOp = op;
          visibleToggleState = probe;
        }
      }
      if (visibleBaseOp < 0) visibleBaseOp = 1.0;
    }

    for (const tAx of toggleAxes) {
      if (visibleBaseOp <= 1e-4) continue;
      const rawOp0 = blendScalarsAtState(m.axes, m.opacity, { ...visibleToggleState, [tAx.id]: 0 }, 1.0);
      const rawOp1 = blendScalarsAtState(m.axes, m.opacity, { ...visibleToggleState, [tAx.id]: 1 }, 1.0);
      const op0 = Math.max(0, Math.min(1, rawOp0 / visibleBaseOp));
      const op1 = Math.max(0, Math.min(1, rawOp1 / visibleBaseOp));
      if (Math.abs(op0 - op1) < 1e-3) continue;
      const cacheKey = `${parentDefIdx}|${partKey}|${tAx.id}|${op0.toFixed(2)}_${op1.toFixed(2)}`;
      let swIdx = toggleWarpCache.get(cacheKey);
      if (swIdx === undefined) {
        const axSpec = makeAxis(tAx.id, [0, 1]);
        if (axSpec) {
          const tLabel =
            layers[mIdx]?.part.toggleLabel ||
            (tAx.id === 'ParamExprCry' ? '哭泣' : tAx.id === 'ParamExprSmug' ? '嘲笑' : displayName.replace(/\(.*\)$/, ''));
          const suffix = op0 > op1 ? '互斥隐藏' : '开关';
          swIdx = addWarp({
            idStr: `WarpSwitch_${tAx.id}_${parentDefIdx}`,
            localName: `${tLabel}-${suffix}`,
            partKey,
            parentIndex: parentDefIdx,
            cols: 4,
            rows: 4,
            axes: [axSpec],
            evalCanvasPoint: (cx, cy) => [cx, cy],
            evalOpacity: (st) => ((st[tAx.id] ?? tAx.initial) >= 0.5 ? op1 : op0),
          });
          toggleWarpCache.set(cacheKey, swIdx);
        }
      }
      if (swIdx !== undefined) parentDefIdx = swIdx;
    }

    // Read base Canvas rest vertices of this mesh
    const restVerts = gt.restMeshCanvasPositions[mIdx];

    // Helper: fit affine translation + scale delta of `mIdx` at `rigState` relative to default `{}`
    const evalMeshAffinePoint = (cx: number, cy: number, rigSt: ParamState): [number, number] => {
      const targetVerts = gt.evalMeshCanvas(mIdx, rigSt);
      const n = restVerts.length >> 1;
      if (n === 0) return [cx, cy];
      let rCx = 0, rCy = 0, tCx = 0, tCy = 0;
      for (let i = 0; i < restVerts.length; i += 2) {
        rCx += restVerts[i]; rCy += restVerts[i + 1];
        tCx += targetVerts[i]; tCy += targetVerts[i + 1];
      }
      rCx /= n; rCy /= n; tCx /= n; tCy /= n;
      let varX = 0, varY = 0, covX = 0, covY = 0;
      for (let i = 0; i < restVerts.length; i += 2) {
        const dx0 = restVerts[i] - rCx;
        const dy0 = restVerts[i + 1] - rCy;
        varX += dx0 * dx0;
        varY += dy0 * dy0;
        covX += dx0 * (targetVerts[i] - tCx);
        covY += dy0 * (targetVerts[i + 1] - tCy);
      }
      const sx = varX > 1e-3 ? covX / varX : 1;
      const sy = varY > 1e-3 ? covY / varY : 1;
      return [tCx + (cx - rCx) * sx, tCy + (cy - rCy) * sy];
    };

    // 3b. Eyeball XY Warp (`左眼瞳XY` / `右眼瞳XY`, 2 params: ParamEyeBallX x ParamEyeBallY)
    if (eyeballAxes.length > 0) {
      const cacheKey = `${parentDefIdx}|${isViewerLeft ? 'L' : 'R'}`;
      let ebIdx = eyeballWarpCache.get(cacheKey);
      if (ebIdx === undefined) {
        const specs = compactAxes(eyeballAxes.slice(0, 2).map((a) => makeAxis(a.id, [-1, 0, 1])));
        ebIdx = addWarp({
          idStr: `WarpEyeballXY_${isViewerLeft ? 'L' : 'R'}_${parentDefIdx}`,
          localName: `${isViewerLeft ? '左' : '右'}眼瞳XY`,
          partKey,
          parentIndex: parentDefIdx,
          cols: 6,
          rows: 6,
          axes: specs,
          evalCanvasPoint: (cx, cy, st) => {
            const ex = st.ParamEyeBallX ?? 0;
            const ey = st.ParamEyeBallY ?? 0;
            if (Math.abs(ex) < 1e-5 && Math.abs(ey) < 1e-5) return [cx, cy];
            return evalMeshAffinePoint(cx, cy, { ParamEyeBallX: ex, ParamEyeBallY: ey });
          },
        });
        eyeballWarpCache.set(cacheKey, ebIdx);
      }
      parentDefIdx = ebIdx;
    }

    // 3c. Eye Jelly Physics Warp (`左高光-物理` / `右高光-物理`, 1 param: ParamEyePhysics)
    if (eyePhysAxes.length > 0) {
      const pSpec = makeAxis('ParamEyePhysics', [-1, 0, 1]);
      if (pSpec) {
        parentDefIdx = addWarp({
          idStr: `WarpEyePhys_${mIdx}`,
          localName: `${displayName}-物理`,
          partKey,
          parentIndex: parentDefIdx,
          cols: 4,
          rows: 4,
          axes: [pSpec],
          evalCanvasPoint: (cx, cy, st) => {
            const ep = st.ParamEyePhysics ?? 0;
            if (Math.abs(ep) < 1e-5) return [cx, cy];
            return evalMeshAffinePoint(cx, cy, { ParamEyePhysics: ep });
          },
        });
      }
    }

    // 3d. Hair / Ear / Skirt Physics Sway Child Warp (`<= 2` sway params)
    if (swayAxes.length > 0) {
      const chosenSway = swayAxes.slice(0, 2);
      const swaySig = chosenSway.map((a) => a.id).join('+');
      const physW = (layers[mIdx]?.part.physicsWeight ?? 0.5).toFixed(2);
      const cacheKey = `${parentDefIdx}|${partKey}|${swaySig}|${physW}`;
      let swWarpIdx = swayWarpCache.get(cacheKey);
      if (swWarpIdx === undefined) {
        const specs = compactAxes(chosenSway.map((a) => makeAxis(a.id, [-1, 0, 1])));
        const box0 = meshRestBoxes[mIdx];
        const yTop = box0.y0;
        const ySpan = Math.max(16, box0.y1 - box0.y0);

        // Measure bottom-tip sway displacement from ground-truth mesh vertices
        swWarpIdx = addWarp({
          idStr: `WarpSway_${mIdx}`,
          localName: `${displayName.replace(/\(.*\)$/, '')}-飘动`,
          partKey,
          parentIndex: parentDefIdx,
          cols: 8,
          rows: 12,
          axes: specs,
          evalCanvasPoint: (cx, cy, st) => {
            let active = false;
            const query: Record<string, number> = {};
            for (const s of specs) {
              const val = st[s.id] ?? 0;
              if (Math.abs(val) > 1e-5) active = true;
              query[s.id] = val;
            }
            if (!active) return [cx, cy];
            const targetVerts = gt.evalMeshCanvas(mIdx, query);
            // Smooth inverse-distance weighted interpolation from mesh vertex sway field
            let wSum = 0, dxSum = 0, dySum = 0;
            for (let i = 0; i < restVerts.length; i += 2) {
              const rx = restVerts[i], ry = restVerts[i + 1];
              const d2 = (cx - rx) * (cx - rx) + (cy - ry) * (cy - ry) + 64;
              const w = 1 / d2;
              wSum += w;
              dxSum += (targetVerts[i] - rx) * w;
              dySum += (targetVerts[i + 1] - ry) * w;
            }
            if (wSum <= 0) return [cx, cy];
            const depthT = Math.max(0, Math.min(1.25, (cy - yTop) / ySpan));
            const rootLock = depthT < 0.05 ? depthT / 0.05 : 1;
            return [cx + (dxSum / wSum) * rootLock, cy + (dySum / wSum) * rootLock];
          },
        });
        swayWarpCache.set(cacheKey, swWarpIdx);
      }
      parentDefIdx = swWarpIdx;
    }

    // 3e. Finalize ArtMesh axes (`<= 2` parameters!)
    // Check if remaining meshKeepAxes actually deform vertices or drawOrder/opacity!
    let finalMeshAxes: AxisSpec[] = [];
    if (meshKeepAxes.length > 0) {
      const candidateAxes = compactAxes(
        meshKeepAxes.slice(0, 2).map((a) => makeAxis(mapRigAxisToAuthorId(a.id), a.keys))
      );
      const testStates = enumerateStates(candidateAxes, rig.parameters);
      let maxDeltaPx = 0;
      let hasOpDiff = false;
      const baseOp = blendScalarsAtState(m.axes, m.opacity, visibleToggleState, visibleBaseOp);
      for (const st of testStates) {
        const rigSt = toRigState(st);
        const verts = gt.evalMeshCanvas(mIdx, rigSt);
        for (let k = 0; k < verts.length; k++) {
          const d = Math.abs(verts[k] - restVerts[k]);
          if (d > maxDeltaPx) maxDeltaPx = d;
        }
        const op = blendScalarsAtState(m.axes, m.opacity, { ...visibleToggleState, ...rigSt }, visibleBaseOp);
        if (Math.abs(op - baseOp) > 1e-3) hasOpDiff = true;
      }
      if (maxDeltaPx > 0.25 || hasOpDiff || hasDynamicDrawOrder) {
        finalMeshAxes = candidateAxes;
      }
    } else if (hasDynamicDrawOrder) {
      const axOrder = makeAxis('ParamAngleX', m.axes.find((a) => a.id === 'ParamAngleX')?.keys ?? [-30, -3, 0, 3, 30]);
      if (axOrder) finalMeshAxes = [axOrder];
    }

    authorMeshes.push({
      meshIndex: mIdx,
      idStr: sanitizeAsciiId(`ArtMesh${m.id}`, 'ArtMesh'),
      localName: displayName,
      partKey,
      parentDeformerIndex: parentDefIdx,
      axes: finalMeshAxes,
      visibleToggleState,
      visibleBaseOp,
      rigQueryStateForAuthorState: toRigState,
      localFrames: [],
      opacities: [],
      drawOrders: [],
    });
  }

  // 4. Prune Any Unused Deformers (with zero descendant meshes) & Remap Indices Cleanly
  const defUsed = new Array<boolean>(deformers.length).fill(false);
  for (const am of authorMeshes) {
    let cur = am.parentDeformerIndex;
    while (cur >= 0) {
      defUsed[cur] = true;
      cur = deformers[cur].parentIndex;
    }
  }
  const oldToNewDef = new Array<number>(deformers.length).fill(-1);
  const activeDeformers: AuthoringDeformer[] = [];
  for (let i = 0; i < deformers.length; i++) {
    if (!defUsed[i]) continue;
    oldToNewDef[i] = activeDeformers.length;
    activeDeformers.push(deformers[i]);
  }
  for (const d of activeDeformers) {
    if (d.parentIndex >= 0) d.parentIndex = oldToNewDef[d.parentIndex];
  }
  for (const am of authorMeshes) {
    if (am.parentDeformerIndex >= 0) am.parentDeformerIndex = oldToNewDef[am.parentDeformerIndex];
  }

  // 5. Compute Tight Concentric Rest Bounding Boxes Bottom-Up!
  //    Every child mesh/deformer sits cleanly inside [0.04..0.96] of its parent Warp!
  const defDirectBox: Box2D[] = activeDeformers.map(() => emptyBox());
  for (const am of authorMeshes) {
    if (am.parentDeformerIndex >= 0) {
      defDirectBox[am.parentDeformerIndex] = unionBox(
        defDirectBox[am.parentDeformerIndex],
        padBox(meshRestBoxes[am.meshIndex], 10, 10)
      );
    }
  }

  // Topological order (parents always have smaller index than children, but sort explicitly to be 100% safe)
  const topoOrder: number[] = [];
  const visited = new Uint8Array(activeDeformers.length);
  const visitDef = (idx: number) => {
    if (idx < 0 || visited[idx]) return;
    if (activeDeformers[idx].parentIndex >= 0) visitDef(activeDeformers[idx].parentIndex);
    visited[idx] = 1;
    topoOrder.push(idx);
  };
  for (let i = 0; i < activeDeformers.length; i++) visitDef(i);

  for (let k = topoOrder.length - 1; k >= 0; k--) {
    const idx = topoOrder[k];
    const d = activeDeformers[idx];
    const box = defDirectBox[idx];
    if (d.kind === 'warp') {
      const spanX = Number.isFinite(box.x0) ? box.x1 - box.x0 : 64;
      const spanY = Number.isFinite(box.y0) ? box.y1 - box.y0 : 64;
      const padX = Math.max(8, spanX * 0.045);
      const padY = Math.max(8, spanY * 0.045);
      d.restBox = padBox(box, padX, padY);
      if (d.parentIndex >= 0) {
        defDirectBox[d.parentIndex] = unionBox(defDirectBox[d.parentIndex], d.restBox);
      }
    } else if (d.parentIndex >= 0) {
      const pivotBox: Box2D = {
        x0: d.pivotCanvasX - 16,
        y0: d.pivotCanvasY - 16,
        x1: d.pivotCanvasX + 16,
        y1: d.pivotCanvasY + 16,
      };
      defDirectBox[d.parentIndex] = unionBox(defDirectBox[d.parentIndex], unionBox(box, pivotBox));
    }
  }

  // 6. Synthesize Exact Top-Down Deformer & Mesh Keyforms!
  // Forward evaluator through finalized ancestor localFrames/forms (handles Warp + Rotation ancestors exactly!)
  const evalLiveDeformerPointToCanvas = (defIdx: number, lu: number, lv: number, state: ParamState): [number, number] => {
    if (defIdx < 0) return [lu, lv];
    const d = activeDeformers[defIdx];
    if (d.kind === 'warp') {
      const blendedLocal = new Float32Array(d.localFrames[0].length);
      for (const [fi, w] of evalStateIndexWeights(d.axes, rig.parameters, state)) {
        const f = d.localFrames[fi] ?? d.localFrames[0];
        for (let i = 0; i < blendedLocal.length; i++) blendedLocal[i] += f[i] * w;
      }
      const [pu, pv] = sampleBilinearGrid(blendedLocal, d.cols, d.rows, lu, lv);
      return evalLiveDeformerPointToCanvas(d.parentIndex, pu, pv, state);
    }
    let ox = 0, oy = 0, angleDeg = 0, scale = 0;
    for (const [fi, w] of evalStateIndexWeights(d.axes, rig.parameters, state)) {
      const f = d.forms[fi] ?? d.forms[0];
      ox += f.originX * w;
      oy += f.originY * w;
      angleDeg += f.angleDeg * w;
      scale += f.scale * w;
    }
    const [pivCanvasX, pivCanvasY] = evalLiveDeformerPointToCanvas(d.parentIndex, ox, oy, state);
    const rad = (angleDeg * Math.PI) / 180;
    const cos = Math.cos(rad) * scale;
    const sin = Math.sin(rad) * scale;
    return [pivCanvasX + lu * cos - lv * sin, pivCanvasY + lu * sin + lv * cos];
  };

  const evalLiveAuthorCanvasGrid = (defIdx: number, state: ParamState): Float32Array => {
    const d = activeDeformers[defIdx];
    if (d.kind !== 'warp') return new Float32Array(0);
    const blendedLocal = new Float32Array(d.localFrames[0].length);
    for (const [fi, w] of evalStateIndexWeights(d.axes, rig.parameters, state)) {
      const f = d.localFrames[fi] ?? d.localFrames[0];
      for (let i = 0; i < blendedLocal.length; i++) blendedLocal[i] += f[i] * w;
    }
    if (d.parentIndex < 0) return blendedLocal;
    const out = new Float32Array(blendedLocal.length);
    for (let i = 0; i < blendedLocal.length; i += 2) {
      const [cx, cy] = evalLiveDeformerPointToCanvas(d.parentIndex, blendedLocal[i], blendedLocal[i + 1], state);
      out[i] = cx;
      out[i + 1] = cy;
    }
    return out;
  };

  const mapCanvasToParentLocal = (parentIdx: number, cx: number, cy: number, state: ParamState): [number, number] => {
    if (parentIdx < 0) return [cx, cy];
    const p = activeDeformers[parentIdx];
    if (p.kind === 'warp') {
      const pCanvasGrid = evalLiveAuthorCanvasGrid(parentIdx, state);
      return invertBilinearGrid(pCanvasGrid, p.cols, p.rows, cx, cy);
    }
    let ox = 0, oy = 0, angleDeg = 0, scale = 0;
    for (const [fi, w] of evalStateIndexWeights(p.axes, rig.parameters, state)) {
      const f = p.forms[fi] ?? p.forms[0];
      ox += f.originX * w;
      oy += f.originY * w;
      angleDeg += f.angleDeg * w;
      scale += f.scale * w;
    }
    const [pivotX, pivotY] = evalLiveDeformerPointToCanvas(p.parentIndex, ox, oy, state);
    const invScale = Math.abs(scale) > 1e-6 ? 1 / scale : 1;
    const rad = (angleDeg * Math.PI) / 180;
    const cos = Math.cos(rad) * invScale;
    const sin = Math.sin(rad) * invScale;
    const dx = cx - pivotX;
    const dy = cy - pivotY;
    return [dx * cos + dy * sin, -dx * sin + dy * cos];
  };

  for (const defIdx of topoOrder) {
    const d = activeDeformers[defIdx];
    const states = enumerateStates(d.axes, rig.parameters);
    if (d.kind === 'rotation') {
      d.forms = states.map((st) => {
        const az = st.ParamAngleZ ?? 0;
        const angleDeg = (az / 30) * d.maxDeg;
        const [ox, oy] = mapCanvasToParentLocal(d.parentIndex, d.pivotCanvasX, d.pivotCanvasY, st);
        const [pwX, pwY] = evalLiveDeformerPointToCanvas(d.parentIndex, ox, oy, st);
        return { originX: ox, originY: oy, angleDeg, scale: 1.0, pivotWorldX: pwX, pivotWorldY: pwY };
      });
      continue;
    }

    const { x0, y0, x1, y1 } = d.restBox;
    const ptCount = (d.cols + 1) * (d.rows + 1);
    d.canvasFrames = [];
    d.localFrames = [];
    d.opacities = [];

    for (const st of states) {
      const cFrame = new Float32Array(ptCount * 2);
      const lFrame = new Float32Array(ptCount * 2);
      let k = 0;
      for (let r = 0; r <= d.rows; r++) {
        const ry = y0 + (r / d.rows) * (y1 - y0);
        for (let c = 0; c <= d.cols; c++) {
          const rx = x0 + (c / d.cols) * (x1 - x0);
          // Notice: if d and its parent share axes (e.g. FrontHairMaster -> SideHairL on AngleX/Y),
          // d.evalCanvasPoint already returns the FULL target Canvas position from RuntimeRig!
          // If d's axes are disjoint from its ancestors (the common orthogonal case), ancestors are at rest
          // and d.evalCanvasPoint also returns the exact target Canvas position!
          const [tx, ty] = d.evalCanvasPoint(rx, ry, st);
          cFrame[k] = tx;
          cFrame[k + 1] = ty;
          const [lu, lv] = mapCanvasToParentLocal(d.parentIndex, tx, ty, st);
          lFrame[k] = lu;
          lFrame[k + 1] = lv;
          k += 2;
        }
      }
      d.canvasFrames.push(cFrame);
      d.localFrames.push(lFrame);
      d.opacities.push(d.evalOpacity ? d.evalOpacity(st) : 1.0);
    }
  }

  // Synthesize ArtMesh keyforms inside their tightly wrapped parent deformer
  for (const am of authorMeshes) {
    const m = rig.meshes[am.meshIndex];
    const restVerts = gt.restMeshCanvasPositions[am.meshIndex];
    const states = enumerateStates(am.axes, rig.parameters);
    const hasOnlyDrawOrder =
      am.axes.length === 1 &&
      am.axes[0].id === 'ParamAngleX' &&
      Boolean(m.drawOrder && m.drawOrder.length > 1);

    am.localFrames = [];
    am.opacities = [];
    am.drawOrders = [];

    for (const st of states) {
      const rigSt = am.rigQueryStateForAuthorState(st);
      // For pure DrawOrder-retreat meshes (e.g. side_hair / twin_tail / bunny_ear), vertex deformation
      // on AngleX is already driven by their parent 9-axis Warp, so the mesh keeps its rest local coords!
      const targetCanvas = hasOnlyDrawOrder ? restVerts : gt.evalMeshCanvas(am.meshIndex, rigSt);
      const parentMapState = hasOnlyDrawOrder ? {} : st;
      const local = new Float32Array(targetCanvas.length);
      for (let i = 0; i < targetCanvas.length; i += 2) {
        const [lu, lv] = mapCanvasToParentLocal(
          am.parentDeformerIndex,
          targetCanvas[i],
          targetCanvas[i + 1],
          parentMapState
        );
        local[i] = lu;
        local[i + 1] = lv;
      }
      am.localFrames.push(local);

      // Pin binary toggles already extracted onto Switch Warps to their visible baseline when sampling remaining mesh opacity
      am.opacities.push(
        am.axes.length === 0
          ? am.visibleBaseOp
          : blendScalarsAtState(m.axes, m.opacity, { ...am.visibleToggleState, ...rigSt }, am.visibleBaseOp)
      );
      const baseOrd = 100 + am.meshIndex;
      am.drawOrders.push(
        m.drawOrder ? Math.round(blendScalarsAtState(m.axes, m.drawOrder, rigSt, baseOrd)) : baseOrd
      );
    }
  }

  // 7. Attach Active Deformers & Meshes to Semantic Part Folders and Prune Empty Parts
  activeDeformers.forEach((d, idx) => {
    const p = partMap.get(d.partKey) ?? partMap.get('root')!;
    p.childDeformerIndices.push(idx);
  });
  authorMeshes.forEach((am, idx) => {
    const p = partMap.get(am.partKey) ?? partMap.get('root')!;
    p.childMeshIndices.push(idx);
  });

  const partHasContent = new Map<string, boolean>();
  const checkPartContent = (key: string): boolean => {
    const node = partMap.get(key)!;
    let ok = node.childDeformerIndices.length > 0 || node.childMeshIndices.length > 0;
    const keptSubParts: string[] = [];
    for (const ck of node.childPartKeys) {
      if (checkPartContent(ck)) {
        keptSubParts.push(ck);
        ok = true;
      }
    }
    node.childPartKeys = keptSubParts;
    if (key === 'root') ok = true;
    partHasContent.set(key, ok);
    return ok;
  };
  checkPartContent('root');

  const orderedParts: AuthoringPartNode[] = [];
  const collectParts = (key: string) => {
    if (!partHasContent.get(key)) return;
    const node = partMap.get(key)!;
    orderedParts.push(node);
    for (const ck of node.childPartKeys) collectParts(ck);
  };
  collectParts('root');

  // 8. Build Collapsible Parameter Groups (`头部九轴`, `五官表情`, `身体九轴`, `物理飘动`, `按键与表情开关`)
  const groupDefs: Array<{ idStr: string; name: string; test: (id: string) => boolean }> = [
    { idStr: 'ParamGroupHead', name: '头部九轴', test: (id) => /^ParamAngle[XYZ]$/.test(id) },
    {
      idStr: 'ParamGroupFace',
      name: '五官与视线',
      test: (id) => /^Param(Eye|Brow|Mouth|Cheek)/.test(id) && id !== 'ParamEyePhysics',
    },
    { idStr: 'ParamGroupBody', name: '身体九轴与呼吸', test: (id) => /^Param(BodyAngle|Breath)/.test(id) },
    {
      idStr: 'ParamGroupPhysics',
      name: '物理飘动',
      test: (id) => SWAY_PARAM_IDS.has(id) || id === 'ParamEyePhysics',
    },
    { idStr: 'ParamGroupToggles', name: '按键与表情开关', test: () => true },
  ];
  const assignedParams = new Set<number>();
  const paramGroups: AuthoringParamGroup[] = [];
  for (const gd of groupDefs) {
    const indices: number[] = [];
    rig.parameters.forEach((p, idx) => {
      if (!assignedParams.has(idx) && gd.test(p.id)) {
        assignedParams.add(idx);
        indices.push(idx);
      }
    });
    if (indices.length > 0) paramGroups.push({ idStr: gd.idStr, name: gd.name, paramIndices: indices });
  }

  return {
    scene: {
      parts: orderedParts,
      rootPartIndex: 0,
      deformers: activeDeformers,
      meshes: authorMeshes,
      paramGroups,
    },
    gt,
  };
}

// ============================================================================
// Cubism `main.xml` Serializer
// ============================================================================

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
  bezierExt2Guid: RefId;
  bezierExt3Guid: RefId;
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
  modelName: string,
  landmarks?: AvatarLandmarks
): Uint8Array {
  const lm = normalizeLandmarks(landmarks);
  const { scene, gt } = buildAuthoringScene(rig, layers, lm);

  const nextUuid = makeUuidFactory(0x7c3e9a21);
  let nextRef = 0;
  const alloc = (): RefId => nextRef++;
  const allocGrid = (axisCount: number, formCount: number): GridPlan => ({
    grid: alloc(),
    bindings: Array.from({ length: axisCount }, () => alloc()),
    forms: Array.from({ length: Math.max(1, formCount) }, () => alloc()),
  });

  const rootParamGroupGuid = alloc();
  const rootParamGroupSource = alloc();
  const rootParamGroupIdRef = alloc();
  const paramGroupPlans = scene.paramGroups.map(() => ({
    guid: alloc(),
    idRef: alloc(),
  }));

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

  const partPlans: PartPlan[] = scene.parts.map(() => ({
    guid: alloc(),
    source: alloc(),
    grid: allocGrid(0, 1),
  }));
  const partIdxByKey = new Map<string, number>();
  scene.parts.forEach((p, idx) => partIdxByKey.set(p.key, idx));

  const deformerPlans: DeformerPlan[] = scene.deformers.map((d) => ({
    guid: alloc(),
    source: alloc(),
    grid: allocGrid(
      d.axes.length,
      d.kind === 'warp' ? d.localFrames.length : d.forms.length
    ),
    bezierExt2Guid: alloc(),
    bezierExt3Guid: alloc(),
  }));

  const meshPlans: MeshPlan[] = scene.meshes.map((am) => ({
    guid: alloc(),
    source: alloc(),
    grid: allocGrid(am.axes.length, am.localFrames.length),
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
  toggleLabels.set('ParamExprCry', toggleLabels.get('ParamExprCry') ?? '哭泣表情');
  toggleLabels.set('ParamExprSmug', toggleLabels.get('ParamExprSmug') ?? '嘲笑表情');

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
  const writeLabelColor = () => {
    xml.start('CLabelColor', [['xs.n', 'labelColor'], ['customizedColorInt', -1]]);
    xml.empty('CLabelColorType', [['xs.n', 'labelType'], ['v', 'UNDEFINED']]);
    xml.end('CLabelColor');
  };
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

  const writeGrid = (gridPlan: GridPlan, axes: readonly AxisSpec[], desc: string) => {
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
      startShared('KeyformBindingSource', gridPlan.bindings[bi]);
      ref('KeyformGridSource', '_gridSource', gridPlan.grid);
      ref('CParameterGuid', 'parameterGuid', paramPlans[axis.paramIdx].guid);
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

  // 1. Common Identifiers & Parameter Group GUIDs
  writeGuid('CParameterGroupGuid', rootParamGroupGuid, PARAMETER_GROUP_ROOT_UUID, 'Root Parameter Group');
  emptyShared('CParameterGroupId', rootParamGroupIdRef, [['idstr', 'ParamGroupRoot']]);
  scene.paramGroups.forEach((pg, gi) => {
    writeGuid('CParameterGroupGuid', paramGroupPlans[gi].guid, nextUuid(), pg.name);
    emptyShared('CParameterGroupId', paramGroupPlans[gi].idRef, [['idstr', pg.idStr]]);
  });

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

  startShared('CParameterGroup', rootParamGroupSource);
  xml.text('s', [['xs.n', 'name']], 'Root Parameter Group');
  xml.empty('s', [['xs.n', 'description']]);
  xml.text('b', [['xs.n', 'folderIsOpened']], 'false');
  ref('CParameterGroupGuid', 'guid', rootParamGroupGuid);
  xml.empty('null', [['xs.n', 'parentGroupGuid']]);
  xml.start('carray_list', [['xs.n', '_childGuids'], ['count', scene.paramGroups.length]]);
  for (let gi = 0; gi < scene.paramGroups.length; gi++) {
    refAnon('CParameterGroupGuid', paramGroupPlans[gi].guid);
  }
  xml.end('carray_list');
  ref('CParameterGroupId', 'id', rootParamGroupIdRef);
  writeLabelColor();
  xml.end('CParameterGroup');

  scene.parts.forEach((p, idx) => {
    writeGuid('CPartGuid', partPlans[idx].guid, nextUuid(), p.idStr);
    partPlans[idx].grid.forms.forEach((f, fi) => writeGuid('CFormGuid', f, nextUuid(), `${p.idStr} keyform ${fi}`));
  });

  scene.deformers.forEach((d, idx) => {
    const dp = deformerPlans[idx];
    writeGuid('CDeformerGuid', dp.guid, nextUuid(), d.idStr);
    if (d.kind === 'warp') {
      writeGuid('CExtensionGuid', dp.bezierExt2Guid, nextUuid(), `${d.idStr} bezier2`);
      writeGuid('CExtensionGuid', dp.bezierExt3Guid, nextUuid(), `${d.idStr} bezier3`);
    }
    dp.grid.forms.forEach((f, fi) => writeGuid('CFormGuid', f, nextUuid(), `${d.idStr} keyform ${fi}`));
  });

  scene.meshes.forEach((am, idx) => {
    const mp = meshPlans[idx];
    writeGuid('CDrawableGuid', mp.guid, nextUuid(), am.idStr);
    writeGuid('GEditableMeshGuid', mp.editableMeshGuid, nextUuid(), am.idStr);
    writeGuid('CExtensionGuid', mp.editableExtGuid, nextUuid(), `${am.idStr} editable mesh`);
    writeGuid('CExtensionGuid', mp.generatorExtGuid, nextUuid(), `${am.idStr} mesh generator`);
    writeGuid('CExtensionGuid', mp.textureExtGuid, nextUuid(), `${am.idStr} texture input`);
    mp.grid.forms.forEach((f, fi) => writeGuid('CFormGuid', f, nextUuid(), `${am.idStr} keyform ${fi}`));
  });

  // 2. Semantic Nested Parts (`CPartSource`)
  scene.parts.forEach((p, idx) => {
    const pPlan = partPlans[idx];
    const parentPartGuid = p.parentKey ? (partPlans[partIdxByKey.get(p.parentKey) ?? 0]?.guid ?? null) : null;
    writeGrid(pPlan.grid, [], p.idStr);

    const children: Array<readonly [string, RefId]> = [
      ...p.childPartKeys
        .map((ck) => partIdxByKey.get(ck))
        .filter((ci): ci is number => ci !== undefined)
        .map((ci) => ['CPartGuid', partPlans[ci].guid] as const),
      ...p.childDeformerIndices.map((di) => ['CDeformerGuid', deformerPlans[di].guid] as const),
      ...p.childMeshIndices.map((mi) => ['CDrawableGuid', meshPlans[mi].guid] as const),
    ];

    startShared('CPartSource', pPlan.source);
    startParamControllable(p.localName, parentPartGuid, pPlan.grid.grid);
    xml.empty('carray_list', [['xs.n', '_extensions'], ['count', 0]]);
    xml.empty('null', [['xs.n', 'internalColor_direct_argb']]);
    writeLabelColor();
    xml.end('ACParameterControllableSource');
    ref('CPartGuid', 'guid', pPlan.guid);
    xml.empty('CPartId', [['xs.n', 'id'], ['idstr', p.idStr]]);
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
      xml.text('i', [['xs.n', 'drawOrder']], String(Math.round(p.drawOrder)));
      xml.end('CPartForm');
    }
    xml.end('carray_list');
    xml.end('CPartSource');
  });

  // 3. Deformers (`CWarpDeformerSource` + `CRotationDeformerSource`)
  scene.deformers.forEach((d, idx) => {
    const dPlan = deformerPlans[idx];
    const isCanvas = d.parentIndex < 0;
    const ownerPartIdx = partIdxByKey.get(d.partKey) ?? 0;
    const targetDefGuid = d.parentIndex >= 0 ? deformerPlans[d.parentIndex].guid : rootDeformerGuid;

    writeGrid(dPlan.grid, d.axes, d.idStr);

    if (d.kind === 'rotation') {
      startShared('CRotationDeformerSource', dPlan.source);
      xml.start('ACDeformerSource', [['xs.n', 'super']]);
      startParamControllable(d.localName, partPlans[ownerPartIdx].guid, dPlan.grid.grid);
      xml.empty('carray_list', [['xs.n', '_extensions'], ['count', 0]]);
      xml.empty('null', [['xs.n', 'internalColor_direct_argb']]);
      writeLabelColor();
      xml.end('ACParameterControllableSource');
      ref('CDeformerGuid', 'guid', dPlan.guid);
      xml.empty('CDeformerId', [['xs.n', 'id'], ['idstr', d.idStr]]);
      ref('CDeformerGuid', 'targetDeformerGuid', targetDefGuid);
      xml.end('ACDeformerSource');

      xml.text('b', [['xs.n', 'useBoneUi_testImpl']], 'true');
      xml.start('carray_list', [['xs.n', 'keyforms'], ['count', dPlan.grid.forms.length]]);
      for (let fi = 0; fi < dPlan.grid.forms.length; fi++) {
        const f = d.forms[fi] ?? d.forms[0];
        xml.start('CRotationDeformerForm', [
          ['angle', fmtFloat(f.angleDeg)],
          ['originX', fmtFloat(f.originX)],
          ['originY', fmtFloat(f.originY)],
          ['scale', fmtFloat(f.scale)],
          ['isReflectX', 'false'],
          ['isReflectY', 'false'],
        ]);
        xml.start('ACDeformerForm', [['xs.n', 'super']]);
        writeFormHeader(dPlan.grid.forms[fi], 'CRotationDeformerSource', dPlan.source);
        xml.text('f', [['xs.n', 'opacity']], '1.0');
        writeColor('multiplyColor', 1, 1, 1);
        writeColor('screenColor', 0, 0, 0);
        ref('CoordType', 'coordType', isCanvas ? canvasCoordType : coordType);
        xml.end('ACDeformerForm');
        xml.end('CRotationDeformerForm');
      }
      xml.end('carray_list');
      xml.text('f', [['xs.n', 'handleLengthOnCanvas']], '160.0');
      xml.text('f', [['xs.n', 'circleRadiusOnCanvas']], '54.0');
      xml.text('f', [['xs.n', 'baseAngle']], '0.0');
      xml.end('CRotationDeformerSource');
      return;
    }

    startShared('CWarpDeformerSource', dPlan.source);
    xml.start('ACDeformerSource', [['xs.n', 'super']]);
    startParamControllable(d.localName, partPlans[ownerPartIdx].guid, dPlan.grid.grid);
    xml.start('carray_list', [['xs.n', '_extensions'], ['count', 2]]);
    for (const [extGuid, level, bDiv] of [
      [dPlan.bezierExt2Guid, 2, 2],
      [dPlan.bezierExt3Guid, 3, 1],
    ] as const) {
      xml.start('CWarpDeformerBezierExtension');
      xml.start('ACExtension', [['xs.n', 'super']]);
      ref('CExtensionGuid', 'guid', extGuid);
      ref('CWarpDeformerSource', '_owner', dPlan.source);
      xml.end('ACExtension');
      xml.text('i', [['xs.n', 'editLevel']], String(level));
      xml.text('i', [['xs.n', 'bezierCol']], String(Math.min(d.cols, bDiv)));
      xml.text('i', [['xs.n', 'bezierRow']], String(Math.min(d.rows, bDiv)));
      xml.end('CWarpDeformerBezierExtension');
    }
    xml.end('carray_list');
    xml.empty('null', [['xs.n', 'internalColor_direct_argb']]);
    xml.empty('null', [['xs.n', 'internalColor_indirect_argb']]);
    writeLabelColor();
    xml.end('ACParameterControllableSource');
    ref('CDeformerGuid', 'guid', dPlan.guid);
    xml.empty('CDeformerId', [['xs.n', 'id'], ['idstr', d.idStr]]);
    ref('CDeformerGuid', 'targetDeformerGuid', targetDefGuid);
    xml.end('ACDeformerSource');

    xml.text('i', [['xs.n', 'col']], String(d.cols));
    xml.text('i', [['xs.n', 'row']], String(d.rows));
    xml.text('b', [['xs.n', 'isQuadTransform']], 'false');
    xml.start('carray_list', [['xs.n', 'keyforms'], ['count', dPlan.grid.forms.length]]);
    for (let fi = 0; fi < dPlan.grid.forms.length; fi++) {
      const frame = d.localFrames[fi] ?? d.localFrames[0];
      const op = d.opacities[fi] ?? 1.0;
      xml.start('CWarpDeformerForm');
      xml.start('ACDeformerForm', [['xs.n', 'super']]);
      writeFormHeader(dPlan.grid.forms[fi], 'CWarpDeformerSource', dPlan.source);
      xml.text('f', [['xs.n', 'opacity']], fmtFloat(op));
      writeColor('multiplyColor', 1, 1, 1);
      writeColor('screenColor', 0, 0, 0);
      ref('CoordType', 'coordType', isCanvas ? canvasCoordType : coordType);
      xml.end('ACDeformerForm');
      xml.text('float-array', [['xs.n', 'positions'], ['count', frame.length]], fmtFloatArray(frame));
      xml.end('CWarpDeformerForm');
    }
    xml.end('carray_list');
    xml.end('CWarpDeformerSource');
  });

  // 4. ArtMeshes (`CArtMeshSource`)
  scene.meshes.forEach((am, idx) => {
    const m = rig.meshes[am.meshIndex];
    const mPlan = meshPlans[idx];
    const page = pagePlans[m.texture] ?? pagePlans[0];
    const tex = textures[m.texture] ?? textures[0];
    const canvasPos = gt.restMeshCanvasPositions[am.meshIndex];
    const atlasToCanvas = fitPageToCanvas(m.uv, canvasPos, tex.width, tex.height);
    const isCanvas = am.parentDeformerIndex < 0;
    const ownerPartIdx = partIdxByKey.get(am.partKey) ?? 0;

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
    writeGrid(mPlan.grid, am.axes, am.idStr);

    // 4c. CArtMeshSource
    const edges = extractTriangleEdges(m.indices);
    const pointCount = canvasPos.length >> 1;
    startShared('CArtMeshSource', mPlan.source);
    xml.start('ACDrawableSource', [['xs.n', 'super']]);
    startParamControllable(am.localName, partPlans[ownerPartIdx].guid, mPlan.grid.grid);
    xml.start('carray_list', [['xs.n', '_extensions'], ['count', 3]]);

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
    writeLabelColor();
    xml.end('ACParameterControllableSource');

    xml.empty('CDrawableId', [['xs.n', 'id'], ['idstr', am.idStr]]);
    ref('CDrawableGuid', 'guid', mPlan.guid);
    ref(
      'CDeformerGuid',
      'targetDeformerGuid',
      am.parentDeformerIndex >= 0 ? deformerPlans[am.parentDeformerIndex].guid : rootDeformerGuid
    );

    const hasValidMask = m.mask >= 0 && m.mask < meshPlans.length;
    xml.start('carray_list', [['xs.n', 'clipGuidList'], ['count', hasValidMask ? 1 : 0]]);
    if (hasValidMask) refAnon('CDrawableGuid', meshPlans[m.mask].guid);
    xml.end('carray_list');
    xml.text('b', [['xs.n', 'invertClippingMask']], 'false');
    xml.end('ACDrawableSource');

    xml.text('int-array', [['xs.n', 'indices'], ['count', m.indices.length]], m.indices.join(' '));

    xml.start('carray_list', [['xs.n', 'keyforms'], ['count', mPlan.grid.forms.length]]);
    for (let fi = 0; fi < mPlan.grid.forms.length; fi++) {
      const frame = am.localFrames[fi] ?? am.localFrames[0];
      const op = am.opacities[fi] ?? 1;
      const ord = am.drawOrders[fi] ?? 100 + idx;
      xml.start('CArtMeshForm');
      xml.start('ACDrawableForm', [['xs.n', 'super']]);
      writeFormHeader(mPlan.grid.forms[fi], 'CArtMeshSource', mPlan.source);
      xml.text('i', [['xs.n', 'drawOrder']], String(Math.round(ord)));
      xml.text('f', [['xs.n', 'opacity']], fmtFloat(op));
      writeColor('multiplyColor', 1, 1, 1);
      writeColor('screenColor', 0, 0, 0);
      ref('CoordType', 'coordType', isCanvas ? canvasCoordType : coordType);
      xml.end('ACDrawableForm');
      xml.text('float-array', [['xs.n', 'positions'], ['count', frame.length]], fmtFloatArray(frame));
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

  const filterValueDefs: ReadonlyArray<readonly [string, RefId | null, string | null]> = [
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
  filterValueDefs.forEach(([vName, vRef, inlineId], i) => {
    startShared('FilterValue', filterValues[i]);
    xml.text('s', [['xs.n', 'name']], vName);
    if (vRef !== null) {
      ref('FilterValueId', 'id', vRef);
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

    emptyShared('FilterInstanceId', page.filterInstanceIds[0], [['idstr', `filter0_${pIdx}`]]);
    emptyShared('FilterInstanceId', page.filterInstanceIds[1], [['idstr', `filter1_${pIdx}`]]);
    startShared('FilterOutputValueConnector', page.filterOutput);
    xml.empty('AValueConnector', [['xs.n', 'super']]);
    ref('FilterInstance', 'instance', page.filterInstances[0]);
    ref('FilterValueId', 'id', filterValueIds[0]);
    ref('FilterValue', 'valueDef', filterValues[0]);
    xml.end('FilterOutputValueConnector');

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

    startShared('ModelImageFilterSet', page.filterSet);
    xml.start('FilterSet', [['xs.n', 'super']]);
    xml.start('linked_map', [['xs.n', 'filterMap'], ['count', 2]]);
    for (const i of [0, 1] as const) {
      xml.start('entry');
      ref('FilterInstanceId', 'key', page.filterInstanceIds[i]);
      ref('FilterInstance', 'value', page.filterInstances[i]);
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
  for (const p of pagePlans) refAnon('CLayer', p.layer);
  xml.end('carray_list');
  xml.end('ACLayerGroup');
  xml.empty('null', [['xs.n', 'layerIdentifier']]);
  xml.end('CLayerGroup');

  const psdName = 'prismrig_atlas.psd';
  startShared('CLayeredImage', layeredImage);
  xml.text('s', [['xs.n', 'name']], psdName);
  xml.empty('s', [['xs.n', 'memo']]);
  xml.text('i', [['xs.n', 'width']], String(Math.max(1, Math.round(rig.width))));
  xml.text('i', [['xs.n', 'height']], String(Math.max(1, Math.round(rig.height))));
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
  for (const p of pagePlans) refAnon('CLayer', p.layer);
  xml.end('carray_list');
  xml.end('LayerSet');
  xml.empty('null', [['xs.n', 'icon16']]);
  xml.empty('null', [['xs.n', 'icon64']]);
  xml.end('CLayeredImage');

  startShared('CModelImageGroup', imageGroup);
  xml.empty('s', [['xs.n', 'memo']]);
  xml.text('s', [['xs.n', 'groupName']], 'prismrig_atlas');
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

  // 6. Main Document (`CModelSource`)
  const parentGroupGuidByParamIdx = new Map<number, RefId>();
  scene.paramGroups.forEach((pg, gi) => {
    for (const pIdx of pg.paramIndices) parentGroupGuidByParamIdx.set(pIdx, paramGroupPlans[gi].guid);
  });

  xml.start('main');
  xml.start('CModelSource', [['isDefaultKeyformLocked', 'false']]);
  ref('CModelGuid', 'guid', modelGuid);
  xml.text('s', [['xs.n', 'name']], modelName);
  xml.start('EditorEdition', [['xs.n', 'editorEdition']]);
  xml.text('i', [['xs.n', 'edition']], '15');
  xml.end('EditorEdition');

  xml.start('CImageCanvas', [['xs.n', 'canvas']]);
  xml.text('i', [['xs.n', 'pixelWidth']], String(Math.max(1, Math.round(rig.width))));
  xml.text('i', [['xs.n', 'pixelHeight']], String(Math.max(1, Math.round(rig.height))));
  xml.empty('CColor', [['xs.n', 'background']]);
  xml.end('CImageCanvas');

  xml.start('CParameterSourceSet', [['xs.n', 'parameterSourceSet']]);
  xml.start('carray_list', [['xs.n', '_sources'], ['count', rig.parameters.length]]);
  rig.parameters.forEach((p, idx) => {
    const pName =
      PARAM_DISPLAY_NAMES[p.id] ??
      toggleLabels.get(p.id) ??
      p.id.replace(/^ParamToggle/, '开关 ').replace(/^Param/, '');
    xml.start('CParameterSource');
    xml.text('i', [['xs.n', 'decimalPlaces']], '3');
    ref('CParameterGuid', 'guid', paramPlans[idx].guid);
    xml.text('f', [['xs.n', 'snapEpsilon']], '0.001');
    const pMin = Math.min(...p.keys, p.initial);
    const pMax = Math.max(...p.keys, p.initial);
    xml.text('f', [['xs.n', 'minValue']], fmtFloat(pMin));
    xml.text('f', [['xs.n', 'maxValue']], fmtFloat(pMax));
    xml.text('f', [['xs.n', 'defaultValue']], fmtFloat(p.initial));
    xml.text('b', [['xs.n', 'isRepeat']], 'false');
    xml.empty('CParameterId', [['xs.n', 'id'], ['idstr', p.id]]);
    xml.empty('Type', [['xs.n', 'paramType'], ['v', 'NORMAL']]);
    xml.text('s', [['xs.n', 'name']], pName);
    xml.empty('s', [['xs.n', 'description']]);
    const nextParamId = rig.parameters[idx + 1]?.id;
    const isCombinedXY =
      (p.id === 'ParamAngleX' && nextParamId === 'ParamAngleY') ||
      (p.id === 'ParamEyeBallX' && nextParamId === 'ParamEyeBallY') ||
      (p.id === 'ParamBodyAngleX' && nextParamId === 'ParamBodyAngleY');
    xml.text('b', [['xs.n', 'combined']], isCombinedXY ? 'true' : 'false');
    ref('CParameterGroupGuid', 'parentGroupGuid', parentGroupGuidByParamIdx.get(idx) ?? rootParamGroupGuid);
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
  for (const p of pagePlans) refAnon('CTextureAtlas', p.textureAtlas);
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
  scene.deformers.forEach((d, di) => {
    refAnon(d.kind === 'rotation' ? 'CRotationDeformerSource' : 'CWarpDeformerSource', deformerPlans[di].source);
  });
  xml.end('carray_list');
  xml.end('CDeformerSourceSet');

  xml.start('CAffecterSourceSet', [['xs.n', 'affecterSourceSet']]);
  xml.empty('carray_list', [['xs.n', '_sources'], ['count', 0]]);
  xml.end('CAffecterSourceSet');

  xml.start('CPartSourceSet', [['xs.n', 'partSourceSet']]);
  xml.start('carray_list', [['xs.n', '_sources'], ['count', partPlans.length]]);
  for (const pp of partPlans) refAnon('CPartSource', pp.source);
  xml.end('carray_list');
  xml.end('CPartSourceSet');

  ref('CPartSource', 'rootPart', partPlans[scene.rootPartIndex].source);

  xml.start('CParameterGroupSet', [['xs.n', 'parameterGroupSet']]);
  xml.start('carray_list', [['xs.n', '_groups'], ['count', scene.paramGroups.length + 1]]);
  refAnon('CParameterGroup', rootParamGroupSource);
  scene.paramGroups.forEach((pg, gi) => {
    xml.start('CParameterGroup');
    xml.text('s', [['xs.n', 'name']], pg.name);
    xml.empty('s', [['xs.n', 'description']]);
    xml.text('b', [['xs.n', 'folderIsOpened']], 'true');
    ref('CParameterGroupGuid', 'guid', paramGroupPlans[gi].guid);
    ref('CParameterGroupGuid', 'parentGroupGuid', rootParamGroupGuid);
    xml.start('carray_list', [['xs.n', '_childGuids'], ['count', pg.paramIndices.length]]);
    for (const pIdx of pg.paramIndices) refAnon('CParameterGuid', paramPlans[pIdx].guid);
    xml.end('carray_list');
    ref('CParameterGroupId', 'id', paramGroupPlans[gi].idRef);
    writeLabelColor();
    xml.end('CParameterGroup');
  });
  xml.end('carray_list');
  xml.end('CParameterGroupSet');

  xml.start('CModelInfo', [['xs.n', 'modelInfo']]);
  xml.text('f', [['xs.n', 'pixelsPerUnit']], fmtFloat(gt.ppu));
  xml.start('CPoint', [['xs.n', 'originInPixels']]);
  xml.text('i', [['xs.n', 'x']], String(Math.round(gt.originX)));
  xml.text('i', [['xs.n', 'y']], String(Math.round(gt.originY)));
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
  writeRawBytes([0x43, 0x41, 0x46, 0x46, 0, 0, 0, 0x2d, 0x2d, 0x2d, 0x2d, 0, 0, 0], false);
  dv.setInt32(pos, keyI32, false);
  pos += 4;
  pos += 8;
  out[pos++] = 127;
  out[pos++] = 127;
  pos += 2 + 2 + 2 + 8 + 4 + 8;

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
    out[pos++] = 1 ^ keyU8;
    out[pos++] = s.compByte ^ keyU8;
    pos += 8;
  }

  for (let i = 0; i < stored.length; i++) {
    const startPos = pos;
    const pOff = patchOffsets[i];
    dv.setUint32(pOff, (0 ^ keyHi32) >>> 0, false);
    dv.setUint32(pOff + 4, ((startPos >>> 0) ^ keyU32) >>> 0, false);
    writeRawBytes(stored[i].bytes, true);
  }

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

  const mainXmlBytes = generateCubismMainXml(rig, layers, textures, name, lm);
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
