import { GoogleGenAI } from '@google/genai';
import type { AvatarLandmarks, PartRole, RigPart } from '../src/types/rig.js';

export const DEFAULT_GOOGLE_IMAGE_MODEL = 'gemini-nano-banana-3';
export const DEFAULT_GOOGLE_VISION_MODEL = 'gemini-3.8-flash';
export const DEFAULT_RELAY_BASE_URL = 'https://vibeshell.ai/v1';
export const DEFAULT_RELAY_IMAGE_MODEL = 'google/gemini-nano-banana-3';
export const DEFAULT_RELAY_LAYER_MODEL = 'google/nano-banana-3-layer-decomposition';
export const DEFAULT_RELAY_VISION_MODEL = 'google/gemini-3.8-flash';

export type ApiProviderMode = 'relay' | 'google';

export interface ProviderConfig {
  provider: ApiProviderMode;
  apiKey: string;
  baseUrl?: string;
  imageModel?: string;
  layerModel?: string;
  visionModel?: string;
}

export interface HeadRoiPayload {
  imageUrl: string;
  box: { x: number; y: number; w: number; h: number };
  landmarks?: AvatarLandmarks;
}
export interface DecomposeOptions {
  mode: 'native-layered' | 'full-parts' | 'commercial-vts';
  imageSize?: '1K' | '2K';
  aspectRatio?: string;
  precomputedLandmarks?: AvatarLandmarks;
  precomputedHasTwinTails?: boolean;
  headRoi?: HeadRoiPayload;
  signal?: AbortSignal;
}

export interface ProgressCallback {
  (event: {
    step: number;
    totalSteps: number;
    stage: string;
    message: string;
    part?: RigPart;
    roiBox?: { x: number; y: number; w: number; h: number };
    landmarks?: AvatarLandmarks;
    done?: boolean;
  }): void;
}

interface ExtractedImage {
  data: string; // raw base64
  mimeType: string;
}

export function resolveEffectiveModels(cfg: ProviderConfig): {
  imageModel: string;
  layerModel: string | null;
  visionModel: string;
  baseUrl: string;
  protocol: 'gemini' | 'relay';
} {
  if (cfg.provider === 'google') {
    return {
      protocol: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com',
      imageModel: cfg.imageModel?.trim() || DEFAULT_GOOGLE_IMAGE_MODEL,
      layerModel: cfg.layerModel?.trim() || null,
      visionModel: cfg.visionModel?.trim() || DEFAULT_GOOGLE_VISION_MODEL,
    };
  }
  const baseUrl = (cfg.baseUrl?.trim() || DEFAULT_RELAY_BASE_URL).replace(/\/+$/, '');
  const explicitLayer = cfg.layerModel?.trim();
  const autoLayerModel =
    explicitLayer ||
    (baseUrl.includes('vibeshell.ai') ? DEFAULT_RELAY_LAYER_MODEL : null);

  return {
    protocol: 'relay',
    baseUrl,
    imageModel: cfg.imageModel?.trim() || DEFAULT_RELAY_IMAGE_MODEL,
    layerModel: autoLayerModel,
    visionModel: cfg.visionModel?.trim() || DEFAULT_RELAY_VISION_MODEL,
  };
}

function createGeminiClient(cfg: ProviderConfig, apiVersion?: string): GoogleGenAI {
  return new GoogleGenAI({
    apiKey: cfg.apiKey,
    ...(apiVersion ? { apiVersion } : {}),
    httpOptions: {
      ...(apiVersion ? { apiVersion } : {}),
      timeout: 300_000,
    },
  });
}

function stripDataUrl(input: string): { data: string; mimeType: string } {
  const match = input.match(/^data:([^;]+);base64,(.+)$/);
  if (match) {
    return { mimeType: match[1], data: match[2] };
  }
  return { mimeType: 'image/png', data: input };
}

function toDataUrl(base64: string, mimeType = 'image/png'): string {
  return `data:${mimeType};base64,${base64}`;
}

function normalizeRelayEndpoint(baseUrl: string, suffix: string): string {
  let clean = baseUrl.trim().replace(/\/+$/, '');
  if (!clean) clean = DEFAULT_RELAY_BASE_URL;
  // Strip any accidental endpoint path if user pasted a full URL
  clean = clean
    .replace(/\/chat\/completions$/, '')
    .replace(/\/images\/generations$/, '')
    .replace(/\/images\/edits$/, '');
  return `${clean}${suffix}`;
}

function buildRelayHeaders(cfg: ProviderConfig, baseUrl: string, json = true): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${cfg.apiKey}`,
  };
  if (json) {
    headers['Content-Type'] = 'application/json';
  }
  if (baseUrl.includes('openrouter.ai')) {
    headers['HTTP-Referer'] = 'https://github.com/haskaomni/koma-rig';
    headers['X-Title'] = 'KomaRig';
  }
  return headers;
}

function extractImagesFromGeminiResponse(response: any): ExtractedImage[] {
  const images: ExtractedImage[] = [];
  const candidates = response?.candidates ?? [];
  for (const cand of candidates) {
    const parts = cand?.content?.parts ?? [];
    for (const part of parts) {
      if (part?.inlineData?.data) {
        images.push({
          data: part.inlineData.data,
          mimeType: part.inlineData.mimeType || 'image/png',
        });
      }
    }
  }
  return images;
}

function extractTextFromGeminiResponse(response: any): string {
  const candidates = response?.candidates ?? [];
  const chunks: string[] = [];
  for (const cand of candidates) {
    const parts = cand?.content?.parts ?? [];
    for (const part of parts) {
      if (typeof part?.text === 'string') {
        chunks.push(part.text);
      }
    }
  }
  return chunks.join('\n').trim();
}

function extractImagesFromInteraction(interaction: any): {
  images: ExtractedImage[];
  text: string;
} {
  const images: ExtractedImage[] = [];
  const textChunks: string[] = [];

  const outputs = Array.isArray(interaction?.outputs) ? interaction.outputs : [];
  for (const out of outputs) {
    if (out?.type === 'image' && out?.data) {
      images.push({ data: out.data, mimeType: out.mime_type || 'image/png' });
    } else if (out?.inline_data?.data) {
      images.push({ data: out.inline_data.data, mimeType: out.inline_data.mime_type || 'image/png' });
    } else if (out?.inlineData?.data) {
      images.push({ data: out.inlineData.data, mimeType: out.inlineData.mimeType || 'image/png' });
    } else if (out?.type === 'text' && typeof out?.text === 'string') {
      textChunks.push(out.text);
    }
  }

  if (images.length === 0 && interaction?.output_image?.data) {
    images.push({
      data: interaction.output_image.data,
      mimeType: interaction.output_image.mime_type || 'image/png',
    });
  }
  if (textChunks.length === 0 && typeof interaction?.output_text === 'string') {
    textChunks.push(interaction.output_text);
  }
  return { images, text: textChunks.join('\n').trim() };
}

async function urlOrDataToExtractedImage(rawUrl: string): Promise<ExtractedImage | null> {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  if (rawUrl.startsWith('data:image/')) {
    return stripDataUrl(rawUrl);
  }
  if (rawUrl.startsWith('http://') || rawUrl.startsWith('https://')) {
    const res = await fetch(rawUrl, { redirect: 'error', signal: AbortSignal.timeout(60_000) });
    if (!res.ok) return null;
    const ct = (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    if (!ct.startsWith('image/')) {
      await res.body?.cancel();
      return null;
    }
    const contentLen = Number(res.headers.get('content-length') || 0);
    if (contentLen > 25 * 1024 * 1024) {
      await res.body?.cancel();
      return null;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.byteLength === 0 || buf.byteLength > 25 * 1024 * 1024) return null;
    return { data: buf.toString('base64'), mimeType: ct };
  }
  return null;
}

/**
 * Parse images from `/v1/images/generations` or `/v1/images/edits` (`{ data: [{ b64_json, url }] }`).
 */
async function extractImagesFromImagesApiPayload(payload: any): Promise<ExtractedImage[]> {
  const images: ExtractedImage[] = [];
  const list =
    Array.isArray(payload?.data) && payload.data.length > 0
      ? payload.data
      : Array.isArray(payload?.layers)
      ? payload.layers
      : [];
  for (const item of list) {
    if (typeof item?.b64_json === 'string' && item.b64_json) {
      images.push({ data: item.b64_json, mimeType: item.mime_type || 'image/png' });
    } else if (typeof item?.url === 'string' && item.url) {
      const parsed = await urlOrDataToExtractedImage(item.url);
      if (parsed) images.push(parsed);
    }
  }
  return images;
}

/**
 * Parse images from OpenRouter / Relay `/v1/chat/completions` responses.
 */
async function extractImagesFromChatResponse(payload: any): Promise<{
  images: ExtractedImage[];
  text: string;
}> {
  const images: ExtractedImage[] = [];
  const textChunks: string[] = [];

  // Some relays return `{ data: [...] }` directly
  if (Array.isArray(payload?.data)) {
    const fromData = await extractImagesFromImagesApiPayload(payload);
    images.push(...fromData);
  }

  const choices = Array.isArray(payload?.choices) ? payload.choices : [];
  for (const choice of choices) {
    const msg = choice?.message;
    if (!msg) continue;

    if (Array.isArray(msg.images)) {
      for (const item of msg.images) {
        const url =
          item?.image_url?.url ||
          item?.imageUrl?.url ||
          item?.url ||
          (typeof item?.b64_json === 'string' ? `data:image/png;base64,${item.b64_json}` : null);
        if (url) {
          const parsed = await urlOrDataToExtractedImage(url);
          if (parsed) images.push(parsed);
        }
      }
    }

    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (typeof block?.text === 'string') {
          textChunks.push(block.text);
        } else if (block?.type === 'image_url' && block?.image_url?.url) {
          const parsed = await urlOrDataToExtractedImage(block.image_url.url);
          if (parsed) images.push(parsed);
        } else if (block?.inline_data?.data) {
          images.push({
            data: block.inline_data.data,
            mimeType: block.inline_data.mime_type || 'image/png',
          });
        } else if (typeof block?.b64_json === 'string') {
          images.push({ data: block.b64_json, mimeType: 'image/png' });
        }
      }
    } else if (typeof msg.content === 'string') {
      textChunks.push(msg.content);
      const dataUrlMatches = msg.content.match(/data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g);
      if (dataUrlMatches) {
        for (const m of dataUrlMatches) {
          images.push(stripDataUrl(m));
        }
      } else {
        const mdImgRegex = /!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/g;
        let match: RegExpExecArray | null;
        while ((match = mdImgRegex.exec(msg.content)) !== null) {
          const parsed = await urlOrDataToExtractedImage(match[1]);
          if (parsed) images.push(parsed);
        }
      }
    }
  }

  return { images, text: textChunks.join('\n').trim() };
}

async function fetchJsonWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs = 180_000
): Promise<{ ok: boolean; status: number; rawBody: string; json: any }> {
  const callerSignal = init.signal ?? undefined;
  const attempt = async () => {
    callerSignal?.throwIfAborted();
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal = callerSignal ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal;
    const res = await fetch(url, { ...init, signal: combinedSignal });
    const rawBody = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(rawBody);
    } catch {
      // non-json response
    }
    return { ok: res.ok, status: res.status, rawBody, json };
  };

  try {
    return await attempt();
  } catch (err: any) {
    if (callerSignal?.aborted) throw err;
    const msg = String(err?.message || err?.cause?.code || '');
    const isTransientSocket =
      err?.name !== 'AbortError' &&
      /fetch failed|ECONNRESET|UND_ERR_SOCKET|ETIMEDOUT|socket/i.test(msg);
    if (!isTransientSocket) throw err;
    console.warn(`[fetchJsonWithTimeout] Transient network error (${msg}), retrying once...`);
    await new Promise((r) => setTimeout(r, 800));
    callerSignal?.throwIfAborted();
    return attempt();
  }
}

/**
 * Call VibeShell / OpenRouter compatible `/v1/images/generations` endpoint
 * (exact schema: model, prompt, aspect_ratio, resolution, background, output_format).
 */
async function invokeRelayImagesGenerations(
  cfg: ProviderConfig,
  baseUrl: string,
  model: string,
  args: {
    prompt: string;
    aspectRatio?: string;
    imageSize?: '1K' | '2K';
    background?: 'transparent' | 'auto';
  }
): Promise<{ ok: boolean; status: number; images: ExtractedImage[]; error?: string }> {
  const url = normalizeRelayEndpoint(baseUrl, '/images/generations');
  const payload: Record<string, any> = {
    model,
    prompt: args.prompt,
    aspect_ratio: args.aspectRatio || '3:4',
    resolution: args.imageSize || '1K',
    background: args.background === 'auto' ? 'auto' : 'transparent',
    output_format: 'png',
  };

  const resp = await fetchJsonWithTimeout(url, {
    method: 'POST',
    headers: buildRelayHeaders(cfg, baseUrl, true),
    body: JSON.stringify(payload),
  });

  if (!resp.ok) {
    return {
      ok: false,
      status: resp.status,
      images: [],
      error: resp.json?.error?.message || resp.json?.message || resp.rawBody.slice(0, 260),
    };
  }

  const images = await extractImagesFromImagesApiPayload(resp.json);
  return { ok: images.length > 0, status: resp.status, images };
}

/**
 * Call dedicated `google/nano-banana-3-layer-decomposition` model via `/v1/images/edits`
 * with `num_layers` and `layer_descriptions` to return N pixel-registered RGBA layers in 1 call.
 * Automatically retries without `layer_descriptions` if an upstream relay rejects the extra field.
 */
async function invokeRelayLayerDecomposition(
  cfg: ProviderConfig,
  baseUrl: string,
  layerModel: string,
  args: {
    inputImage: string;
    prompt: string;
    layerDescriptions: string[];
    aspectRatio?: string;
    imageSize?: '1K' | '2K';
  }
): Promise<{ ok: boolean; status: number; images: ExtractedImage[]; error?: string }> {
  const url = normalizeRelayEndpoint(baseUrl, '/images/edits');
  const { data, mimeType } = stripDataUrl(args.inputImage);
  const buffer = Buffer.from(data, 'base64');
  const ext = mimeType.includes('jpeg') ? 'jpg' : mimeType.includes('webp') ? 'webp' : 'png';

  const send = async (includeDescriptions: boolean) => {
    const form = new FormData();
    form.append('model', layerModel);
    form.append('prompt', args.prompt);
    form.append('image', new Blob([buffer], { type: mimeType }), `source.${ext}`);
    form.append('num_layers', String(args.layerDescriptions.length));
    if (includeDescriptions && args.layerDescriptions.length > 0) {
      form.append('layer_descriptions', JSON.stringify(args.layerDescriptions));
    }
    form.append('resolution', args.imageSize || '1K');
    form.append('background', 'transparent');
    form.append('output_format', 'png');
    if (args.aspectRatio) {
      form.append('aspect_ratio', args.aspectRatio);
    }

    return fetchJsonWithTimeout(
      url,
      {
        method: 'POST',
        headers: buildRelayHeaders(cfg, baseUrl, false),
        body: form,
      },
      210_000
    );
  };

  let resp = await send(true);
  if (
    !resp.ok &&
    resp.status === 400 &&
    /layer_descriptions|unknown|unexpected|unrecognized/i.test(resp.rawBody)
  ) {
    console.warn('[LayerDecomp] Upstream rejected layer_descriptions field, retrying with prompt + num_layers...');
    resp = await send(false);
  }

  if (!resp.ok) {
    return {
      ok: false,
      status: resp.status,
      images: [],
      error: resp.json?.error?.message || resp.json?.message || resp.rawBody.slice(0, 260),
    };
  }

  const images = await extractImagesFromImagesApiPayload(resp.json);
  return { ok: images.length > 0, status: resp.status, images };
}

/**
 * Call VibeShell / OpenAI compatible `/v1/images/edits` (multipart/form-data) for image-to-image editing.
 */
async function invokeRelayImagesEdits(
  cfg: ProviderConfig,
  baseUrl: string,
  model: string,
  args: {
    prompt: string;
    inputImage: string;
    aspectRatio?: string;
    imageSize?: '1K' | '2K';
    background?: 'transparent' | 'auto';
  }
): Promise<{ ok: boolean; status: number; images: ExtractedImage[]; error?: string }> {
  const url = normalizeRelayEndpoint(baseUrl, '/images/edits');
  const { data, mimeType } = stripDataUrl(args.inputImage);
  const buffer = Buffer.from(data, 'base64');
  const ext = mimeType.includes('jpeg') ? 'jpg' : mimeType.includes('webp') ? 'webp' : 'png';

  const form = new FormData();
  form.append('model', model);
  form.append('prompt', args.prompt);
  form.append('image', new Blob([buffer], { type: mimeType }), `source.${ext}`);
  form.append('resolution', args.imageSize || '1K');
  form.append('background', args.background === 'auto' ? 'auto' : 'transparent');
  form.append('output_format', 'png');
  if (args.aspectRatio) {
    form.append('aspect_ratio', args.aspectRatio);
  }

  const resp = await fetchJsonWithTimeout(url, {
    method: 'POST',
    headers: buildRelayHeaders(cfg, baseUrl, false),
    body: form,
  });

  if (!resp.ok) {
    return {
      ok: false,
      status: resp.status,
      images: [],
      error: resp.json?.error?.message || resp.json?.message || resp.rawBody.slice(0, 260),
    };
  }

  const images = await extractImagesFromImagesApiPayload(resp.json);
  return { ok: images.length > 0, status: resp.status, images };
}

/**
 * Call OpenRouter / Relay `/v1/chat/completions` with multimodal image input/output.
 */
async function invokeRelayChatCompletionsImage(
  cfg: ProviderConfig,
  baseUrl: string,
  model: string,
  args: {
    prompt: string;
    inputImage?: string;
    aspectRatio?: string;
    imageSize?: '1K' | '2K';
    background?: 'transparent' | 'auto';
  }
): Promise<{ ok: boolean; status: number; images: ExtractedImage[]; text: string; error?: string }> {
  const url = normalizeRelayEndpoint(baseUrl, '/chat/completions');
  const promptText =
    args.background === 'transparent'
      ? `${args.prompt}\nOutput must be a crisp PNG with native transparent background (alpha channel).`
      : args.prompt;

  const content: any = args.inputImage
    ? [
        {
          type: 'image_url',
          image_url: {
            url: args.inputImage.startsWith('data:')
              ? args.inputImage
              : toDataUrl(args.inputImage, 'image/png'),
          },
        },
        { type: 'text', text: promptText },
      ]
    : promptText;

  const send = async (includeBg: boolean, includeCfg: boolean) => {
    const body: Record<string, any> = {
      model,
      modalities: ['image', 'text'],
      messages: [{ role: 'user', content }],
    };
    if (includeCfg) {
      const imageConfig: Record<string, any> = {
        image_size: args.imageSize || '1K',
      };
      if (args.aspectRatio) imageConfig.aspect_ratio = args.aspectRatio;
      if (includeBg && args.background === 'transparent') imageConfig.background = 'transparent';
      body.image_config = imageConfig;
    }
    return fetchJsonWithTimeout(url, {
      method: 'POST',
      headers: buildRelayHeaders(cfg, baseUrl, true),
      body: JSON.stringify(body),
    });
  };

  let resp = await send(true, true);
  if (!resp.ok && resp.status === 400 && /background|image_config|Unknown name/i.test(resp.rawBody)) {
    resp = await send(false, true);
    if (!resp.ok && resp.status === 400 && /image_config|Unknown name/i.test(resp.rawBody)) {
      resp = await send(false, false);
    }
  }

  if (!resp.ok) {
    return {
      ok: false,
      status: resp.status,
      images: [],
      text: '',
      error: resp.json?.error?.message || resp.json?.message || resp.rawBody.slice(0, 260),
    };
  }

  const parsed = await extractImagesFromChatResponse(resp.json);
  return { ok: parsed.images.length > 0, status: resp.status, images: parsed.images, text: parsed.text };
}

/**
 * Unified multimodal image generation / editing call supporting:
 * 1) `relay` (Default — VibeShell `https://vibeshell.ai/v1`, OpenRouter `https://openrouter.ai/api/v1`, or any OpenAI-compatible relay):
 *    - Text-to-image: tries `/v1/images/generations` first (supporting `aspect_ratio`, `resolution`, `background: "transparent"`, `output_format: "png"`),
 *      with automatic fallback to `/v1/chat/completions`.
 *    - Image-to-image / Layer decomposition: tries `/v1/chat/completions` (`modalities: ["image", "text"]`),
 *      with automatic fallback to `/v1/images/edits`.
 * 2) `google` (Official Google Gemini API):
 *    - Primary: `/v1beta/interactions` (`response_format.background: "transparent"`),
 *    - Fallback: `generateContent` without unsupported `imageConfig.background`.
 */
