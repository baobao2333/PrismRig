import { writePsdUint8Array, type Layer, type Psd } from 'ag-psd';

export interface PsdLayerInput {
  name: string;
  /** Full-canvas straight-alpha RGBA pixel buffer (width * height * 4 bytes). */
  rgba: Uint8ClampedArray;
  /** Layer opacity in [0, 1]. Defaults to 1. */
  opacity?: number;
  /** Whether the layer is hidden in the PSD stack. Defaults to false. */
  hidden?: boolean;
}

export interface PsdGroupInput {
  name: string;
  /** Child layers or sub-groups ordered bottom-to-top. */
  children: PsdNodeInput[];
  /** Whether the folder is expanded in PSD editors (Photoshop / Krita / Cubism). Defaults to true. */
  opened?: boolean;
  /** Whether the group is hidden. Defaults to false. */
  hidden?: boolean;
}

export type PsdNodeInput = PsdLayerInput | PsdGroupInput;

export interface BuildPsdInput {
  width: number;
  height: number;
  /** Flat layers ordered from bottom (lowest zIndex) to top (highest zIndex). */
  layers: PsdLayerInput[];
}

export interface BuildGroupedPsdInput {
  width: number;
  height: number;
  /** Hierarchical layer groups & layers ordered bottom-to-top. */
  nodes: PsdNodeInput[];
}

export function isPsdGroup(node: PsdNodeInput): node is PsdGroupInput {
  return 'children' in node && Array.isArray(node.children);
}

function clampOpacity(opacity?: number): number {
  if (typeof opacity !== 'number' || !Number.isFinite(opacity)) return 1;
  return Math.min(1, Math.max(0, opacity));
}

