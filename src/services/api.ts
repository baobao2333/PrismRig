import { DEFAULT_IMAGEGEN_HTTP_BASE_URL, DEFAULT_IMAGEGEN_MODEL } from '../../server/codexImageGenHttp.js';
import type { GenerateCharacterRequest, ImageGenConnectionResult, ImageGenHealth, ImageGenMode } from '../../server/codexImageGenHttp.js';
import type { AvatarLandmarks, DecomposeProgressEvent, PartRole, RectNorm, RigPart } from '../types/rig';

export type ApiProviderMode = 'relay' | 'google';

export interface ApiConnectionConfig {
  provider: ApiProviderMode;
  apiKey: string;
  baseUrl: string;
  imageModel: string;
  layerModel: string;
  visionModel: string;
}

export interface RelayProfile {
  apiKey: string;
  baseUrl: string;
  imageModel: string;
  layerModel: string;
  visionModel: string;
}

export interface GoogleProfile {
  apiKey: string;
  imageModel: string;
  visionModel: string;
}

export interface ImageGenProfile {
  mode: ImageGenMode;
  cliModel: string;
  http: { apiKey: string; baseUrl: string; model: string };
}

export interface StoredApiProfiles {
  activeProvider: ApiProviderMode;
  relay: RelayProfile;
  google: GoogleProfile;
  imageGen: ImageGenProfile;
}

const LEGACY_KEY_STORAGE = 'nano_live2d_gemini_api_key';
const LEGACY_CONFIG_V3 = 'nano_live2d_api_config_v3';
const LEGACY_PROFILES_V4 = 'nano_live2d_api_profiles_v4';
const PROFILES_STORAGE = 'nano_live2d_api_profiles_v5';

export const IMAGEGEN_HTTP_PRESETS = [
  { label: 'OpenAI / 代理 · codex-imagegen', baseUrl: DEFAULT_IMAGEGEN_HTTP_BASE_URL, model: DEFAULT_IMAGEGEN_MODEL },
  { label: 'OpenAI · gpt-image-1.5 原生透明', baseUrl: DEFAULT_IMAGEGEN_HTTP_BASE_URL, model: 'gpt-image-1.5' },
  { label: 'VibeShell 中转 · codex-imagegen', baseUrl: 'https://vibeshell.ai/v1', model: DEFAULT_IMAGEGEN_MODEL },
];

export const RELAY_PRESETS = [
  {
    label: 'VibeShell（默认）',
    baseUrl: 'https://vibeshell.ai/v1',
    layerModel: 'google/nano-banana-3-layer-decomposition',
    imageModel: 'google/gemini-nano-banana-3',
    visionModel: 'google/gemini-3.8-flash',
  },
  {
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    layerModel: '',
    imageModel: 'google/gemini-nano-banana-3',
    visionModel: 'google/gemini-3.8-flash',
  },
];

export const PROVIDER_DEFAULTS: Record<
  ApiProviderMode,
  {
    label: string;
    shortLabel: string;
    baseUrl: string;
    layerModel: string;
    imageModel: string;
    visionModel: string;
    keyUrl: string;
    keyUrlLabel: string;
    keyPlaceholder: string;
    baseUrlPlaceholder: string;
    desc: string;
  }
> = {
  relay: {
    label: '第三方中转（兼容 OpenRouter）',
    shortLabel: '第三方中转',
    baseUrl: 'https://vibeshell.ai/v1',
    layerModel: 'google/nano-banana-3-layer-decomposition',
    imageModel: 'google/gemini-nano-banana-3',
    visionModel: 'google/gemini-3.8-flash',
    keyUrl: 'https://vibeshell.ai/relay/',
    keyUrlLabel: '获取 VibeShell Key',
    keyPlaceholder: 'sk-vs-... 或 sk-or-v1-...',
    baseUrlPlaceholder: 'https://vibeshell.ai/v1',
    desc: '默认接入 VibeShell 中转站（https://vibeshell.ai/v1），使用 google/nano-banana-3-layer-decomposition 进行原生多图层拆解，配合 google/gemini-nano-banana-3 完成表情差分与单部件重绘（立绘生成与透明抠图前处理由 codex-imagegen 负责）；也兼容 OpenRouter 及其他中转站。',
  },
  google: {
    label: 'Google 官方 Gemini API',
    shortLabel: 'Google官方',
    baseUrl: 'https://generativelanguage.googleapis.com',
    layerModel: '',
    imageModel: 'gemini-nano-banana-3',
    visionModel: 'gemini-3.8-flash',
    keyUrl: 'https://aistudio.google.com/apikey',
    keyUrlLabel: '前往 Google AI Studio 获取 Key',
    keyPlaceholder: 'AIzaSy...',
    baseUrlPlaceholder: 'https://generativelanguage.googleapis.com',
    desc: '直连 Google Gemini 官方接口，通过 Interactions API 原生支持 Nano Banana 3 透明 PNG 与图层拆解。',
  },
};