/**
 * Format noisy upstream API / SDK / HTML errors into a concise, readable error string.
 */
export function formatUpstreamError(err: unknown, fallback = '请求失败，请稍后重试'): string {
  let msg = '';
  if (err instanceof Error) msg = err.message;
  else if (typeof err === 'string') msg = err;
  else msg = fallback;

  msg = msg.trim();
  if (msg.startsWith('{') || msg.includes('{"error":')) {
    try {
      const start = msg.indexOf('{');
      const parsed = JSON.parse(msg.slice(start));
      const inner =
        parsed?.error?.message ||
        parsed?.message ||
        parsed?.error?.status ||
        parsed?.detail;
      const code = parsed?.error?.code || parsed?.code;
      if (typeof inner === 'string' && inner.trim()) {
        msg = code ? `[${code}] ${inner.trim()}` : inner.trim();
      }
    } catch {
      // keep raw string
    }
  }

  if (/<html|<body|<!doctype/i.test(msg)) {
    const titleMatch = msg.match(/<title[^>]*>([^<]+)<\/title>/i);
    msg = titleMatch
      ? `网关返回错误页：${titleMatch[1].trim()}`
      : '上游网关返回异常 HTML 页面，请检查 Base URL 或稍后重试。';
  }

  if (msg.length > 320) {
    msg = `${msg.slice(0, 310)}...`;
  }
  return msg || fallback;
}

async function invokeImageModel(
  cfg: ProviderConfig,
  args: {
    prompt: string;
    inputImage?: string;
    aspectRatio?: string;
    imageSize?: '1K' | '2K';
    background?: 'transparent' | 'auto';
    preferChat?: boolean;
  }
): Promise<{ images: ExtractedImage[]; text: string; model: string }> {
  const resolved = resolveEffectiveModels(cfg);

  if (resolved.protocol === 'gemini') {
    const ai = createGeminiClient(cfg);
    // `response_format.mime_type: "image/png"` + `background: "transparent"` on Interactions API requires v1beta.
    const interactionsAi = createGeminiClient(cfg, 'v1beta');

    try {
      const input: any = args.inputImage
        ? [
            {
              type: 'image',
              data: stripDataUrl(args.inputImage).data,
              mime_type: stripDataUrl(args.inputImage).mimeType,
            },
            { type: 'text', text: args.prompt },
          ]
        : args.prompt;

      const responseFormat: Record<string, any> = {
        type: 'image',
        mime_type: 'image/png',
        image_size: args.imageSize || '1K',
        background: args.background === 'auto' ? 'auto' : 'transparent',
      };
      if (args.aspectRatio) {
        responseFormat.aspect_ratio = args.aspectRatio;
      }

      const interaction = await (interactionsAi.interactions as any).create({
        model: resolved.imageModel,
        input,
        response_format: responseFormat,
      });

      const parsed = extractImagesFromInteraction(interaction);
      if (parsed.images.length > 0) {
        return { images: parsed.images, text: parsed.text, model: resolved.imageModel };
      }
    } catch (interactionErr: any) {
      console.warn(
        '[Gemini] interactions.create fallback to generateContent:',
        interactionErr?.message?.slice?.(0, 220) || interactionErr
      );
    }

    const promptWithAlphaHint =
      args.background === 'transparent'
        ? `${args.prompt}\nOutput as a crisp RGBA PNG with a pure transparent background (alpha channel).`
        : args.prompt;

    const contents: any = args.inputImage
      ? [{ inlineData: stripDataUrl(args.inputImage) }, { text: promptWithAlphaHint }]
      : promptWithAlphaHint;

    const imageConfig: Record<string, any> = { imageSize: args.imageSize || '1K' };
    if (args.aspectRatio) imageConfig.aspectRatio = args.aspectRatio;

    try {
      const response = await ai.models.generateContent({
        model: resolved.imageModel,
        contents,
        config: { responseModalities: ['IMAGE', 'TEXT'], imageConfig },
      });
      return {
        images: extractImagesFromGeminiResponse(response),
        text: extractTextFromGeminiResponse(response),
        model: resolved.imageModel,
      };
    } catch (gcErr: any) {
      const msg = String(gcErr?.message || '');
      if (msg.includes('image_config') || msg.includes('imageConfig') || msg.includes('Unknown name')) {
        const response = await ai.models.generateContent({
          model: resolved.imageModel,
          contents,
          config: { responseModalities: ['IMAGE', 'TEXT'] },
        });
        return {
          images: extractImagesFromGeminiResponse(response),
          text: extractTextFromGeminiResponse(response),
          model: resolved.imageModel,
        };
      }
      throw gcErr;
    }
  }

  // RELAY (VibeShell / OpenRouter / compatible third-party relay)
  if (!args.inputImage) {
    const genRes = await invokeRelayImagesGenerations(cfg, resolved.baseUrl, resolved.imageModel, args);
    if (genRes.ok && genRes.images.length > 0) {
      return { images: genRes.images, text: '', model: resolved.imageModel };
    }
    const chatRes = await invokeRelayChatCompletionsImage(cfg, resolved.baseUrl, resolved.imageModel, args);
    if (chatRes.ok && chatRes.images.length > 0) {
      return { images: chatRes.images, text: chatRes.text, model: resolved.imageModel };
    }
    throw new Error(
      `中转站图像生成失败：${formatUpstreamError(genRes.error || chatRes.error || `HTTP ${genRes.status || chatRes.status}`)}`
    );
  } else {
    // On VibeShell and OpenAI-compatible image relays, `/v1/images/edits` honors `background: "transparent"`
    // and returns true 4-channel RGBA PNGs! For native multi-layer decomposition (`preferChat: true`),
    // OpenRouter, or `background: "auto"`, use `/chat/completions` first so the model returns all pixel-registered
    // RGBA layers in a single shared coordinate pass.
    const preferChatFirst =
      Boolean(args.preferChat) ||
      resolved.baseUrl.includes('openrouter.ai') ||
      args.background === 'auto';

    if (preferChatFirst) {
      const chatRes = await invokeRelayChatCompletionsImage(cfg, resolved.baseUrl, resolved.imageModel, args);
      if (chatRes.ok && chatRes.images.length > 0) {
        return { images: chatRes.images, text: chatRes.text, model: resolved.imageModel };
      }
      const editRes = await invokeRelayImagesEdits(cfg, resolved.baseUrl, resolved.imageModel, {
        ...args,
        inputImage: args.inputImage,
      });
      if (editRes.ok && editRes.images.length > 0) {
        return { images: editRes.images, text: '', model: resolved.imageModel };
      }
      throw new Error(
        `中转站图像编辑/拆件失败：${formatUpstreamError(chatRes.error || editRes.error || `HTTP ${chatRes.status || chatRes.status}`)}`
      );
    } else {
      const editRes = await invokeRelayImagesEdits(cfg, resolved.baseUrl, resolved.imageModel, {
        ...args,
        inputImage: args.inputImage,
      });
      if (editRes.ok && editRes.images.length > 0) {
        return { images: editRes.images, text: '', model: resolved.imageModel };
      }
      const chatRes = await invokeRelayChatCompletionsImage(cfg, resolved.baseUrl, resolved.imageModel, args);
      if (chatRes.ok && chatRes.images.length > 0) {
        return { images: chatRes.images, text: chatRes.text, model: resolved.imageModel };
      }
      throw new Error(
        `中转站图像编辑/拆件失败：${formatUpstreamError(editRes.error || chatRes.error || `HTTP ${editRes.status || chatRes.status}`)}`
      );
    }
  }
}

