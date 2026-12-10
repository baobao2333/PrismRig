import {
  type ApiProviderMode,
  type ProviderConfig,
  DEFAULT_RELAY_BASE_URL,
  formatUpstreamError,
  resolveEffectiveModels,
  testProviderConnection,
  detectCharacterLandmarks,
  decomposeCharacterPipeline,
  regenerateSinglePartByRole,
} from '../server/nanoBanana.js';
import {
  type ImageGenConfig,
  type ImageGenHealth,
  DEFAULT_IMAGEGEN_MODEL,
  generateCharacterViaHttp,
  getHttpImageGenHealth,
  getImageGenServerKey,
  ImageGenRequestError,
  isolateCharacterBackgroundViaHttp,
  resolveImageGenConfig,
  testHttpImageGenConnection,
  validateHttpImageGenConfig,
} from '../server/codexImageGenHttp.js';

interface Fetcher {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
}

export interface WorkerEnv {
  ASSETS: Fetcher;
  API_PROVIDER?: string;
  API_BASE_URL?: string;
  RELAY_API_KEY?: string;
  OPENROUTER_API_KEY?: string;
  GEMINI_API_KEY?: string;
  IMAGE_MODEL?: string;
  LAYER_MODEL?: string;
  VISION_MODEL?: string;
  IMAGEGEN_MODE?: string;
  IMAGEGEN_BASE_URL?: string;
  IMAGEGEN_API_KEY?: string;
  OPENAI_API_KEY?: string;
  IMAGEGEN_MODEL?: string;
  CODEX_MODEL?: string;
}

interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

const VALID_PROVIDERS: ApiProviderMode[] = ['relay', 'google'];

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, x-api-provider, x-api-key, x-gemini-api-key, x-api-base-url, x-image-model, x-layer-model, x-vision-model, ' +
    'x-imagegen-mode, x-imagegen-api-key, x-imagegen-base-url, x-imagegen-model, x-imagegen-cli-model',
};

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...CORS_HEADERS,
    },
  });
}

function resolveProviderConfig(
  request: Request,
  env: WorkerEnv,
  body?: Record<string, any> | null
): ProviderConfig {
  const bodyOverride = (body && typeof body === 'object' && body._overrideConfig) || null;

  const rawProvider =
    bodyOverride?.provider ||
    request.headers.get('x-api-provider')?.trim() ||
    env.API_PROVIDER?.trim() ||
    'relay';

  const provider: ApiProviderMode = VALID_PROVIDERS.includes(rawProvider as ApiProviderMode)
    ? (rawProvider as ApiProviderMode)
    : 'relay';

  const headerKey =
    bodyOverride?.apiKey?.trim() ||
    request.headers.get('x-api-key')?.trim() ||
    request.headers.get('x-gemini-api-key')?.trim() ||
    '';

  const serverBaseUrl = (env.API_BASE_URL?.trim() || DEFAULT_RELAY_BASE_URL).replace(/\/+$/, '');
  const baseUrl =
    bodyOverride?.baseUrl?.trim() ||
    request.headers.get('x-api-base-url')?.trim() ||
    env.API_BASE_URL?.trim() ||
    undefined;
  const effectiveBaseUrl = (baseUrl || serverBaseUrl).replace(/\/+$/, '');

  const envKey =
    provider === 'google'
      ? (env.GEMINI_API_KEY || '').trim()
      : effectiveBaseUrl === serverBaseUrl
      ? (env.RELAY_API_KEY || env.OPENROUTER_API_KEY || '').trim()
      : '';

  const imageModel =
    bodyOverride?.imageModel?.trim() ||
    request.headers.get('x-image-model')?.trim() ||
    env.IMAGE_MODEL?.trim() ||
    undefined;

  const layerModel =
    bodyOverride?.layerModel?.trim() ||
    request.headers.get('x-layer-model')?.trim() ||
    env.LAYER_MODEL?.trim() ||
    undefined;

  const visionModel =
    bodyOverride?.visionModel?.trim() ||
    request.headers.get('x-vision-model')?.trim() ||
    env.VISION_MODEL?.trim() ||
    undefined;

  return {
    provider,
    apiKey: headerKey || envKey,
    baseUrl,
    imageModel,
    layerModel,
    visionModel,
  };
}