export function getDefaultProfiles(imageGenMode: ImageGenMode = 'codex-cli'): StoredApiProfiles {
  return {
    activeProvider: 'relay',
    imageGen: {
      mode: imageGenMode,
      cliModel: '',
      http: { apiKey: '', baseUrl: DEFAULT_IMAGEGEN_HTTP_BASE_URL, model: DEFAULT_IMAGEGEN_MODEL },
    },
    relay: {
      apiKey: '',
      baseUrl: PROVIDER_DEFAULTS.relay.baseUrl,
      layerModel: PROVIDER_DEFAULTS.relay.layerModel,
      imageModel: PROVIDER_DEFAULTS.relay.imageModel,
      visionModel: PROVIDER_DEFAULTS.relay.visionModel,
    },
    google: {
      apiKey: '',
      imageModel: PROVIDER_DEFAULTS.google.imageModel,
      visionModel: PROVIDER_DEFAULTS.google.visionModel,
    },
  };
}

function parseStoredObject<T>(raw?: string | null): T | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as T : undefined;
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    console.warn('[KomaRig] 已保存的 API 配置不是有效的 JSON。');
    return undefined;
  }
}

function normalizeProfiles(parsed: Partial<StoredApiProfiles>, defaultMode?: ImageGenMode): StoredApiProfiles {
  const defaults = getDefaultProfiles(defaultMode);
  const field = (value: unknown, fallback = '') => typeof value === 'string' ? value.trim() || fallback : fallback;
  const relayBaseUrl = field(parsed.relay?.baseUrl, defaults.relay.baseUrl);
  const relayLayerModel = typeof parsed.relay?.layerModel === 'string'
    ? parsed.relay.layerModel.trim()
    : relayBaseUrl.includes('vibeshell.ai')
    ? defaults.relay.layerModel
    : '';
  return {
    activeProvider: parsed.activeProvider === 'google' ? 'google' : 'relay',
    relay: {
      apiKey: field(parsed.relay?.apiKey),
      baseUrl: relayBaseUrl,
      layerModel: relayLayerModel,
      imageModel: field(parsed.relay?.imageModel, defaults.relay.imageModel),
      visionModel: field(parsed.relay?.visionModel, defaults.relay.visionModel),
    },
    google: {
      apiKey: field(parsed.google?.apiKey),
      imageModel: field(parsed.google?.imageModel, defaults.google.imageModel),
      visionModel: field(parsed.google?.visionModel, defaults.google.visionModel),
    },
    imageGen: {
      mode: parsed.imageGen?.mode === 'http' || parsed.imageGen?.mode === 'codex-cli' ? parsed.imageGen.mode : defaults.imageGen.mode,
      cliModel: field(parsed.imageGen?.cliModel),
      http: {
        apiKey: field(parsed.imageGen?.http?.apiKey),
        baseUrl: field(parsed.imageGen?.http?.baseUrl, defaults.imageGen.http.baseUrl),
        model: field(parsed.imageGen?.http?.model, defaults.imageGen.http.model),
      },
    },
  };
}

type RawProfiles = { v5?: string | null; v4?: string | null; v3?: string | null; legacyKey?: string | null };