async function invokeVisionJson(
  cfg: ProviderConfig,
  prompt: string,
  inputImage?: string
): Promise<string> {
  const resolved = resolveEffectiveModels(cfg);

  if (resolved.protocol === 'gemini') {
    const ai = createGeminiClient(cfg);
    const contents: any = inputImage
      ? [{ inlineData: stripDataUrl(inputImage) }, { text: prompt }]
      : prompt;
    const response = await ai.models.generateContent({
      model: resolved.visionModel,
      contents,
      config: { responseMimeType: 'application/json', temperature: 0.1 },
    });
    return extractTextFromGeminiResponse(response);
  }

  const endpoint = normalizeRelayEndpoint(resolved.baseUrl, '/chat/completions');
  const content: any = inputImage
    ? [
        {
          type: 'image_url',
          image_url: {
            url: inputImage.startsWith('data:')
              ? inputImage
              : toDataUrl(inputImage, 'image/png'),
          },
        },
        { type: 'text', text: prompt },
      ]
    : prompt;

  const sendVision = (modelId: string) =>
    fetchJsonWithTimeout(
      endpoint,
      {
        method: 'POST',
        headers: buildRelayHeaders(cfg, resolved.baseUrl, true),
        body: JSON.stringify({
          model: modelId,
          temperature: 0.1,
          messages: [{ role: 'user', content }],
        }),
      },
      60_000
    );

  let resp = await sendVision(resolved.visionModel);
  // If relay (e.g. VibeShell) doesn't expose gemini-3.8-flash under that slug, auto-fallback to google/gemini-4-hydrogen
  if (
    !resp.ok &&
    (resp.status === 400 || resp.status === 404) &&
    resolved.visionModel !== 'google/gemini-4-hydrogen' &&
    resolved.baseUrl.includes('vibeshell.ai')
  ) {
    resp = await sendVision('google/gemini-4-hydrogen');
  }

  if (!resp.ok) {
    const errDetail = resp.json?.error?.message || resp.json?.message || resp.rawBody.slice(0, 240);
    throw new Error(`接口请求失败 (${resp.status}): ${errDetail}`);
  }
  const msgContent = resp.json?.choices?.[0]?.message?.content;
  if (typeof msgContent === 'string') return msgContent.trim();
  if (Array.isArray(msgContent)) {
    return msgContent
      .map((b: any) => (typeof b?.text === 'string' ? b.text : ''))
      .join('\n')
      .trim();
  }
  return '';
}

export async function testProviderConnection(cfg: ProviderConfig): Promise<{
  ok: boolean;
  provider: ApiProviderMode;
  imageModel: string;
  layerModel: string | null;
  visionModel: string;
  latencyMs: number;
  message: string;
}> {
  const start = Date.now();
  const resolved = resolveEffectiveModels(cfg);

  try {
    await invokeVisionJson(cfg, 'Return ONLY valid JSON: {"status":"ok"}');
    const latencyMs = Date.now() - start;
    return {
      ok: true,
      provider: cfg.provider,
      imageModel: resolved.imageModel,
      layerModel: resolved.layerModel,
      visionModel: resolved.visionModel,
      latencyMs,
      message: `连接成功 (${latencyMs}ms)`,
    };
  } catch (chatErr: any) {
    // If relay doesn't enable the default vision model, fallback to GET /models to verify Base URL & API Key
    if (resolved.protocol === 'relay') {
      const modelsUrl = normalizeRelayEndpoint(resolved.baseUrl, '/models');
      const modelsResp = await fetchJsonWithTimeout(
        modelsUrl,
        {
          method: 'GET',
          headers: buildRelayHeaders(cfg, resolved.baseUrl, false),
        },
        20_000
      );
      if (modelsResp.ok) {
        const latencyMs = Date.now() - start;
        return {
          ok: true,
          provider: cfg.provider,
          imageModel: resolved.imageModel,
          layerModel: resolved.layerModel,
          visionModel: resolved.visionModel,
          latencyMs,
          message: `中转站鉴权通过 (${latencyMs}ms · /models 连通正常)`,
        };
      }
    }
    throw chatErr;
  }
}

export async function detectCharacterLandmarks(
  cfg: ProviderConfig,
  imageInput: string
): Promise<{
  landmarks: AvatarLandmarks;
  hasTwinTails: boolean;
  hasLongBackHair: boolean;
  isFallback: boolean;
}> {
  const defaultResult = {
    landmarks: {
      headPivot: { x: 0.5, y: 0.52 },
      headCenter: { x: 0.5, y: 0.36 },
      faceRadius: { rx: 0.145, ry: 0.155 },
      leftEye: { x: 0.425, y: 0.365, w: 0.088, h: 0.056 },
      rightEye: { x: 0.575, y: 0.365, w: 0.088, h: 0.056 },
      mouth: { x: 0.5, y: 0.455, w: 0.06, h: 0.036 },
      leftBrow: { x: 0.425, y: 0.315, w: 0.082 },
      rightBrow: { x: 0.575, y: 0.315, w: 0.082 },
      leftCheek: { x: 0.395, y: 0.415 },
      rightCheek: { x: 0.605, y: 0.415 },
      bustCenter: { x: 0.5, y: 0.69, w: 0.3, h: 0.2 },
      hairRootL: { x: 0.32, y: 0.19 },
      hairRootR: { x: 0.68, y: 0.19 },
      bangsRoot: { x: 0.5, y: 0.15 },
    },
    hasTwinTails: true,
    hasLongBackHair: true,
    isFallback: true,
  };

  try {
    const rawText = await invokeVisionJson(
      cfg,
      `Analyze this anime/VTuber character illustration (which may be bust-up, half-body, or full-body) and locate exact normalized coordinates (0.0 to 1.0, where x=0 is left edge, x=1 is right edge, y=0 is top edge, y=1 is bottom edge) for Live2D rigging.
Return ONLY valid JSON with this exact schema:
{
  "hasTwinTails": boolean,
  "hasLongBackHair": boolean,
  "landmarks": {
    "headPivot": { "x": number, "y": number },
    "headCenter": { "x": number, "y": number },
    "faceRadius": { "rx": number, "ry": number },
    "leftEye": { "x": number, "y": number, "w": number, "h": number },
    "rightEye": { "x": number, "y": number, "w": number, "h": number },
    "mouth": { "x": number, "y": number, "w": number, "h": number },
    "leftBrow": { "x": number, "y": number, "w": number },
    "rightBrow": { "x": number, "y": number, "w": number },
    "leftCheek": { "x": number, "y": number },
    "rightCheek": { "x": number, "y": number },
    "bustCenter": { "x": number, "y": number, "w": number, "h": number },
    "hairRootL": { "x": number, "y": number },
    "hairRootR": { "x": number, "y": number },
    "bangsRoot": { "x": number, "y": number }
  }
}`,
      imageInput
    );

    const jsonMatch = rawText.match(/\{[\s\S]*\}/);
    const parsed = JSON.parse(jsonMatch ? jsonMatch[0] : rawText);
    if (parsed?.landmarks?.leftEye && parsed?.landmarks?.rightEye) {
      return {
        landmarks: clampLandmarks(parsed.landmarks),
        hasTwinTails: Boolean(parsed.hasTwinTails),
        hasLongBackHair: Boolean(parsed.hasLongBackHair),
        isFallback: false,
      };
    }
  } catch (err) {
    console.warn('[Landmarks] Vision fallback to defaults:', err instanceof Error ? err.message : err);
  }

  return defaultResult;
}

function clamp01(v: number, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(0.98, Math.max(0.02, v)) : fallback;
}

function clampLandmarks(l: any): AvatarLandmarks {
  return {
    headPivot: { x: clamp01(l.headPivot?.x, 0.5), y: clamp01(l.headPivot?.y, 0.52) },
    headCenter: { x: clamp01(l.headCenter?.x, 0.5), y: clamp01(l.headCenter?.y, 0.36) },
    faceRadius: {
      rx: Math.min(0.35, Math.max(0.04, Number(l.faceRadius?.rx) || 0.145)),
      ry: Math.min(0.35, Math.max(0.04, Number(l.faceRadius?.ry) || 0.155)),
    },
    leftEye: {
      x: clamp01(l.leftEye?.x, 0.425),
      y: clamp01(l.leftEye?.y, 0.365),
      w: Math.min(0.22, Math.max(0.02, Number(l.leftEye?.w) || 0.088)),
      h: Math.min(0.16, Math.max(0.012, Number(l.leftEye?.h) || 0.056)),
    },
    rightEye: {
      x: clamp01(l.rightEye?.x, 0.575),
      y: clamp01(l.rightEye?.y, 0.365),
      w: Math.min(0.22, Math.max(0.02, Number(l.rightEye?.w) || 0.088)),
      h: Math.min(0.16, Math.max(0.012, Number(l.rightEye?.h) || 0.056)),
    },
    mouth: {
      x: clamp01(l.mouth?.x, 0.5),
      y: clamp01(l.mouth?.y, 0.455),
      w: Math.min(0.18, Math.max(0.015, Number(l.mouth?.w) || 0.06)),
      h: Math.min(0.12, Math.max(0.01, Number(l.mouth?.h) || 0.036)),
    },
    leftBrow: {
      x: clamp01(l.leftBrow?.x, 0.425),
      y: clamp01(l.leftBrow?.y, 0.315),
      w: Math.min(0.2, Math.max(0.02, Number(l.leftBrow?.w) || 0.082)),
    },
    rightBrow: {
      x: clamp01(l.rightBrow?.x, 0.575),
      y: clamp01(l.rightBrow?.y, 0.315),
      w: Math.min(0.2, Math.max(0.02, Number(l.rightBrow?.w) || 0.082)),
    },
    leftCheek: { x: clamp01(l.leftCheek?.x, 0.395), y: clamp01(l.leftCheek?.y, 0.415) },
    rightCheek: { x: clamp01(l.rightCheek?.x, 0.605), y: clamp01(l.rightCheek?.y, 0.415) },
    bustCenter: {
      x: clamp01(l.bustCenter?.x, 0.5),
      y: clamp01(l.bustCenter?.y, 0.69),
      w: Math.min(0.55, Math.max(0.1, Number(l.bustCenter?.w) || 0.3)),
      h: Math.min(0.4, Math.max(0.08, Number(l.bustCenter?.h) || 0.2)),
    },
    hairRootL: { x: clamp01(l.hairRootL?.x, 0.32), y: clamp01(l.hairRootL?.y, 0.19) },
    hairRootR: { x: clamp01(l.hairRootR?.x, 0.68), y: clamp01(l.hairRootR?.y, 0.19) },
    bangsRoot: { x: clamp01(l.bangsRoot?.x, 0.5), y: clamp01(l.bangsRoot?.y, 0.15) },
  };
}

