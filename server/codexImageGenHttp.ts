export type ImageGenMode = 'codex-cli' | 'http';
export const DEFAULT_IMAGEGEN_HTTP_BASE_URL = 'https://api.openai.com/v1';
export const DEFAULT_IMAGEGEN_MODEL = 'codex-imagegen';

export type ImageGenHttpConfig = { baseUrl: string; apiKey: string; model: string };
export type ImageGenConfig = { mode: ImageGenMode; cliModel?: string; http: ImageGenHttpConfig };
export type GenerateCharacterRequest = {
  prompt: string;
  aspectRatio?: '3:4' | '1:1' | '2:3';
  imageSize?: '1K' | '2K';
};

export interface ImageGenHealth {
  mode: ImageGenMode;
  model: string;
  ready: boolean;
  hasServerKey: boolean;
  codexCliAvailable: boolean;
  codexCliVersion: string | null;
  codexAuthPresent: boolean;
  reason: string | null;
}

export interface ImageGenConnectionResult {
  ok: boolean;
  mode: ImageGenMode;
  model: string;
  latencyMs: number;
  message: string;
  version?: string;
}

export class ImageGenRequestError extends Error {
  constructor(message: string, readonly statusCode: number) {
    super(message);
  }
}

interface ImageGenEnv {
  IMAGEGEN_MODE?: string;
  IMAGEGEN_BASE_URL?: string;
  IMAGEGEN_API_KEY?: string;
  OPENAI_API_KEY?: string;
  IMAGEGEN_MODEL?: string;
  CODEX_MODEL?: string;
}

export function getImageGenServerKey(env: ImageGenEnv): string {
  return env.IMAGEGEN_API_KEY?.trim() || env.OPENAI_API_KEY?.trim() || '';
}

export function resolveImageGenConfig(
  header: (name: string) => string | null | undefined,
  env: ImageGenEnv,
  defaultMode: ImageGenMode,
  override?: unknown
): ImageGenConfig {
  const body = override as Partial<Omit<ImageGenConfig, 'http'> & { http: Partial<ImageGenHttpConfig> }> | undefined;
  const trimmed = (value: unknown) => typeof value === 'string' ? value.trim() : '';
  const mode = trimmed(body?.mode) || trimmed(header('x-imagegen-mode')) || env.IMAGEGEN_MODE?.trim() || defaultMode;
  if (mode !== 'codex-cli' && mode !== 'http') {
    throw new ImageGenRequestError('生图模式必须是 codex-cli 或 http。', 400);
  }
  const serverBaseUrl = env.IMAGEGEN_BASE_URL?.trim().replace(/\/+$/, '') || DEFAULT_IMAGEGEN_HTTP_BASE_URL;
  const baseUrl = (trimmed(body?.http?.baseUrl) || trimmed(header('x-imagegen-base-url')) || serverBaseUrl)
    .replace(/\/+$/, '');
  return {
    mode,
    cliModel: trimmed(body?.cliModel) || trimmed(header('x-imagegen-cli-model')) || env.CODEX_MODEL?.trim(),
    http: {
      baseUrl,
      // A client-selected relay must never receive a server credential for another upstream.
      apiKey: trimmed(body?.http?.apiKey) || trimmed(header('x-imagegen-api-key')) ||
        (baseUrl === serverBaseUrl ? getImageGenServerKey(env) : ''),
      model: trimmed(body?.http?.model) || trimmed(header('x-imagegen-model')) || env.IMAGEGEN_MODEL?.trim() ||
        DEFAULT_IMAGEGEN_MODEL,
    },
  };
}

export function validateHttpImageGenConfig(cfg: ImageGenHttpConfig): void {
  const url = URL.parse(cfg.baseUrl);
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new ImageGenRequestError('请填写有效的 HTTP 生图 Base URL（不含凭据、查询参数或片段）。', 400);
  }
  if (!cfg.apiKey) {
    throw new ImageGenRequestError('未配置 codex-imagegen HTTP API Key，请在「API 设置」中配置生图渠道。', 401);
  }
  if (!/^[\x21-\x7e]+$/.test(cfg.apiKey)) {
    throw new ImageGenRequestError('生图 API Key 格式无效，请检查是否包含空格、换行或非 ASCII 字符。', 400);
  }
}

