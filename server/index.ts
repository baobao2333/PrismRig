import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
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
} from './nanoBanana.js';
import {
  type ImageGenConfig,
  generateCharacterWithCodexImageGen,
  getImageGenHealth,
  getImageGenServerKey,
  ImageGenRequestError,
  isolateCharacterBackgroundWithCodexImageGen,
  isLoopbackAddress,
  LOOPBACK_ONLY_MESSAGE,
  resolveImageGenConfig,
  testImageGenConnection,
  validateImageGenConfig,
} from './codexImageGen.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DIST_DIR = path.resolve(__dirname, '../dist');

function parsePortArg(): number {
  const idx = process.argv.indexOf('--port');
  if (idx !== -1 && process.argv[idx + 1]) {
    const parsed = Number(process.argv[idx + 1]);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return Number(process.env.PORT || 3001);
}

const VALID_PROVIDERS: ApiProviderMode[] = ['relay', 'google'];

function resolveProviderConfig(req: express.Request): ProviderConfig {
  const bodyOverride = (req.body && typeof req.body === 'object' && req.body._overrideConfig) || null;

  const rawProvider =
    bodyOverride?.provider ||
    req.header('x-api-provider')?.trim() ||
    process.env.API_PROVIDER?.trim() ||
    'relay';

  const provider: ApiProviderMode = VALID_PROVIDERS.includes(rawProvider as ApiProviderMode)
    ? (rawProvider as ApiProviderMode)
    : 'relay';

  const headerKey =
    bodyOverride?.apiKey?.trim() ||
    req.header('x-api-key')?.trim() ||
    req.header('x-gemini-api-key')?.trim() ||
    '';

  const serverBaseUrl = (process.env.API_BASE_URL?.trim() || DEFAULT_RELAY_BASE_URL).replace(/\/+$/, '');
  const baseUrl =
    bodyOverride?.baseUrl?.trim() ||
    req.header('x-api-base-url')?.trim() ||
    process.env.API_BASE_URL?.trim() ||
    undefined;
  const effectiveBaseUrl = (baseUrl || serverBaseUrl).replace(/\/+$/, '');

  const envKey =
    provider === 'google'
      ? (process.env.GEMINI_API_KEY || '').trim()
      : effectiveBaseUrl === serverBaseUrl
      ? (process.env.RELAY_API_KEY || process.env.OPENROUTER_API_KEY || '').trim()
      : '';

  const imageModel =
    bodyOverride?.imageModel?.trim() ||
    req.header('x-image-model')?.trim() ||
    process.env.IMAGE_MODEL?.trim() ||
    undefined;

  const layerModel =
    bodyOverride?.layerModel?.trim() ||
    req.header('x-layer-model')?.trim() ||
    process.env.LAYER_MODEL?.trim() ||
    undefined;

  const visionModel =
    bodyOverride?.visionModel?.trim() ||
    req.header('x-vision-model')?.trim() ||
    process.env.VISION_MODEL?.trim() ||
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

function browserOriginAllowed(req: express.Request): boolean {
  const origin = req.header('Origin');
  if (origin === undefined || process.env.ALLOW_REMOTE_CODEX_CLI === 'true') return true;
  if (req.header('Sec-Fetch-Site') === 'cross-site') return false;
  const url = URL.parse(origin);
  return !!url && ['http:', 'https:'].includes(url.protocol) && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

function cliAllowed(req: express.Request): boolean {
  return process.env.ALLOW_REMOTE_CODEX_CLI === 'true' ||
    (isLoopbackAddress(req.socket.remoteAddress) && browserOriginAllowed(req));
}

function imageGenConfigFor(req: express.Request): ImageGenConfig {
  return resolveImageGenConfig((name) => req.header(name), process.env, 'codex-cli', req.body?._overrideImageGenConfig);
}

function requireCliAccess(req: express.Request, cfg: ImageGenConfig): void {
  if (cfg.mode === 'codex-cli' && !cliAllowed(req)) throw new ImageGenRequestError(LOOPBACK_ONLY_MESSAGE, 403);
}

function abortOnDisconnect(res: express.Response): AbortSignal {
  const controller = new AbortController();
  res.on('close', () => { if (!res.writableEnded) controller.abort(); });
  return controller.signal;
}

function sendImageGenError(res: express.Response, err: unknown, fallback: string): void {
  res.status(err instanceof ImageGenRequestError ? err.statusCode : 500).json({
    ok: false, error: formatUpstreamError(err, fallback),
  });
}

export function createApp() {
  const app = express();
  app.use(cors<express.Request>((req, cb) => cb(null, { origin: browserOriginAllowed(req) })));
  app.use(express.json({ limit: '40mb' }));

  app.get('/api/health', async (req, res) => {
    const cfg = resolveProviderConfig(req);
    const resolved = resolveEffectiveModels(cfg);
    const hasServerKey = Boolean(
      process.env.RELAY_API_KEY?.trim() ||
        process.env.OPENROUTER_API_KEY?.trim() ||
        process.env.GEMINI_API_KEY?.trim()
    );
    try {
      const imageGen = await getImageGenHealth(imageGenConfigFor(req), Boolean(getImageGenServerKey(process.env)), cliAllowed(req));
      res.json({
        ok: true,
        provider: cfg.provider,
        model: resolved.imageModel,
        layerModel: resolved.layerModel,
        visionModel: resolved.visionModel,
        hasServerKey,
        hasKey: Boolean(cfg.apiKey),
        imageGen,
      });
    } catch (err) {
      sendImageGenError(res, err, '生图渠道状态检查失败。');
    }
  });

  app.post('/api/test-connection', async (req, res) => {
    if (req.body?.target === 'imagegen') {
      const signal = abortOnDisconnect(res);
      try {
        const cfg = imageGenConfigFor(req);
        requireCliAccess(req, cfg);
        res.json(await testImageGenConnection(cfg, signal));
      } catch (err) {
        if (!signal.aborted) sendImageGenError(res, err, '生图渠道连接测试失败。');
      }
      return;
    }
    const cfg = resolveProviderConfig(req);
    const errMsg = validateConfig(cfg);
    if (errMsg) {
      res.status(400).json({ ok: false, error: errMsg });
      return;
    }

    try {
      const result = await testProviderConnection(cfg);
      res.json(result);
    } catch (err: any) {
      console.error('[API /test-connection]', err);
      res.status(500).json({
        ok: false,
        error: formatUpstreamError(err, '连接测试失败，请检查 Base URL、API Key 与模型名称。'),
      });
    }
  });

  app.post('/api/generate-character', async (req, res) => {
    const { prompt, aspectRatio, imageSize } = req.body || {};
    if (typeof prompt !== 'string' || !prompt.trim()) {
      res.status(400).json({ error: '请输入角色描述提示词。' });
      return;
    }

    const signal = abortOnDisconnect(res);
    try {
      const cfg = imageGenConfigFor(req);
      requireCliAccess(req, cfg);
      await validateImageGenConfig(cfg);
      const result = await generateCharacterWithCodexImageGen(cfg, { prompt: prompt.trim(), aspectRatio, imageSize }, signal);
      res.json(result);
    } catch (err) {
      if (!signal.aborted) sendImageGenError(res, err, '生成角色失败，请检查生图配置、额度或网络连通性。');
    }
  });

  app.post('/api/remove-background', async (req, res) => {
    const { imageUrl, imageSize } = req.body || {};
    if (!imageUrl || typeof imageUrl !== 'string') {
      res.status(400).json({ error: '缺少图片数据。' });
      return;
    }

    const signal = abortOnDisconnect(res);
    try {
      const cfg = imageGenConfigFor(req);
      requireCliAccess(req, cfg);
      await validateImageGenConfig(cfg);
      res.json({ imageUrl: await isolateCharacterBackgroundWithCodexImageGen(cfg, imageUrl, imageSize, signal) });
    } catch (err) {
      if (!signal.aborted) sendImageGenError(res, err, '透明抠图失败。');
    }
  });

  app.post('/api/detect-landmarks', async (req, res) => {
    const cfg = resolveProviderConfig(req);
    const errMsg = validateConfig(cfg);
    if (errMsg) {
      res.status(401).json({ error: errMsg });
      return;
    }

    const { imageUrl } = req.body || {};
    if (!imageUrl) {
      res.status(400).json({ error: '缺少图片数据。' });
      return;
    }

    try {
      const result = await detectCharacterLandmarks(cfg, imageUrl);
      res.json(result);
    } catch (err: any) {
      console.error('[API /detect-landmarks]', err);
      res.status(500).json({ error: err?.message || '锚点检测失败。' });
    }
  });

  app.post('/api/decompose', async (req, res) => {
    const cfg = resolveProviderConfig(req);
    const errMsg = validateConfig(cfg);
    if (errMsg) {
      res.status(401).json({ error: errMsg });
      return;
    }

    const {
      imageUrl,
      mode = 'native-layered',
      imageSize = '1K',
      removeBgFirst = false,
      aspectRatio,
      precomputedLandmarks,
      precomputedHasTwinTails,
      headRoi,
    } = req.body || {};
    if (!imageUrl || typeof imageUrl !== 'string') {
      res.status(400).json({ error: '缺少源角色图片。' });
      return;
    }

    const signal = abortOnDisconnect(res);
    let imageGenCfg: ImageGenConfig | undefined;
    if (removeBgFirst === true) {
      try {
        imageGenCfg = imageGenConfigFor(req);
        requireCliAccess(req, imageGenCfg);
        await validateImageGenConfig(imageGenCfg);
      } catch (err) {
        if (!signal.aborted) sendImageGenError(res, err, '未能配置生图预处理渠道。');
        return;
      }
    }
    if (signal.aborted) return;

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    const sendEvent = (payload: Record<string, unknown>) => {
      if (!signal.aborted && !res.writableEnded) res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };

    const keepaliveTimer = setInterval(() => {
      if (signal.aborted || res.writableEnded) {
        clearInterval(keepaliveTimer);
        return;
      }
      res.write(': keepalive\n\n');
    }, 15_000);
    signal.addEventListener('abort', () => clearInterval(keepaliveTimer), { once: true });

    try {
      let workingImage = imageUrl;
      if (imageGenCfg) {
        sendEvent({
          step: 0,
          totalSteps: mode === 'native-layered' ? 6 : 12,
          stage: 'remove_bg',
          message: '正在使用 codex-imagegen 透明抠图预处理立绘...',
        });
        workingImage = await isolateCharacterBackgroundWithCodexImageGen(imageGenCfg, imageUrl, imageSize, signal);
        signal.throwIfAborted();
        sendEvent({
          step: 0,
          totalSteps: mode === 'native-layered' ? 6 : 12,
          stage: 'clean_source',
          message: '透明背景预处理完成',
          cleanSourceUrl: workingImage,
        });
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
        (ev) => sendEvent(ev)
      );

      sendEvent({
        stage: 'complete',
        done: true,
        parts: result.parts,
        landmarks: result.landmarks,
        cleanSourceUrl: result.cleanSourceUrl,
        partRoiBoxes: result.partRoiBoxes,
      });
    } catch (err: any) {
      if (signal.aborted) return;
      console.error('[API /decompose]', formatUpstreamError(err));
      sendEvent({
        stage: 'error',
        error: formatUpstreamError(err, 'Nano Banana 3 拆件过程中出现错误。'),
      });
    } finally {
      clearInterval(keepaliveTimer);
      res.end();
    }
  });

  app.post('/api/regenerate-part', async (req, res) => {
    const cfg = resolveProviderConfig(req);
    const errMsg = validateConfig(cfg);
    if (errMsg) {
      res.status(401).json({ error: errMsg });
      return;
    }

    const {
      sourceImageUrl,
      role,
      landmarks,
      customInstruction,
      imageSize = '1K',
      aspectRatio,
    } = req.body || {};
    if (!sourceImageUrl || !role || !landmarks) {
      res.status(400).json({ error: '缺少重绘部件所需参数。' });
      return;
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
      res.json({ part });
    } catch (err: any) {
      console.error('[API /regenerate-part]', err);
      res.status(500).json({ error: formatUpstreamError(err, '单部件重绘失败。') });
    }
  });

  // Serve production static frontend from dist/ when built
  if (fs.existsSync(DIST_DIR)) {
    app.use(express.static(DIST_DIR));
    app.get(/^(?!\/api\/).*/, (_req, res) => {
      res.sendFile(path.join(DIST_DIR, 'index.html'));
    });
  }

  return app;
}

const isEntryPoint = (() => {
  if (!process.argv[1] || !fs.existsSync(process.argv[1])) return false;
  const entry = fs.realpathSync(process.argv[1]);
  const self = fs.realpathSync(__filename);
  return process.platform === 'win32' ? entry.toLowerCase() === self.toLowerCase() : entry === self;
})();

if (isEntryPoint) {
  const port = parsePortArg();
  const host = process.env.HOST?.trim() || '127.0.0.1';
  createApp().listen(port, host, () => {
    console.log(`[KomaRig] Listening on ${host}:${port} (static: ${fs.existsSync(DIST_DIR) ? 'dist/' : 'api-only'})`);
  });
}