export function migrateProfilesFromRaw(raw: RawProfiles, defaultMode?: ImageGenMode): StoredApiProfiles {
  const saved = parseStoredObject<StoredApiProfiles>(raw.v5) ?? parseStoredObject<Omit<StoredApiProfiles, 'imageGen'>>(raw.v4);
  if (saved) return normalizeProfiles(saved, defaultMode);

  const v3 = parseStoredObject<ApiConnectionConfig>(raw.v3);
  if (v3) {
    return normalizeProfiles(v3.provider === 'google'
      ? { activeProvider: 'google', google: v3 }
      : { activeProvider: 'relay', relay: v3 }, defaultMode);
  }

  const defaults = getDefaultProfiles(defaultMode);
  const legacyKey = raw.legacyKey?.trim();
  if (legacyKey) {
    defaults.activeProvider = legacyKey.startsWith('AIza') ? 'google' : 'relay';
    defaults[defaults.activeProvider].apiKey = legacyKey;
  }
  return defaults;
}

function readStoredProfiles(): RawProfiles {
  try {
    return {
      v5: localStorage.getItem(PROFILES_STORAGE),
      v4: localStorage.getItem(LEGACY_PROFILES_V4),
      v3: localStorage.getItem(LEGACY_CONFIG_V3),
      legacyKey: localStorage.getItem(LEGACY_KEY_STORAGE),
    };
  } catch (err) {
    if (!(err instanceof DOMException) || err.name !== 'SecurityError') throw err;
    console.warn('[KomaRig] 浏览器不允许访问本地 API 配置。');
    return {};
  }
}

export function hasSavedPostProcessProfile(raw: RawProfiles = readStoredProfiles()): boolean {
  const savedV5 = parseStoredObject<Partial<StoredApiProfiles>>(raw.v5);
  return Boolean(
    (savedV5 && (savedV5.activeProvider || savedV5.relay || savedV5.google)) ||
      raw.v4 ||
      raw.v3 ||
      raw.legacyKey
  );
}

export function getStoredApiProfiles(defaultMode?: ImageGenMode, defaultProvider?: ApiProviderMode): StoredApiProfiles {
  const raw = readStoredProfiles();
  const profiles = migrateProfilesFromRaw(raw, defaultMode);
  if (!hasSavedPostProcessProfile(raw) && (defaultProvider === 'google' || defaultProvider === 'relay')) {
    return { ...profiles, activeProvider: defaultProvider };
  }
  return profiles;
}

export function setStoredApiProfiles(profiles: StoredApiProfiles, saveImageGen = true): void {
  const { imageGen, ...postProcess } = normalizeProfiles(profiles);
  const priorImageGen = saveImageGen ? imageGen : parseStoredObject<StoredApiProfiles>(readStoredProfiles().v5)?.imageGen;
  localStorage.setItem(PROFILES_STORAGE, JSON.stringify({ ...postProcess, imageGen: priorImageGen }));
}

export function getActiveApiConfig(profiles?: StoredApiProfiles): ApiConnectionConfig {
  const p = profiles || getStoredApiProfiles();
  if (p.activeProvider === 'google') {
    return {
      provider: 'google',
      apiKey: p.google.apiKey,
      baseUrl: PROVIDER_DEFAULTS.google.baseUrl,
      layerModel: '',
      imageModel: p.google.imageModel,
      visionModel: p.google.visionModel,
    };
  }
  return {
    provider: 'relay',
    apiKey: p.relay.apiKey,
    baseUrl: p.relay.baseUrl,
    layerModel: p.relay.layerModel ?? '',
    imageModel: p.relay.imageModel,
    visionModel: p.relay.visionModel,
  };
}

export function getStoredApiConfig(): ApiConnectionConfig {
  return getActiveApiConfig();
}