interface PartSpec {
  role: PartRole;
  id: string;
  name: string;
  zIndex: number;
  depth: number;
  followHead: number;
  physicsWeight: number;
  meshCols: number;
  meshRows: number;
  getPivot: (l: AvatarLandmarks) => { x: number; y: number };
  prompt: string;
}

const ALIGNMENT_GUARD =
  'CRITICAL PIXEL REGISTRATION RULE: Output on the EXACT same full canvas dimensions, framing, and scale as the input illustration. Every originally visible pixel of this part must align 1:1 with the input image (DO NOT crop, DO NOT recenter, DO NOT zoom, DO NOT shift).';

const AMODAL_SOLID_RULE =
  'CRITICAL NO-HOLLOW / AMODAL COMPLETION RULE: This layer must be a physically COMPLETE, 100% SOLID standalone Live2D texture asset — NEVER leave hollow cutouts, cookie-cutter voids, silhouette-shaped transparent holes (such as a head/neck/body-shaped hole in back hair or hair-shaped notches in clothing/eyebrows), or missing interior chunks where foreground parts overlapped. Solidly paint and reconstruct every previously occluded interior region of this part with consistent anime colors, soft inner shadows, and lineart so rotating or animating the part in Live2D never exposes empty gaps.';

function getPartSpecs(hasTwinTails: boolean): PartSpec[] {
  return [
    {
      role: 'back_hair',
      id: 'part_back_hair',
      name: '后发',
      zIndex: 10,
      depth: -0.68,
      followHead: 0.85,
      physicsWeight: 0.65,
      meshCols: 14,
      meshRows: 18,
      getPivot: (l) => ({ x: l.headCenter.x, y: l.bangsRoot.y }),
      prompt: `Paint the COMPLETE, 100% SOLID back hair layer (the full curtain of hair hanging behind the head, neck, and torso, plus any animal ears such as bunny/cat/fox ears or rear back wings/ribbons attached behind the head or shoulders if present) as a standalone Live2D asset. CRITICAL SOLID FILL — ZERO HOLLOW HOLE: Do NOT leave a transparent head-shaped, neck-shaped, shoulder-shaped, or body-shaped hole/cutout in the middle! Completely fill the ENTIRE center interior behind where the head, neck, shoulders, and torso stood with continuous, solid, flowing hair strands and deeper inner-hair shadow matching the character's exact hair palette and anime cel-shading. Remove the face, body, outfit, front bangs, and side twin-tails, leaving ONLY one unbroken solid back-hair sheet (with animal ears / rear back wings if present). ${AMODAL_SOLID_RULE} ${ALIGNMENT_GUARD}`,
    },
    ...(hasTwinTails
      ? [
          {
            role: 'twin_tail_l' as PartRole,
            id: 'part_twin_tail_l',
            name: '左双马尾/侧发',
            zIndex: 15,
            depth: -0.46,
            followHead: 0.92,
            physicsWeight: 1.0,
            meshCols: 12,
            meshRows: 20,
            getPivot: (l: AvatarLandmarks) => l.hairRootL,
            prompt: `Paint the COMPLETE, SOLID LEFT-SIDE twin-tail / long side hair bundle and its left hair tie/ribbon (on the left side of the image) as a standalone Live2D physics layer. Solidly reconstruct any occluded hair strands behind shoulders, arms, collar, or accessories so the entire hair bundle is continuous and unbroken from root to tip with ZERO cutout notches. Remove everything else (body, face, front bangs, back hair, right hair). ${AMODAL_SOLID_RULE} ${ALIGNMENT_GUARD}`,
          },
          {
            role: 'twin_tail_r' as PartRole,
            id: 'part_twin_tail_r',
            name: '右双马尾/侧发',
            zIndex: 16,
            depth: -0.46,
            followHead: 0.92,
            physicsWeight: 1.0,
            meshCols: 12,
            meshRows: 20,
            getPivot: (l: AvatarLandmarks) => l.hairRootR,
            prompt: `Paint the COMPLETE, SOLID RIGHT-SIDE twin-tail / long side hair bundle and its right hair tie/ribbon (on the right side of the image) as a standalone Live2D physics layer. Solidly reconstruct any occluded hair strands behind shoulders, arms, collar, or accessories so the entire hair bundle is continuous and unbroken from root to tip with ZERO cutout notches. Remove everything else (body, face, front bangs, back hair, left hair). ${AMODAL_SOLID_RULE} ${ALIGNMENT_GUARD}`,
          },
        ]
      : []),
    {
      role: 'body',
      id: 'part_body',
      name: '身体/服装',
      zIndex: 25,
      depth: -0.15,
      followHead: 0.08,
      physicsWeight: 0.35,
      meshCols: 16,
      meshRows: 16,
      getPivot: (l) => l.headPivot,
      prompt: `Paint the COMPLETE, 100% SOLID neck, collar/choker, shoulders, outfit, arms, and body as a standalone Live2D rigging layer. Remove the head, face, and ALL hair strands. CRITICAL SOLID FILL — ZERO HAIR CUTOUTS: Completely reconstruct and paint solid skin, shoulders, collar, chest, sleeves, and clothing fabric underneath every area where hair locks, twin-tails, or back hair overlapped (ZERO transparent cutouts or hair-shaped holes). CRITICAL LIVE2D TALL NECK-PLUG REQUIREMENT: Do NOT stop the neck short at the chin line! Extend the neck cylinder substantially upward by ~50% (well past the original chin height up into the hidden lower-face / mouth-level area behind where the head sits) with a smooth rounded dome skin cap and gentle matching neck shading, so the head can tilt, turn, and nod ±30° over the neck plug without ever detaching or exposing a gap. ${AMODAL_SOLID_RULE} ${ALIGNMENT_GUARD}`,
    },
    {
      role: 'head_base',
      id: 'part_head_base',
      name: '脸部基底',
      zIndex: 40,
      depth: 0.04,
      followHead: 1.0,
      physicsWeight: 0.0,
      meshCols: 16,
      meshRows: 16,
      getPivot: (l) => l.headPivot,
      prompt: `Paint the COMPLETE, 100% SOLID bald oval head and face skin base (full upper forehead/crown silhouette, temples, cheeks, ears, crisp V-shaped jawline and chin, subtle nose dot and cheek blush) as a standalone Live2D base head layer. CRITICAL SOLID FILL — ZERO CUTOUTS: Remove front bangs, side hair, eyes, eyebrows, mouth, body, and back hair — and solidly fill the ENTIRE forehead, eye sockets, and mouth area with smooth, seamless matching skin tone (ZERO transparent holes or bangs-shaped cutouts anywhere inside the oval head!). CRITICAL ZERO-NECK JAWLINE REQUIREMENT: Terminate razor-cleanly right along the bottom chin and jawline outline — leave ABSOLUTELY ZERO neck skin, ZERO neck stump, ZERO throat shadow, and ZERO collar pixels anywhere below the chin line (100% transparent immediately beneath the jawline, because the entire elongated neck belongs strictly to the separate body layer so head tilt/turn never causes double-neck shearing). ${AMODAL_SOLID_RULE} ${ALIGNMENT_GUARD}`,
    },
    {
      role: 'eye_l',
      id: 'part_eye_l',
      name: '左眼',
      zIndex: 50,
      depth: 0.34,
      followHead: 1.0,
      physicsWeight: 0.0,
      meshCols: 10,
      meshRows: 10,
      getPivot: (l) => ({ x: l.leftEye.x, y: l.leftEye.y }),
      prompt: `Paint ONLY the COMPLETE, UNBROKEN single eye on the LEFT side of the image (full upper/lower eyelashes, complete white sclera, colored iris, highlights) for Live2D eye rigging. If front bangs or hair strands crossed over any part of the eyelash or sclera, solidly complete the occluded portion so the eye is 100% whole with ZERO notches or gaps. Remove all skin, face, hair, eyebrows, and the other eye completely. ${ALIGNMENT_GUARD}`,
    },
    {
      role: 'eye_r',
      id: 'part_eye_r',
      name: '右眼',
      zIndex: 51,
      depth: 0.34,
      followHead: 1.0,
      physicsWeight: 0.0,
      meshCols: 10,
      meshRows: 10,
      getPivot: (l) => ({ x: l.rightEye.x, y: l.rightEye.y }),
      prompt: `Paint ONLY the COMPLETE, UNBROKEN single eye on the RIGHT side of the image (full upper/lower eyelashes, complete white sclera, colored iris, highlights) for Live2D eye rigging. If front bangs or hair strands crossed over any part of the eyelash or sclera, solidly complete the occluded portion so the eye is 100% whole with ZERO notches or gaps. Remove all skin, face, hair, eyebrows, and the other eye completely. ${ALIGNMENT_GUARD}`,
    },
    {
      role: 'eye_closed',
      id: 'part_eye_closed',
      name: '闭眼表情层',
      zIndex: 54,
      depth: 0.36,
      followHead: 1.0,
      physicsWeight: 0.0,
      meshCols: 10,
      meshRows: 8,
      getPivot: (l) => ({ x: l.headCenter.x, y: (l.leftEye.y + l.rightEye.y) / 2 }),
      prompt: `Generate ONLY the matching closed-eye anime eyelashes (both left and right eyes gently closed in crisp, continuous curved eyelash lines matching the character's exact art style) positioned at the EXACT same eye coordinates as the input image. Do not notch or break the lashes where bangs overlap. Everything else on the canvas must be completely transparent. ${ALIGNMENT_GUARD}`,
    },
    {
      role: 'eyebrows',
      id: 'part_eyebrows',
      name: '眉毛',
      zIndex: 58,
      depth: 0.38,
      followHead: 1.0,
      physicsWeight: 0.0,
      meshCols: 12,
      meshRows: 6,
      getPivot: (l) => ({ x: l.headCenter.x, y: (l.leftBrow.y + l.rightBrow.y) / 2 }),
      prompt: `Paint ONLY the two COMPLETE, UNBROKEN eyebrows (matching the character's exact brow style and color). Solidly complete any section hidden behind front bangs so each eyebrow is a smooth, continuous stroke with ZERO gaps or cutouts. Remove all skin, eyes, hair, and body. ${ALIGNMENT_GUARD}`,
    },
    {
      role: 'mouth',
      id: 'part_mouth',
      name: '嘴巴(闭)',
      zIndex: 56,
      depth: 0.36,
      followHead: 1.0,
      physicsWeight: 0.0,
      meshCols: 8,
      meshRows: 8,
      getPivot: (l) => ({ x: l.mouth.x, y: l.mouth.y }),
      prompt: `Extract ONLY the character's complete, clean neutral mouth line from the input illustration. Everything else must be completely transparent. ${ALIGNMENT_GUARD}`,
    },
    {
      role: 'mouth_open',
      id: 'part_mouth_open',
      name: '嘴巴(张开)',
      zIndex: 57,
      depth: 0.36,
      followHead: 1.0,
      physicsWeight: 0.0,
      meshCols: 8,
      meshRows: 8,
      getPivot: (l) => ({ x: l.mouth.x, y: l.mouth.y }),
      prompt: `Generate ONLY a complete, solid cute open anime speaking mouth (soft pink inner mouth cavity with upper teeth hint matching the character's exact lineart and style) at the EXACT same mouth position as the input image. Everything else must be completely transparent. ${ALIGNMENT_GUARD}`,
    },
    {
      role: 'front_hair',
      id: 'part_front_hair',
      name: '前刘海/鬓角',
      zIndex: 70,
      depth: 0.56,
      followHead: 1.0,
      physicsWeight: 0.45,
      meshCols: 16,
      meshRows: 16,
      getPivot: (l) => l.bangsRoot,
      prompt: `Paint the COMPLETE, SOLID front hair bangs, crown top hair parting, hairband/hairpins/ahoge/head ornaments, and face-framing side cheek locks (鬓角) as a standalone Live2D front-hair layer. Keep all hair strands solid and continuous (reconstruct any tiny section hidden behind hairpins/accessories if separated, leaving no accidental holes). Remove the face, eyes, mouth, body, outfit, animal ears, back hair, and rear twin-tails cleanly. ${AMODAL_SOLID_RULE} ${ALIGNMENT_GUARD}`,
    },
  ];
}

/**
 * Commercial-grade Live2D artist layer taxonomy (`commercial-vts` mode), aligned with
 * senior Cubism rigger & illustrator conventions (Aiduo 3.0 / 涛姐ryla 5 golden rules):
 *   1. Paint complete base/nude torso + extra-tall seam-filling neck plug + separate arms + complete layered outfits.
 *   2. Separate locked skull back/crown (`hair_crown`) from foreground bangs (`front_hair`), side locks (`side_hair_l/r`),
 *      and discrete head accessories (`headpiece`, `hairpin`, `ahoge`, `animal_ear_l/r`).
 *   3. Decompose each eye into sclera, iris, pupil, inner highlight, floating outer highlight, and lash for true 3D depth.
 *   4. Decompose mouth into cavity, teeth, tongue, and upper/lower lips for natural lip-sync & VBridger expressions.
 */
