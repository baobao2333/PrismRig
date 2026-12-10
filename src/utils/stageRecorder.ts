import type { AvatarModel, StageBackground } from '../types/rig';
import type { CameraTransform } from '../engine/live2dRenderer';

export interface RecordingStartInfo {
  width: number;
  height: number;
  mimeType: string;
  ext: 'mp4' | 'webm';
}

export interface RecordingResult {
  blob: Blob;
  durationMs: number;
  width: number;
  height: number;
  mimeType: string;
  ext: 'mp4' | 'webm';
}

interface CropRect {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
}

function pickSupportedMimeType(): { mimeType: string; ext: 'mp4' | 'webm' } {
  if (typeof MediaRecorder === 'undefined') {
    throw new Error('当前浏览器不支持 MediaRecorder 视频录制，请使用最新版 Chrome / Edge / Safari。');
  }
  const candidates: Array<{ mimeType: string; ext: 'mp4' | 'webm' }> = [
    { mimeType: 'video/mp4;codecs=avc1.42E01E', ext: 'mp4' },
    { mimeType: 'video/mp4;codecs=h264', ext: 'mp4' },
    { mimeType: 'video/mp4', ext: 'mp4' },
    { mimeType: 'video/webm;codecs=vp9', ext: 'webm' },
    { mimeType: 'video/webm;codecs=vp8', ext: 'webm' },
    { mimeType: 'video/webm', ext: 'webm' },
  ];
  for (const c of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(c.mimeType)) return c;
    } catch {
      // continue
    }
  }
  return { mimeType: '', ext: 'webm' };
}

/**
 * Scan the live WebGL canvas once (downsampled) to find the true painted character
 * silhouette so the recorded video crops tightly around the character with generous
 * headroom for hair/skirt physics and zero wasted empty sidebars.
 */
