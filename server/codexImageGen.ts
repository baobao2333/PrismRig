import {
  buildBackgroundRemovalPrompt,
  buildCharacterGenerationPrompt,
  DEFAULT_IMAGEGEN_MODEL,
  generateCharacterViaHttp,
  getHttpImageGenHealth,
  isolateCharacterBackgroundViaHttp,
  testHttpImageGenConnection,
  validateHttpImageGenConfig,
  type GenerateCharacterRequest,
  type ImageGenConfig,
  type ImageGenHealth,
} from './codexImageGenHttp.js';
import { inspectCodexCliStatus, runCodexCliImageGen, testCodexCliConnection, validateCodexCliConfig } from './codexImageGenCli.js';

export {
  ImageGenRequestError, getImageGenServerKey, resolveImageGenConfig,
  type GenerateCharacterRequest, type ImageGenConfig, type ImageGenHealth, type ImageGenHttpConfig, type ImageGenMode,
} from './codexImageGenHttp.js';

export const LOOPBACK_ONLY_MESSAGE = '本机 Codex CLI 默认仅允许回环地址访问，请在本机使用，或切换至 HTTP 生图模式。';

export function isLoopbackAddress(addr?: string | null): boolean {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

export async function validateImageGenConfig(cfg: ImageGenConfig): Promise<void> {
  if (cfg.mode === 'codex-cli') await validateCodexCliConfig(cfg.cliModel);
  else validateHttpImageGenConfig(cfg.http);
}

export async function generateCharacterWithCodexImageGen(cfg: ImageGenConfig, req: GenerateCharacterRequest, signal?: AbortSignal) {
  if (cfg.mode === 'http') return generateCharacterViaHttp(cfg.http, req, signal);
  const imageUrl = await runCodexCliImageGen({
    ...req, prompt: buildCharacterGenerationPrompt(req.prompt), cliModel: cfg.cliModel, signal,
  });
  return { imageUrl, model: cfg.cliModel || DEFAULT_IMAGEGEN_MODEL };
}

export function isolateCharacterBackgroundWithCodexImageGen(
  cfg: ImageGenConfig, imageInput: string, imageSize: '1K' | '2K' = '1K', signal?: AbortSignal
) {
  if (cfg.mode === 'http') return isolateCharacterBackgroundViaHttp(cfg.http, imageInput, imageSize, signal);
  return runCodexCliImageGen({
    prompt: buildBackgroundRemovalPrompt(), inputImage: imageInput, imageSize, cliModel: cfg.cliModel, signal,
  });
}

export function testImageGenConnection(cfg: ImageGenConfig, signal?: AbortSignal) {
  return cfg.mode === 'codex-cli' ? testCodexCliConnection(cfg.cliModel) : testHttpImageGenConnection(cfg.http, signal);
}

export async function getImageGenHealth(cfg: ImageGenConfig, hasServerKey: boolean, cliAllowed = true): Promise<ImageGenHealth> {
  if (cfg.mode === 'http') return getHttpImageGenHealth(cfg.http, hasServerKey);
  const status = cliAllowed ? await inspectCodexCliStatus() : null;
  return {
    mode: 'codex-cli', model: cfg.cliModel || DEFAULT_IMAGEGEN_MODEL, ready: status?.ready ?? false, hasServerKey,
    codexCliAvailable: status?.available ?? false, codexCliVersion: status?.version ?? null,
    codexAuthPresent: status?.authPresent ?? false,
    reason: status ? status.reason ?? null : LOOPBACK_ONLY_MESSAGE,
  };
}
