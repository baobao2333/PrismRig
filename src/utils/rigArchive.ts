import JSZip from 'jszip';
import type {
  AvatarLandmarks,
  AvatarModel,
  HeadRigTuning,
  PartRole,
  Point2D,
  RectNorm,
  RigPart,
} from '../types/rig';
import { DEFAULT_PRESET_MODEL, isBuiltinPresetId } from '../engine/defaultPreset';

const VALID_ROLES = new Set<PartRole>([
  'back_hair',
  'animal_ear_l',
  'animal_ear_r',
  'skirt_back',
  'twin_tail_l',
  'twin_tail_r',
  'body_base',
  'leg_l',
  'leg_r',
  'neck',
  'arm_l',
  'arm_r',
  'arm_upper_l',
  'arm_forearm_l',
  'hand_l',
  'arm_upper_r',
  'arm_forearm_r',
  'hand_r',
  'outfit_inner',
  'outfit_outer',
  'body',
  'skirt_front',
  'head_base',
  'nose',
  'eye_sclera_l',
  'eye_sclera_r',
  'eye_iris_l',
  'eye_iris_r',
  'eye_l',
  'eye_r',
  'eye_l_pupil',
  'eye_r_pupil',
  'eye_highlight_inner_l',
  'eye_highlight_inner_r',
  'eye_highlight_outer_l',
  'eye_highlight_outer_r',
  'eye_lash_l',
  'eye_lash_r',
  'eye_closed',
  'eyebrows',
  'mouth_cavity',
  'mouth_teeth',
  'mouth_tongue',
  'mouth_lip_upper',
  'mouth_lip_lower',
  'mouth',
  'mouth_open',
  'hair_crown',
  'side_hair_l',
  'side_hair_r',
  'front_hair',
  'headpiece',
  'hairpin',
  'ahoge',
  'accessory',
  'custom',
]);

async function fetchBlob(url: string): Promise<Blob> {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`无法读取素材资源 (${res.status})`);
  }
  return res.blob();
}

