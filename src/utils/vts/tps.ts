export type Point2D = [number, number];

function tpsKernel(r2: number): number {
  return r2 > 1e-12 ? r2 * Math.log(r2) : 0;
}

/**
 * 2D Thin-Plate Spline interpolator solved via Gaussian elimination with partial pivoting.
 * Minimizes bending energy across arbitrary 2D control-point correspondences `from -> to`.
 */
export class ThinPlateSpline2D {
  private readonly n: number;
  private readonly srcX: Float64Array;
  private readonly srcY: Float64Array;
  private readonly wx: Float64Array;
  private readonly wy: Float64Array;
  private readonly ax: [number, number, number];
  private readonly ay: [number, number, number];

  constructor(from: ReadonlyArray<Point2D>, to: ReadonlyArray<Point2D>, lambda = 1e-3) {
    const n = Math.min(from.length, to.length);
    this.n = n;
    this.srcX = new Float64Array(n);
    this.srcY = new Float64Array(n);
    this.wx = new Float64Array(n);
    this.wy = new Float64Array(n);
    this.ax = [0, 1, 0];
    this.ay = [0, 0, 1];

    if (n === 0) return;

    for (let i = 0; i < n; i++) {
      this.srcX[i] = from[i][0];
      this.srcY[i] = from[i][1];
    }

    if (n === 1) {
      this.ax = [to[0][0] - from[0][0], 1, 0];
      this.ay = [to[0][1] - from[0][1], 0, 1];
      return;
    }

    if (n === 2) {
      const dx = 0.5 * ((to[0][0] - from[0][0]) + (to[1][0] - from[1][0]));
      const dy = 0.5 * ((to[0][1] - from[0][1]) + (to[1][1] - from[1][1]));
      this.ax = [dx, 1, 0];
      this.ay = [dy, 0, 1];
      return;
    }

    const m = n + 3;
    const cols = m + 2; // Augmented matrix for both X and Y target columns
    const mat = new Float64Array(m * cols);

    // Fill K + lambda * I and P
    for (let i = 0; i < n; i++) {
      const xi = this.srcX[i];
      const yi = this.srcY[i];
      const row = i * cols;
      mat[row + i] = lambda;
      for (let j = i + 1; j < n; j++) {
        const dx = xi - this.srcX[j];
        const dy = yi - this.srcY[j];
        const u = tpsKernel(dx * dx + dy * dy);
        mat[row + j] = u;
        mat[j * cols + i] = u;
      }
      mat[row + n] = 1;
      mat[row + n + 1] = xi;
      mat[row + n + 2] = yi;

      mat[(n + 0) * cols + i] = 1;
      mat[(n + 1) * cols + i] = xi;
      mat[(n + 2) * cols + i] = yi;

      mat[row + m] = to[i][0];
      mat[row + m + 1] = to[i][1];
    }

    // Gaussian elimination with partial pivoting
    for (let k = 0; k < m; k++) {
      let pivotRow = k;
      let maxAbs = Math.abs(mat[k * cols + k]);
      for (let r = k + 1; r < m; r++) {
        const v = Math.abs(mat[r * cols + k]);
        if (v > maxAbs) {
          maxAbs = v;
          pivotRow = r;
        }
      }

      if (maxAbs < 1e-12) {
        // Degenerate/collinear control set: fall back to average translation
        let sx = 0;
        let sy = 0;
        for (let i = 0; i < n; i++) {
          sx += to[i][0] - from[i][0];
          sy += to[i][1] - from[i][1];
        }
        this.wx.fill(0);
        this.wy.fill(0);
        this.ax = [sx / n, 1, 0];
        this.ay = [sy / n, 0, 1];
        return;
      }

      if (pivotRow !== k) {
        const rowA = k * cols;
        const rowB = pivotRow * cols;
        for (let c = k; c < cols; c++) {
          const tmp = mat[rowA + c];
          mat[rowA + c] = mat[rowB + c];
          mat[rowB + c] = tmp;
        }
      }

      const rowK = k * cols;
      const pivot = mat[rowK + k];
      for (let r = k + 1; r < m; r++) {
        const rowR = r * cols;
        const factor = mat[rowR + k] / pivot;
        if (factor === 0) continue;
        mat[rowR + k] = 0;
        for (let c = k + 1; c < cols; c++) {
          mat[rowR + c] -= factor * mat[rowK + c];
        }
      }
    }

    // Back-substitution for both RHS columns simultaneously
    const solX = new Float64Array(m);
    const solY = new Float64Array(m);
    for (let k = m - 1; k >= 0; k--) {
      const rowK = k * cols;
      let sumX = mat[rowK + m];
      let sumY = mat[rowK + m + 1];
      for (let c = k + 1; c < m; c++) {
        const v = mat[rowK + c];
        sumX -= v * solX[c];
        sumY -= v * solY[c];
      }
      const diag = mat[rowK + k];
      solX[k] = sumX / diag;
      solY[k] = sumY / diag;
    }

    for (let i = 0; i < n; i++) {
      this.wx[i] = solX[i];
      this.wy[i] = solY[i];
    }
    this.ax = [solX[n], solX[n + 1], solX[n + 2]];
    this.ay = [solY[n], solY[n + 1], solY[n + 2]];
  }