function validateConfig(cfg: ProviderConfig): string | null {
  if (!cfg.apiKey) {
    return '未配置 API Key。请点击右上角「API 设置」填写第三方中转 / OpenRouter 或 Google 官方 API Key。';
  }
  return null;
}

const CLI_UNAVAILABLE = 'Cloudflare Workers 无法调用本机 Codex CLI，请将生图模式切换为 HTTP，或在本机通过 Node.js 运行 KomaRig。';

function imageGenConfigFor(request: Request, env: WorkerEnv, body?: Record<string, any>): ImageGenConfig {
  return resolveImageGenConfig((name) => request.headers.get(name), env, 'http', body?._overrideImageGenConfig);
}

function requireHttpImageGen(request: Request, env: WorkerEnv, body: Record<string, any>) {
  const cfg = imageGenConfigFor(request, env, body);
  if (cfg.mode === 'codex-cli') throw new ImageGenRequestError(CLI_UNAVAILABLE, 400);
  validateHttpImageGenConfig(cfg.http);
  return cfg.http;
}

function imageGenError(err: unknown, fallback: string): Response {
  return jsonResponse({ ok: false, error: formatUpstreamError(err, fallback) }, err instanceof ImageGenRequestError ? err.statusCode : 500);
}

function imageGenHealth(cfg: ImageGenConfig, env: WorkerEnv): ImageGenHealth {
  const hasServerKey = Boolean(getImageGenServerKey(env));
  if (cfg.mode === 'http') return getHttpImageGenHealth(cfg.http, hasServerKey);
  return {
    mode: 'codex-cli', model: cfg.cliModel || DEFAULT_IMAGEGEN_MODEL, ready: false, hasServerKey,
    codexCliAvailable: false, codexCliVersion: null, codexAuthPresent: false, reason: CLI_UNAVAILABLE,
  };
}