function sanitizeFileSegment(name: string, fallback: string): string {
  const cleaned = (name || '')
    .trim()
    .replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || fallback;
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

/**
 * Populate a JSZip folder with a single KomaRig v1 model bundle:
 * - rig.model.json
 * - source.png
 * - parts/<zIndex>_<role>.png
 */
async function writeModelToZipFolder(folder: JSZip, model: AvatarModel): Promise<void> {
  const partsFolder = folder.folder('parts')!;
  const usedNames = new Set<string>();
  const manifestParts = [];

  const sortedParts = [...model.parts].sort((a, b) => a.zIndex - b.zIndex);
  for (let i = 0; i < sortedParts.length; i++) {
    const part = sortedParts[i];
    const baseName = `${String(part.zIndex).padStart(2, '0')}_${part.role}`;
    let filename = `${baseName}.png`;
    let suffix = 2;
    while (usedNames.has(filename)) {
      filename = `${baseName}_${suffix}.png`;
      suffix++;
    }
    usedNames.add(filename);

    const blob = await fetchBlob(part.imageUrl);
    partsFolder.file(filename, blob);

    manifestParts.push({
      id: part.id,
      name: part.name,
      role: part.role,
      file: `parts/${filename}`,
      zIndex: part.zIndex,
      depth: part.depth,
      pivot: part.pivot,
      bounds: part.bounds,
      followHead: part.followHead,
      physicsWeight: part.physicsWeight,
      meshCols: part.meshCols,
      meshRows: part.meshRows,
      opacity: part.opacity,
      visible: part.visible,
      source: part.source,
      ...(part.promptHint ? { promptHint: part.promptHint } : {}),
      ...(part.blendMode ? { blendMode: part.blendMode } : {}),
      ...(part.rigid ? { rigid: true } : {}),
      ...(part.toggleParam
        ? {
            toggleParam: part.toggleParam,
            toggleLabel: part.toggleLabel,
            toggleDefault: part.toggleDefault ?? 0,
          }
        : {}),
      ...(part.hideOnToggleParams?.length ? { hideOnToggleParams: part.hideOnToggleParams } : {}),
    });
  }

  if (model.sourceImageUrl) {
    try {
      const srcBlob = await fetchBlob(model.sourceImageUrl);
      folder.file('source.png', srcBlob);
    } catch {
      // optional source image
    }
  }

  const rigJson = {
    schema: 'komarig/v1',
    generator: 'KomaRig (codex-imagegen + Gemini Nano Banana 3)',
    id: model.id,
    name: model.name,
    width: model.width,
    height: model.height,
    createdWith: model.createdWith,
    createdAt: new Date(model.createdAt || Date.now()).toISOString(),
    ...(model.modelNote ? { modelNote: model.modelNote } : {}),
    ...(model.headTuning ? { headTuning: model.headTuning } : {}),
    landmarks: model.landmarks,
    parts: manifestParts,
  };

  folder.file('rig.model.json', JSON.stringify(rigJson, null, 2));
}

/**
 * Export a single rigged Live2D model as a KomaRig ZIP bundle.
 */
export async function exportRigBundleZip(model: AvatarModel): Promise<void> {
  const zip = new JSZip();
  await writeModelToZipFolder(zip, model);
  const content = await zip.generateAsync({ type: 'blob' });
  const safeName = sanitizeFileSegment(model.name, 'komarig_avatar');
  triggerBlobDownload(content, `${safeName}_parts.zip`);
}

/**
 * Export all history models into a single portable backup ZIP archive.
 */
export async function exportHistoryBackupZip(models: AvatarModel[]): Promise<void> {
  if (models.length === 0) {
    throw new Error('当前没有可导出的历史角色记录');
  }

  const zip = new JSZip();
  const modelsRoot = zip.folder('models')!;
  const manifestModels: Array<{ id: string; name: string; folder: string }> = [];

  for (let i = 0; i < models.length; i++) {
    const model = models[i];
    const folderName = `${String(i + 1).padStart(2, '0')}_${sanitizeFileSegment(model.name, 'avatar')}_${i + 1}`;
    const subFolder = modelsRoot.folder(folderName)!;
    await writeModelToZipFolder(subFolder, model);
    manifestModels.push({
      id: model.id,
      name: model.name,
      folder: `models/${folderName}`,
    });
  }

  const historyManifest = {
    schema: 'komarig-history/v1',
    generator: 'KomaRig',
    exportedAt: new Date().toISOString(),
    count: manifestModels.length,
    models: manifestModels,
  };
  zip.file('history.manifest.json', JSON.stringify(historyManifest, null, 2));

  const content = await zip.generateAsync({ type: 'blob' });
  const now = new Date();
  const stamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
    '_',
    String(now.getHours()).padStart(2, '0'),
    String(now.getMinutes()).padStart(2, '0'),
  ].join('');
  triggerBlobDownload(content, `komarig_history_${stamp}.zip`);
}