function computeTightRecordingLayout(
  webglCanvas: HTMLCanvasElement,
  model: AvatarModel,
  camera: CameraTransform
): { crop: CropRect; outW: number; outH: number } {
  const cw = Math.max(1, webglCanvas.width);
  const ch = Math.max(1, webglCanvas.height);
  const mw = model.width || 864;
  const mh = model.height || 1152;

  // Fallback theoretical artboard rect on the WebGL canvas (matches live2dRenderer.ts VERT_SRC)
  const scale = Math.min(cw / mw, ch / mh) * 0.92 * camera.zoom;
  const artW = mw * scale;
  const artH = mh * scale;
  let minX = cw * 0.5 + camera.panX * cw - artW * 0.5;
  let maxX = minX + artW;
  let minY = ch * 0.5 + camera.panY * ch - artH * 0.5;
  let maxY = minY + artH;

  // Measure actual rendered non-transparent silhouette so extra transparent margins inside the PNG are trimmed
  let isFlatBottomCut = false;
  try {
    const sampleW = 160;
    const sampleH = Math.max(64, Math.round((ch / cw) * sampleW));
    const sc = document.createElement('canvas');
    sc.width = sampleW;
    sc.height = sampleH;
    const sctx = sc.getContext('2d', { willReadFrequently: true });
    if (sctx) {
      sctx.clearRect(0, 0, sampleW, sampleH);
      sctx.drawImage(webglCanvas, 0, 0, sampleW, sampleH);
      const data = sctx.getImageData(0, 0, sampleW, sampleH).data;
      let sx0 = sampleW;
      let sy0 = sampleH;
      let sx1 = 0;
      let sy1 = 0;
      let count = 0;
      for (let y = 0; y < sampleH; y++) {
        const rowOff = y * sampleW * 4;
        for (let x = 0; x < sampleW; x++) {
          if (data[rowOff + x * 4 + 3] > 20) {
            count++;
            if (x < sx0) sx0 = x;
            if (x > sx1) sx1 = x;
            if (y < sy0) sy0 = y;
            if (y > sy1) sy1 = y;
          }
        }
      }
      if (count > 24 && sx1 > sx0 && sy1 > sy0) {
        // Detect flat-cut bust/half-body portraits: wide opaque row at the bottom edge of the silhouette
        const checkRow = Math.max(sy0, sy1 - 1);
        let bottomOpaque = 0;
        const rowOff = checkRow * sampleW * 4;
        for (let x = sx0; x <= sx1; x++) {
          if (data[rowOff + x * 4 + 3] > 28) bottomOpaque++;
        }
        isFlatBottomCut = bottomOpaque / Math.max(1, sx1 - sx0 + 1) >= 0.32;

        minX = (sx0 / sampleW) * cw;
        maxX = ((sx1 + 1) / sampleW) * cw;
        minY = (sy0 / sampleH) * ch;
        maxY = ((isFlatBottomCut ? sy1 : sy1 + 1) / sampleH) * ch;
      }
    }
  } catch {
    // Keep theoretical artboard bounds
  }

  const paintW = Math.max(64, maxX - minX);
  const paintH = Math.max(64, maxY - minY);

  // Add calibrated breathing room for head tilt, twin-tail swing, wind, and vertical bounce
  const padL = paintW * 0.13;
  const padR = paintW * 0.13;
  const padT = paintH * 0.1;
  // Flush-anchor flat-cut bust/half-body portraits to the bottom frame edge so there is no floating gap;
  // for full-body standing characters, leave a gentle floor margin.
  const nearBottom = maxY > ch * 0.88;
  const padB = isFlatBottomCut ? -paintH * 0.008 : nearBottom ? paintH * 0.02 : paintH * 0.055;

  let sx = minX - padL;
  let sy = minY - padT;
  let sw = paintW + padL + padR;
  let sh = paintH + padT + padB;

  // Clamp aspect ratio to a handsome portrait/square showcase frame [0.62 .. 0.92]
  const rawAr = sw / Math.max(1, sh);
  const targetAr = Math.max(0.62, Math.min(0.92, rawAr));

  if (rawAr < targetAr) {
    // Slightly widen crop centered on character
    const nextW = sh * targetAr;
    sx -= (nextW - sw) * 0.5;
    sw = nextW;
  } else if (rawAr > targetAr) {
    // Slightly heighten crop biased toward top headroom (keep flat-cut bottom flush!)
    const nextH = sw / targetAr;
    sy -= (nextH - sh) * (isFlatBottomCut ? 1.0 : 0.7);
    sh = nextH;
  }

  // Keep crop within WebGL canvas bounds without distorting aspect ratio
  if (sw > cw) {
    const shrink = cw / sw;
    sw = cw;
    sh *= shrink;
  }
  if (sh > ch) {
    const shrink = ch / sh;
    sh = ch;
    sw *= shrink;
  }
  sx = Math.max(0, Math.min(cw - sw, sx));
  sy = Math.max(0, Math.min(ch - sh, sy));

  // Crisp HD portrait output (height 1080px, strictly even width/height for H.264/VP9 encoders)
  const outH = 1080;
  const outW = Math.max(480, Math.round((outH * (sw / Math.max(1, sh))) / 2) * 2);

  return {
    crop: { sx, sy, sw, sh },
    outW,
    outH,
  };
}

/**
 * Pre-render a studio-crafted backdrop onto an offscreen canvas so every recorded
 * frame looks rich, full, and intentional instead of a flat empty void.
 * Chroma mode stays 100% pure solid #00D62B green for effortless video keying.
 */