export default {
  async fetch(
    request: Request,
    env: WorkerEnv,
    ctx: WorkerExecutionContext
  ): Promise<Response> {
    const url = new URL(request.url);

    // Serve static frontend assets for any non-API request
    if (!url.pathname.startsWith('/api/')) {
      return env.ASSETS.fetch(request);
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    // GET /api/health
    if (url.pathname === '/api/health' && request.method === 'GET') {
      const cfg = resolveProviderConfig(request, env);
      const resolved = resolveEffectiveModels(cfg);
      const hasServerKey = Boolean(
        env.RELAY_API_KEY?.trim() ||
          env.OPENROUTER_API_KEY?.trim() ||
          env.GEMINI_API_KEY?.trim()
      );
      try {
        return jsonResponse({
          ok: true,
          runtime: 'cloudflare-workers',
          provider: cfg.provider,
          model: resolved.imageModel,
          layerModel: resolved.layerModel,
          visionModel: resolved.visionModel,
          hasServerKey,
          hasKey: Boolean(cfg.apiKey),
          imageGen: imageGenHealth(imageGenConfigFor(request, env), env),
        });
      } catch (err) {
        return imageGenError(err, '生图渠道状态检查失败。');
      }
    }

    if (request.method !== 'POST') return jsonResponse({ error: 'Not Found' }, 404);
    let body: Record<string, any> = {};
    if (request.body !== null) {
      try {
        const parsed: unknown = await request.json();
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return jsonResponse({ error: '请求体必须是 JSON 对象。' }, 400);
        }
        body = parsed as Record<string, any>;
      } catch (err) {
        if (!(err instanceof SyntaxError)) throw err;
        return jsonResponse({ error: '请求体不是有效的 JSON。' }, 400);
      }
    }

    // POST /api/test-connection
    if (url.pathname === '/api/test-connection') {
      if (body.target === 'imagegen') {
        try {
          return jsonResponse(await testHttpImageGenConnection(requireHttpImageGen(request, env, body), request.signal));
        } catch (err) {
          return imageGenError(err, '生图渠道连接测试失败。');
        }
      }
      const cfg = resolveProviderConfig(request, env, body);
      const errMsg = validateConfig(cfg);
      if (errMsg) return jsonResponse({ ok: false, error: errMsg }, 400);

      try {
        const result = await testProviderConnection(cfg);
        return jsonResponse(result);
      } catch (err: any) {
        console.error('[CF /api/test-connection]', err);
        return jsonResponse(
          {
            ok: false,
            error: formatUpstreamError(
              err,
              '连接测试失败，请检查 Base URL、API Key 与模型名称。'
            ),
          },
          500
        );
      }
    }

    // POST /api/generate-character
    if (url.pathname === '/api/generate-character') {
      const { prompt, aspectRatio, imageSize } = body;
      if (typeof prompt !== 'string' || !prompt.trim()) {
        return jsonResponse({ error: '请输入角色描述提示词。' }, 400);
      }
      try {
        const cfg = requireHttpImageGen(request, env, body);
        return jsonResponse(await generateCharacterViaHttp(cfg, { prompt: prompt.trim(), aspectRatio, imageSize }, request.signal));
      } catch (err) {
        return imageGenError(err, '生成角色失败，请检查生图配置、额度或网络连通性。');
      }
    }

    // POST /api/remove-background
    if (url.pathname === '/api/remove-background') {
      const { imageUrl, imageSize } = body;
      if (!imageUrl || typeof imageUrl !== 'string') {
        return jsonResponse({ error: '缺少图片数据。' }, 400);
      }
      try {
        const cfg = requireHttpImageGen(request, env, body);
        return jsonResponse({ imageUrl: await isolateCharacterBackgroundViaHttp(cfg, imageUrl, imageSize, request.signal) });
      } catch (err) {
        return imageGenError(err, '透明抠图失败。');
      }
    }

    // POST /api/detect-landmarks
    if (url.pathname === '/api/detect-landmarks') {
      const cfg = resolveProviderConfig(request, env, body);
      const errMsg = validateConfig(cfg);
      if (errMsg) return jsonResponse({ error: errMsg }, 401);

      const { imageUrl } = body;
      if (!imageUrl) {
        return jsonResponse({ error: '缺少图片数据。' }, 400);
      }

      try {
        const result = await detectCharacterLandmarks(cfg, imageUrl);
        return jsonResponse(result);
      } catch (err: any) {
        console.error('[CF /api/detect-landmarks]', err);
        return jsonResponse({ error: err?.message || '锚点检测失败。' }, 500);
      }
    }

    // POST /api/decompose (SSE streaming)
    if (url.pathname === '/api/decompose') {
      const cfg = resolveProviderConfig(request, env, body);
      const errMsg = validateConfig(cfg);
      if (errMsg) return jsonResponse({ error: errMsg }, 401);

      const {
        imageUrl,
        mode = 'native-layered',
        imageSize = '1K',
        removeBgFirst = false,
        aspectRatio,
        precomputedLandmarks,
        precomputedHasTwinTails,
        headRoi,
      } = body;
      if (!imageUrl || typeof imageUrl !== 'string') {
        return jsonResponse({ error: '缺少源角色图片。' }, 400);
      }

      let imageGenHttp: ImageGenConfig['http'] | undefined;
      if (removeBgFirst === true) {
        try {
          imageGenHttp = requireHttpImageGen(request, env, body);
        } catch (err) {
          return imageGenError(err, '未能配置生图预处理渠道。');
        }
      }

      const disconnected = new AbortController();
      const signal = AbortSignal.any([request.signal, disconnected.signal]);
      const encoder = new TextEncoder();
      let keepaliveTimer: ReturnType<typeof setInterval> | undefined;
      let streamClosed = false;
      const stopKeepalive = () => {
        if (keepaliveTimer !== undefined) {
          clearInterval(keepaliveTimer);
          keepaliveTimer = undefined;
        }
      };
      const readable = new ReadableStream<Uint8Array>({
        start(stream) {
          const sendEvent = (payload: Record<string, unknown>) => {
            if (!signal.aborted && !streamClosed) {
              stream.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
            }
          };
          keepaliveTimer = setInterval(() => {
            if (signal.aborted || streamClosed) {
              stopKeepalive();
              return;
            }
            stream.enqueue(encoder.encode(': keepalive\n\n'));
          }, 15_000);
          const pipelineTask = async () => {
            try {
              signal.throwIfAborted();
              let workingImage = imageUrl;
              if (imageGenHttp) {
                const totalSteps = mode === 'native-layered' ? 6 : 12;
                sendEvent({ step: 0, totalSteps, stage: 'remove_bg', message: '正在使用 codex-imagegen 透明抠图预处理立绘...' });
                workingImage = await isolateCharacterBackgroundViaHttp(imageGenHttp, imageUrl, imageSize, signal);
                signal.throwIfAborted();
                sendEvent({ step: 0, totalSteps, stage: 'clean_source', message: '透明背景预处理完成', cleanSourceUrl: workingImage });
              }

              const result = await decomposeCharacterPipeline(
                cfg,
                workingImage,
                {
                  mode,
                  imageSize,
                  aspectRatio,
                  precomputedLandmarks,
                  precomputedHasTwinTails,
                  headRoi,
                  signal,
                },
                sendEvent
              );
              sendEvent({
                stage: 'complete',
                done: true,
                parts: result.parts,
                landmarks: result.landmarks,
                cleanSourceUrl: result.cleanSourceUrl,
                partRoiBoxes: result.partRoiBoxes,
              });
            } catch (err) {
              if (!signal.aborted) {
                const error = formatUpstreamError(err, 'Nano Banana 3 拆件过程中出现错误。');
                console.error('[CF /api/decompose]', error);
                sendEvent({ stage: 'error', error });
              }
            } finally {
              stopKeepalive();
              if (!disconnected.signal.aborted && !streamClosed) {
                streamClosed = true;
                stream.close();
              }
            }
          };
          ctx.waitUntil(pipelineTask());
        },
        cancel() {
          streamClosed = true;
          stopKeepalive();
          disconnected.abort();
        },
      });

      return new Response(readable, {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          ...CORS_HEADERS,
        },
      });
    }

    // POST /api/regenerate-part
    if (url.pathname === '/api/regenerate-part') {
      const cfg = resolveProviderConfig(request, env, body);
      const errMsg = validateConfig(cfg);
      if (errMsg) return jsonResponse({ error: errMsg }, 401);

      const {
        sourceImageUrl,
        role,
        landmarks,
        customInstruction,
        imageSize = '1K',
        aspectRatio,
      } = body;
      if (!sourceImageUrl || !role || !landmarks) {
        return jsonResponse({ error: '缺少重绘部件所需参数。' }, 400);
      }

      try {
        const part = await regenerateSinglePartByRole(
          cfg,
          sourceImageUrl,
          role,
          landmarks,
          customInstruction,
          imageSize,
          aspectRatio
        );
        return jsonResponse({ part });
      } catch (err: any) {
        console.error('[CF /api/regenerate-part]', err);
        return jsonResponse(
          { error: formatUpstreamError(err, '单部件重绘失败。') },
          500
        );
      }
    }

    return jsonResponse({ error: 'Not Found' }, 404);
  },
};