export function getHttpImageGenHealth(cfg: ImageGenHttpConfig, hasServerKey: boolean): ImageGenHealth {
  let reason: string | null = null;
  try {
    validateHttpImageGenConfig(cfg);
  } catch (err) {
    if (!(err instanceof ImageGenRequestError)) throw err;
    reason = err.message;
  }
  return {
    mode: 'http', model: cfg.model, ready: reason === null, hasServerKey,
    codexCliAvailable: false, codexCliVersion: null, codexAuthPresent: false, reason,
  };
}

export function buildCharacterGenerationPrompt(prompt: string): string {
  return [
    'Create a high-craft Live2D-ready anime VTuber bust-up character illustration.',
    `Character description: ${prompt}`,
    'Composition requirements for Live2D rigging:',
    '- Strictly symmetrical front-facing bust-up / upper-body view centered in the frame.',
    '- Head positioned in the upper half, shoulders and upper torso in the lower half.',
    '- Eyes fully open, crisp and symmetrical, looking straight forward at the viewer.',
    '- Neutral relaxed small closed mouth.',
    '- Arms resting naturally at the sides, NOT crossing over the chest or face.',
    '- Clean separation between hair strands, face silhouette, neck, and outfit collar.',
    '- Crisp Japanese anime cel shading, clean lineart, studio lighting, no shadows outside the silhouette.',
    'Use a truly transparent background (native alpha channel), not a painted checkerboard.',
  ].join('\n');
}

export function buildBackgroundRemovalPrompt(): string {
  return [
    'Isolate the character cleanly from the background as a transparent PNG with a native alpha channel.',
    'Keep the input canvas dimensions and every character pixel in the EXACT same position, scale, colors, and lineart.',
    'Do NOT crop, rescale, shift, redraw facial features, or change the outfit.',
    'Remove the entire background with crisp anti-aliased silhouette edges and hair strand transparency.',
  ].join(' ');
}

function hasPngSignature(bytes: Uint8Array): boolean {
  return [137, 80, 78, 71, 13, 10, 26, 10].every((b, i) => bytes[i] === b);
}

export function assertTransparentPngBytes(bytes: Uint8Array, mimeType?: string): void {
  const corrupt = '生图渠道返回了空白或损坏的图片数据。';
  if (bytes.length === 0) throw new Error(corrupt);
  if (mimeType?.toLowerCase() !== 'image/png' && !hasPngSignature(bytes)) return;
  if (!hasPngSignature(bytes) || bytes.length < 33) throw new Error(corrupt);

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452 ||
      view.getUint32(16) === 0 || view.getUint32(20) === 0) throw new Error(corrupt);
  const colorType = bytes[25];
  if (![0, 2, 3, 4, 6].includes(colorType)) throw new Error(corrupt);
  let hasTransparency = colorType === 4 || colorType === 6;
  let hasData = false;
  for (let pos = 33; pos + 12 <= bytes.length;) {
    const length = view.getUint32(pos);
    const type = view.getUint32(pos + 4);
    const end = pos + 12 + length;
    if (end > bytes.length) break;
    if (type === 0x74524e53 && !hasData) { // tRNS, before IDAT
      hasTransparency ||= (colorType === 0 && length === 2) || (colorType === 2 && length === 6) ||
        (colorType === 3 && length > 0 && length <= 256);
    }
    if (type === 0x49444154 && length > 0) hasData = true; // IDAT
    if (type === 0x49454e44 && length === 0 && hasData) { // IEND
      if (!hasTransparency) throw new Error('生图渠道返回的 PNG 没有 Alpha 透明通道，请切换至支持透明输出的模型。');
      return;
    }
    pos = end;
  }
  throw new Error(corrupt);
}

export function mapHttpImageSize(model: string, aspectRatio?: string, imageSize?: '1K' | '2K'): string {
  const large = imageSize === '2K' && /gpt-image-2/i.test(model);
  if (aspectRatio === '1:1') return large ? '2048x2048' : '1024x1024';
  return large ? '1536x2048' : '1024x1536';
}

const INPUT_IMAGE_LIMIT = 20 * 1024 * 1024;
const IMAGE_DATA_URL = /^data:(image\/(?:png|jpeg|webp));base64,([a-zA-Z0-9+/]+={0,2})$/i;

