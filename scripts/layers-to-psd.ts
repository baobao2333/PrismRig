import fs from 'node:fs/promises';
import path from 'node:path';
import { PNG } from 'pngjs';
import { buildMultiLayerPsd, type PsdLayerInput } from '../src/utils/psdBuilder.js';

interface ManifestEntry {
  file: string;
  name?: string;
  zIndex?: number;
  opacity?: number;
  visible?: boolean;
}

interface LayerSpec {
  filePath: string;
  name: string;
  zIndex: number;
  opacity: number;
  hidden: boolean;
}

function decodePngRgba(buf: Buffer): { width: number; height: number; rgba: Uint8ClampedArray } {
  const png = PNG.sync.read(buf);
  return {
    width: png.width,
    height: png.height,
    rgba: new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.byteLength),
  };
}

function defaultLayerName(file: string): string {
  return path.basename(file, path.extname(file));
}

function parseLeadingOrder(file: string, fallback: number): number {
  const m = path.basename(file).match(/^(\d+)/);
  return m ? Number(m[1]) : fallback;
}

async function resolveLayerSpecs(inputPath: string): Promise<LayerSpec[]> {
  const stat = await fs.stat(inputPath);
  if (stat.isFile() && inputPath.toLowerCase().endsWith('.json')) {
    const baseDir = path.dirname(inputPath);
    const parsed = JSON.parse(await fs.readFile(inputPath, 'utf8'));
    const list: ManifestEntry[] = Array.isArray(parsed.parts)
      ? parsed.parts
      : Array.isArray(parsed.layers)
        ? parsed.layers
        : [];
    if (list.length === 0) {
      throw new Error(`Manifest ${inputPath} does not contain a non-empty "parts" or "layers" array.`);
    }
    return list
      .map((entry, idx) => ({
        filePath: path.resolve(baseDir, entry.file),
        name: entry.name || defaultLayerName(entry.file),
        zIndex: typeof entry.zIndex === 'number' ? entry.zIndex : parseLeadingOrder(entry.file, idx),
        opacity: typeof entry.opacity === 'number' ? entry.opacity : 1,
        hidden: entry.visible === false,
      }))
      .sort((a, b) => a.zIndex - b.zIndex);
  }

  if (!stat.isDirectory()) {
    throw new Error(`Input path must be a directory of PNG layers or a manifest JSON: ${inputPath}`);
  }

  const files = (await fs.readdir(inputPath))
    .filter((f) => f.toLowerCase().endsWith('.png'))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  if (files.length === 0) {
    throw new Error(`No PNG files found in directory: ${inputPath}`);
  }

  // Optional friendly layer names from sibling layers.manifest.json or rig.model.json
  const nameMap = new Map<string, { name: string; opacity?: number; visible?: boolean }>();
  for (const manifestCandidate of [
    path.join(inputPath, 'layers.manifest.json'),
    path.join(path.dirname(inputPath), 'layers.manifest.json'),
    path.join(path.dirname(inputPath), 'rig.model.json'),
  ]) {
    try {
      const parsed = JSON.parse(await fs.readFile(manifestCandidate, 'utf8'));
      const list: ManifestEntry[] = Array.isArray(parsed.parts)
        ? parsed.parts
        : Array.isArray(parsed.layers)
          ? parsed.layers
          : [];
      for (const entry of list) {
        if (entry.file && entry.name) {
          nameMap.set(path.basename(entry.file).toLowerCase(), {
            name: entry.name,
            opacity: entry.opacity,
            visible: entry.visible,
          });
        }
      }
      if (nameMap.size > 0) break;
    } catch {
      // optional manifest
    }
  }

  return files
    .map((file, idx) => {
      const meta = nameMap.get(file.toLowerCase());
      const order = parseLeadingOrder(file, idx);
      const label = meta?.name ? `${String(order).padStart(2, '0')}_${meta.name}` : defaultLayerName(file);
      return {
        filePath: path.join(inputPath, file),
        name: label,
        zIndex: order,
        opacity: meta?.opacity ?? 1,
        hidden: meta?.visible === false,
      };
    })
    .sort((a, b) => a.zIndex - b.zIndex);
}

function resampleRgbaBilinear(
  src: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number
): Uint8ClampedArray {
  if (srcW === dstW && srcH === dstH) return src;
  const dst = new Uint8ClampedArray(dstW * dstH * 4);
  const xRatio = srcW / dstW;
  const yRatio = srcH / dstH;
  for (let y = 0; y < dstH; y++) {
    const sy = Math.min(srcH - 1, Math.max(0, (y + 0.5) * yRatio - 0.5));
    const y0 = Math.floor(sy);
    const y1 = Math.min(srcH - 1, y0 + 1);
    const wy = sy - y0;
    for (let x = 0; x < dstW; x++) {
      const sx = Math.min(srcW - 1, Math.max(0, (x + 0.5) * xRatio - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(srcW - 1, x0 + 1);
      const wx = sx - x0;
      const i00 = (y0 * srcW + x0) * 4;
      const i10 = (y0 * srcW + x1) * 4;
      const i01 = (y1 * srcW + x0) * 4;
      const i11 = (y1 * srcW + x1) * 4;
      const out = (y * dstW + x) * 4;
      for (let c = 0; c < 4; c++) {
        const top = src[i00 + c] * (1 - wx) + src[i10 + c] * wx;
        const bot = src[i01 + c] * (1 - wx) + src[i11 + c] * wx;
        dst[out + c] = Math.round(top * (1 - wy) + bot * wy);
      }
    }
  }
  return dst;
}

export async function convertLayersToPsdFile(inputPath: string, outputPath: string): Promise<{
  width: number;
  height: number;
  layerCount: number;
  bytes: number;
  outputPath: string;
}> {
  const specs = await resolveLayerSpecs(inputPath);
  const decodedList = await Promise.all(
    specs.map(async (spec) => ({
      spec,
      decoded: decodePngRgba(await fs.readFile(spec.filePath)),
    }))
  );
  const width = Math.max(...decodedList.map((d) => d.decoded.width));
  const height = Math.max(...decodedList.map((d) => d.decoded.height));
  const layers: PsdLayerInput[] = decodedList.map(({ spec, decoded }) => ({
    name: spec.name,
    rgba: resampleRgbaBilinear(decoded.rgba, decoded.width, decoded.height, width, height),
    opacity: spec.opacity,
    hidden: spec.hidden,
  }));

  const psdBytes = buildMultiLayerPsd({ width, height, layers });
  const absOut = path.resolve(outputPath);
  await fs.mkdir(path.dirname(absOut), { recursive: true });
  await fs.writeFile(absOut, psdBytes);

  return {
    width,
    height,
    layerCount: layers.length,
    bytes: psdBytes.byteLength,
    outputPath: absOut,
  };
}

async function cliMain() {
  const [inputArg, outputArg] = process.argv.slice(2);
  if (!inputArg || !outputArg) {
    console.error('Usage: npm run layers-to-psd -- <layersDir|manifest.json> <output.psd>');
    process.exit(1);
  }
  const result = await convertLayersToPsdFile(inputArg, outputArg);
  console.log(
    `[layers-to-psd] Wrote ${result.outputPath} (${result.width}x${result.height}, ${result.layerCount} layers, ${(result.bytes / 1024 / 1024).toFixed(2)} MB)`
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
    console.error('[layers-to-psd] Failed:', err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