function buildHeaders(override?: ApiConnectionConfig, imageGenOverride?: ImageGenProfile): HeadersInit {
  const raw = readStoredProfiles();
  const hasSavedPostProcess = hasSavedPostProcessProfile(raw);
  const profiles = migrateProfilesFromRaw(raw);
  const cfg = override || getActiveApiConfig(profiles);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (override || hasSavedPostProcess) {
    headers['x-api-provider'] = cfg.provider;
    if (cfg.apiKey.trim()) headers['x-api-key'] = cfg.apiKey.trim();
    if (cfg.baseUrl.trim()) headers['x-api-base-url'] = cfg.baseUrl.trim();
    if (cfg.layerModel?.trim()) headers['x-layer-model'] = cfg.layerModel.trim();
    if (cfg.imageModel.trim()) headers['x-image-model'] = cfg.imageModel.trim();
    if (cfg.visionModel.trim()) headers['x-vision-model'] = cfg.visionModel.trim();
  }

  // Until the user saves a choice, use the server's runtime-specific defaults.
  const imageGen = imageGenOverride ?? (parseStoredObject<StoredApiProfiles>(raw.v5)?.imageGen ? profiles.imageGen : undefined);
  if (imageGen) {
    headers['x-imagegen-mode'] = imageGen.mode;
    if (imageGen.mode === 'codex-cli') {
      if (imageGen.cliModel.trim()) headers['x-imagegen-cli-model'] = imageGen.cliModel.trim();
    } else {
      if (imageGen.http.apiKey.trim()) headers['x-imagegen-api-key'] = imageGen.http.apiKey.trim();
      if (imageGen.http.baseUrl.trim()) headers['x-imagegen-base-url'] = imageGen.http.baseUrl.trim();
      if (imageGen.http.model.trim()) headers['x-imagegen-model'] = imageGen.http.model.trim();
    }
  }
  return headers;
}

export interface HealthResponse {
  ok: boolean;
  provider: ApiProviderMode;
  model: string;
  layerModel?: string | null;
  visionModel: string;
  hasServerKey: boolean;
  hasKey: boolean;
  imageGen: ImageGenHealth;
}

export async function checkApiHealth(imageGen?: ImageGenProfile, signal?: AbortSignal): Promise<HealthResponse> {
  const res = await fetch('/api/health', { headers: buildHeaders(undefined, imageGen), signal });
  if (!res.ok) throw new Error('API 服务不可用');
  return res.json();
}

export async function testConnectionApi(cfg: ApiConnectionConfig): Promise<{
  ok: boolean;
  provider: ApiProviderMode;
  imageModel: string;
  layerModel?: string | null;
  visionModel: string;
  latencyMs: number;
  message: string;
}> {
  const res = await fetch('/api/test-connection', {
    method: 'POST',
    headers: buildHeaders(cfg),
    body: JSON.stringify({ target: 'postprocess', _overrideConfig: cfg }),
  });
  const data = await res.json();
  if (!res.ok || !data?.ok) {
    throw new Error(data?.error || '连接测试失败');
  }
  return data;
}

export async function testImageGenConnectionApi(cfg?: ImageGenProfile): Promise<ImageGenConnectionResult> {
  const res = await fetch('/api/test-connection', {
    method: 'POST',
    headers: buildHeaders(undefined, cfg),
    body: JSON.stringify({ target: 'imagegen' }),
  });
  const data = await res.json();
  if (!res.ok || !data?.ok) throw new Error(data?.error || data?.message || '生图渠道连接测试失败');
  return data;
}

export async function generateCharacterApi(params: GenerateCharacterRequest): Promise<{ imageUrl: string; model: string }> {
  const res = await fetch('/api/generate-character', {
    method: 'POST',
    headers: buildHeaders(),
    body: JSON.stringify(params),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.error || '生成角色立绘失败');
  }
  return data;
}

async function ensureImageDataUrl(url: string): Promise<string> {
  if (!url || url.startsWith('data:')) return url;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`无法读取源图片 (${res.status})`);
  const blob = await res.blob();
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('无法编码源图片'));
    reader.readAsDataURL(blob);
  });
}

export async function removeBackgroundApi(
  payload: {
    imageUrl: string;
    imageSize?: '1K' | '2K';
  },
  signal?: AbortSignal
): Promise<{ imageUrl: string }> {
  const encodedImageUrl = await ensureImageDataUrl(payload.imageUrl);
  const res = await fetch('/api/remove-background', {
    method: 'POST',
    headers: buildHeaders(),
    body: JSON.stringify({ ...payload, imageUrl: encodedImageUrl }),
    signal,
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.error || '透明抠图失败');
  }
  return data;
}