export function getCommercialPartSpecs(hasTwinTails: boolean): PartSpec[] {
  const base = getPartSpecs(hasTwinTails);
  const byRole = (role: PartRole) => base.find((s) => s.role === role)!;
  return [
    byRole('back_hair'),
    {
      role: 'animal_ear_l',
      id: 'part_animal_ear_l',
      name: '左兽耳/兔耳',
      zIndex: 12,
      depth: -0.35,
      followHead: 1.0,
      physicsWeight: 0.45,
      meshCols: 10,
      meshRows: 14,
      getPivot: (l) => ({ x: l.headCenter.x - l.faceRadius.rx * 0.5, y: l.headCenter.y - l.faceRadius.ry * 1.3 }),
      prompt: `Paint ONLY the COMPLETE, SOLID LEFT-SIDE animal ear / bunny ear / cat ear (viewer's left) including its root tuft/pom-pom, reconstructed cleanly down into the skull root. Remove all other hair, head, body, and the opposite ear. If the character has no animal ears, output a completely transparent canvas. ${AMODAL_SOLID_RULE} ${ALIGNMENT_GUARD}`,
    },
    {
      role: 'animal_ear_r',
      id: 'part_animal_ear_r',
      name: '右兽耳/兔耳',
      zIndex: 13,
      depth: -0.35,
      followHead: 1.0,
      physicsWeight: 0.45,
      meshCols: 10,
      meshRows: 14,
      getPivot: (l) => ({ x: l.headCenter.x + l.faceRadius.rx * 0.5, y: l.headCenter.y - l.faceRadius.ry * 1.3 }),
      prompt: `Paint ONLY the COMPLETE, SOLID RIGHT-SIDE animal ear / bunny ear / cat ear (viewer's right) including its root tuft/pom-pom, reconstructed cleanly down into the skull root. Remove all other hair, head, body, and the opposite ear. If the character has no animal ears, output a completely transparent canvas. ${AMODAL_SOLID_RULE} ${ALIGNMENT_GUARD}`,
    },
    ...(hasTwinTails ? [byRole('twin_tail_l'), byRole('twin_tail_r')] : []),
    {
      role: 'skirt_back',
      id: 'part_skirt_back',
      name: '后裙摆/环绕衣背层',
      zIndex: 18,
      depth: -0.24,
      followHead: 0.04,
      physicsWeight: 0.55,
      meshCols: 14,
      meshRows: 12,
      getPivot: (l) => l.bustCenter,
      prompt: `Commercial Wrap-Around Garment Back Layer (环包围裙身/衣摆背后层): Paint the COMPLETE, 100% SOLID rear inside/back hem of any wrap-around skirt, dress, coat, or cloak visible behind the legs and torso, reconstructing the full continuous fabric even where the legs or front skirt occlude it. Remove front skirt, legs, torso, arms, head, and hair. If the character has no wrap-around skirt/coat back layer, output completely transparent. ${AMODAL_SOLID_RULE} ${ALIGNMENT_GUARD}`,
    },
    {
      role: 'body_base',
      id: 'part_body_base',
      name: '素体躯干(裸底)',
      zIndex: 20,
      depth: -0.18,
      followHead: 0.05,
      physicsWeight: 0.15,
      meshCols: 14,
      meshRows: 16,
      getPivot: (l) => l.headPivot,
      prompt: `Commercial Live2D Base Body Layer: Paint the COMPLETE, 100% SOLID base torso/shoulders/collarbone/legs skin silhouette (modest base under-layer) underneath all clothing, sleeves, and hair, with head, neck, arms, and outer garments removed. Solidly reconstruct every region occluded by clothing layers or hair so body rotation never exposes gaps. ${AMODAL_SOLID_RULE} ${ALIGNMENT_GUARD}`,
    },
    {
      role: 'neck',
      id: 'part_neck',
      name: '加长脖颈(防裂补缝)',
      zIndex: 22,
      depth: -0.12,
      followHead: 0.25,
      physicsWeight: 0.0,
      meshCols: 8,
      meshRows: 12,
      getPivot: (l) => l.headPivot,
      prompt: `Commercial Live2D Seam-Filling Neck Plug: Paint ONLY the COMPLETE, EXTRA-TALL cylindrical neck skin column with soft chin-cast neck shadow. CRITICAL EXTRA MARGIN: Extend the top of the neck substantially upward (+55% past the original chin line into the hidden center-face area with a rounded skin cap) AND extend the bottom cleanly into the collarbone/chest behind the collar so ±30° head turn and tilt NEVER exposes a gap between jaw and collar. ${AMODAL_SOLID_RULE} ${ALIGNMENT_GUARD}`,
    },
    {
      role: 'arm_l',
      id: 'part_arm_l',
      name: '完整左臂(画面左)',
      zIndex: 24,
      depth: -0.1,
      followHead: 0.05,
      physicsWeight: 0.25,
      meshCols: 10,
      meshRows: 14,
      getPivot: (l) => ({ x: l.bustCenter.x - l.bustCenter.w * 0.55, y: l.bustCenter.y - l.bustCenter.h * 0.2 }),
      prompt: `Paint ONLY the COMPLETE, 100% SOLID LEFT-SIDE arm and hand (viewer's left) from the shoulder socket down to the fingertips, reconstructing any upper-arm section hidden behind puffy sleeves, ruffles, or hair. Remove torso, dress, head, and opposite arm. ${AMODAL_SOLID_RULE} ${ALIGNMENT_GUARD}`,
    },
    {
      role: 'arm_r',
      id: 'part_arm_r',
      name: '完整右臂(画面右)',
      zIndex: 25,
      depth: -0.1,
      followHead: 0.05,
      physicsWeight: 0.25,
      meshCols: 10,
      meshRows: 14,
      getPivot: (l) => ({ x: l.bustCenter.x + l.bustCenter.w * 0.55, y: l.bustCenter.y - l.bustCenter.h * 0.2 }),
      prompt: `Paint ONLY the COMPLETE, 100% SOLID RIGHT-SIDE arm and hand (viewer's right) from the shoulder socket down to the fingertips, reconstructing any upper-arm section hidden behind puffy sleeves, ruffles, or hair. Remove torso, dress, head, and opposite arm. ${AMODAL_SOLID_RULE} ${ALIGNMENT_GUARD}`,
    },
    {
      role: 'outfit_inner',
      id: 'part_outfit_inner',
      name: '完整内层服装',
      zIndex: 27,
      depth: -0.06,
      followHead: 0.06,
      physicsWeight: 0.35,
      meshCols: 14,
      meshRows: 16,
      getPivot: (l) => l.bustCenter,
      prompt: `Commercial Multi-Layer Outfit (Inner Layer): Paint the COMPLETE, 100% SOLID inner garment layer (under-dress, bodice, collar/choker, inner skirt) reconstructing every section occluded by outer ruffles, ribbons, capes, arms, or hair — even areas 100% covered in the front view must be painted whole. Remove head, neck, bare arms, and outer cape/ruffle overlay. ${AMODAL_SOLID_RULE} ${ALIGNMENT_GUARD}`,
    },
    {
      role: 'outfit_outer',
      id: 'part_outfit_outer',
      name: '完整外层服装/飞袖',
      zIndex: 30,
      depth: -0.02,
      followHead: 0.08,
      physicsWeight: 0.5,
      meshCols: 14,
      meshRows: 16,
      getPivot: (l) => l.bustCenter,
      prompt: `Commercial Multi-Layer Outfit (Outer Layer): Paint the COMPLETE, 100% SOLID outer clothing layer (outer ruffles, puffy sleeves, waist bow, ribbons, jacket/cape) cleanly separated from the inner bodice, neck, head, and hair. ${AMODAL_SOLID_RULE} ${ALIGNMENT_GUARD}`,
    },
    byRole('head_base'),
    {
      role: 'eye_sclera_l',
      id: 'part_eye_sclera_l',
      name: '左眼白(裁剪底)',
      zIndex: 48,
      depth: 0.32,
      followHead: 1.0,
      physicsWeight: 0.0,
      meshCols: 8,
      meshRows: 8,
      getPivot: (l) => ({ x: l.leftEye.x, y: l.leftEye.y }),
      prompt: `Paint ONLY the COMPLETE, 100% SOLID white sclera (eyeball cavity shape with subtle top eyelid shadow) of the viewer's LEFT eye, with iris, pupil, highlights, and eyelashes removed so it acts as a Live2D clipping mask. ${AMODAL_SOLID_RULE} ${ALIGNMENT_GUARD}`,
    },
    {
      role: 'eye_iris_l',
      id: 'part_eye_iris_l',
      name: '左眼虹膜',
      zIndex: 49,
      depth: 0.34,
      followHead: 1.0,
      physicsWeight: 0.15,
      meshCols: 8,
      meshRows: 8,
      getPivot: (l) => ({ x: l.leftEye.x, y: l.leftEye.y }),
      prompt: `Paint ONLY the COMPLETE, 100% SOLID colored circular iris gradient of the viewer's LEFT eye (completing the top/bottom curve hidden behind eyelids, with sclera, black pupil core, specular highlights, and eyelashes removed). ${AMODAL_SOLID_RULE} ${ALIGNMENT_GUARD}`,
    },
    {
      role: 'eye_l_pupil',
      id: 'part_eye_l_pupil',
      name: '左眼瞳孔',
      zIndex: 50,
      depth: 0.36,
      followHead: 1.0,
      physicsWeight: 0.25,
      meshCols: 6,
      meshRows: 6,
      getPivot: (l) => ({ x: l.leftEye.x, y: l.leftEye.y }),
      prompt: `Paint ONLY the dark inner pupil center core of the viewer's LEFT eye (no iris rim, no sclera, no white highlights, no lashes). ${ALIGNMENT_GUARD}`,
    },
    {
      role: 'eye_highlight_inner_l',
      id: 'part_eye_highlight_inner_l',
      name: '左眼内高光',
      zIndex: 51,
      depth: 0.38,
      followHead: 1.0,
      physicsWeight: 0.35,
      meshCols: 6,
      meshRows: 6,
      getPivot: (l) => ({ x: l.leftEye.x, y: l.leftEye.y }),
      prompt: `Paint ONLY the soft inner luminous reflections/lower-iris sparkles INSIDE the viewer's LEFT iris (clipped inside eye cavity). Everything else completely transparent. ${ALIGNMENT_GUARD}`,
    },
    {
      role: 'eye_lash_l',
      id: 'part_eye_lash_l',
      name: '左眼睫毛',
      zIndex: 52,
      depth: 0.4,
      followHead: 1.0,
      physicsWeight: 0.0,
      meshCols: 10,
      meshRows: 6,
      getPivot: (l) => ({ x: l.leftEye.x, y: l.leftEye.y }),
      prompt: `Paint ONLY the crisp upper and lower eyelashes & eyelid crease of the viewer's LEFT eye (complete unbroken strokes even where bangs crossed). Remove sclera, iris, highlights, and skin. ${ALIGNMENT_GUARD}`,
    },
    {
      role: 'eye_highlight_outer_l',
      id: 'part_eye_highlight_outer_l',
      name: '左眼外高光(悬浮)',
      zIndex: 53,
      depth: 0.44,
      followHead: 1.0,
      physicsWeight: 0.45,
      meshCols: 6,
      meshRows: 6,
      getPivot: (l) => ({ x: l.leftEye.x, y: l.leftEye.y }),
      prompt: `Paint ONLY the bright crisp floating outer white specular highlights of the viewer's LEFT eye (the main glossy catchlights that float on top of lashes/iris for 3D depth). Everything else completely transparent. ${ALIGNMENT_GUARD}`,
    },
    {
      role: 'eye_sclera_r',
      id: 'part_eye_sclera_r',
      name: '右眼白(裁剪底)',
      zIndex: 48,
      depth: 0.32,
      followHead: 1.0,
      physicsWeight: 0.0,
      meshCols: 8,
      meshRows: 8,
      getPivot: (l) => ({ x: l.rightEye.x, y: l.rightEye.y }),
      prompt: `Paint ONLY the COMPLETE, 100% SOLID white sclera (eyeball cavity shape with subtle top eyelid shadow) of the viewer's RIGHT eye, with iris, pupil, highlights, and eyelashes removed so it acts as a Live2D clipping mask. ${AMODAL_SOLID_RULE} ${ALIGNMENT_GUARD}`,
    },
    {
      role: 'eye_iris_r',
      id: 'part_eye_iris_r',
      name: '右眼虹膜',
      zIndex: 49,
      depth: 0.34,
      followHead: 1.0,
      physicsWeight: 0.15,
      meshCols: 8,
      meshRows: 8,
      getPivot: (l) => ({ x: l.rightEye.x, y: l.rightEye.y }),
      prompt: `Paint ONLY the COMPLETE, 100% SOLID colored circular iris gradient of the viewer's RIGHT eye (completing the top/bottom curve hidden behind eyelids, with sclera, black pupil core, specular highlights, and eyelashes removed). ${AMODAL_SOLID_RULE} ${ALIGNMENT_GUARD}`,
    },
    {
      role: 'eye_r_pupil',
      id: 'part_eye_r_pupil',
      name: '右眼瞳孔',
      zIndex: 50,
      depth: 0.36,
      followHead: 1.0,
      physicsWeight: 0.25,
      meshCols: 6,
      meshRows: 6,
      getPivot: (l) => ({ x: l.rightEye.x, y: l.rightEye.y }),
      prompt: `Paint ONLY the dark inner pupil center core of the viewer's RIGHT eye (no iris rim, no sclera, no white highlights, no lashes). ${ALIGNMENT_GUARD}`,
    },
    {
      role: 'eye_highlight_inner_r',
      id: 'part_eye_highlight_inner_r',
      name: '右眼内高光',
      zIndex: 51,
      depth: 0.38,
      followHead: 1.0,
      physicsWeight: 0.35,
      meshCols: 6,
      meshRows: 6,
      getPivot: (l) => ({ x: l.rightEye.x, y: l.rightEye.y }),
      prompt: `Paint ONLY the soft inner luminous reflections/lower-iris sparkles INSIDE the viewer's RIGHT iris (clipped inside eye cavity). Everything else completely transparent. ${ALIGNMENT_GUARD}`,
    },
    {
      role: 'eye_lash_r',
      id: 'part_eye_lash_r',
      name: '右眼睫毛',
      zIndex: 52,
      depth: 0.4,
      followHead: 1.0,
      physicsWeight: 0.0,
      meshCols: 10,
      meshRows: 6,
      getPivot: (l) => ({ x: l.rightEye.x, y: l.rightEye.y }),
      prompt: `Paint ONLY the crisp upper and lower eyelashes & eyelid crease of the viewer's RIGHT eye (complete unbroken strokes even where bangs crossed). Remove sclera, iris, highlights, and skin. ${ALIGNMENT_GUARD}`,
    },
    {
      role: 'eye_highlight_outer_r',
      id: 'part_eye_highlight_outer_r',
      name: '右眼外高光(悬浮)',
      zIndex: 53,
      depth: 0.44,
      followHead: 1.0,
      physicsWeight: 0.45,
      meshCols: 6,
      meshRows: 6,
      getPivot: (l) => ({ x: l.rightEye.x, y: l.rightEye.y }),
      prompt: `Paint ONLY the bright crisp floating outer white specular highlights of the viewer's RIGHT eye (the main glossy catchlights that float on top of lashes/iris for 3D depth). Everything else completely transparent. ${ALIGNMENT_GUARD}`,
    },
    byRole('eye_closed'),
    {
      role: 'mouth_cavity',
      id: 'part_mouth_cavity',
      name: '口腔腔体(蒙版)',
      zIndex: 55,
      depth: 0.33,
      followHead: 1.0,
      physicsWeight: 0.0,
      meshCols: 8,
      meshRows: 8,
      getPivot: (l) => ({ x: l.mouth.x, y: l.mouth.y }),
      prompt: `Paint ONLY the COMPLETE, SOLID deep-pink/burgundy inner open mouth cavity shape at the character's exact mouth position (with teeth, tongue, and outer lip line removed so it acts as a Live2D clipping mask). ${ALIGNMENT_GUARD}`,
    },
    {
      role: 'mouth_tongue',
      id: 'part_mouth_tongue',
      name: '舌头',
      zIndex: 56,
      depth: 0.35,
      followHead: 1.0,
      physicsWeight: 0.0,
      meshCols: 6,
      meshRows: 6,
      getPivot: (l) => ({ x: l.mouth.x, y: l.mouth.y }),
      prompt: `Paint ONLY the COMPLETE, SOLID soft-pink tongue shape sitting inside the lower half of the open mouth at the exact mouth coordinates (for Live2D clipping inside mouth_cavity). ${ALIGNMENT_GUARD}`,
    },
    {
      role: 'mouth_teeth',
      id: 'part_mouth_teeth',
      name: '牙齿',
      zIndex: 57,
      depth: 0.36,
      followHead: 1.0,
      physicsWeight: 0.0,
      meshCols: 6,
      meshRows: 4,
      getPivot: (l) => ({ x: l.mouth.x, y: l.mouth.y }),
      prompt: `Paint ONLY the clean anime upper white teeth band positioned at the top of the open mouth cavity (for Live2D clipping inside mouth_cavity). ${ALIGNMENT_GUARD}`,
    },
    byRole('mouth'),
    byRole('eyebrows'),
    {
      role: 'hair_crown',
      id: 'part_hair_crown',
      name: '后脑勺/头顶发包',
      zIndex: 36,
      depth: -0.14,
      followHead: 1.0,
      physicsWeight: 0.0,
      meshCols: 14,
      meshRows: 12,
      getPivot: (l) => l.bangsRoot,
      prompt: `Commercial Live2D Skull Crown / Head-Back Cap (后脑勺/头顶发包, sits BEHIND head_base face skin): Paint ONLY the COMPLETE, 100% SOLID smooth rounded top-of-head & back-of-skull hair dome silhouette (ending smoothly behind the face with ZERO hanging forehead bangs strands, ZERO headband, ZERO eyes, ZERO holes). This locked skull cap stays anchored behind the face during look-down so foreground bangs glide cleanly over the forehead without stretching! ${AMODAL_SOLID_RULE} ${ALIGNMENT_GUARD}`,
    },
    {
      role: 'side_hair_l',
      id: 'part_side_hair_l',
      name: '左侧发/鬓角(画面左)',
      zIndex: 67,
      depth: 0.44,
      followHead: 1.0,
      physicsWeight: 0.65,
      meshCols: 10,
      meshRows: 16,
      getPivot: (l) => ({ x: l.headCenter.x - l.faceRadius.rx * 0.85, y: l.bangsRoot.y }),
      prompt: `Paint ONLY the COMPLETE, SOLID LEFT-SIDE face-framing cheek locks and dangling side chin curls (viewer's left, 前两边L + 下两L), reconstructing their roots cleanly up under the forehead bangs. Remove center bangs, hairpins, forehead headband, right side hair, and rear twin-tails. ${AMODAL_SOLID_RULE} ${ALIGNMENT_GUARD}`,
    },
    {
      role: 'side_hair_r',
      id: 'part_side_hair_r',
      name: '右侧发/鬓角(画面右)',
      zIndex: 68,
      depth: 0.44,
      followHead: 1.0,
      physicsWeight: 0.65,
      meshCols: 10,
      meshRows: 16,
      getPivot: (l) => ({ x: l.headCenter.x + l.faceRadius.rx * 0.85, y: l.bangsRoot.y }),
      prompt: `Paint ONLY the COMPLETE, SOLID RIGHT-SIDE face-framing cheek locks and dangling side chin curls (viewer's right, 前两边R + 下两R), reconstructing their roots cleanly up under the forehead bangs. Remove center bangs, hairpins, forehead headband, left side hair, and rear twin-tails. ${AMODAL_SOLID_RULE} ${ALIGNMENT_GUARD}`,
    },
    {
      role: 'front_hair',
      id: 'part_front_hair',
      name: '前中发/中刘海',
      zIndex: 70,
      depth: 0.56,
      followHead: 1.0,
      physicsWeight: 0.45,
      meshCols: 14,
      meshRows: 14,
      getPivot: (l) => l.bangsRoot,
      prompt: `Paint ONLY the COMPLETE, SOLID central forehead bangs locks (前中发/中刘海) hanging over the forehead between the left and right side locks, reconstructing hair underneath any forehead headband/bow so ZERO headband or hairpins appear on this layer. Remove skull crown cap, side framing locks, headband, hairpins, ahoge/halo, face, and body. ${AMODAL_SOLID_RULE} ${ALIGNMENT_GUARD}`,
    },
    {
      role: 'headpiece',
      id: 'part_headpiece',
      name: '刘海蝴蝶结/额饰',
      zIndex: 73,
      depth: 0.64,
      followHead: 1.0,
      physicsWeight: 0.15,
      meshCols: 10,
      meshRows: 8,
      getPivot: (l) => l.bangsRoot,
      prompt: `Paint ONLY the discrete forehead headband / maid headdress / front bow ornament (刘海蝴蝶结/头饰) as a standalone physical object with crisp outlines. Remove ALL hair, face, ears, and other accessories. If the character has no forehead headpiece, output completely transparent. ${ALIGNMENT_GUARD}`,
    },
    {
      role: 'hairpin',
      id: 'part_hairpin',
      name: '发夹/侧饰',
      zIndex: 74,
      depth: 0.62,
      followHead: 1.0,
      physicsWeight: 0.25,
      meshCols: 6,
      meshRows: 6,
      getPivot: (l) => ({ x: l.headCenter.x + l.faceRadius.rx * 0.85, y: l.leftBrow.y }),
      prompt: `Paint ONLY the small discrete side hairpins / clips / wing hair ornaments (发夹) sitting on the side hair as standalone objects. Remove ALL hair and forehead bow. If none exist, output completely transparent. ${ALIGNMENT_GUARD}`,
    },
    {
      role: 'ahoge',
      id: 'part_ahoge',
      name: '呆毛/头顶光环',
      zIndex: 75,
      depth: 0.52,
      followHead: 1.0,
      physicsWeight: 0.6,
      meshCols: 8,
      meshRows: 8,
      getPivot: (l) => l.bangsRoot,
      prompt: `Paint ONLY the ahoge (standing hair strand) and/or floating crown halo ornament above the top of the head as a standalone object anchored cleanly at the crown parting. Remove all skull hair, bangs, ears, and face. If none exist, output completely transparent. ${ALIGNMENT_GUARD}`,
    },
  ];
}

