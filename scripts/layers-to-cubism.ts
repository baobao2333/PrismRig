import fs from 'node:fs/promises';
import path from 'node:path';
import JSZip from 'jszip';
import { PNG } from 'pngjs';
import type { AvatarLandmarks, PartRole } from '../src/types/rig.js';
import { buildCubismEditorPackage, sanitizeCubismModelId, type CubismPartSource } from '../src/utils/cubismBuilder.js';
import { normalizeRole } from '../src/utils/rigArchive.js';
import { buildCubismCmo3Project } from '../src/utils/vts/cmo3.js';
import { buildVtsPackage } from '../src/utils/vts/package.js';

interface ManifestPart {
  id?: string;
  name?: string;
  role?: PartRole;
  file: string;
  zIndex?: number;
  opacity?: number;
  visible?: boolean;
  physicsWeight?: number;
  followHead?: number;
  pivot?: { x: number; y: number };
  blendMode?: 'normal' | 'additive' | 'multiply';
  toggleParam?: string;
  toggleLabel?: string;
  toggleDefault?: number;
  hideOnToggleParams?: string[];
  rigid?: boolean;
}

function resampleRgbaBilinear(
  src: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number
): Uint8ClampedArray {
  if (srcW === dstW && srcH === dstH) return src;
  const out = new Uint8ClampedArray(dstW * dstH * 4);
  const xRatio = srcW / dstW;
  const yRatio = srcH / dstH;
  for (let y = 0; y < dstH; y++) {
    const sy = Math.min(srcH - 1, Math.max(0, (y + 0.5) * yRatio - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(srcH - 1, y0 + 1);
    const fy = sy - y0;
    for (let x = 0; x < dstW; x++) {
      const sx = Math.min(srcW - 1, Math.max(0, (x + 0.5) * xRatio - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(srcW - 1, x0 + 1);
      const fx = sx - x0;
      const i00 = (y0 * srcW + x0) * 4;
      const i10 = (y0 * srcW + x1) * 4;
      const i01 = (y1 * srcW + x0) * 4;
      const i11 = (y1 * srcW + x1) * 4;
      const di = (y * dstW + x) * 4;
      for (let c = 0; c < 4; c++) {
        const v0 = src[i00 + c] * (1 - fx) + src[i10 + c] * fx;
        const v1 = src[i01 + c] * (1 - fx) + src[i11 + c] * fx;
        out[di + c] = Math.round(v0 * (1 - fy) + v1 * fy);
      }
    }
  }
  return out;
}

export interface ConvertRigOptions {
  sideLeftDir?: string;
  sideRightDir?: string;
  maxYawDeg?: number;
  extractDir?: string;
}

const SIDE_VIEW_LAYER_SPEC: Array<{
  file: string;
  roleFor: (view: 'left' | 'right') => PartRole;
  zIndex: number;
  name: string;
  physicsWeight: number;
}> = [
  { file: '10_back_hair.png', roleFor: () => 'back_hair', zIndex: 10, name: '后发', physicsWeight: 0.65 },
  { file: '40_head_base.png', roleFor: () => 'head_base', zIndex: 40, name: '脸部基底', physicsWeight: 0 },
  { file: '50_eye_open.png', roleFor: (v) => (v === 'left' ? 'eye_l' : 'eye_r'), zIndex: 50, name: '眼睛(睁)', physicsWeight: 0 },
  { file: '54_eye_closed.png', roleFor: () => 'eye_closed', zIndex: 54, name: '闭眼表情层', physicsWeight: 0 },
  { file: '56_mouth.png', roleFor: () => 'mouth', zIndex: 56, name: '嘴巴(闭)', physicsWeight: 0 },
  { file: '57_mouth_open.png', roleFor: () => 'mouth_open', zIndex: 57, name: '嘴巴(张开)', physicsWeight: 0 },
  { file: '70_front_hair.png', roleFor: () => 'front_hair', zIndex: 70, name: '前刘海/鬓角', physicsWeight: 0.45 },
];

async function loadSideViewParts(
  dirPath: string,
  view: 'left' | 'right',
  targetWidth: number,
  targetHeight: number
): Promise<CubismPartSource[]> {
  const absDir = path.resolve(dirPath);
  const parts: CubismPartSource[] = [];
  for (const spec of SIDE_VIEW_LAYER_SPEC) {
    const filePath = path.join(absDir, spec.file);
    try {
      const buf = await fs.readFile(filePath);
      const png = PNG.sync.read(buf);
      const rgba = new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.byteLength);
      parts.push({
        id: `part_${view}_${spec.file.replace(/\.png$/i, '')}`,
        name: `${spec.name}_${view}`,
        role: spec.roleFor(view),
        zIndex: spec.zIndex,
        rgba: resampleRgbaBilinear(rgba, png.width, png.height, targetWidth, targetHeight),
        opacity: 1,
        visible: true,
        followHead: 1,
        physicsWeight: spec.physicsWeight,
        view,
      });
    } catch {
      // Optional side layer not present
    }
  }
  return parts;
}

export async function convertRigToCubismPackage(
  inputPath: string,
  outputZipPath: string,
  modelIdOverride?: string,
  format: 'editor' | 'runtime' | 'cmo3' = 'editor',
  options: ConvertRigOptions = {}
): Promise<{
  outputZipPath: string;
  modelId: string;
  width: number;
  height: number;
  layerCount: number;
  bytes: number;
}> {
  const absInput = path.resolve(inputPath);
  const stat = await fs.stat(absInput);
  let manifestDir: string;
  let manifest: { name?: string; width?: number; height?: number; landmarks?: AvatarLandmarks; parts?: ManifestPart[] };
  let readPartBuffer: (relFile: string) => Promise<Buffer>;

  if (stat.isFile() && absInput.toLowerCase().endsWith('.zip')) {
    const zip = await JSZip.loadAsync(await fs.readFile(absInput));
    const jsonEntry = zip.file('rig.model.json');
    if (!jsonEntry) throw new Error(`ZIP archive ${absInput} does not contain rig.model.json.`);
    manifest = JSON.parse(await jsonEntry.async('text'));
    manifestDir = path.dirname(absInput);
    readPartBuffer = async (relFile: string) => {
      const entry = zip.file(relFile.replace(/\\/g, '/'));
      if (!entry) throw new Error(`Missing part file in ZIP: ${relFile}`);
      return entry.async('nodebuffer');
    };
  } else {
    const jsonPath = stat.isDirectory() ? path.join(absInput, 'rig.model.json') : absInput;
    manifest = JSON.parse(await fs.readFile(jsonPath, 'utf8'));
    manifestDir = path.dirname(jsonPath);
    readPartBuffer = (relFile: string) => fs.readFile(path.resolve(manifestDir, relFile));
  }

  const rawParts = Array.isArray(manifest.parts) ? manifest.parts : [];
  if (rawParts.length === 0) throw new Error('Manifest contains no parts to export.');

  const decoded = await Promise.all(
    rawParts.map(async (p, idx) => {
      const png = PNG.sync.read(await readPartBuffer(p.file));
      return {
        meta: p,
        idx,
        width: png.width,
        height: png.height,
        rgba: new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.byteLength),
      };
    })
  );

  const width = Math.max(manifest.width || 0, ...decoded.map((d) => d.width));
  const height = Math.max(manifest.height || 0, ...decoded.map((d) => d.height));
  const displayName = manifest.name?.trim() || path.basename(absInput, path.extname(absInput)) || 'KomaRig_Avatar';
  if (![width, height].every((n) => Number.isSafeInteger(n) && n > 0)) throw new Error('Invalid canvas size.');

  const cubismParts: CubismPartSource[] = decoded.map(({ meta, idx, width: pw, height: ph, rgba }) => ({
    id: meta.id || `part_${idx}`,
    name: meta.name || path.basename(meta.file, '.png'),
    role: normalizeRole(meta.role),
    zIndex: typeof meta.zIndex === 'number' ? meta.zIndex : idx * 10,
    rgba: resampleRgbaBilinear(rgba, pw, ph, width, height),
    opacity: meta.opacity ?? 1,
    visible: meta.visible ?? true,
    physicsWeight: meta.physicsWeight,
    followHead: meta.followHead,
    pivot: meta.pivot,
    blendMode: meta.blendMode,
    toggleParam: meta.toggleParam,
    toggleLabel: meta.toggleLabel,
    toggleDefault: meta.toggleDefault,
    hideOnToggleParams: meta.hideOnToggleParams,
    rigid: meta.rigid,
    view: 'front',
  }));

  if (options.sideLeftDir) {
    cubismParts.push(...(await loadSideViewParts(options.sideLeftDir, 'left', width, height)));
  }
  if (options.sideRightDir) {
    cubismParts.push(...(await loadSideViewParts(options.sideRightDir, 'right', width, height)));
  }

  const input = {
    name: displayName,
    width,
    height,
    landmarks: manifest.landmarks,
    parts: cubismParts,
    maxYawDeg: options.maxYawDeg,
  };
  const name = modelIdOverride || displayName;
  const encodePngNode = async (pixels: Uint8ClampedArray<ArrayBuffer>, size: number) => {
    const page = new PNG({ width: size, height: size });
    page.data = Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength);
    return PNG.sync.write(page);
  };

  if (format === 'cmo3') {
    const { cmo3Bytes, rig } = await buildCubismCmo3Project(input, encodePngNode, name);
    const absOut = path.resolve(outputZipPath);
    await fs.mkdir(path.dirname(absOut), { recursive: true });
    await fs.writeFile(absOut, cmo3Bytes);
    return {
      outputZipPath: absOut,
      modelId: sanitizeCubismModelId(name),
      width,
      height,
      layerCount: rig.meshes.length,
      bytes: cmo3Bytes.byteLength,
    };
  }

  const { zip, modelId, layerCount } = format === 'runtime'
    ? await buildVtsPackage(input, encodePngNode, name)
    : buildCubismEditorPackage(input, name);

  const buf = await zip.generateAsync({ type: 'nodebuffer' });
  const absOut = path.resolve(outputZipPath);
  await fs.mkdir(path.dirname(absOut), { recursive: true });
  await fs.writeFile(absOut, buf);

  if (options.extractDir) {
    const absExtract = path.resolve(options.extractDir);
    await fs.rm(absExtract, { recursive: true, force: true });
    for (const [relPath, entry] of Object.entries(zip.files)) {
      if (entry.dir) continue;
      const dest = path.join(absExtract, relPath);
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.writeFile(dest, await entry.async('nodebuffer'));
    }
  }

  return {
    outputZipPath: absOut,
    modelId,
    width,
    height,
    layerCount,
    bytes: buf.length,
  };
}

const modeFlag = process.argv[2];
const cliFormat: 'editor' | 'runtime' | 'cmo3' =
  modeFlag === '--runtime' ? 'runtime' : modeFlag === '--cmo3' ? 'cmo3' : 'editor';
const command =
  cliFormat === 'runtime' ? 'layers-to-vts' : cliFormat === 'cmo3' ? 'layers-to-cmo3' : 'layers-to-cubism';

async function cliMain() {
  const rawArgs = process.argv.slice(modeFlag === '--runtime' || modeFlag === '--cmo3' ? 3 : 2);
  const positional: string[] = [];
  const options: ConvertRigOptions = {};
  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if (arg === '--side-left' && rawArgs[i + 1]) {
      options.sideLeftDir = rawArgs[++i];
    } else if (arg === '--side-right' && rawArgs[i + 1]) {
      options.sideRightDir = rawArgs[++i];
    } else if (arg === '--max-yaw' && rawArgs[i + 1]) {
      const parsed = Number(rawArgs[++i]);
      if (Number.isFinite(parsed) && parsed > 0) options.maxYawDeg = parsed;
    } else if (arg === '--extract' && rawArgs[i + 1]) {
      options.extractDir = rawArgs[++i];
    } else {
      positional.push(arg);
    }
  }
  const [inputArg, outputArg, modelIdArg] = positional;
  if (!inputArg || !outputArg) {
    console.error(
      `Usage: npm run ${command} -- <rig.zip|rig.model.json|dir> <output.zip> [modelId] [--side-left <dir>] [--side-right <dir>] [--max-yaw <deg>] [--extract <dir>]`
    );
    process.exit(1);
  }
  const resolvedFormat =
    cliFormat === 'editor' && outputArg.toLowerCase().endsWith('.cmo3') ? 'cmo3' : cliFormat;
  const result = await convertRigToCubismPackage(
    inputArg,
    outputArg,
    modelIdArg,
    resolvedFormat,
    options
  );
  console.log(
    `[${command}] Wrote ${result.outputZipPath} (modelId=${result.modelId}, ${result.width}x${result.height}, ${result.layerCount} layers, ${(result.bytes / 1024 / 1024).toFixed(2)} MB)`
  );
}

const isEntryPoint = (() => {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  const self = new URL(import.meta.url);
  const selfPath = process.platform === 'win32'
    ? decodeURIComponent(self.pathname.replace(/^\//, '')).replace(/\//g, '\\').toLowerCase()
    : decodeURIComponent(self.pathname);
  const entryPath = path.resolve(argv1);
  return (process.platform === 'win32' ? entryPath.toLowerCase() : entryPath) === selfPath;
})();

if (isEntryPoint) {
  cliMain().catch((err) => {
    console.error(`[${command}] Failed:`, err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