export async function detectLandmarksApi(
  payload: { imageUrl: string },
  signal?: AbortSignal
): Promise<{
  landmarks: AvatarLandmarks;
  hasTwinTails: boolean;
  hasLongBackHair: boolean;
  isFallback?: boolean;
}> {
  const encodedImageUrl = await ensureImageDataUrl(payload.imageUrl);
  const res = await fetch('/api/detect-landmarks', {
    method: 'POST',
    headers: buildHeaders(),
    body: JSON.stringify({ imageUrl: encodedImageUrl }),
    signal,
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.error || '锚点检测失败');
  }
  return data;
}

export async function decomposeCharacterStreamApi(
  payload: {
    imageUrl: string;
    mode: 'native-layered' | 'full-parts';
    imageSize?: '1K' | '2K';
    removeBgFirst?: boolean;
    aspectRatio?: string;
    precomputedLandmarks?: AvatarLandmarks;
    precomputedHasTwinTails?: boolean;
    headRoi?: {
      imageUrl: string;
      box: RectNorm;
      landmarks?: AvatarLandmarks;
    };
  },
  onEvent: (
    ev: DecomposeProgressEvent & {
      parts?: RigPart[];
      cleanSourceUrl?: string;
      roiBox?: RectNorm;
      partRoiBoxes?: Record<string, RectNorm>;
    }
  ) => void,
  signal?: AbortSignal
): Promise<{
  parts: RigPart[];
  landmarks: AvatarLandmarks;
  cleanSourceUrl: string;
  partRoiBoxes?: Record<string, RectNorm>;
}> {
  const encodedImageUrl = await ensureImageDataUrl(payload.imageUrl);
  const res = await fetch('/api/decompose', {
    method: 'POST',
    headers: buildHeaders(),
    body: JSON.stringify({ ...payload, imageUrl: encodedImageUrl }),
    signal,
  });

  if (!res.ok) {
    const message = `拆件请求失败（HTTP ${res.status}）`;
    if (!res.headers.get('content-type')?.includes('application/json')) throw new Error(message);
    const { error } = await res.json();
    throw new Error(error || message);
  }

  const reader = res.body?.getReader();
  if (!reader) throw new Error('无法读取服务端流式响应');

  const decoder = new TextDecoder();
  let buffer = '';
  let finalResult: {
    parts: RigPart[];
    landmarks: AvatarLandmarks;
    cleanSourceUrl: string;
    partRoiBoxes?: Record<string, RectNorm>;
  } | null = null;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    const chunks = buffer.split('\n\n');
    buffer = chunks.pop() || '';

    for (const chunk of chunks) {
      const line = chunk.trim();
      if (!line.startsWith('data:')) continue;
      const jsonStr = line.slice(5).trim();
      if (!jsonStr) continue;
      const ev = JSON.parse(jsonStr);
      onEvent(ev);

      if (ev.stage === 'error' || ev.error) {
        throw new Error(ev.error || 'Nano Banana 3 拆件出错');
      }
      if (ev.stage === 'complete' && ev.parts && ev.landmarks) {
        finalResult = {
          parts: ev.parts,
          landmarks: ev.landmarks,
          cleanSourceUrl: ev.cleanSourceUrl || payload.imageUrl,
          partRoiBoxes: ev.partRoiBoxes,
        };
      }
    }
  }

  if (!finalResult) {
    throw new Error('拆件流提前结束，未收到完整部件结果。');
  }
  return finalResult;
}

export async function regeneratePartApi(
  payload: {
    sourceImageUrl: string;
    role: PartRole;
    landmarks: AvatarLandmarks;
    customInstruction?: string;
    imageSize?: '1K' | '2K';
    aspectRatio?: string;
  },
  signal?: AbortSignal
): Promise<{ part: RigPart }> {
  const encodedSourceUrl = await ensureImageDataUrl(payload.sourceImageUrl);
  const res = await fetch('/api/regenerate-part', {
    method: 'POST',
    headers: buildHeaders(),
    body: JSON.stringify({ ...payload, sourceImageUrl: encodedSourceUrl }),
    signal,
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data?.error || '单部件重绘失败');
  }
  return data;
}