const HEAD_ROI_ROLES = new Set<PartRole>([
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
]);

/**
 * Extract `head_base` (bald face skin silhouette) via native 4-layer `/chat/completions`
 * decomposition so the model keeps all 4 layers (back hair, body, bald head, front hair)
 * locked in one shared 1:1 coordinate frame instead of zooming/recentering an isolated bald head.
 * Automatically falls back to standard single-part extraction if the upstream returns < 3 images.
 */
async function extractHeadBaseViaNativeMultiLayer(
  cfg: ProviderConfig,
  sourceImage: string,
  spec: PartSpec,
  landmarks: AvatarLandmarks,
  imageSize: '1K' | '2K' = '1K',
  customInstruction?: string,
  aspectRatio?: string
): Promise<RigPart | null> {
  try {
    const promptLines = [
      'Decompose this anime portrait into 4 pixel-registered, 100% SOLID full-canvas transparent RGBA PNG layers at the EXACT same 1:1 scale, framing, and pixel coordinates as the input image (DO NOT zoom, DO NOT crop, DO NOT recenter, DO NOT enlarge any layer):',
      'Layer 1 (Back Hair): Complete solid back hair and twin-tails behind the head and shoulders.',
      'Layer 2 (Body & Outfit): Complete solid elongated neck (TALL LIVE2D NECK-PLUG: extend the neck cylinder upward by ~50% well past the chin into the hidden lower-face area with a smooth rounded dome top), collar, shoulders, and outfit body with head and hair removed.',
      'Layer 3 (Bald Head Base): Complete 100% SOLID bald oval head & face skin silhouette ONLY (forehead, temples, cheeks, ears, crisp jawline and chin, subtle nose dot and cheek blush) — cleanly remove eyes, eyebrows, mouth, front bangs, and hair; ZERO NECK BELOW CHIN: cut razor-clean right at the bottom jawline/chin outline with ZERO neck stump or throat shadow below the chin (100% transparent immediately beneath the chin line).',
      'Layer 4 (Front Hair): Complete solid front hair bangs, headpiece, and cheek-framing side locks only.',
      AMODAL_SOLID_RULE,
      ALIGNMENT_GUARD,
    ];
    if (customInstruction) {
      promptLines.push(`Additional refinement for Layer 3 (Bald Head Base): ${customInstruction}`);
    }

    const res = await invokeImageModel(cfg, {
      inputImage: sourceImage,
      prompt: promptLines.join('\n'),
      imageSize,
      aspectRatio,
      background: 'transparent',
      preferChat: true,
    });

    if (res.images.length >= 3) {
      const headImg = res.images[2];
      return {
        id: spec.id,
        name: spec.name,
        role: spec.role,
        imageUrl: toDataUrl(headImg.data, headImg.mimeType),
        zIndex: spec.zIndex,
        visible: true,
        opacity: 1,
        depth: spec.depth,
        pivot: spec.getPivot(landmarks),
        bounds: { x: 0, y: 0, w: 1, h: 1 },
        meshCols: spec.meshCols,
        meshRows: spec.meshRows,
        physicsWeight: spec.physicsWeight,
        followHead: spec.followHead,
        source: 'nano-banana-3',
        promptHint: spec.prompt,
      };
    }
  } catch (err) {
    console.warn(
      '[NanoBanana3] Native multi-layer head_base extraction fallback to single-part:',
      err instanceof Error ? err.message : err
    );
  }
  return null;
}

