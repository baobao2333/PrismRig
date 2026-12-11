import type { AvatarModel } from '../types/rig';
import { buildCubismEditorPackage, type CubismPackageInput, type CubismPartSource } from './cubismBuilder';
import { buildMultiLayerPsd, type PsdLayerInput } from './psdBuilder';

export {
  exportRigBundleZip,
  exportHistoryBackupZip,
  importRigFromFile,
  type ImportBundleResult,
} from './rigArchive';

function loadImageElement(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`无法加载图层图片：${url.slice(0, 80)}`));
    img.src = url;
  });
}

function triggerDownload(blob: Blob, filename: string): void {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

function sanitizeFileStem(name: string): string {
  return name.replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, '_') || 'komarig_avatar';
}

/**
 * Export all decomposed RGBA layers as a multi-layer PSD file (compatible with
 * Krita, Photoshop, Clip Studio Paint, and Live2D Cubism), ordered bottom-to-top
 * by zIndex with Unicode layer names, opacity, and visibility preserved.
 */
export async function exportRigLayersPsd(model: AvatarModel): Promise<void> {
  const sortedParts = [...model.parts].sort((a, b) => a.zIndex - b.zIndex);
  if (sortedParts.length === 0) {
    throw new Error('当前模型没有可导出的图层。');
  }

  const loaded = await Promise.all(
    sortedParts.map(async (part) => ({
      part,
      img: await loadImageElement(part.imageUrl),
    }))
  );

  // Use the highest natural resolution across parts so high-res 2K/4K layers stay sharp.
  const width = Math.max(model.width || 0, ...loaded.map(({ img }) => img.naturalWidth || 0)) || 1024;
  const height = Math.max(model.height || 0, ...loaded.map(({ img }) => img.naturalHeight || 0)) || 1024;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    throw new Error('浏览器 Canvas 2D 上下文初始化失败，无法生成 PSD。');
  }

  const layers: PsdLayerInput[] = loaded.map(({ part, img }) => {
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);
    const { data } = ctx.getImageData(0, 0, width, height);
    return {
      name: `${String(part.zIndex).padStart(2, '0')}_${part.name}`,
      rgba: new Uint8ClampedArray(data),
      opacity: part.opacity,
      hidden: !part.visible,
    };
  });

  const psdBytes = buildMultiLayerPsd({ width, height, layers });
  const blob = new Blob([psdBytes.buffer.slice(psdBytes.byteOffset, psdBytes.byteOffset + psdBytes.byteLength) as ArrayBuffer], {
    type: 'image/vnd.adobe.photoshop',
  });
  triggerDownload(blob, `${sanitizeFileStem(model.name)}_layers.psd`);
}

export async function loadCubismInputFromModel(model: AvatarModel): Promise<CubismPackageInput> {
  const sortedParts = [...model.parts].sort((a, b) => a.zIndex - b.zIndex);
  if (sortedParts.length === 0) {
    throw new Error('当前模型没有可导出的图层。');
  }

  const loaded = await Promise.all(
    sortedParts.map(async (part) => ({
      part,
      img: await loadImageElement(part.imageUrl),
    }))
  );

  const width = Math.max(model.width || 0, ...loaded.map(({ img }) => img.naturalWidth || 0)) || 1024;
  const height = Math.max(model.height || 0, ...loaded.map(({ img }) => img.naturalHeight || 0)) || 1024;

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    throw new Error('浏览器 Canvas 2D 上下文初始化失败，无法生成 Cubism 导出包。');
  }

  const cubismParts: CubismPartSource[] = loaded.map(({ part, img }) => {
    ctx.clearRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);
    const { data } = ctx.getImageData(0, 0, width, height);
    return {
      id: part.id,
      name: part.name,
      role: part.role,
      zIndex: part.zIndex,
      rgba: data,
      opacity: part.opacity,
      visible: part.visible,
      physicsWeight: part.physicsWeight,
      followHead: part.followHead,
      pivot: part.pivot,
      blendMode: part.blendMode,
      rigid: part.rigid,
      toggleParam: part.toggleParam,
      toggleLabel: part.toggleLabel,
      toggleDefault: part.toggleDefault,
      hideOnToggleParams: part.hideOnToggleParams,
    };
  });

  return {
    name: model.name,
    width,
    height,
    landmarks: model.landmarks,
    parts: cubismParts,
    ...(model.headTuning ? { headTuning: model.headTuning } : {}),
  };
}

export async function exportCubismPackageZip(model: AvatarModel): Promise<void> {
  const { zip } = buildCubismEditorPackage(await loadCubismInputFromModel(model));
  const content = await zip.generateAsync({ type: 'blob' });
  triggerDownload(content, `${sanitizeFileStem(model.name)}_cubism_vts.zip`);
}

async function encodeAtlasPng(pixels: Uint8ClampedArray<ArrayBuffer>, size: number) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法创建模型纹理画布。');
  ctx.putImageData(new ImageData(pixels, size, size), 0, 0);
  const png = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('模型纹理编码失败。')), 'image/png');
  });
  return new Uint8Array(await png.arrayBuffer());
}

export async function exportVtsPackageZip(model: AvatarModel): Promise<void> {
  const { buildVtsPackage } = await import('./vts/package');
  const { zip } = await buildVtsPackage(await loadCubismInputFromModel(model), encodeAtlasPng);
  const content = await zip.generateAsync({ type: 'blob' });
  triggerDownload(content, `${sanitizeFileStem(model.name)}_vts.zip`);
}

export async function exportCubismCmo3(model: AvatarModel): Promise<void> {
  const { buildCubismCmo3Project } = await import('./vts/cmo3');
  const { cmo3Bytes } = await buildCubismCmo3Project(await loadCubismInputFromModel(model), encodeAtlasPng);
  const blob = new Blob(
    [cmo3Bytes.buffer.slice(cmo3Bytes.byteOffset, cmo3Bytes.byteOffset + cmo3Bytes.byteLength) as ArrayBuffer],
    { type: 'application/octet-stream' }
  );
  triggerDownload(blob, `${sanitizeFileStem(model.name)}.cmo3`);
}