function createStyledBackdropCanvas(
  w: number,
  h: number,
  background: StageBackground
): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  if (!ctx) return c;

  if (background === 'chroma') {
    ctx.fillStyle = '#00D62B';
    ctx.fillRect(0, 0, w, h);
    return c;
  }

  if (background === 'ink') {
    // Deep studio spotlight vignette
    const grad = ctx.createRadialGradient(w * 0.5, h * 0.42, w * 0.06, w * 0.5, h * 0.5, Math.max(w, h) * 0.72);
    grad.addColorStop(0, '#273047');
    grad.addColorStop(0.55, '#191E2B');
    grad.addColorStop(1, '#10131C');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, w, h);

    // Soft cobalt studio rim halo behind character
    const halo = ctx.createRadialGradient(w * 0.5, h * 0.42, 0, w * 0.5, h * 0.42, w * 0.48);
    halo.addColorStop(0, 'rgba(79, 125, 255, 0.16)');
    halo.addColorStop(1, 'rgba(79, 125, 255, 0)');
    ctx.fillStyle = halo;
    ctx.fillRect(0, 0, w, h);

    drawDotGrid(ctx, w, h, 26, 'rgba(255, 255, 255, 0.055)');
    drawFrameAccents(ctx, w, h, 'rgba(255, 255, 255, 0.14)');
    return c;
  }

  if (background === 'grid') {
    const tile = 24;
    ctx.fillStyle = '#F7F5F0';
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#EAE5DC';
    for (let y = 0; y < h; y += tile) {
      for (let x = 0; x < w; x += tile) {
        if (((x / tile) + (y / tile)) % 2 === 0) {
          ctx.fillRect(x, y, tile, tile);
        }
      }
    }
    const vig = ctx.createRadialGradient(w * 0.5, h * 0.46, w * 0.25, w * 0.5, h * 0.5, Math.max(w, h) * 0.72);
    vig.addColorStop(0, 'rgba(255, 255, 255, 0)');
    vig.addColorStop(1, 'rgba(26, 25, 23, 0.08)');
    ctx.fillStyle = vig;
    ctx.fillRect(0, 0, w, h);
    drawFrameAccents(ctx, w, h, 'rgba(26, 25, 23, 0.12)');
    return c;
  }

  // Default 'paper': Warm Atelier studio card with soft spotlight & subtle drafting texture
  const grad = ctx.createRadialGradient(w * 0.5, h * 0.4, w * 0.05, w * 0.5, h * 0.5, Math.max(w, h) * 0.74);
  grad.addColorStop(0, '#FDFBF7');
  grad.addColorStop(0.58, '#F3EFE6');
  grad.addColorStop(1, '#E5DED0');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);

  // Subtle warm cobalt + rose ambient studio aura behind the character so the frame feels full & vibrant
  const glowA = ctx.createRadialGradient(w * 0.32, h * 0.34, 0, w * 0.32, h * 0.34, w * 0.52);
  glowA.addColorStop(0, 'rgba(37, 78, 219, 0.065)');
  glowA.addColorStop(1, 'rgba(37, 78, 219, 0)');
  ctx.fillStyle = glowA;
  ctx.fillRect(0, 0, w, h);

  const glowB = ctx.createRadialGradient(w * 0.72, h * 0.62, 0, w * 0.72, h * 0.62, w * 0.48);
  glowB.addColorStop(0, 'rgba(232, 93, 42, 0.055)');
  glowB.addColorStop(1, 'rgba(232, 93, 42, 0)');
  ctx.fillStyle = glowB;
  ctx.fillRect(0, 0, w, h);

  drawDotGrid(ctx, w, h, 26, 'rgba(26, 25, 23, 0.055)');
  drawFrameAccents(ctx, w, h, 'rgba(26, 25, 23, 0.13)');
  return c;
}

function drawDotGrid(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  step: number,
  color: string
): void {
  ctx.fillStyle = color;
  for (let y = step; y < h; y += step) {
    for (let x = step; x < w; x += step) {
      ctx.beginPath();
      ctx.arc(x, y, 1.15, 0, Math.PI * 2);
      ctx.fill();
    }
  }
}

function drawFrameAccents(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  color: string
): void {
  const m = 24;
  const len = 18;
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.beginPath();
  // Top-left
  ctx.moveTo(m, m + len);
  ctx.lineTo(m, m);
  ctx.lineTo(m + len, m);
  // Top-right
  ctx.moveTo(w - m - len, m);
  ctx.lineTo(w - m, m);
  ctx.lineTo(w - m, m + len);
  // Bottom-left
  ctx.moveTo(m, h - m - len);
  ctx.lineTo(m, h - m);
  ctx.lineTo(m + len, h - m);
  // Bottom-right
  ctx.moveTo(w - m - len, h - m);
  ctx.lineTo(w - m, h - m);
  ctx.lineTo(w - m, h - m - len);
  ctx.stroke();
}

export class StageVideoRecorder {
  private recCanvas: HTMLCanvasElement;
  private recCtx: CanvasRenderingContext2D;
  private backdropCanvas: HTMLCanvasElement;
  private crop: CropRect;
  private mediaRecorder: MediaRecorder;
  private stream: MediaStream;
  private chunks: Blob[] = [];
  private startedAt: number;
  private lastDrawAt = 0;
  private mimeType: string;
  private ext: 'mp4' | 'webm';
  private stopped = false;

  public readonly width: number;
  public readonly height: number;