export async function extractSinglePartWithNanoBanana3(
  cfg: ProviderConfig,
  sourceImage: string,
  spec: PartSpec,
  landmarks: AvatarLandmarks,
  imageSize: '1K' | '2K' = '1K',
  customInstruction?: string,
  aspectRatio?: string
): Promise<RigPart> {
  // For bald `head_base` in full-parts / single-part mode, native 4-layer decomposition locks
  // the head silhouette to 1:1 coordinates alongside hair & body instead of zooming the bald oval.
  const keepOpenFace =
    spec.prompt.includes('KEEPING the character') ||
    Boolean(customInstruction && /KEEP_OPEN_FACE/i.test(customInstruction));
  if (spec.role === 'head_base' && !keepOpenFace) {
    const multiLayerHead = await extractHeadBaseViaNativeMultiLayer(
      cfg,
      sourceImage,
      spec,
      landmarks,
      imageSize,
      customInstruction,
      aspectRatio
    );
    if (multiLayerHead) return multiLayerHead;
  }

  const fullPrompt = customInstruction
    ? `${spec.prompt}\nAdditional user refinement: ${customInstruction}`
    : spec.prompt;

  const result = await invokeImageModel(cfg, {
    inputImage: sourceImage,
    prompt: fullPrompt,
    imageSize,
    aspectRatio,
    background: 'transparent',
  });

  if (result.images.length === 0) {
    throw new Error(`部件「${spec.name}」拆解未返回图片数据。`);
  }

  return {
    id: spec.id,
    name: spec.name,
    role: spec.role,
    imageUrl: toDataUrl(result.images[0].data, result.images[0].mimeType),
    zIndex: spec.zIndex,
    visible: true,
    opacity: 1,
    depth: spec.depth,
    pivot: spec.getPivot(landmarks),
    bounds: { x: 0, y: 0, w: 1, h: 1 },
    meshCols: spec.meshCols,
    meshRows: spec.meshRows,
    physicsWeight: spec.physicsWeight,
    followHead: spec.followHead,
    source: 'nano-banana-3',
    promptHint: spec.prompt,
  };
}

