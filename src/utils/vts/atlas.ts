import type { CubismPackageInput, CubismPartSource } from '../cubismBuilder';
import type { AvatarLandmarks } from '../../types/rig';

interface Bounds {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface Layer extends Bounds {
  part: CubismPartSource;
  side?: 'L' | 'R';
  detached: boolean;
  view?: 'front' | 'left' | 'right';
}

export interface Tile {
  layer: Layer;
  page: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

const border = 4;
const alphaThreshold = 9;

export function visibleLayers(input: CubismPackageInput, lm: AvatarLandmarks) {
  const { width, height } = input;
  const layers: Layer[] = [];
  const middle = Math.round(width * lm.headCenter.x);
  const sorted = [...input.parts].sort((a, b) => a.zIndex - b.zIndex);
  for (const part of sorted) {
    if (part.visible === false || (part.opacity ?? 1) <= 0) continue;
    if (!Number.isFinite(part.opacity ?? 1)) throw new Error(`图层透明度异常：${part.name}`);
    if (part.rgba.length !== width * height * 4) throw new Error(`图层尺寸异常：${part.name}`);
    const view = part.view ?? 'front';
    const isSideView = view === 'left' || view === 'right';
    const rows = new Uint8Array(height);
    const add = (x0: number, y0: number, x1: number, y1: number, side?: Layer['side'], detached = false) => {
      let left = x1, right = x0, top = y1, bottom = y0;
      for (let y = y0; y < y1; y++) {
        let index = (y * width + x0) * 4 + 3;
        for (let x = x0; x < x1; x++, index += 4) {
          if (part.rgba[index] <= alphaThreshold) continue;
          rows[y] = 1;
          left = Math.min(left, x);
          right = Math.max(right, x + 1);
          top = Math.min(top, y);
          bottom = y + 1;
        }
      }
      if (right > left) layers.push({ part, side, detached, view, left, top, right, bottom });
    };
    if (!isSideView && (part.role === 'eye_closed' || part.role === 'eyebrows')) {
      // Viewer left is the character's anatomical right.
      add(0, 0, middle, height, 'R');
      add(middle, 0, width, height, 'L');
      continue;
    }
    add(0, 0, width, height);
    if (isSideView || part.role !== 'back_hair' || layers.at(-1)?.part !== part) continue;
    // A continuous transparent gap below the chin separates back ornaments from the hair.
    const hair = layers.at(-1)!;
    let gap = 0;
    for (let y = Math.max(hair.top, Math.round(lm.headPivot.y * height)); y < hair.bottom; y++) {
      if (!rows[y]) {
        gap++;
      } else {
        if (gap > Math.max(3, lm.faceRadius.ry * height * 0.5) && y - gap > hair.top) {
          layers.pop();
          add(0, 0, width, y - gap);
          let crossesCenter = false;
          for (let row = y; row < hair.bottom; row++) {
            if (part.rgba[(row * width + middle) * 4 + 3] > alphaThreshold) {
              crossesCenter = true;
              break;
            }
          }
          if (crossesCenter) {
            add(0, y, width, height, undefined, true);
          } else {
            add(0, y, middle, height, 'R', true);
            add(middle, y, width, height, 'L', true);
          }
          break;
        }
        gap = 0;
      }
    }
  }
  if (!layers.length) throw new Error('请先显示至少一个有内容的图层。');
  return layers;
}

export function packAtlas(layers: Layer[]) {
  const tiles: Tile[] = layers.map((layer) => {
    const w = layer.right - layer.left;
    const h = layer.bottom - layer.top;
    const scale = Math.min(1, (4096 - 2 * border) / Math.max(w, h));
    return { layer, page: 0, x: 0, y: 0, width: Math.ceil(w * scale), height: Math.ceil(h * scale) };
  });
  // Pack tallest first without changing drawable order. Only oversized individual
  // layers are downsampled. If one 4K page fills up, the next starts at full scale.
  const sorted = [...tiles].sort((a, b) => b.height - a.height);
  for (const size of [512, 1024, 2048, 4096]) {
    const shelves: { x: number; y: number; height: number; page: number }[] = [];
    let page = 0;
    let bottom = 0;
    let placed = 0;
    for (const tile of sorted) {
      const w = tile.width + 2 * border;
      const h = tile.height + 2 * border;
      if (w > size || h > size) break;
      let shelf = shelves.find((row) => row.x + w <= size && h <= row.height);
      if (!shelf) {
        if (bottom + h > size) {
          if (size < 4096) break;
          page++;
          bottom = 0;
        }
        shelf = { x: 0, y: bottom, height: h, page };
        shelves.push(shelf);
        bottom += h;
      }
      tile.x = shelf.x + border;
      tile.y = shelf.y + border;
      tile.page = shelf.page;
      shelf.x += w;
      placed++;
    }
    if (placed === tiles.length) return { tiles, size, pages: page + 1 };
  }
  throw new Error('无法排列模型纹理。');
}

export function drawAtlasPage(tiles: Tile[], page: number, size: number, sourceWidth: number) {
  const pixels = new Uint8ClampedArray(size * size * 4);
  for (const tile of tiles) {
    if (tile.page !== page) continue;
    const { left, top, right, bottom, part } = tile.layer;
    const src = part.rgba;
    for (let y = 0; y < tile.height; y++) {
      const row = top + Math.floor((y + 0.5) * (bottom - top) / tile.height);
      let dst = ((y + tile.y) * size + tile.x) * 4;
      for (let x = 0; x < tile.width; x++, dst += 4) {
        const col = left + Math.floor((x + 0.5) * (right - left) / tile.width);
        const offset = (row * sourceWidth + col) * 4;
        if (src[offset + 3] <= alphaThreshold) continue;
        pixels[dst] = src[offset];
        pixels[dst + 1] = src[offset + 1];
        pixels[dst + 2] = src[offset + 2];
        pixels[dst + 3] = src[offset + 3];
      }
    }
  }
  return pixels;
}