  map(x: number, y: number): Point2D {
    let ox = this.ax[0] + this.ax[1] * x + this.ax[2] * y;
    let oy = this.ay[0] + this.ay[1] * x + this.ay[2] * y;
    for (let i = 0; i < this.n; i++) {
      const dx = x - this.srcX[i];
      const dy = y - this.srcY[i];
      const r2 = dx * dx + dy * dy;
      if (r2 > 1e-12) {
        const u = r2 * Math.log(r2);
        ox += this.wx[i] * u;
        oy += this.wy[i] * u;
      }
    }
    return [ox, oy];
  }
}

const MOORE_DX = [1, 1, 0, -1, -1, -1, 0, 1];
const MOORE_DY = [0, 1, 1, 1, 0, -1, -1, -1];

/**
 * Traces the outer alpha (>32) silhouette of `head_base` and resamples `numPoints`
 * evenly by arc length in normalized `[0, 1]` coordinates, starting from the chin (max Y)
 * and moving toward `+X` first. Returns `[]` for tiny/synthetic (<128px) or full-rect solid images.
 */
export function extractHeadContour(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  numPoints = 24
): Point2D[] {
  if (width < 128 || height < 128 || numPoints < 3 || rgba.length < width * height * 4) {
    return [];
  }

  let opaqueCount = 0;
  let minX = width;
  let maxX = -1;
  let minY = height;
  let maxY = -1;

  for (let y = 0; y < height; y++) {
    let idx = y * width * 4 + 3;
    for (let x = 0; x < width; x++, idx += 4) {
      if (rgba[idx] > 32) {
        opaqueCount++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (opaqueCount < 200 || maxX - minX < 16 || maxY - minY < 16) return [];

  // Reject full-rect solid synthetic placeholders
  const totalPixels = width * height;
  if (
    opaqueCount >= totalPixels * 0.92 ||
    (minX <= 1 && maxX >= width - 2 && minY <= 1 && maxY >= height - 2 && opaqueCount >= totalPixels * 0.85)
  ) {
    return [];
  }

  // Build 1px-padded binary mask over the bounding box ROI
  const rw = maxX - minX + 3;
  const rh = maxY - minY + 3;
  const mask = new Uint8Array(rw * rh);
  for (let y = minY; y <= maxY; y++) {
    const dstRow = (y - minY + 1) * rw + 1;
    let srcIdx = (y * width + minX) * 4 + 3;
    for (let x = minX; x <= maxX; x++, srcIdx += 4) {
      if (rgba[srcIdx] > 32) {
        mask[dstRow + (x - minX)] = 1;
      }
    }
  }

  // Isolate the largest 4-connected component so isolated specks cannot hijack tracing
  const labels = new Int32Array(rw * rh);
  const queue = new Int32Array(rw * rh);
  let nextLabel = 1;
  let bestLabel = 0;
  let bestSize = 0;

  for (let i = 0; i < mask.length; i++) {
    if (mask[i] === 0 || labels[i] !== 0) continue;
    const lbl = nextLabel++;
    let head = 0;
    let tail = 0;
    labels[i] = lbl;
    queue[tail++] = i;
    while (head < tail) {
      const p = queue[head++];
      const n1 = p - 1;
      const n2 = p + 1;
      const n3 = p - rw;
      const n4 = p + rw;
      if (mask[n1] && labels[n1] === 0) { labels[n1] = lbl; queue[tail++] = n1; }
      if (mask[n2] && labels[n2] === 0) { labels[n2] = lbl; queue[tail++] = n2; }
      if (mask[n3] && labels[n3] === 0) { labels[n3] = lbl; queue[tail++] = n3; }
      if (mask[n4] && labels[n4] === 0) { labels[n4] = lbl; queue[tail++] = n4; }
    }
    if (tail > bestSize) {
      bestSize = tail;
      bestLabel = lbl;
    }
  }

  if (bestSize < 200) return [];

  // Find topmost-leftmost pixel of the largest component
  let startX = -1;
  let startY = -1;
  for (let y = 1; y < rh - 1 && startX < 0; y++) {
    const row = y * rw;
    for (let x = 1; x < rw - 1; x++) {
      if (labels[row + x] === bestLabel) {
        startX = x;
        startY = y;
        break;
      }
    }
  }
  if (startX < 0) return [];

  // Moore-Neighbor outer boundary trace with Jacob's stopping criterion
  const raw: Point2D[] = [];
  let cx = startX;
  let cy = startY;
  let searchStart = 5; // West (4) is guaranteed background, start clockwise at NW (5)
  let firstNextX = -1;
  let firstNextY = -1;
  const maxSteps = Math.max(1024, (rw + rh) * 8);

  for (let step = 0; step < maxSteps; step++) {
    raw.push([cx, cy]);
    let foundDir = -1;
    for (let k = 0; k < 8; k++) {
      const d = (searchStart + k) & 7;
      const nx = cx + MOORE_DX[d];
      const ny = cy + MOORE_DY[d];
      if (labels[ny * rw + nx] === bestLabel) {
        foundDir = d;
        break;
      }
    }
    if (foundDir < 0) break;
    const nx = cx + MOORE_DX[foundDir];
    const ny = cy + MOORE_DY[foundDir];
    if (step === 0) {
      firstNextX = nx;
      firstNextY = ny;
    } else if (cx === startX && cy === startY && nx === firstNextX && ny === firstNextY) {
      raw.pop(); // Remove duplicate start pixel
      break;
    }
    cx = nx;
    cy = ny;
    searchStart = (foundDir & 1) === 0 ? (foundDir + 7) & 7 : (foundDir + 6) & 7;
  }

  if (raw.length < numPoints) return [];

  // Two light circular smoothing passes to remove 1px staircase jitter
  let pts = raw;
  for (let pass = 0; pass < 2; pass++) {
    const len = pts.length;
    const next: Point2D[] = new Array(len);
    for (let i = 0; i < len; i++) {
      const prev = pts[(i + len - 1) % len];
      const curr = pts[i];
      const nxt = pts[(i + 1) % len];
      next[i] = [
        0.25 * prev[0] + 0.5 * curr[0] + 0.25 * nxt[0],
        0.25 * prev[1] + 0.5 * curr[1] + 0.25 * nxt[1],
      ];
    }
    pts = next;
  }

  // Locate chin (max Y); break near-ties by picking closest to horizontal midpoint of bottom pixels
  let maxContourY = -Infinity;
  for (let i = 0; i < pts.length; i++) {
    if (pts[i][1] > maxContourY) maxContourY = pts[i][1];
  }
  let sumBottomX = 0;
  let bottomCount = 0;
  for (let i = 0; i < pts.length; i++) {
    if (pts[i][1] >= maxContourY - 1.0) {
      sumBottomX += pts[i][0];
      bottomCount++;
    }
  }
  const midBottomX = bottomCount > 0 ? sumBottomX / bottomCount : rw * 0.5;
  let chinIdx = 0;
  let bestScore = Infinity;
  for (let i = 0; i < pts.length; i++) {
    if (pts[i][1] >= maxContourY - 1.0) {
      const score = Math.abs(pts[i][0] - midBottomX) + (maxContourY - pts[i][1]) * 4;
      if (score < bestScore) {
        bestScore = score;
        chinIdx = i;
      }
    }
  }

  // Rotate so index 0 is the chin
  let ordered: Point2D[] = new Array(pts.length);
  for (let i = 0; i < pts.length; i++) {
    ordered[i] = pts[(chinIdx + i) % pts.length];
  }

  // Ensure initial travel from the chin moves toward +X first
  const probeIdx = Math.max(1, Math.min(ordered.length - 1, Math.floor(ordered.length * 0.12)));
  if (ordered[probeIdx][0] < ordered[0][0]) {
    ordered = [ordered[0], ...ordered.slice(1).reverse()];
  }

  // Arc-length parameterization and uniform resampling
  const len = ordered.length;
  const cumLen = new Float64Array(len + 1);
  for (let i = 0; i < len; i++) {
    const a = ordered[i];
    const b = ordered[(i + 1) % len];
    cumLen[i + 1] = cumLen[i] + Math.hypot(b[0] - a[0], b[1] - a[1]);
  }
  const totalLen = cumLen[len];
  if (totalLen < 32) return [];

  const resampled: Point2D[] = [];
  let seg = 0;
  for (let k = 0; k < numPoints; k++) {
    const target = (k / numPoints) * totalLen;
    while (seg < len - 1 && cumLen[seg + 1] < target) seg++;
    const segStart = cumLen[seg];
    const segLen = Math.max(1e-9, cumLen[seg + 1] - segStart);
    const t = Math.max(0, Math.min(1, (target - segStart) / segLen));
    const a = ordered[seg];
    const b = ordered[(seg + 1) % len];
    const rx = a[0] + (b[0] - a[0]) * t;
    const ry = a[1] + (b[1] - a[1]) * t;
    resampled.push([(rx + minX - 0.5) / width, (ry + minY - 0.5) / height]);
  }

  return resampled;
}

export interface HairLockDepth {
  readonly valid: boolean;
  readonly bins: number;
  readonly xMin: number;
  readonly xMax: number;
  readonly topY: Float32Array;
  readonly bottomY: Float32Array;
  /** Returns normalized 0..1 strand depth (0 = root/top of column, 1 = hanging tip) for normalized (x, y). */
  at(x: number, y: number): number;
}

/**
 * Computes per-X-column smoothed vertical top/bottom extents of opaque hair pixels
 * so `.at(x, y)` returns normalized `0..1` strand depth (0 at root, 1 at hanging tip),
 * matching psd2live's `HairTurn.LockDepth`.
 */
export function computeHairLockDepth(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  bins = 24
): HairLockDepth {
  const nBins = Math.max(4, Math.floor(bins));
  const topY = new Float32Array(nBins);
  const bottomY = new Float32Array(nBins);

  if (width <= 0 || height <= 0 || rgba.length < width * height * 4) {
    return { valid: false, bins: nBins, xMin: 0, xMax: 1, topY, bottomY, at: () => 0 };
  }

  let minX = width;
  let maxX = -1;
  let minY = height;
  let maxY = -1;
  let count = 0;

  for (let y = 0; y < height; y++) {
    let idx = y * width * 4 + 3;
    for (let x = 0; x < width; x++, idx += 4) {
      if (rgba[idx] > 32) {
        count++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (count < 16 || maxX <= minX || maxY <= minY) {
    return { valid: false, bins: nBins, xMin: 0, xMax: 1, topY, bottomY, at: () => 0 };
  }

  const colTop = new Float32Array(nBins).fill(height);
  const colBottom = new Float32Array(nBins).fill(-1);
  const hasBin = new Uint8Array(nBins);
  const spanX = Math.max(1, maxX - minX + 1);

  for (let y = minY; y <= maxY; y++) {
    let idx = (y * width + minX) * 4 + 3;
    for (let x = minX; x <= maxX; x++, idx += 4) {
      if (rgba[idx] <= 32) continue;
      const b = Math.min(nBins - 1, Math.floor(((x - minX) / spanX) * nBins));
      if (y < colTop[b]) colTop[b] = y;
      if (y > colBottom[b]) colBottom[b] = y;
      hasBin[b] = 1;
    }
  }

  // Fill any sparse/empty bins from nearest valid neighbor
  for (let b = 0; b < nBins; b++) {
    if (hasBin[b]) continue;
    let bestDist = Infinity;
    let bestIdx = -1;
    for (let k = 0; k < nBins; k++) {
      if (!hasBin[k]) continue;
      const d = Math.abs(k - b);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = k;
      }
    }
    if (bestIdx >= 0) {
      colTop[b] = colTop[bestIdx];
      colBottom[b] = colBottom[bestIdx];
    } else {
      colTop[b] = minY;
      colBottom[b] = maxY;
    }
  }

  // Normalize to [0, 1] and apply 2-pass smoothing across bins
  for (let b = 0; b < nBins; b++) {
    topY[b] = colTop[b] / height;
    bottomY[b] = colBottom[b] / height;
  }

  const tmpTop = new Float32Array(nBins);
  const tmpBot = new Float32Array(nBins);
  for (let pass = 0; pass < 2; pass++) {
    for (let b = 0; b < nBins; b++) {
      const l = Math.max(0, b - 1);
      const r = Math.min(nBins - 1, b + 1);
      tmpTop[b] = 0.25 * topY[l] + 0.5 * topY[b] + 0.25 * topY[r];
      tmpBot[b] = 0.25 * bottomY[l] + 0.5 * bottomY[b] + 0.25 * bottomY[r];
    }
    topY.set(tmpTop);
    bottomY.set(tmpBot);
  }

  const xMin = minX / width;
  const xMax = (maxX + 1) / width;
  const normSpanX = Math.max(1e-6, xMax - xMin);

  return {
    valid: true,
    bins: nBins,
    xMin,
    xMax,
    topY,
    bottomY,
    at(x: number, y: number): number {
      const t = Math.max(0, Math.min(1, (x - xMin) / normSpanX)) * (nBins - 1);
      const b0 = Math.floor(t);
      const b1 = Math.min(nBins - 1, b0 + 1);
      const f = t - b0;
      const ty = topY[b0] * (1 - f) + topY[b1] * f;
      const by = bottomY[b0] * (1 - f) + bottomY[b1] * f;
      const span = Math.max(1e-4, by - ty);
      return Math.max(0, Math.min(1, (y - ty) / span));
    },
  };
}