function binaryBytes(binary: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function decodeInputImage(input: string) {
  const match = IMAGE_DATA_URL.exec(input);
  if (!match) throw new ImageGenRequestError('请输入有效的 PNG、JPEG 或 WebP 图片数据。', 400);
  const [, rawMime, base64] = match;
  if (base64.length > 4 * Math.ceil(INPUT_IMAGE_LIMIT / 3)) {
    throw new ImageGenRequestError('源图片大小不能超过 20MB。', 400);
  }
  let binary: string;
  try {
    binary = atob(base64);
  } catch (err) {
    if (!(err instanceof DOMException) || err.name !== 'InvalidCharacterError') throw err;
    throw new ImageGenRequestError('源图片的 Base64 数据无效。', 400);
  }
  if (binary.length > INPUT_IMAGE_LIMIT) throw new ImageGenRequestError('源图片大小不能超过 20MB。', 400);
  const mimeType = rawMime.toLowerCase();
  const ext = mimeType === 'image/jpeg' ? 'jpg' : mimeType.slice(6);
  return { mimeType, ext, bytes: binaryBytes(binary) };
}

type ImageRequest = {
  prompt: string;
  inputImage?: string;
  aspectRatio?: GenerateCharacterRequest['aspectRatio'];
  imageSize: NonNullable<GenerateCharacterRequest['imageSize']>;
};

interface ImageItem { b64_json?: string; url?: string; image_url?: { url?: string } }
interface ImagePayload {
  data?: ImageItem[];
  choices?: { message?: { images?: ImageItem[]; content?: string | (ImageItem & { type?: string })[] } }[];
}

function inferMimeType(bytes: Uint8Array): string {
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg';
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46 &&
      bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp';
  return 'image/png'; // Requested output format, also rejects unrecognized bytes.
}

async function readImage(payload: ImagePayload, signal: AbortSignal): Promise<string> {
  const message = payload.choices?.[0]?.message;
  const content = message?.content;
  const item = payload.data?.[0] ?? message?.images?.[0] ??
    (Array.isArray(content) ? content.find((part) => part.type === 'image_url') : undefined);
  let url = item?.url || item?.image_url?.url;
  if (!url && !item?.b64_json && typeof content === 'string') {
    const match = /!\[[^\]\r\n]*\]\(\s*(https?:\/\/[^\s)]+)\s*\)|(data:image\/(?:png|jpeg|webp);base64,[a-z\d+/]+={0,2})/i.exec(content);
    url = match?.[1] ?? match?.[2];
  }
  const data = url ? IMAGE_DATA_URL.exec(url) : null;
  const base64 = item?.b64_json || data?.[2];
  if (base64) {
    const bytes = binaryBytes(atob(base64));
    const mimeType = data?.[1].toLowerCase() || inferMimeType(bytes);
    assertTransparentPngBytes(bytes, mimeType);
    return `data:${mimeType};base64,${base64}`;
  }
  if (!url || !/^https?:\/\//i.test(url)) throw new Error('codex-imagegen 未返回可用的图片数据。');
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`无法下载生图结果（HTTP ${response.status}）。`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const contentType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  const mimeType = contentType === 'image/png' ? contentType : inferMimeType(bytes);
  assertTransparentPngBytes(bytes, mimeType);
  // Chunk the conversion to avoid overflowing the argument stack on large images.
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return `data:${mimeType};base64,${btoa(binary)}`;
}

function requestSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

async function checkResponse(response: Response, action: string): Promise<void> {
  if (response.ok) return;
  if (response.status === 400) {
    const detail = await response.text();
    if (/background|transparen(?:t|cy)|透明/i.test(detail) &&
        /unsupported|not support|doesn't support|only support|unrecognized|unknown|invalid[ _](?:value|parameter|option)|not (?:allowed|available)|不支持/i.test(detail)) {
      throw new Error('当前 HTTP 生图模型不支持透明背景输出。请切换为 codex-cli 模式，或改用支持透明输出的模型（如 gpt-image-1.5 或中转站的 codex-imagegen）。');
    }
  } else {
    await response.body?.cancel();
  }
  throw new Error(`${action}失败（HTTP ${response.status}），请检查 Base URL、API Key 与模型权限。`);
}