export async function decomposeCharacterPipeline(
  cfg: ProviderConfig,
  sourceImage: string,
  options: DecomposeOptions,
  onProgress: ProgressCallback
): Promise<{
  parts: RigPart[];
  landmarks: AvatarLandmarks;
  cleanSourceUrl: string;
  partRoiBoxes?: Record<string, { x: number; y: number; w: number; h: number }>;
}> {
  const signal = options.signal;
  signal?.throwIfAborted();
  const imageSize = options.imageSize || '1K';
  const resolved = resolveEffectiveModels(cfg);
  const headRoi = options.headRoi;
  const partRoiBoxes: Record<string, { x: number; y: number; w: number; h: number }> = {};

  let landmarks: AvatarLandmarks;
  let hasTwinTails: boolean;

  if (options.precomputedLandmarks) {
    landmarks = clampLandmarks(options.precomputedLandmarks);
    hasTwinTails = options.precomputedHasTwinTails ?? true;
    onProgress({
      step: 2,
      totalSteps: options.mode === 'native-layered' ? 6 : 12,
      stage: 'landmarks_done',
      message: `锚点已就绪${headRoi ? '（全身图已启用 1:1 头部特写对齐拆解）' : ''}`,
      landmarks,
    });
  } else {
    onProgress({
      step: 1,
      totalSteps: options.mode === 'native-layered' ? 6 : 12,
      stage: 'landmarks',
      message: `正在使用 ${resolved.visionModel} 分析人物面部与骨骼锚点（双眼、嘴部、颈部、发根）...`,
    });

    const detected = await detectCharacterLandmarks(cfg, sourceImage);
    landmarks = detected.landmarks;
    hasTwinTails = detected.hasTwinTails;
    onProgress({
      step: 2,
      totalSteps: options.mode === 'native-layered' ? 6 : 12,
      stage: 'landmarks_done',
      message: `锚点识别完成${hasTwinTails ? '（检测到双马尾/侧垂发，已启用独立物理绑骨）' : ''}`,
      landmarks,
    });
  }

  const allSpecs =
    options.mode === 'commercial-vts'
      ? getCommercialPartSpecs(hasTwinTails)
      : getPartSpecs(hasTwinTails);
  const parts: RigPart[] = [];

  const extractSpec = async (spec: PartSpec): Promise<{
    part: RigPart;
    roiBox?: { x: number; y: number; w: number; h: number };
  }> => {
    const useRoi = Boolean(headRoi?.imageUrl && HEAD_ROI_ROLES.has(spec.role));
    const inputImg = useRoi ? headRoi!.imageUrl : sourceImage;
    const partAspect = useRoi ? '1:1' : options.aspectRatio;
    const part = await extractSinglePartWithNanoBanana3(
      cfg,
      inputImg,
      spec,
      landmarks,
      imageSize,
      undefined,
      partAspect
    );
    if (useRoi && headRoi) {
      partRoiBoxes[part.id] = headRoi.box;
      return { part, roiBox: headRoi.box };
    }
    return { part };
  };

  const buildPartFromExtracted = (
    spec: PartSpec,
    img: ExtractedImage,
    roiBox?: { x: number; y: number; w: number; h: number }
  ): RigPart => {
    const part: RigPart = {
      id: spec.id,
      name: spec.name,
      role: spec.role,
      imageUrl: toDataUrl(img.data, img.mimeType),
      zIndex: spec.zIndex,
      visible: true,
      opacity: 1,
      depth: spec.depth,
      pivot: spec.getPivot(landmarks),
      bounds: { x: 0, y: 0, w: 1, h: 1 },
      meshCols: spec.meshCols,
      meshRows: spec.meshRows,
      physicsWeight: spec.physicsWeight,
      followHead: spec.followHead,
      source: 'nano-banana-3',
      promptHint: spec.prompt,
    };
    if (roiBox) {
      partRoiBoxes[part.id] = roiBox;
    }
    return part;
  };

  if (options.mode === 'native-layered') {
    const layerModelId = resolved.protocol === 'relay' ? resolved.layerModel : null;
    onProgress({
      step: 3,
      totalSteps: 6,
      stage: 'native_decompose',
      message: `正在调用 ${layerModelId || resolved.imageModel} 原生图层拆解（后发 / 身体 / 脸部 / 前刘海）...`,
    });

    const coreRoles: PartRole[] = ['back_hair', 'body', 'head_base', 'front_hair'];
    const coreLayerDescriptions = [
      'COMPLETE SOLID curtain of ALL back hair & side twin-tails hanging behind the head, neck, and torso — fill the entire center behind the head and body with continuous solid hair strands and inner shadow (ZERO hollow head/body-shaped cutout hole).',
      'COMPLETE SOLID body & outfit with an ELONGATED LIVE2D NECK PLUG: extend the neck cylinder substantially upward by ~50% past the original chin height (smooth rounded dome skin top reaching behind the lower face so tilting/nodding the head ±30° never leaves a gap), plus collar/choker ribbon, shoulders, outfit, and arms with head and ALL hair removed (ZERO hair-shaped cutouts).',
      'COMPLETE SOLID oval head and face keeping the character’s open eyes, eyebrows, nose, cheek blush, ears, and neutral closed mouth intact, removing front bangs and hair, and cutting RAZOR-CLEAN along the bottom jawline/chin outline with ZERO neck skin, ZERO neck stump, and ZERO throat shadow below the chin (100% transparent immediately beneath the chin line).',
      'COMPLETE SOLID front hair bangs, crown top hair, headpiece/hairpins, and face-framing side cheek locks ONLY (NO collar ribbon, NO body, NO face, NO back hair).',
    ];
    const coreMultiPrompt = [
      'Decompose this anime character illustration into exactly 4 pixel-registered, 100% SOLID (non-hollow, amodally completed) full-canvas transparent RGBA layers for Live2D rigging, in this exact order:',
      ...coreLayerDescriptions.map((d, idx) => `Layer ${idx + 1}: ${d}`),
      AMODAL_SOLID_RULE,
      ALIGNMENT_GUARD,
    ].join('\n');

    // Primary path: dedicated `google/nano-banana-3-layer-decomposition` model with `layer_descriptions`
    if (layerModelId) {
      try {
        const ldRes = await invokeRelayLayerDecomposition(cfg, resolved.baseUrl, layerModelId, {
          inputImage: sourceImage,
          prompt: coreMultiPrompt,
          layerDescriptions: coreLayerDescriptions,
          aspectRatio: options.aspectRatio,
          imageSize,
        });
        if (ldRes.ok && ldRes.images.length >= 4) {
          for (let i = 0; i < 4; i++) {
            const spec = allSpecs.find((s) => s.role === coreRoles[i])!;
            const part = buildPartFromExtracted(spec, ldRes.images[i]);
            parts.push(part);
            onProgress({
              step: 3,
              totalSteps: 6,
              stage: 'part_ready',
              message: `原生拆层完成：${part.name}`,
              part,
            });
          }
        } else {
          console.warn(
            `[LayerDecomp] native-layered returned ${ldRes.images.length} images (status ${ldRes.status}): ${ldRes.error || 'insufficient layers'}, falling back...`
          );
        }
      } catch (err) {
        console.warn('[LayerDecomp] native-layered error, falling back:', err);
      }
    }

    // Secondary multi-layer fallback: `/chat/completions` on `gemini-nano-banana-3`
    if (parts.length < 4) {
      try {
        const multiLayerResp = await invokeImageModel(cfg, {
          inputImage: sourceImage,
          imageSize,
          aspectRatio: options.aspectRatio,
          background: 'transparent',
          preferChat: true,
          prompt: coreMultiPrompt,
        });

        if (multiLayerResp.images.length >= 4) {
          for (let i = 0; i < 4; i++) {
            const role = coreRoles[i];
            if (parts.some((p) => p.role === role)) continue;
            const spec = allSpecs.find((s) => s.role === role)!;
            const part = buildPartFromExtracted(spec, multiLayerResp.images[i]);
            parts.push(part);
            onProgress({
              step: 3,
              totalSteps: 6,
              stage: 'part_ready',
              message: `原生拆解完成：${part.name}`,
              part,
            });
          }
        }
      } catch (err) {
        console.warn('[NanoBanana3] Multi-layer single-call fallback to targeted extraction:', err);
      }
    }

    // In 6-layer native-layered mode, back_hair keeps twin-tails and head_base keeps open eyes/brows/mouth
    const nativeCoreSpecs: PartSpec[] = allSpecs
      .filter((s) => coreRoles.includes(s.role) && !parts.some((p) => p.role === s.role))
      .map((s) => {
        if (s.role === 'back_hair') {
          return {
            ...s,
            prompt: `Paint the COMPLETE, 100% SOLID back hair layer (including ALL rear hair and side twin-tails hanging behind the head, neck, and torso) as a standalone Live2D asset. CRITICAL SOLID FILL — ZERO HOLLOW HOLE: Do NOT leave a transparent head-shaped, neck-shaped, shoulder-shaped, or body-shaped cutout/void in the center! Completely fill the ENTIRE middle region behind where the head, neck, shoulders, and torso stood with continuous, solid, flowing hair strands and deeper inner-hair shadow matching the character's exact hair color and anime cel-shading. Remove the face, eyes, mouth, body, outfit, and front bangs, leaving ONLY one unbroken solid hair sheet. ${AMODAL_SOLID_RULE} ${ALIGNMENT_GUARD}`,
          };
        }
        if (s.role === 'head_base') {
          return {
            ...s,
            prompt: `Paint the COMPLETE, 100% SOLID oval head and face (KEEPING the character's open eyes, eyebrows, nose, cheek blush, ears, and neutral closed mouth intact) as a standalone Live2D head layer. CRITICAL SOLID FILL — ZERO BANGS CUTOUT: Remove ONLY the front bangs, hair, back hair, and body — and solidly paint smooth, seamless matching skin tone across the ENTIRE forehead and crown behind where the bangs overlapped (ZERO hollow cutouts or bangs-shaped gaps!). LIVE2D JAWLINE: Cut cleanly along the bottom chin/jawline and COMPLETELY REMOVE the neck below the chin. ${AMODAL_SOLID_RULE} ${ALIGNMENT_GUARD}`,
          };
        }
        return s;
      });

    if (nativeCoreSpecs.length > 0) {
      signal?.throwIfAborted();
      onProgress({
        step: 4,
        totalSteps: 6,
        stage: 'core_extract',
        message: `正在逐层精准提取 ${nativeCoreSpecs.map((s) => s.name).join('、')} 图层...`,
      });
      const extracted = await runInBatches(nativeCoreSpecs, 2, async (spec) => {
        const { part, roiBox } = await extractSpec(spec);
        onProgress({
          step: 4,
          totalSteps: 6,
          stage: 'part_ready',
          message: `部件已拆出：${part.name}`,
          part,
          roiBox,
        });
        return part;
      }, signal);
      parts.push(...extracted);
    }

    signal?.throwIfAborted();
    const exprSpecs = allSpecs.filter((s) => ['eye_closed', 'mouth_open'].includes(s.role));
    onProgress({
      step: 5,
      totalSteps: 6,
      stage: 'face_expr',
      message: '正在生成像素对齐的闭眼与张嘴差分图层...',
    });
    const exprParts = await runInBatches(exprSpecs, 2, async (spec) => {
      try {
        const { part, roiBox } = await extractSpec(spec);
        onProgress({
          step: 5,
          totalSteps: 6,
          stage: 'part_ready',
          message: `差分图层已就绪：${part.name}`,
          part,
          roiBox,
        });
        return part;
      } catch (e) {
        if (signal?.aborted) throw e;
        console.warn(`Optional expression part ${spec.role} skipped:`, e);
        return null;
      }
    }, signal);
    for (const p of exprParts) {
      if (p) parts.push(p);
    }
  } else {
    let completed = 2;
    const total = allSpecs.length + 2;
    const layerModelId = resolved.protocol === 'relay' ? resolved.layerModel : null;

    // Two-stage parallel native layer decomposition using `google/nano-banana-3-layer-decomposition`:
    //  - Track A (Full Canvas): back_hair + [twin_tail_l, twin_tail_r] + body + front_hair (1 call)
    //  - Track B (1:1 Head ROI if small-head, else full canvas): head_base + eye_l + eye_r + eyebrows + mouth (1 call)
    //  - Track C (1:1 Head ROI if small-head, else full canvas): eye_closed + mouth_open via `gemini-nano-banana-3` (2 calls)
    // Any missing or failed layers fall back seamlessly to targeted single-part extraction.
    if (layerModelId) {
      onProgress({
        step: completed,
        totalSteps: total,
        stage: 'layer_decomp_parallel',
        message: `正在并行调用 ${layerModelId} 原生多图层拆解（结构大层 + 面部五官 + 表情差分）...`,
      });

      const frontHairInRoi = Boolean(headRoi?.imageUrl);
      const structureRoles: PartRole[] = [
        'back_hair',
        ...(hasTwinTails ? (['twin_tail_l', 'twin_tail_r'] as PartRole[]) : []),
        'body',
        ...(!frontHairInRoi ? (['front_hair'] as PartRole[]) : []),
      ];

      const structureDescByRole: Record<string, string> = {
        back_hair: hasTwinTails
          ? 'COMPLETE SOLID rear back hair curtain hanging behind the head, neck, and shoulders (including any animal ears such as bunny/cat/fox ears or rear back wings attached behind the head/shoulders if present) — fill the entire center behind the head and body with continuous solid hair strands and inner shadow (ZERO hollow cutout hole; exclude side twin-tails, body, face, and front bangs).'
          : 'COMPLETE SOLID rear back hair curtain hanging behind the head, neck, and shoulders (including any animal ears such as bunny/cat/fox ears or rear back wings attached behind the head/shoulders if present) — fill the entire center behind the head and body with continuous solid hair strands and inner shadow (ZERO hollow cutout hole).',
        twin_tail_l: 'LEFT-SIDE twin-tail / long side hair bundle and its left hair tie/ribbon ONLY (on the left half of the image), solidly reconstructing strands hidden behind shoulders or arms.',
        twin_tail_r: 'RIGHT-SIDE twin-tail / long side hair bundle and its right hair tie/ribbon ONLY (on the right half of the image), solidly reconstructing strands hidden behind shoulders or arms.',
        body: 'COMPLETE SOLID body & outfit with an ELONGATED LIVE2D NECK PLUG: extend the neck cylinder substantially upward by ~50% well past the original chin height into the hidden lower-face region (smooth rounded dome skin top, soft vertical shading, so tilting/nodding the head ±30° never detaches or exposes a gap), plus collar/choker ribbon, shoulders, outfit, arms, and body with head and ALL hair removed (ZERO hair-shaped cutouts).',
        front_hair: 'COMPLETE SOLID front hair bangs, crown top hair, headpiece/flowers/ahoge, and face-framing cheek locks ONLY (NO collar ribbon, NO body, NO face, NO back hair, NO rear twin-tails).',
      };
      const structureDescriptions: string[] = structureRoles.map((r) => structureDescByRole[r]);

      const facialRoles: PartRole[] = [
        'head_base',
        'eye_l',
        'eye_r',
        'eyebrows',
        'mouth',
        ...(frontHairInRoi ? (['front_hair'] as PartRole[]) : []),
      ];
      const facialDescriptions: string[] = [
        'COMPLETE 100% SOLID bald oval head & face skin base ONLY (smooth forehead, temples, cheeks, ears, crisp V-shaped jawline and chin, subtle nose dot and cheek blush) — NO eyes, NO eyebrows, NO mouth, NO bangs/hair; CRITICAL ZERO-NECK RULE: cut razor-clean strictly along the bottom jawline & chin contour with ABSOLUTELY ZERO neck skin, ZERO neck stump, and ZERO throat shadow hanging below the chin (100% transparent immediately beneath the chin line).',
        'Single LEFT eye ONLY (on the left side of the image: upper/lower eyelashes, complete white sclera, colored iris, highlights — NO skin, NO eyebrow, NO hair, NO right eye).',
        'Single RIGHT eye ONLY (on the right side of the image: upper/lower eyelashes, complete white sclera, colored iris, highlights — NO skin, NO eyebrow, NO hair, NO left eye).',
        'Both eyebrows ONLY (smooth continuous strokes matching character brow color, completing any portion hidden behind bangs — NO skin, NO eyes, NO hair).',
        'Character’s neutral closed mouth line ONLY (clean stroke at exact mouth coordinates — everything else 100% transparent).',
        ...(frontHairInRoi ? [structureDescByRole.front_hair] : []),
      ];

      const runStructureTrack = async (): Promise<void> => {
        try {
          const res = await invokeRelayLayerDecomposition(cfg, resolved.baseUrl, layerModelId, {
            inputImage: sourceImage,
            prompt: [
              `Decompose this anime character illustration into exactly ${structureRoles.length} pixel-registered, 100% SOLID full-canvas transparent RGBA layers for Live2D rigging:`,
              ...structureDescriptions.map((d, i) => `Layer ${i + 1}: ${d}`),
              AMODAL_SOLID_RULE,
              ALIGNMENT_GUARD,
            ].join('\n'),
            layerDescriptions: structureDescriptions,
            aspectRatio: options.aspectRatio,
            imageSize,
          });
          if (res.ok && res.images.length >= structureRoles.length) {
            for (let i = 0; i < structureRoles.length; i++) {
              const spec = allSpecs.find((s) => s.role === structureRoles[i]);
              if (!spec) continue;
              const part = buildPartFromExtracted(spec, res.images[i]);
              parts.push(part);
              completed++;
              onProgress({
                step: completed,
                totalSteps: total,
                stage: 'part_ready',
                message: `结构拆层完成：${part.name}`,
                part,
              });
            }
          } else {
            console.warn(
              `[LayerDecomp] Structure track returned ${res.images.length}/${structureRoles.length} (status ${res.status}): ${res.error || 'insufficient layers'}`
            );
          }
        } catch (err) {
          console.warn('[LayerDecomp] Structure track error, will fallback for missing parts:', err);
        }
      };

      const runFacialTrack = async (): Promise<void> => {
        const useRoi = Boolean(headRoi?.imageUrl);
        const faceInput = useRoi ? headRoi!.imageUrl : sourceImage;
        const faceAspect = useRoi ? '1:1' : options.aspectRatio;
        try {
          const res = await invokeRelayLayerDecomposition(cfg, resolved.baseUrl, layerModelId, {
            inputImage: faceInput,
            prompt: [
              `Decompose this anime character portrait into exactly ${facialRoles.length} pixel-registered full-canvas transparent RGBA layers for Live2D facial rigging:`,
              ...facialDescriptions.map((d, i) => `Layer ${i + 1}: ${d}`),
              AMODAL_SOLID_RULE,
              ALIGNMENT_GUARD,
            ].join('\n'),
            layerDescriptions: facialDescriptions,
            aspectRatio: faceAspect,
            imageSize,
          });
          if (res.ok && res.images.length >= facialRoles.length) {
            for (let i = 0; i < facialRoles.length; i++) {
              const spec = allSpecs.find((s) => s.role === facialRoles[i]);
              if (!spec) continue;
              const part = buildPartFromExtracted(spec, res.images[i], useRoi ? headRoi!.box : undefined);
              parts.push(part);
              completed++;
              onProgress({
                step: completed,
                totalSteps: total,
                stage: 'part_ready',
                message: `面部拆层完成：${part.name}`,
                part,
                roiBox: useRoi ? headRoi!.box : undefined,
              });
            }
          } else {
            console.warn(
              `[LayerDecomp] Facial track returned ${res.images.length}/${facialRoles.length} (status ${res.status}): ${res.error || 'insufficient layers'}`
            );
          }
        } catch (err) {
          console.warn('[LayerDecomp] Facial track error, will fallback for missing parts:', err);
        }
      };

      const exprSpecs = allSpecs.filter((s) => s.role === 'eye_closed' || s.role === 'mouth_open');
      const runExpressionTrack = async (): Promise<void> => {
        await runInBatches(exprSpecs, 2, async (spec) => {
          try {
            const { part, roiBox } = await extractSpec(spec);
            parts.push(part);
            completed++;
            onProgress({
              step: completed,
              totalSteps: total,
              stage: 'part_ready',
              message: `差分图层完成：${part.name}`,
              part,
              roiBox,
            });
          } catch (err) {
            if (signal?.aborted) throw err;
            console.warn(`[ExprTrack] Failed ${spec.role}, will retry in fallback:`, err);
          }
        }, signal);
      };

      await Promise.all([runStructureTrack(), runFacialTrack(), runExpressionTrack()]);
    }

    signal?.throwIfAborted();
    // Fill any remaining parts (either non-layer-model providers or fallback for any track that failed)
    const missingSpecs = allSpecs.filter((spec) => !parts.some((p) => p.role === spec.role));
    if (missingSpecs.length > 0) {
      const extracted = await runInBatches(missingSpecs, 3, async (spec) => {
        signal?.throwIfAborted();
        onProgress({
          step: completed,
          totalSteps: total,
          stage: `extract_${spec.role}`,
          message: `正在拆解部件：${spec.name}...`,
        });
        const { part, roiBox } = await extractSpec(spec);
        signal?.throwIfAborted();
        completed++;
        onProgress({
          step: completed,
          totalSteps: total,
          stage: 'part_ready',
          message: `已完成部件：${part.name}`,
          part,
          roiBox,
        });
        return part;
      }, signal);
      parts.push(...extracted);
    }
  }

  parts.sort((a, b) => a.zIndex - b.zIndex);

  onProgress({
    step: options.mode === 'native-layered' ? 6 : allSpecs.length + 2,
    totalSteps: options.mode === 'native-layered' ? 6 : allSpecs.length + 2,
    stage: 'done',
    message: `拆件与自动绑骨完成！共生成 ${parts.length} 个透明 RGBA Live2D 图层。`,
    done: true,
  });

  return {
    parts,
    landmarks,
    cleanSourceUrl: sourceImage,
    partRoiBoxes: Object.keys(partRoiBoxes).length > 0 ? partRoiBoxes : undefined,
  };
}

export async function regenerateSinglePartByRole(
  cfg: ProviderConfig,
  sourceImage: string,
  role: PartRole,
  landmarks: AvatarLandmarks,
  customInstruction?: string,
  imageSize: '1K' | '2K' = '1K',
  aspectRatio?: string
): Promise<RigPart> {
  const allSpecs = getPartSpecs(true);
  const spec =
    allSpecs.find((s) => s.role === role) ||
    ({
      role,
      id: `part_${role}_${Date.now()}`,
      name: role,
      zIndex: 60,
      depth: 0.2,
      followHead: 0.8,
      physicsWeight: 0.2,
      meshCols: 12,
      meshRows: 12,
      getPivot: (l: AvatarLandmarks) => l.headCenter,
      prompt: `Paint the COMPLETE, 100% SOLID ${role} part of this anime character as a standalone Live2D texture on a transparent RGBA background. Solidly reconstruct any regions occluded by overlapping parts so there are ZERO hollow cutouts or silhouette holes. ${AMODAL_SOLID_RULE} ${ALIGNMENT_GUARD}`,
    } as PartSpec);

  return extractSinglePartWithNanoBanana3(
    cfg,
    sourceImage,
    spec,
    landmarks,
    imageSize,
    customInstruction,
    aspectRatio
  );
}

async function runInBatches<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<R>,
  signal?: AbortSignal
): Promise<R[]> {
  const results: R[] = [];
  let idx = 0;
  async function next() {
    while (idx < items.length) {
      signal?.throwIfAborted();
      const current = idx++;
      results[current] = await worker(items[current]);
    }
  }
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, () => next());
  await Promise.all(runners);
  return results;
}