function trimTransparentBounds(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): { left: number; top: number; right: number; bottom: number; data: Uint8ClampedArray } | null {
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y++) {
    const rowOffset = y * width * 4;
    for (let x = 0; x < width; x++) {
      if (rgba[rowOffset + x * 4 + 3] !== 0) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (maxX < minX || maxY < minY) return null;

  const cropW = maxX - minX + 1;
  const cropH = maxY - minY + 1;
  if (minX === 0 && minY === 0 && cropW === width && cropH === height) {
    return { left: 0, top: 0, right: width, bottom: height, data: rgba };
  }

  const cropped = new Uint8ClampedArray(cropW * cropH * 4);
  for (let y = 0; y < cropH; y++) {
    const srcStart = ((minY + y) * width + minX) * 4;
    const dstStart = y * cropW * 4;
    cropped.set(rgba.subarray(srcStart, srcStart + cropW * 4), dstStart);
  }
  return {
    left: minX,
    top: minY,
    right: maxX + 1,
    bottom: maxY + 1,
    data: cropped,
  };
}

function flattenVisibleLayers(nodes: PsdNodeInput[], parentHidden = false): PsdLayerInput[] {
  const out: PsdLayerInput[] = [];
  for (const node of nodes) {
    const hidden = parentHidden || Boolean(node.hidden);
    if (isPsdGroup(node)) {
      out.push(...flattenVisibleLayers(node.children, hidden));
    } else if (!hidden) {
      out.push(node);
    }
  }
  return out;
}

function encodeNodeToAgPsdLayer(node: PsdNodeInput, width: number, height: number, expectedLen: number): Layer {
  if (isPsdGroup(node)) {
    return {
      name: node.name,
      opened: node.opened ?? true,
      hidden: Boolean(node.hidden),
      blendMode: 'pass through',
      children: node.children.map((child) => encodeNodeToAgPsdLayer(child, width, height, expectedLen)),
    };
  }
  if (node.rgba.length !== expectedLen) {
    throw new Error(
      `Layer "${node.name}" buffer length ${node.rgba.length} does not match ${width}x${height}x4 (${expectedLen}).`
    );
  }
  const trimmed = trimTransparentBounds(node.rgba, width, height);
  if (!trimmed) {
    return {
      name: node.name,
      left: 0,
      top: 0,
      right: 0,
      bottom: 0,
      opacity: clampOpacity(node.opacity),
      hidden: Boolean(node.hidden),
      blendMode: 'normal',
    };
  }
  return {
    name: node.name,
    left: trimmed.left,
    top: trimmed.top,
    right: trimmed.right,
    bottom: trimmed.bottom,
    opacity: clampOpacity(node.opacity),
    hidden: Boolean(node.hidden),
    blendMode: 'normal',
    imageData: {
      width: trimmed.right - trimmed.left,
      height: trimmed.bottom - trimmed.top,
      data: trimmed.data,
    },
  };
}

/**
 * Alpha-composite visible layers bottom-to-top using Porter-Duff source-over
 * so PSD viewers (Krita, Photoshop, Live2D Cubism, OS thumbnails) get a crisp merged preview.
 */
export function compositeRgbaLayers(width: number, height: number, layers: PsdLayerInput[]): Uint8ClampedArray {
  const pixelCount = width * height;
  const out = new Uint8ClampedArray(pixelCount * 4);

  for (const layer of layers) {
    if (layer.hidden) continue;
    const layerOpacity = clampOpacity(layer.opacity);
    if (layerOpacity <= 0) continue;

    const src = layer.rgba;
    if (src.length !== out.length) {
      throw new Error(
        `Layer "${layer.name}" buffer length ${src.length} does not match ${width}x${height}x4 (${out.length}).`
      );
    }

    for (let i = 0; i < out.length; i += 4) {
      const sa = (src[i + 3] / 255) * layerOpacity;
      if (sa <= 0) continue;

      const da = out[i + 3] / 255;
      const outA = sa + da * (1 - sa);
      if (outA <= 0) continue;

      const invOutA = 1 / outA;
      const daFactor = da * (1 - sa);
      out[i] = Math.round((src[i] * sa + out[i] * daFactor) * invOutA);
      out[i + 1] = Math.round((src[i + 1] * sa + out[i + 1] * daFactor) * invOutA);
      out[i + 2] = Math.round((src[i + 2] * sa + out[i + 2] * daFactor) * invOutA);
      out[i + 3] = Math.round(outA * 255);
    }
  }

  return out;
}

/**
 * Encode hierarchical PSD folders & layers into a Live2D Cubism / Krita / Photoshop
 * compatible 8-bit RGBA PSD buffer (PackBits RLE, Unicode names, transparent canvas,
 * tight per-layer bounds, and pre-composited preview image).
 */
export function buildGroupedPsd(input: BuildGroupedPsdInput): Uint8Array {
  const { width, height, nodes } = input;
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new Error(`Invalid PSD dimensions: ${width}x${height}`);
  }
  if (nodes.length === 0) {
    throw new Error('At least one layer or group is required to build a PSD.');
  }

  const expectedLen = width * height * 4;
  const children: Layer[] = nodes.map((node) => encodeNodeToAgPsdLayer(node, width, height, expectedLen));
  const visibleLayers = flattenVisibleLayers(nodes);
  const composite = compositeRgbaLayers(width, height, visibleLayers);

  const psd: Psd = {
    width,
    height,
    channels: 4,
    bitsPerChannel: 8,
    colorMode: 3, // RGB
    children,
    imageData: {
      width,
      height,
      data: composite,
    },
  };

  return writePsdUint8Array(psd, {
    trimImageData: false,
    noBackground: true,
    generateThumbnail: false,
  });
}

/**
 * Encode flat RGBA layers into a Krita / Photoshop / Clip Studio / Live2D compatible
 * 8-bit RGBA PSD buffer.
 */
export function buildMultiLayerPsd(input: BuildPsdInput): Uint8Array {
  return buildGroupedPsd({
    width: input.width,
    height: input.height,
    nodes: input.layers,
  });
}