  constructor(
    webglCanvas: HTMLCanvasElement,
    model: AvatarModel,
    camera: CameraTransform,
    background: StageBackground
  ) {
    const { mimeType, ext } = pickSupportedMimeType();
    this.mimeType = mimeType;
    this.ext = ext;

    const layout = computeTightRecordingLayout(webglCanvas, model, camera);
    this.crop = layout.crop;
    this.width = layout.outW;
    this.height = layout.outH;

    this.recCanvas = document.createElement('canvas');
    this.recCanvas.width = this.width;
    this.recCanvas.height = this.height;
    const ctx = this.recCanvas.getContext('2d');
    if (!ctx) throw new Error('无法初始化视频录制画布上下文');
    this.recCtx = ctx;

    this.backdropCanvas = createStyledBackdropCanvas(this.width, this.height, background);

    // Draw initial frame immediately before starting MediaRecorder so frame 0 is never blank
    this.drawFrame(webglCanvas);

    this.stream = this.recCanvas.captureStream(30);
    const recorderOpts: MediaRecorderOptions = {
      videoBitsPerSecond: 6_000_000,
    };
    if (this.mimeType) {
      recorderOpts.mimeType = this.mimeType;
    }

    this.mediaRecorder = new MediaRecorder(this.stream, recorderOpts);
    this.mediaRecorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        this.chunks.push(ev.data);
      }
    };

    this.startedAt = performance.now();
    this.mediaRecorder.start(250);
  }

  public getInfo(): RecordingStartInfo {
    return {
      width: this.width,
      height: this.height,
      mimeType: this.mimeType || 'video/webm',
      ext: this.ext,
    };
  }

  public captureFrame(webglCanvas: HTMLCanvasElement, now: number): void {
    if (this.stopped) return;
    // Cap compositor draws around ~30fps so high-refresh monitors (120/165Hz) don't waste CPU
    if (now - this.lastDrawAt < 30) return;
    this.lastDrawAt = now;
    this.drawFrame(webglCanvas);
  }

  private drawFrame(webglCanvas: HTMLCanvasElement): void {
    const ctx = this.recCtx;
    ctx.drawImage(this.backdropCanvas, 0, 0);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(
      webglCanvas,
      this.crop.sx,
      this.crop.sy,
      this.crop.sw,
      this.crop.sh,
      0,
      0,
      this.width,
      this.height
    );
  }

  public stop(): Promise<RecordingResult> {
    if (this.stopped) {
      return Promise.resolve({
        blob: new Blob(this.chunks, { type: this.mimeType || 'video/webm' }),
        durationMs: Math.max(0, performance.now() - this.startedAt),
        width: this.width,
        height: this.height,
        mimeType: this.mimeType || 'video/webm',
        ext: this.ext,
      });
    }
    this.stopped = true;
    const durationMs = Math.max(100, performance.now() - this.startedAt);

    return new Promise<RecordingResult>((resolve) => {
      this.mediaRecorder.onstop = () => {
        for (const track of this.stream.getTracks()) {
          track.stop();
        }
        const finalMime =
          this.mediaRecorder.mimeType || this.mimeType || (this.ext === 'mp4' ? 'video/mp4' : 'video/webm');
        const finalExt: 'mp4' | 'webm' = finalMime.includes('mp4') ? 'mp4' : this.ext;
        const blob = new Blob(this.chunks, { type: finalMime });
        resolve({
          blob,
          durationMs,
          width: this.width,
          height: this.height,
          mimeType: finalMime,
          ext: finalExt,
        });
      };

      if (this.mediaRecorder.state !== 'inactive') {
        try {
          this.mediaRecorder.requestData();
        } catch {
          // ignore
        }
        this.mediaRecorder.stop();
      } else {
        for (const track of this.stream.getTracks()) {
          track.stop();
        }
        resolve({
          blob: new Blob(this.chunks, { type: this.mimeType || 'video/webm' }),
          durationMs,
          width: this.width,
          height: this.height,
          mimeType: this.mimeType || 'video/webm',
          ext: this.ext,
        });
      }
    });
  }
}

export function triggerVideoDownload(blob: Blob, modelName: string, ext: 'mp4' | 'webm'): string {
  const safeName =
    modelName
      .trim()
      .replace(/[\\/:*?"<>|\s]+/g, '_')
      .slice(0, 40) || 'komarig_avatar';
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const filename = `${safeName}_live2d_${ts}.${ext}`;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
  return filename;
}