async function requestImage(cfg: ImageGenHttpConfig, req: ImageRequest, signal?: AbortSignal) {
  validateHttpImageGenConfig(cfg);
  const baseUrl = cfg.baseUrl.replace(/\/+$/, '');
  const headers = { Authorization: `Bearer ${cfg.apiKey}` };
  const upstreamSignal = requestSignal(signal, 240_000);
  const init: RequestInit = { method: 'POST', headers, signal: upstreamSignal, redirect: 'error' };
  const sendJson = (endpoint: string, body: object) => fetch(`${baseUrl}${endpoint}`, {
    ...init, headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const sendChat = () => {
    const canvas = req.aspectRatio
      ? `Target aspect ratio: ${req.aspectRatio}; resolution: ${req.imageSize}.`
      : 'Preserve the input canvas aspect ratio and dimensions.';
    const text = `${req.prompt}\nOutput a transparent RGBA PNG. ${canvas}`;
    const content = req.inputImage ? [
      { type: 'text', text }, { type: 'image_url', image_url: { url: req.inputImage } },
    ] : text;
    return sendJson('/chat/completions', {
      model: cfg.model, modalities: ['image', 'text'], messages: [{ role: 'user', content }],
    });
  };

  const input = req.inputImage === undefined ? undefined : decodeInputImage(req.inputImage);
  let response: Response;
  if (baseUrl.toLowerCase().includes('openrouter.ai')) {
    response = await sendChat();
  } else {
    const fields: Record<string, string> = {
      model: cfg.model, prompt: req.prompt, background: 'transparent', output_format: 'png',
    };
    if (baseUrl.toLowerCase().includes('vibeshell.ai')) {
      if (req.aspectRatio) fields.aspect_ratio = req.aspectRatio;
      fields.resolution = req.imageSize;
    } else if (req.aspectRatio) {
      fields.size = mapHttpImageSize(cfg.model, req.aspectRatio, req.imageSize);
    }
    if (input) {
      const form = new FormData();
      for (const [name, value] of Object.entries(fields)) form.set(name, value);
      form.set('image', new Blob([input.bytes], { type: input.mimeType }), `source.${input.ext}`);
      response = await fetch(`${baseUrl}/images/edits`, { ...init, body: form });
    } else {
      response = await sendJson('/images/generations', fields);
    }
    if ([404, 405, 501].includes(response.status)) {
      await response.body?.cancel();
      response = await sendChat();
    }
  }
  await checkResponse(response, 'codex-imagegen 生图请求');
  return readImage(await response.json() as ImagePayload, upstreamSignal);
}

export async function generateCharacterViaHttp(cfg: ImageGenHttpConfig, req: GenerateCharacterRequest, signal?: AbortSignal) {
  const imageUrl = await requestImage(cfg, {
    prompt: buildCharacterGenerationPrompt(req.prompt), aspectRatio: req.aspectRatio ?? '3:4', imageSize: req.imageSize ?? '1K',
  }, signal);
  return { imageUrl, model: cfg.model };
}

export function isolateCharacterBackgroundViaHttp(
  cfg: ImageGenHttpConfig, imageInput: string, imageSize: '1K' | '2K' = '1K', signal?: AbortSignal
) {
  return requestImage(cfg, { prompt: buildBackgroundRemovalPrompt(), inputImage: imageInput, imageSize }, signal);
}

export async function testHttpImageGenConnection(cfg: ImageGenHttpConfig, signal?: AbortSignal): Promise<ImageGenConnectionResult> {
  validateHttpImageGenConfig(cfg);
  const start = Date.now();
  const response = await fetch(`${cfg.baseUrl.replace(/\/+$/, '')}/models`, {
    headers: { Authorization: `Bearer ${cfg.apiKey}` }, signal: requestSignal(signal, 20_000), redirect: 'error',
  });
  await checkResponse(response, '生图渠道鉴权');
  await response.body?.cancel();
  const latencyMs = Date.now() - start;
  return { ok: true, mode: 'http', model: cfg.model, latencyMs, message: `鉴权通过（/models · ${latencyMs}ms，未消耗生图额度）` };
}