function asNumber(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function normalizePoint(raw: any, fallback: Point2D): Point2D {
  return {
    x: asNumber(raw?.x, fallback.x),
    y: asNumber(raw?.y, fallback.y),
  };
}

function normalizeRect(raw: any, fallback: RectNorm): RectNorm {
  return {
    x: asNumber(raw?.x, fallback.x),
    y: asNumber(raw?.y, fallback.y),
    w: asNumber(raw?.w, fallback.w),
    h: asNumber(raw?.h, fallback.h),
  };
}

export function normalizeLandmarks(raw: any): AvatarLandmarks {
  const d = DEFAULT_PRESET_MODEL.landmarks;
  return {
    headPivot: normalizePoint(raw?.headPivot, d.headPivot),
    headCenter: normalizePoint(raw?.headCenter, d.headCenter),
    faceRadius: {
      rx: asNumber(raw?.faceRadius?.rx, d.faceRadius.rx),
      ry: asNumber(raw?.faceRadius?.ry, d.faceRadius.ry),
    },
    leftEye: normalizeRect(raw?.leftEye, d.leftEye),
    rightEye: normalizeRect(raw?.rightEye, d.rightEye),
    mouth: normalizeRect(raw?.mouth, d.mouth),
    leftBrow: {
      x: asNumber(raw?.leftBrow?.x, d.leftBrow.x),
      y: asNumber(raw?.leftBrow?.y, d.leftBrow.y),
      w: asNumber(raw?.leftBrow?.w, d.leftBrow.w),
    },
    rightBrow: {
      x: asNumber(raw?.rightBrow?.x, d.rightBrow.x),
      y: asNumber(raw?.rightBrow?.y, d.rightBrow.y),
      w: asNumber(raw?.rightBrow?.w, d.rightBrow.w),
    },
    leftCheek: normalizePoint(raw?.leftCheek, d.leftCheek),
    rightCheek: normalizePoint(raw?.rightCheek, d.rightCheek),
    bustCenter: normalizeRect(raw?.bustCenter, d.bustCenter),
    hairRootL: normalizePoint(raw?.hairRootL, d.hairRootL),
    hairRootR: normalizePoint(raw?.hairRootR, d.hairRootR),
    bangsRoot: normalizePoint(raw?.bangsRoot, d.bangsRoot),
  };
}

export function normalizeHeadTuning(raw: any): HeadRigTuning | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const out: HeadRigTuning = {};
  if (typeof raw.faceTurnGain === 'number' && Number.isFinite(raw.faceTurnGain)) out.faceTurnGain = raw.faceTurnGain;
  if (typeof raw.chinLiftGain === 'number' && Number.isFinite(raw.chinLiftGain)) out.chinLiftGain = raw.chinLiftGain;
  if (typeof raw.chinDropGain === 'number' && Number.isFinite(raw.chinDropGain)) out.chinDropGain = raw.chinDropGain;
  if (typeof raw.featureParallaxGain === 'number' && Number.isFinite(raw.featureParallaxGain)) {
    out.featureParallaxGain = raw.featureParallaxGain;
  }
  if (typeof raw.sideHairFlipDeg === 'number' && Number.isFinite(raw.sideHairFlipDeg)) {
    out.sideHairFlipDeg = raw.sideHairFlipDeg;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function normalizeRole(raw: unknown): PartRole {
  return typeof raw === 'string' && VALID_ROLES.has(raw as PartRole)
    ? (raw as PartRole)
    : 'custom';
}

function normalizeSource(raw: unknown): RigPart['source'] {
  if (raw === 'nano-banana-3' || raw === 'local-smart' || raw === 'preset') {
    return raw;
  }
  return 'local-smart';
}

function normalizeCreatedAt(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

function joinZipPath(prefix: string, rel: string): string {
  const cleanRel = rel.replace(/^\.?\//, '');
  if (!prefix) return cleanRel;
  return `${prefix.replace(/\/+$/, '')}/${cleanRel}`;
}

function findEntryByFilename(zip: JSZip, targetName: string): { path: string; prefix: string } | null {
  const exact = zip.file(targetName);
  if (exact) return { path: exact.name, prefix: '' };

  // Also support archives that were re-zipped inside a single wrapper directory
  const candidates = Object.keys(zip.files)
    .filter((name) => {
      if (zip.files[name].dir) return false;
      if (name.startsWith('__MACOSX/')) return false;
      return name === targetName || name.endsWith(`/${targetName}`);
    })
    .sort((a, b) => a.split('/').length - b.split('/').length);

  if (candidates.length === 0) return null;
  const best = candidates[0];
  const idx = best.lastIndexOf('/');
  const prefix = idx >= 0 ? best.slice(0, idx + 1) : '';
  return { path: best, prefix };
}

async function readZipBlobUrl(zip: JSZip, fullPath: string, mimeFallback = 'image/png'): Promise<string | null> {
  const entry = zip.file(fullPath);
  if (!entry) return null;
  const rawBlob = await entry.async('blob');
  const typedBlob =
    rawBlob.type && rawBlob.type.startsWith('image/')
      ? rawBlob
      : new Blob([rawBlob], { type: mimeFallback });
  return URL.createObjectURL(typedBlob);
}

function deduplicatePartIds(parts: RigPart[]): RigPart[] {
  const seen = new Set<string>();
  return parts.map((part) => {
    let candidate = part.id;
    let suffix = 2;
    while (seen.has(candidate)) {
      candidate = `${part.id}_${suffix}`;
      suffix++;
    }
    seen.add(candidate);
    return candidate === part.id ? part : { ...part, id: candidate };
  });
}

async function parseSingleModelFromZip(
  zip: JSZip,
  prefix: string,
  fallbackName: string
): Promise<AvatarModel> {
  const manifestPath = joinZipPath(prefix, 'rig.model.json');
  const manifestEntry = zip.file(manifestPath);
  if (!manifestEntry) {
    throw new Error(`压缩包内缺少 ${manifestPath}`);
  }

  let rigJson: any;
  try {
    rigJson = JSON.parse(await manifestEntry.async('text'));
  } catch {
    throw new Error('rig.model.json 格式损坏，无法解析 JSON。');
  }

  if (!Array.isArray(rigJson?.parts) || rigJson.parts.length === 0) {
    throw new Error('rig.model.json 中未包含任何有效部件图层。');
  }

  const parts: RigPart[] = [];
  for (let i = 0; i < rigJson.parts.length; i++) {
    const rawPart = rigJson.parts[i];
    let imageUrl: string | null = null;

    if (typeof rawPart?.file === 'string' && rawPart.file.trim()) {
      imageUrl = await readZipBlobUrl(zip, joinZipPath(prefix, rawPart.file.trim()));
    }
    if (!imageUrl && typeof rawPart?.imageUrl === 'string' && rawPart.imageUrl.trim()) {
      imageUrl = rawPart.imageUrl.trim();
    }
    if (!imageUrl) continue;

    parts.push({
      id: typeof rawPart?.id === 'string' && rawPart.id.trim() ? rawPart.id.trim() : `part_${i}_${Date.now()}`,
      name: typeof rawPart?.name === 'string' && rawPart.name.trim() ? rawPart.name.trim() : `部件 ${i + 1}`,
      role: normalizeRole(rawPart?.role),
      imageUrl,
      zIndex: asNumber(rawPart?.zIndex, (i + 1) * 10),
      visible: typeof rawPart?.visible === 'boolean' ? rawPart.visible : true,
      opacity: asNumber(rawPart?.opacity, 1),
      depth: asNumber(rawPart?.depth, 0),
      pivot: normalizePoint(rawPart?.pivot, { x: 0.5, y: 0.5 }),
      bounds: normalizeRect(rawPart?.bounds, { x: 0, y: 0, w: 1, h: 1 }),
      meshCols: Math.max(4, Math.min(28, Math.round(asNumber(rawPart?.meshCols, 14)))),
      meshRows: Math.max(4, Math.min(28, Math.round(asNumber(rawPart?.meshRows, 14)))),
      physicsWeight: asNumber(rawPart?.physicsWeight, 0),
      followHead: asNumber(rawPart?.followHead, 1),
      source: normalizeSource(rawPart?.source),
      promptHint: typeof rawPart?.promptHint === 'string' ? rawPart.promptHint : undefined,
      blendMode:
        rawPart?.blendMode === 'multiply' || rawPart?.blendMode === 'additive' || rawPart?.blendMode === 'normal'
          ? rawPart.blendMode
          : undefined,
      rigid: typeof rawPart?.rigid === 'boolean' ? rawPart.rigid : undefined,
      toggleParam: typeof rawPart?.toggleParam === 'string' && rawPart.toggleParam.trim() ? rawPart.toggleParam.trim() : undefined,
      toggleLabel: typeof rawPart?.toggleLabel === 'string' && rawPart.toggleLabel.trim() ? rawPart.toggleLabel.trim() : undefined,
      toggleDefault: typeof rawPart?.toggleDefault === 'number' ? rawPart.toggleDefault : undefined,
      hideOnToggleParams: Array.isArray(rawPart?.hideOnToggleParams)
        ? rawPart.hideOnToggleParams.filter((s: unknown): s is string => typeof s === 'string' && s.trim().length > 0)
        : undefined,
    });
  }

  if (parts.length === 0) {
    throw new Error('未能从资产包中加载到有效的部件 PNG 图片。');
  }

  const sourceImageUrl =
    (await readZipBlobUrl(zip, joinZipPath(prefix, 'source.png'))) ||
    (await readZipBlobUrl(zip, joinZipPath(prefix, 'source.webp'), 'image/webp')) ||
    (await readZipBlobUrl(zip, joinZipPath(prefix, 'source.jpg'), 'image/jpeg')) ||
    parts.find((p) => p.visible)?.imageUrl ||
    parts[0].imageUrl;

  const rawId = typeof rigJson?.id === 'string' && rigJson.id.trim() ? rigJson.id.trim() : '';
  const uniqueId =
    rawId && !isBuiltinPresetId(rawId)
      ? rawId
      : `imp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

  return {
    id: uniqueId,
    name:
      typeof rigJson?.name === 'string' && rigJson.name.trim()
        ? rigJson.name.trim()
        : fallbackName,
    sourceImageUrl,
    width: Math.max(64, Math.round(asNumber(rigJson?.width, 1024))),
    height: Math.max(64, Math.round(asNumber(rigJson?.height, 1024))),
    parts: deduplicatePartIds(parts),
    landmarks: normalizeLandmarks(rigJson?.landmarks),
    createdWith: normalizeSource(rigJson?.createdWith),
    createdAt: normalizeCreatedAt(rigJson?.createdAt),
    modelNote: typeof rigJson?.modelNote === 'string' ? rigJson.modelNote : '从 KomaRig 资产包导入',
    ...(normalizeHeadTuning(rigJson?.headTuning) ? { headTuning: normalizeHeadTuning(rigJson?.headTuning) } : {}),
  };
}

function parseSingleModelFromJson(rawText: string, fallbackName: string): AvatarModel {
  let rigJson: any;
  try {
    rigJson = JSON.parse(rawText);
  } catch {
    throw new Error('JSON 文件格式无效，无法解析。');
  }

  if (!Array.isArray(rigJson?.parts) || rigJson.parts.length === 0) {
    throw new Error('该 JSON 文件不是有效的 KomaRig 模型描述文件。');
  }

  const hasFileRefsOnly = rigJson.parts.every(
    (p: any) => !p?.imageUrl && typeof p?.file === 'string'
  );
  if (hasFileRefsOnly) {
    throw new Error('该 rig.model.json 仅包含元数据，请导入完整的 .zip 资产压缩包（含 parts 图片）。');
  }

  const parts: RigPart[] = rigJson.parts
    .filter((p: any) => typeof p?.imageUrl === 'string' && p.imageUrl.trim())
    .map((rawPart: any, i: number) => ({
      id: typeof rawPart?.id === 'string' && rawPart.id.trim() ? rawPart.id.trim() : `part_${i}_${Date.now()}`,
      name: typeof rawPart?.name === 'string' && rawPart.name.trim() ? rawPart.name.trim() : `部件 ${i + 1}`,
      role: normalizeRole(rawPart?.role),
      imageUrl: rawPart.imageUrl.trim(),
      zIndex: asNumber(rawPart?.zIndex, (i + 1) * 10),
      visible: typeof rawPart?.visible === 'boolean' ? rawPart.visible : true,
      opacity: asNumber(rawPart?.opacity, 1),
      depth: asNumber(rawPart?.depth, 0),
      pivot: normalizePoint(rawPart?.pivot, { x: 0.5, y: 0.5 }),
      bounds: normalizeRect(rawPart?.bounds, { x: 0, y: 0, w: 1, h: 1 }),
      meshCols: Math.max(4, Math.min(28, Math.round(asNumber(rawPart?.meshCols, 14)))),
      meshRows: Math.max(4, Math.min(28, Math.round(asNumber(rawPart?.meshRows, 14)))),
      physicsWeight: asNumber(rawPart?.physicsWeight, 0),
      followHead: asNumber(rawPart?.followHead, 1),
      source: normalizeSource(rawPart?.source),
      promptHint: typeof rawPart?.promptHint === 'string' ? rawPart.promptHint : undefined,
      blendMode:
        rawPart?.blendMode === 'multiply' || rawPart?.blendMode === 'additive' || rawPart?.blendMode === 'normal'
          ? rawPart.blendMode
          : undefined,
      rigid: typeof rawPart?.rigid === 'boolean' ? rawPart.rigid : undefined,
      toggleParam: typeof rawPart?.toggleParam === 'string' && rawPart.toggleParam.trim() ? rawPart.toggleParam.trim() : undefined,
      toggleLabel: typeof rawPart?.toggleLabel === 'string' && rawPart.toggleLabel.trim() ? rawPart.toggleLabel.trim() : undefined,
      toggleDefault: typeof rawPart?.toggleDefault === 'number' ? rawPart.toggleDefault : undefined,
      hideOnToggleParams: Array.isArray(rawPart?.hideOnToggleParams)
        ? rawPart.hideOnToggleParams.filter((s: unknown): s is string => typeof s === 'string' && s.trim().length > 0)
        : undefined,
    }));

  if (parts.length === 0) {
    throw new Error('JSON 文件中没有内联图片数据，请导入完整的 .zip 资产包。');
  }

  return {
    id: `imp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    name:
      typeof rigJson?.name === 'string' && rigJson.name.trim()
        ? rigJson.name.trim()
        : fallbackName,
    sourceImageUrl:
      typeof rigJson?.sourceImageUrl === 'string' && rigJson.sourceImageUrl.trim()
        ? rigJson.sourceImageUrl.trim()
        : parts[0].imageUrl,
    width: Math.max(64, Math.round(asNumber(rigJson?.width, 1024))),
    height: Math.max(64, Math.round(asNumber(rigJson?.height, 1024))),
    parts: deduplicatePartIds(parts),
    landmarks: normalizeLandmarks(rigJson?.landmarks),
    createdWith: normalizeSource(rigJson?.createdWith),
    createdAt: normalizeCreatedAt(rigJson?.createdAt),
    modelNote: typeof rigJson?.modelNote === 'string' ? rigJson.modelNote : '从 JSON 模型导入',
    ...(normalizeHeadTuning(rigJson?.headTuning) ? { headTuning: normalizeHeadTuning(rigJson?.headTuning) } : {}),
  };
}

export type ImportBundleResult =
  | { kind: 'single'; model: AvatarModel }
  | { kind: 'history'; models: AvatarModel[] };

/**
 * Import either a single KomaRig ZIP (`*_parts.zip`), a batch history backup ZIP (`komarig_history_*.zip`),
 * or a self-contained JSON model file.
 */
export async function importRigFromFile(file: File): Promise<ImportBundleResult> {
  const lowerName = file.name.toLowerCase();
  const baseName = file.name.replace(/(_parts)?\.(zip|json|psd)$/i, '') || '导入角色';

  if (lowerName.endsWith('.psd')) {
    const { importPsdToAvatarModel } = await import('./psdImporter');
    const buf = await file.arrayBuffer();
    const model = await importPsdToAvatarModel(buf, file.name);
    return { kind: 'single', model };
  }

  if (lowerName.endsWith('.json')) {
    const text = await file.text();
    return {
      kind: 'single',
      model: parseSingleModelFromJson(text, baseName),
    };
  }

  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(file);
  } catch {
    throw new Error('无法读取该文件，请上传有效的 KomaRig .zip 资产包或备份压缩包。');
  }

  // 1. Check for multi-model history backup archive
  const historyEntry = findEntryByFilename(zip, 'history.manifest.json');
  if (historyEntry) {
    const manifestRaw = await zip.file(historyEntry.path)!.async('text');
    let manifest: any;
    try {
      manifest = JSON.parse(manifestRaw);
    } catch {
      throw new Error('history.manifest.json 格式损坏。');
    }
    if (!Array.isArray(manifest?.models) || manifest.models.length === 0) {
      throw new Error('历史备份包内没有任何角色记录。');
    }

    const models: AvatarModel[] = [];
    for (let i = 0; i < manifest.models.length; i++) {
      const item = manifest.models[i];
      if (!item?.folder) continue;
      const modelPrefix = joinZipPath(historyEntry.prefix, item.folder);
      try {
        const parsed = await parseSingleModelFromZip(
          zip,
          modelPrefix,
          item.name || `导入角色 ${i + 1}`
        );
        models.push(parsed);
      } catch {
        // skip corrupted individual entry while keeping valid ones
      }
    }

    if (models.length === 0) {
      throw new Error('历史备份包中的角色数据无法解析。');
    }
    return { kind: 'history', models };
  }

  // 2. Single model bundle (`rig.model.json`)
  const singleEntry = findEntryByFilename(zip, 'rig.model.json');
  if (!singleEntry) {
    throw new Error('压缩包内未找到 rig.model.json 或 history.manifest.json，请确认这是 KomaRig 导出的资产包。');
  }

  const model = await parseSingleModelFromZip(zip, singleEntry.prefix, baseName);
  return { kind: 'single', model };
}
