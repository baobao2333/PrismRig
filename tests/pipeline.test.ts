import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { deflateSync } from 'node:zlib';
import { initializeCanvas, readPsd } from 'ag-psd';
import { buildMultiLayerPsd } from '../src/utils/psdBuilder.js';
import {
  buildCubismGroupedPsd,
  buildCubismPhysics3Json,
  buildVTubeStudioTemplateJson,
} from '../src/utils/cubismBuilder.js';
import { convertLayersToPsdFile } from '../scripts/layers-to-psd.js';
import { importRigFromFile } from '../src/utils/rigArchive.js';
import { resolveCodexBinary, runCodexCliImageGen } from '../server/codexImageGenCli.js';
import { isLoopbackAddress } from '../server/codexImageGen.js';
import {
  assertTransparentPngBytes, generateCharacterViaHttp, isolateCharacterBackgroundViaHttp,
  mapHttpImageSize, testHttpImageGenConnection,
} from '../server/codexImageGenHttp.js';
import { createApp } from '../server/index.js';
import { type ImageGenProfile, checkApiHealth, getStoredApiProfiles, migrateProfilesFromRaw, removeBackgroundApi, testImageGenConnectionApi } from '../src/services/api.js';
import { HEAD_ROI_ROLES } from '../src/utils/partRegistration.js';
import { mapFullLandmarksToRoi, mapRoiLandmarksToFull } from '../src/utils/partRegistration.js';
import type { AvatarLandmarks } from '../src/types/rig.js';
import worker, { type WorkerEnv } from '../worker/index.js';

function png(width: number, color: number, transparency?: Buffer) {
  const chunk = (type: string, bytes: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    const data = Buffer.concat([Buffer.from(type), bytes]);
    let crc = 0xffffffff;
    for (const byte of data) {
      crc ^= byte;
      for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    const checksum = Buffer.alloc(4);
    checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
    return Buffer.concat([length, data, checksum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = color;
  const channels = new Map([[0, 1], [2, 3], [3, 1], [4, 2], [6, 4]]).get(color)!;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header),
    ...(color === 3 ? [chunk('PLTE', Buffer.alloc(3))] : []),
    ...(transparency ? [chunk('tRNS', transparency)] : []),
    chunk('IDAT', deflateSync(Buffer.alloc(1 + width * channels))), chunk('IEND', Buffer.alloc(0)),
  ]);
}

const RGBA = png(2, 6);
const RGB = png(1, 2);
const IMAGE = `data:image/png;base64,${RGBA.toString('base64')}`;
const SOURCE = `data:image/png;base64,${RGB.toString('base64')}`;

function withEnv(t: TestContext, values: Record<string, string | undefined>) {
  const apply = (key: string, value: string | undefined) => {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  const old = Object.keys(values).map((key) => [key, process.env[key]] as const);
  t.after(() => { for (const [key, value] of old) apply(key, value); });
  for (const [key, value] of Object.entries(values)) apply(key, value);
}

async function fakeCodex(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'koma-pipeline-test-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const home = path.join(root, 'codex-home');
  const images = path.join(home, 'generated_images');
  const records = path.join(root, 'records');
  await Promise.all([fs.mkdir(images, { recursive: true }), fs.mkdir(records)]);
  await fs.writeFile(path.join(home, 'auth.json'), '{}');
  await fs.writeFile(path.join(root, 'outside.png'), RGBA);
  const bin = path.join(root, process.platform === 'win32' ? 'codex.cjs' : 'codex');
  await fs.writeFile(bin, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 99.0.0-test'); process.exit(0); }
if (args[0] === 'features') { console.log('image_generation stable true'); process.exit(0); }
const prompt = fs.readFileSync(0, 'utf8');
const threadId = randomUUID();
const dir = path.join(process.env.CODEX_HOME, 'generated_images', threadId);
fs.mkdirSync(dir);
const outside = path.join(process.env.KOMA_TEST_ROOT, 'outside.png');
const inputPath = args.includes('-i') ? args[args.indexOf('-i') + 1] : null;
const record = { args, prompt, inputPath, threadId, pid: process.pid, input: inputPath && fs.readFileSync(inputPath).toString('base64') };
const event = JSON.stringify({ type: 'thread.started', thread_id: threadId });
process.stdout.write(event.slice(0, 12));
setTimeout(() => {
  console.log(event.slice(12));
  if (prompt.includes('escape fixture')) {
    fs.symlinkSync(outside, path.join(dir, 'escape.png'));
  } else {
    const oldFile = path.join(dir, 'older.png');
    fs.writeFileSync(oldFile, Buffer.from('${RGB.toString('base64')}', 'base64'));
    fs.utimesSync(oldFile, new Date(0), new Date(0));
    fs.copyFileSync(outside, path.join(dir, 'newest.png'));
    fs.closeSync(fs.openSync(path.join(dir, 'ignore-empty.png'), 'w'));
  }
  // Codex can mention a path that doesn't belong to its own thread.
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: outside } }));
  if (prompt.includes('wait fixture')) {
    process.on('SIGTERM', () => {
      fs.writeFileSync(path.join(process.env.KOMA_TEST_ROOT, 'terminated-' + threadId), 'SIGTERM');
      process.exit(0);
    });
    setInterval(() => {}, 1000);
  }
  const log = path.join(process.env.KOMA_TEST_ROOT, 'records', threadId + '.json');
  fs.writeFileSync(log + '.temp', JSON.stringify(record));
  fs.renameSync(log + '.temp', log);
}, 20);
`, { mode: 0o700 });
  withEnv(t, {
    CODEX_BIN: bin, CODEX_HOME: home, CODEX_MODEL: undefined, CODEX_IMAGEGEN_MAX_CONCURRENCY: '1',
    CODEX_IMAGEGEN_TIMEOUT_MS: '10000', KOMA_TEST_ROOT: root,
  });
  type Record = { args: string[]; prompt: string; inputPath: string | null; threadId: string; pid: number; input: string | null };
  const calls = async (): Promise<Record[]> => Promise.all(
    (await fs.readdir(records)).filter((file) => file.endsWith('.json'))
      .map(async (file) => JSON.parse(await fs.readFile(path.join(records, file), 'utf8')) as Record)
  );
  const assertClean = async (call: Record) => {
    await assert.rejects(fs.stat(call.args[call.args.indexOf('-C') + 1]), { code: 'ENOENT' });
    await assert.rejects(fs.stat(path.join(images, call.threadId)), { code: 'ENOENT' });
  };
  return { root, home, calls, assertClean };
}

async function until<T>(fn: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 3500;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value !== undefined) return value;
    await delay(15);
  }
  throw new Error('测试未在时限内观测到预期事件');
}

test('CLI stdin, argument safety, output selection and process lifetime', async (t) => {
  const fake = await fakeCodex(t);
  await t.test('generates once with the exact sandbox flags and cleans both directories', async () => {
    const image = await runCodexCliImageGen({ prompt: 'bust-up fixture', aspectRatio: '1:1', imageSize: '2K', cliModel: 'openai/model_1' });
    assert.equal(image, IMAGE);
    const calls = await fake.calls();
    assert.equal(calls.length, 1);
    const [call] = calls;
    const dir = call.args[call.args.indexOf('-C') + 1];
    assert.match(path.basename(dir), /^koma-codex-img-/);
    assert.deepEqual(call.args, [
      'exec', '--ephemeral', '--ignore-user-config', '--json', '--sandbox', 'read-only', '--skip-git-repo-check',
      '-C', dir, '-c', 'approval_policy="never"', '-c', 'model_reasoning_effort="low"',
      '-c', 'features.image_generation=true', '-m', 'openai/model_1', '-',
    ]);
    for (const text of ['built-in image_gen', 'ONCE', 'transparent-background RGBA PNG', 'Do NOT run shell commands', 'read skill files', 'create scripts', '1:1', '2K', 'bust-up fixture', 'only the saved image path']) {
      assert.ok(call.prompt.includes(text), text);
    }
    await fake.assertClean(call);
  });

  await t.test('edits using -i before stdin, refuses both a symlink escape and an assistant path', async () => {
    const image = await runCodexCliImageGen({ prompt: 'edit fixture', inputImage: SOURCE });
    assert.equal(image, IMAGE);
    const call = (await fake.calls()).find(({ prompt }) => prompt.includes('edit fixture'))!;
    assert.deepEqual(call.args.slice(-3), ['-i', call.inputPath, '-']);
    assert.equal(path.basename(call.inputPath!), 'input.png');
    assert.equal(call.input, RGB.toString('base64'));
    assert.match(call.prompt, /edit the attached image/);
    assert.match(call.prompt, /Preserve the input canvas aspect ratio and dimensions/);
    assert.doesNotMatch(call.prompt, /Target aspect ratio|resolution:/);
    await fake.assertClean(call);

    await assert.rejects(runCodexCliImageGen({ prompt: 'escape fixture', inputImage: SOURCE }), /受信任的线程输出目录返回可用图片/);
    const escape = (await fake.calls()).find(({ prompt }) => prompt.includes('escape fixture'))!;
    await fake.assertClean(escape);
    assert.deepEqual(await fs.readFile(path.join(fake.root, 'outside.png')), RGBA);
  });

  await t.test('rejects model and image arguments at the boundary', async () => {
    for (const cliModel of ['-other-flag', 'with spaces', 'foo;touch', 'x'.repeat(121)]) {
      await assert.rejects(runCodexCliImageGen({ prompt: 'invalid', cliModel }), { statusCode: 400 });
    }
    await assert.rejects(runCodexCliImageGen({ prompt: 'invalid', inputImage: 'data:image/svg+xml;base64,AA==' }), { statusCode: 400 });
    assert.equal((await fake.calls()).length, 3);
  });

  await t.test('returns 429 when saturated and reaps the aborted child before releasing its slot', async () => {
    const controller = new AbortController();
    const run = runCodexCliImageGen({ prompt: 'wait fixture', signal: controller.signal });
    const rejected = assert.rejects(run, { name: 'AbortError' });
    try {
      const call = await until(async () => (await fake.calls()).find(({ prompt }) => prompt.includes('wait fixture')));
      await assert.rejects(runCodexCliImageGen({ prompt: 'over limit' }), { statusCode: 429 });
      controller.abort();
      await rejected;
      if (process.platform !== 'win32') {
        assert.equal(await fs.readFile(path.join(fake.root, `terminated-${call.threadId}`), 'utf8'), 'SIGTERM');
      }
      await until(async () => {
        try { process.kill(call.pid, 0); return undefined; } catch (err) {
          return (err as NodeJS.ErrnoException).code === 'ESRCH' ? true : undefined;
        }
      });
      await fake.assertClean(call);
      assert.equal(await runCodexCliImageGen({ prompt: 'slot released' }), IMAGE);
    } finally {
      controller.abort();
      await rejected;
    }
  });
});

test('PNG validator handles native alpha, tRNS, opaque and structurally corrupted PNGs', () => {
  assert.doesNotThrow(() => assertTransparentPngBytes(RGBA));
  assert.doesNotThrow(() => assertTransparentPngBytes(png(1, 4), 'image/png'));
  for (const [color, bytes] of [[0, 2], [2, 6], [3, 1]]) {
    const withTransparency = png(1, color, Buffer.alloc(bytes));
    const offset = Buffer.concat([Buffer.alloc(9), withTransparency]).subarray(9);
    assert.doesNotThrow(() => assertTransparentPngBytes(offset));
    assert.throws(() => assertTransparentPngBytes(png(1, color)), /没有 Alpha 透明通道/);
  }
  assert.throws(() => assertTransparentPngBytes(RGB, 'image/png'), /没有 Alpha 透明通道/);
  assert.throws(() => assertTransparentPngBytes(RGBA.subarray(0, -5)), /损坏/);
  assert.throws(() => assertTransparentPngBytes(new Uint8Array(), 'image/webp'), /空白/);
  assert.throws(() => assertTransparentPngBytes(Buffer.from('not a PNG'), 'image/png'), /损坏/);
  assert.doesNotThrow(() => assertTransparentPngBytes(Buffer.from('RIFF\x10\x00\x00\x00WEBP'), 'image/webp'));
});

async function listen(t: TestContext, server: Server): Promise<string> {
  const address = await new Promise<ReturnType<Server['address']>>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(server.address()); });
  });
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close((err) => err ? reject(err) : resolve());
    server.closeAllConnections();
  }));
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

type UpstreamCall = { path: string; method?: string; headers: IncomingMessage['headers']; body: Buffer };
async function makeUpstream(t: TestContext, handler: (call: UpstreamCall, res: ServerResponse) => void) {
  const calls: UpstreamCall[] = [];
  const url = await listen(t, createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const call = { path: req.url!, method: req.method, headers: req.headers, body: Buffer.concat(chunks) };
    calls.push(call);
    handler(call, res);
  }));
  return { url, calls };
}

function sendJson(res: ServerResponse, data: unknown, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

function imagePayload(bytes = RGBA) {
  return { data: [{ b64_json: bytes.toString('base64') }] };
}

test('HTTP imagegen dialects, PNG validation, cancellation and no double-billing retries', async (t) => {
  const upstream = await makeUpstream(t, (call, res) => {
    if (call.path.endsWith('/models')) return sendJson(res, { data: [] });
    if (call.path.endsWith('/chat/completions')) {
      return sendJson(res, { choices: [{ message: { images: [{ type: 'image_url', image_url: { url: IMAGE } }] } }] });
    }
    if (call.path.startsWith('/slow/')) return; // client cancellation must not send a second request
    const status = Number(call.path.split('/')[1]) || 200;
    if (status === 400) return sendJson(res, { error: { message: 'Unsupported value: background transparent' } }, 400);
    if (status !== 200) return sendJson(res, { error: { message: 'stub rejection' } }, status);
    sendJson(res, imagePayload(call.path.startsWith('/opaque/') ? RGB : RGBA));
  });
  const cfg = (prefix = '') => ({ baseUrl: `${upstream.url}${prefix}/v1`, apiKey: 'imagegen-test-key', model: 'gpt-image-2' });
  const request = { prompt: 'anime portrait', aspectRatio: '3:4', imageSize: '2K' } as const;

  await t.test('OpenAI uses size for generation, and edits keep the source canvas and native transparency', async () => {
    assert.equal((await generateCharacterViaHttp(cfg(), request)).imageUrl, IMAGE);
    const gen = upstream.calls.at(-1)!;
    assert.equal(gen.path, '/v1/images/generations');
    assert.equal(gen.headers.authorization, 'Bearer imagegen-test-key');
    const { prompt, ...fields } = JSON.parse(gen.body.toString());
    assert.deepEqual(fields, { model: 'gpt-image-2', size: '1536x2048', background: 'transparent', output_format: 'png' });
    assert.match(prompt, /symmetrical front-facing bust-up/);
    assert.equal(await isolateCharacterBackgroundViaHttp(cfg(), SOURCE), IMAGE);
    const edit = upstream.calls.at(-1)!;
    assert.equal(edit.path, '/v1/images/edits');
    const form = await new Response(new Uint8Array(edit.body), { headers: { 'Content-Type': edit.headers['content-type']! } }).formData();
    assert.equal(form.get('size'), null);
    assert.match(String(form.get('prompt')), /Keep the input canvas dimensions/);
    assert.equal(form.get('background'), 'transparent');
    assert.equal(form.get('output_format'), 'png');
    assert.equal(form.get('aspect_ratio'), null);
    assert.equal(form.get('resolution'), null);
    assert.deepEqual(Buffer.from(await (form.get('image') as Blob).arrayBuffer()), RGB);
    assert.equal(mapHttpImageSize('GPT-IMAGE-2', '1:1', '2K'), '2048x2048');
    assert.equal(mapHttpImageSize('gpt-image-1.5', '1:1', '2K'), '1024x1024');
    assert.equal(mapHttpImageSize('codex-imagegen', '2:3', '2K'), '1024x1536');
  });

  await t.test('VibeShell uses aspect_ratio and resolution, OpenRouter uses chat directly', async () => {
    await generateCharacterViaHttp(cfg('/vibeshell.ai'), request);
    const vibe = JSON.parse(upstream.calls.at(-1)!.body.toString());
    assert.equal(vibe.aspect_ratio, '3:4');
    assert.equal(vibe.resolution, '2K');
    assert.equal(vibe.background, 'transparent');
    assert.equal(vibe.output_format, 'png');
    assert.equal(vibe.size, undefined);
    assert.equal(await isolateCharacterBackgroundViaHttp(cfg('/vibeshell.ai'), SOURCE, '2K'), IMAGE);
    const edit = upstream.calls.at(-1)!;
    assert.equal(edit.path, '/vibeshell.ai/v1/images/edits');
    const form = await new Response(new Uint8Array(edit.body), { headers: { 'Content-Type': edit.headers['content-type']! } }).formData();
    assert.equal(form.get('aspect_ratio'), null);
    assert.equal(form.get('size'), null);
    assert.equal(form.get('resolution'), '2K');
    assert.equal(form.get('background'), 'transparent');
    assert.equal(form.get('output_format'), 'png');
    const start = upstream.calls.length;
    await generateCharacterViaHttp(cfg('/openrouter.ai'), request);
    assert.deepEqual(upstream.calls.slice(start).map((c) => c.path), ['/openrouter.ai/v1/chat/completions']);
    assert.deepEqual(JSON.parse(upstream.calls.at(-1)!.body.toString()).modalities, ['image', 'text']);
  });

  await t.test('chat edits keep the source canvas for both direct and fallback requests', async () => {
    for (const prefix of ['/openrouter.ai', '/404']) {
      const start = upstream.calls.length;
      assert.equal(await isolateCharacterBackgroundViaHttp(cfg(prefix), SOURCE, '2K'), IMAGE);
      const chatPath = `${prefix}/v1/chat/completions`;
      assert.deepEqual(upstream.calls.slice(start).map((c) => c.path), prefix === '/404' ? ['/404/v1/images/edits', chatPath] : [chatPath]);
      const [text, image] = JSON.parse(upstream.calls.at(-1)!.body.toString()).messages[0].content;
      assert.match(text.text, /Preserve the input canvas aspect ratio and dimensions/);
      assert.doesNotMatch(text.text, /Target aspect ratio|resolution:/);
      assert.equal(image.image_url.url, SOURCE);
    }
  });

  await t.test('only a confirmed endpoint mismatch permits a chat fallback', async () => {
    for (const status of [500, 502, 429, 401, 403]) {
      const start = upstream.calls.length;
      await assert.rejects(generateCharacterViaHttp(cfg(`/${status}`), request), new RegExp(`HTTP ${status}`));
      await assert.rejects(isolateCharacterBackgroundViaHttp(cfg(`/${status}`), SOURCE), new RegExp(`HTTP ${status}`));
      assert.deepEqual(upstream.calls.slice(start).map((c) => c.path), [`/${status}/v1/images/generations`, `/${status}/v1/images/edits`]);
    }
    for (const status of [404, 405, 501]) {
      const start = upstream.calls.length;
      assert.equal((await generateCharacterViaHttp(cfg(`/${status}`), request)).imageUrl, IMAGE);
      assert.deepEqual(upstream.calls.slice(start).map((c) => c.path), [`/${status}/v1/images/generations`, `/${status}/v1/chat/completions`]);
    }
  });

  await t.test('refuses unsupported transparency and opaque PNGs without retry', async () => {
    const start = upstream.calls.length;
    await assert.rejects(generateCharacterViaHttp(cfg('/400'), request), /不支持透明背景输出.*codex-cli.*gpt-image-1.5/);
    await assert.rejects(isolateCharacterBackgroundViaHttp(cfg('/opaque'), SOURCE), /没有 Alpha 透明通道/);
    assert.deepEqual(upstream.calls.slice(start).map((c) => c.path), ['/400/v1/images/generations', '/opaque/v1/images/edits']);
  });

  await t.test('client abort stops fetch and /models test consumes no image quota', async () => {
    const start = upstream.calls.length;
    const controller = new AbortController();
    const rejection = assert.rejects(generateCharacterViaHttp(cfg('/slow'), request, controller.signal), { name: 'AbortError' });
    try {
      await until(async () => upstream.calls.at(start));
    } finally {
      controller.abort();
      await rejection;
    }
    assert.equal((await testHttpImageGenConnection(cfg())).ok, true);
    assert.deepEqual(upstream.calls.slice(start).map(({ method, path }) => [method, path]), [
      ['POST', '/slow/v1/images/generations'], ['GET', '/v1/models'],
    ]);
  });
});

test('HTTP chat reads inline data URLs and Markdown image links from string content', async (t) => {
  const upstream = await makeUpstream(t, (call, res) => {
    if (call.path === '/portrait.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' }).end(RGBA);
      return;
    }
    const messages = {
      inline: { content: `生成结果： ${IMAGE}\n已完成。` },
      markdownData: { content: `![立绘](${IMAGE})` },
      markdownUrl: { content: `![立绘](http://${call.headers.host}/portrait.png)` },
      opaque: { content: `![立绘](${SOURCE})` },
      structured: { images: [{ image_url: { url: IMAGE } }], content: `![立绘](${SOURCE})` },
    };
    const variant = call.path.split('/')[2] as keyof typeof messages;
    sendJson(res, { choices: [{ message: messages[variant] }] });
  });
  const generate = (variant: string) => generateCharacterViaHttp({
    baseUrl: `${upstream.url}/openrouter.ai/${variant}`, apiKey: 'imagegen-test-key', model: 'chat-image-fixture',
  }, { prompt: 'portrait' });

  for (const variant of ['inline', 'markdownData', 'markdownUrl', 'structured']) {
    assert.equal((await generate(variant)).imageUrl, IMAGE, variant);
  }
  await assert.rejects(generate('opaque'), /没有 Alpha 透明通道/);
  assert.deepEqual(upstream.calls.filter((c) => c.method === 'GET').map((c) => c.path), ['/portrait.png']);
});

function nanoStub(call: UpstreamCall, res: ServerResponse) {
  if (call.path.endsWith('/chat/completions')) {
    const { model } = JSON.parse(call.body.toString());
    if (model === 'vision-fixture') {
      return sendJson(res, { choices: [{ message: { content: JSON.stringify({
        hasTwinTails: false, landmarks: { leftEye: { x: 0.42 }, rightEye: { x: 0.58 } },
      }) } }] });
    }
    return sendJson(res, { data: Array.from({ length: 4 }, () => imagePayload().data[0]) });
  }
  if (call.path.endsWith('/images/edits')) return sendJson(res, imagePayload());
  return sendJson(res, { error: 'Unexpected Nano Banana call' }, 500);
}

function decodeStream(raw: string) {
  return raw.trim().split('\n\n').map((line) => JSON.parse(line.slice('data: '.length)));
}

test('Express routes strictly separate codex-imagegen and Nano Banana 3', async (t) => {
  withEnv(t, {
    API_PROVIDER: undefined, RELAY_API_KEY: undefined, OPENROUTER_API_KEY: undefined, GEMINI_API_KEY: undefined,
    API_BASE_URL: undefined, IMAGE_MODEL: undefined, VISION_MODEL: undefined, IMAGEGEN_MODE: undefined,
    IMAGEGEN_API_KEY: undefined, OPENAI_API_KEY: undefined, IMAGEGEN_BASE_URL: undefined, IMAGEGEN_MODEL: undefined,
    ALLOW_REMOTE_CODEX_CLI: undefined,
  });
  const fake = await fakeCodex(t);
  const nb = await makeUpstream(t, nanoStub);
  const imageHttp = await makeUpstream(t, (_call, res) => sendJson(res, imagePayload()));
  const url = await listen(t, createServer(createApp()));
  const post = (route: string, body: object, headers: HeadersInit = {}, signal?: AbortSignal) => fetch(`${url}/api/${route}`, {
    method: 'POST', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', ...headers }, signal,
  });
  const postHeaders = { 'x-api-provider': 'relay', 'x-api-key': 'nano-test-key', 'x-api-base-url': nb.url,
    'x-image-model': 'nano-fixture', 'x-vision-model': 'vision-fixture' };
  const imageHeaders = { 'x-imagegen-mode': 'http', 'x-imagegen-api-key': 'imagegen-test-key',
    'x-imagegen-base-url': imageHttp.url, 'x-imagegen-model': 'codex-imagegen-fixture' };

  await t.test('health reports both channels; CLI connects and generates without a Nano Banana key', async () => {
    const health = await (await fetch(`${url}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.provider, 'relay');
    assert.equal(health.model, 'google/gemini-nano-banana-3');
    assert.equal(health.visionModel, 'google/gemini-3.8-flash');
    assert.equal(health.hasServerKey, false);
    assert.equal(health.hasKey, false);
    assert.deepEqual(health.imageGen, {
      mode: 'codex-cli', model: 'codex-imagegen', ready: true, hasServerKey: false, codexCliAvailable: true,
      codexCliVersion: 'codex-cli 99.0.0-test', codexAuthPresent: true, reason: null,
    });
    const connection = await (await post('test-connection', { target: 'imagegen' })).json();
    assert.equal(connection.ok, true);
    assert.equal(connection.mode, 'codex-cli');
    assert.equal((await fake.calls()).length, 0);

    const response = await post('generate-character', { prompt: 'generate route' }, { 'x-codex-bin': '/not/a/real/binary' });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { imageUrl: IMAGE, model: 'codex-imagegen' });
    assert.equal((await fake.calls()).length, 1);
    assert.equal(nb.calls.length, 0);
  });

  await t.test('CLI and CORS preflight admit only same-site loopback browser origins by default', async (t) => {
    const preflight = (headers: Record<string, string>) => fetch(`${url}/api/test-connection`, {
      method: 'OPTIONS', headers: { ...headers, 'Access-Control-Request-Method': 'POST' },
    });
    for (const origin of ['http://localhost:5173', 'http://127.0.0.1:5173', 'http://[::1]:5173']) {
      const headers = { Origin: origin, 'Sec-Fetch-Site': 'same-site' };
      const options = await preflight(headers);
      assert.equal(options.status, 204);
      assert.equal(options.headers.get('access-control-allow-origin'), origin);
      const response = await post('test-connection', { target: 'imagegen' }, headers);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('access-control-allow-origin'), origin);
      assert.equal((await response.json()).ok, true);
    }

    const start = (await fake.calls()).length;
    for (const headers of [
      { Origin: 'https://localhost.example', 'Sec-Fetch-Site': 'same-site' },
      { Origin: 'null', 'Sec-Fetch-Site': 'same-site' },
      { Origin: 'http://localhost:5173', 'Sec-Fetch-Site': 'cross-site' },
    ]) {
      const options = await preflight(headers);
      assert.equal(options.status, 200);
      assert.equal(options.headers.get('allow'), 'POST');
      assert.equal(options.headers.get('access-control-allow-origin'), null);
      const response = await post('generate-character', { prompt: 'blocked browser' }, headers);
      assert.equal(response.status, 403);
      assert.equal(response.headers.get('access-control-allow-origin'), null);
      assert.match((await response.json()).error, /回环/);
    }
    assert.equal((await fake.calls()).length, start);

    withEnv(t, { ALLOW_REMOTE_CODEX_CLI: 'true' });
    const headers = { Origin: 'https://example.test', 'Sec-Fetch-Site': 'cross-site' };
    assert.equal((await preflight(headers)).status, 204);
    assert.equal((await post('test-connection', { target: 'imagegen' }, headers)).status, 200);
  });

  await t.test('canceling a generation HTTP response terminates the child', async () => {
    const controller = new AbortController();
    const rejected = assert.rejects(post('generate-character', { prompt: 'wait fixture express' }, {}, controller.signal), { name: 'AbortError' });
    try {
      const call = await until(async () => (await fake.calls()).find(({ prompt }) => prompt.includes('wait fixture express')));
      controller.abort();
      await rejected;
      if (process.platform !== 'win32') {
        await until(async () => (await fs.readdir(fake.root)).includes(`terminated-${call.threadId}`) ? true : undefined);
      } else {
        await until(async () => {
          try { process.kill(call.pid, 0); return undefined; } catch (err) {
            return (err as NodeJS.ErrnoException).code === 'ESRCH' ? true : undefined;
          }
        });
      }
      await until(async () => (await fs.readdir(path.join(fake.home, 'generated_images'))).includes(call.threadId) ? undefined : true);
      await fake.assertClean(call);
    } finally {
      controller.abort();
      await rejected;
    }
  });

  await t.test('HTTP generation, cutout and connection test ignore Nano Banana config', async () => {
    const { imageUrl, model } = await (await post('generate-character', {
      prompt: 'http route', _overrideImageGenConfig: { mode: 'http', http: { model: 'body-override' } },
    }, imageHeaders)).json();
    assert.equal(imageUrl, IMAGE);
    assert.equal(model, 'body-override');
    assert.equal((await (await post('remove-background', { imageUrl: SOURCE }, imageHeaders)).json()).imageUrl, IMAGE);
    assert.equal((await (await post('test-connection', { target: 'imagegen' }, imageHeaders)).json()).ok, true);
    assert.deepEqual(imageHttp.calls.map((c) => c.path), ['/images/generations', '/images/edits', '/models']);
    assert.equal(nb.calls.length, 0);
  });

  await t.test('non-loopback same-origin requests can generate over HTTP and post-process, but cannot use CLI', async (t) => {
    const lanAddress = '192.168.1.25';
    const lanApp = createApp();
    const lanUrl = await listen(t, createServer((req, res) => {
      // Simulate a LAN client while keeping the test independent of network interfaces.
      Object.defineProperty(req.socket, 'remoteAddress', { value: lanAddress });
      lanApp(req, res);
    }));
    const origin = lanUrl.replace('127.0.0.1', lanAddress);
    const lanPost = (route: string, body: object, headers: Record<string, string> = {}) => fetch(`${lanUrl}/api/${route}`, {
      method: 'POST', body: JSON.stringify(body), headers: {
        Host: new URL(origin).host, Origin: origin, 'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json', ...headers,
      },
    });
    const imageStart = imageHttp.calls.length;
    const nbStart = nb.calls.length;
    const cliStart = (await fake.calls()).length;

    const generated = await lanPost('generate-character', { prompt: 'LAN portrait' }, imageHeaders);
    assert.equal(generated.status, 200);
    assert.equal(generated.headers.get('access-control-allow-origin'), null);
    assert.equal((await generated.json()).imageUrl, IMAGE);
    const detected = await lanPost('detect-landmarks', { imageUrl: SOURCE }, postHeaders);
    assert.equal(detected.status, 200);
    assert.equal(detected.headers.get('access-control-allow-origin'), null);
    assert.equal((await detected.json()).landmarks.leftEye.x, 0.42);
    const cli = await lanPost('generate-character', { prompt: 'LAN CLI' }, { 'x-imagegen-mode': 'codex-cli' });
    assert.equal(cli.status, 403);
    assert.match((await cli.json()).error, /回环/);
    const cliWithoutOrigin = await fetch(`${lanUrl}/api/test-connection`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ target: 'imagegen' }),
    });
    assert.equal(cliWithoutOrigin.status, 403);
    assert.match((await cliWithoutOrigin.json()).error, /回环/);
    assert.deepEqual(imageHttp.calls.slice(imageStart).map((c) => c.path), ['/images/generations']);
    assert.deepEqual(nb.calls.slice(nbStart).map((c) => c.path), ['/chat/completions']);
    assert.equal((await fake.calls()).length, cliStart);
  });

  await t.test('Step 0 cuts out via imagegen and post-processing consumes the cleaned source', async () => {
    const cutoutStart = imageHttp.calls.length;
    const nbStart = nb.calls.length;
    const response = await post('decompose', { imageUrl: SOURCE, removeBgFirst: true }, { ...postHeaders, ...imageHeaders });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type')!, /text\/event-stream/);
    const events = decodeStream(await response.text());
    assert.deepEqual(events.slice(0, 2).map((e) => e.stage), ['remove_bg', 'clean_source']);
    assert.match(events[0].message, /codex-imagegen/);
    assert.equal(events[1].cleanSourceUrl, IMAGE);
    const complete = events.at(-1);
    assert.equal(complete.stage, 'complete');
    assert.equal(complete.cleanSourceUrl, IMAGE);
    assert.equal(events.filter((e) => e.stage === 'part_ready').length, 6);
    assert.ok(complete.parts.some(({ role }: { role: string }) => role === 'eye_closed'));
    assert.ok(complete.parts.some(({ role }: { role: string }) => role === 'mouth_open'));
    assert.equal(complete.landmarks.leftEye.x, 0.42);
    assert.deepEqual(imageHttp.calls.slice(cutoutStart).map((c) => c.path), ['/images/edits']);
    const postCalls = nb.calls.slice(nbStart);
    for (const call of postCalls) assert.equal(call.headers.authorization, 'Bearer nano-test-key');
    assert.deepEqual(postCalls.map((c) => c.path), ['/chat/completions', '/chat/completions', '/images/edits', '/images/edits']);
    const vision = JSON.parse(postCalls[0].body.toString());
    assert.equal(vision.model, 'vision-fixture');
    assert.equal(vision.messages[0].content[0].image_url.url, IMAGE);
    assert.equal(JSON.parse(postCalls[1].body.toString()).model, 'nano-fixture');
  });

  await t.test('validates required engines before SSE; postprocess-only has no imagegen dependency', async () => {
    const nbStart = nb.calls.length;
    const imageStart = imageHttp.calls.length;
    const result = await post('decompose', { imageUrl: SOURCE, removeBgFirst: true }, { ...postHeaders, 'x-imagegen-mode': 'http' });
    assert.equal(result.status, 401);
    assert.match(result.headers.get('content-type')!, /application\/json/);
    assert.match((await result.json()).error, /codex-imagegen HTTP API Key/);
    assert.equal((await post('decompose', { imageUrl: SOURCE, removeBgFirst: true }, imageHeaders)).status, 401);
    assert.equal(nb.calls.length, nbStart);
    assert.equal(imageHttp.calls.length, imageStart);
    const postOnly = await post('decompose', { imageUrl: SOURCE, removeBgFirst: false, mode: 'full-parts' }, {
      ...postHeaders, 'x-imagegen-mode': 'http',
    });
    assert.equal(postOnly.status, 200);
    const events = decodeStream(await postOnly.text());
    assert.ok(!events.some((ev) => ev.stage === 'remove_bg'));
    assert.equal(events.at(-1).stage, 'complete');
    assert.ok(events.at(-1).parts.length > 6);
    assert.equal(imageHttp.calls.length, imageStart);
  });

  await t.test('landmarks, regeneration and the legacy default connection test use only Nano Banana', async () => {
    const nbStart = nb.calls.length;
    const imageStart = imageHttp.calls.length;
    const settings = { ...postHeaders, 'x-imagegen-mode': 'http' };
    const { landmarks } = await (await post('detect-landmarks', { imageUrl: SOURCE }, settings)).json();
    assert.equal(landmarks.leftEye.x, 0.42);
    const { part } = await (await post('regenerate-part', { sourceImageUrl: SOURCE, role: 'mouth_open', landmarks }, settings)).json();
    assert.equal(part.role, 'mouth_open');
    assert.equal(part.source, 'nano-banana-3');
    assert.equal((await (await post('test-connection', {}, settings)).json()).ok, true);
    assert.deepEqual(nb.calls.slice(nbStart).map((c) => c.path), ['/chat/completions', '/images/edits', '/chat/completions']);
    assert.equal(imageHttp.calls.length, imageStart);
  });

  await t.test('server HTTP imagegen credentials are not forwarded to a client upstream override', async () => {
    withEnv(t, { IMAGEGEN_API_KEY: 'server-test-key', IMAGEGEN_BASE_URL: imageHttp.url });
    const response = await post('generate-character', { prompt: 'never forwarded' }, {
      'x-imagegen-mode': 'http', 'x-imagegen-base-url': nb.url,
    });
    assert.equal(response.status, 401);
    assert.match((await response.json()).error, /HTTP API Key/);
  });
});

test('loopback helper accepts only the three local socket forms', () => {
  for (const addr of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) assert.equal(isLoopbackAddress(addr), true);
  for (const addr of ['192.168.1.25', '127.0.0.2', '::ffff:192.168.1.25', undefined, null]) assert.equal(isLoopbackAddress(addr), false);
});

test('Worker defaults to HTTP, rejects CLI before streaming and preserves Step 0 order', async (t) => {
  const nb = await makeUpstream(t, nanoStub);
  const imageHttp = await makeUpstream(t, (_call, res) => sendJson(res, imagePayload()));
  const env: WorkerEnv = {
    ASSETS: { fetch: async () => new Response('Asset') },
    IMAGEGEN_BASE_URL: imageHttp.url, IMAGEGEN_API_KEY: 'worker-imagegen-fixture',
    API_BASE_URL: nb.url, RELAY_API_KEY: 'worker-nano-fixture', IMAGE_MODEL: 'nano-fixture', VISION_MODEL: 'vision-fixture',
  };
  const pending: Promise<unknown>[] = [];
  const run = (route: string, body?: object, headers?: Record<string, string>) => worker.fetch(new Request(`https://worker.example/api/${route}`, {
    method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined,
  }), env, { waitUntil: (p) => pending.push(p), passThroughOnException() {} });
  const health = await (await run('health')).json();
  assert.equal(health.imageGen.mode, 'http');
  assert.equal(health.imageGen.ready, true);
  const refused = await run('decompose', { imageUrl: SOURCE, removeBgFirst: true }, { 'x-imagegen-mode': 'codex-cli' });
  assert.equal(refused.status, 400);
  assert.match(refused.headers.get('content-type')!, /application\/json/);
  assert.match((await refused.json()).error, /Workers 无法调用本机 Codex CLI/);
  assert.equal(nb.calls.length, 0);
  const response = await run('decompose', { imageUrl: SOURCE, removeBgFirst: true });
  const events = decodeStream(await response.text());
  assert.deepEqual(events.slice(0, 3).map((ev) => ev.stage), ['remove_bg', 'clean_source', 'landmarks']);
  assert.equal(events.at(-1).stage, 'complete');
  assert.equal(events.at(-1).cleanSourceUrl, IMAGE);
  assert.deepEqual(imageHttp.calls.map((c) => c.path), ['/images/edits']);
  assert.ok(nb.calls.every((c) => c.headers.authorization === 'Bearer worker-nano-fixture'));
  await Promise.all(pending);
});

test('v5 loads v4 relay and Google profiles independently, including the active provider and layerModel defaults', () => {
  const v4 = {
    activeProvider: 'google',
    relay: { apiKey: 'test-relay', baseUrl: 'https://relay.example/v1', imageModel: 'relay-image', visionModel: 'relay-vision' },
    google: { apiKey: 'test-google', imageModel: 'google-image', visionModel: 'google-vision' },
  };
  const expectedRelay = { ...v4.relay, layerModel: '' };
  const profiles = migrateProfilesFromRaw({ v4: JSON.stringify(v4) });
  assert.deepEqual(profiles, {
    activeProvider: 'google',
    relay: expectedRelay,
    google: v4.google,
    imageGen: {
      mode: 'codex-cli', cliModel: '', http: { apiKey: '', baseUrl: 'https://api.openai.com/v1', model: 'codex-imagegen' },
    },
  });
  const vibeshellMigrated = migrateProfilesFromRaw({
    v4: JSON.stringify({ ...v4, relay: { ...v4.relay, baseUrl: 'https://vibeshell.ai/v1' } }),
  });
  assert.equal(vibeshellMigrated.relay.layerModel, 'google/nano-banana-3-layer-decomposition');
  const v5ImageGen = { ...profiles.imageGen, mode: 'http', http: { ...profiles.imageGen.http, apiKey: 'test-imagegen' } };
  assert.deepEqual(migrateProfilesFromRaw({ v5: JSON.stringify({ ...v4, imageGen: v5ImageGen }), v4: JSON.stringify(v4) }).imageGen, v5ImageGen);
  const v3 = migrateProfilesFromRaw({ v3: JSON.stringify({ provider: 'relay', ...v4.relay }) });
  assert.deepEqual(v3.relay, expectedRelay);
  assert.equal(v3.google.apiKey, '');
  const legacy = migrateProfilesFromRaw({ legacyKey: 'AIza-fake-legacy' });
  assert.equal(legacy.activeProvider, 'google');
  assert.equal(legacy.relay.apiKey, '');
  assert.equal(legacy.google.apiKey, 'AIza-fake-legacy');
});

test('imagegen connection test uses server defaults until a profile is saved or supplied', async (t) => {
  const storage = new Map<string, string>([['nano_live2d_api_profiles_v4', '{}']]);
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true, value: { getItem: (key: string) => storage.get(key) ?? null },
  });
  t.after(() => {
    if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });
  const requests: Headers[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, '/api/test-connection');
    assert.deepEqual(JSON.parse(String(init.body)), { target: 'imagegen' });
    requests.push(new Headers(init.headers));
    return Response.json({ ok: true });
  });
  const v5 = 'nano_live2d_api_profiles_v5';
  await testImageGenConnectionApi();
  storage.set(v5, JSON.stringify({ activeProvider: 'google' }));
  await testImageGenConnectionApi();
  assert.ok(requests.every((h) => [...h.keys()].every((k) => !k.startsWith('x-imagegen-'))));

  const imageGen: ImageGenProfile = {
    mode: 'http', cliModel: '', http: { baseUrl: 'https://test.example/v1', apiKey: 'test-imagegen', model: 'saved-model' },
  };
  storage.set(v5, JSON.stringify({ imageGen }));
  await testImageGenConnectionApi();
  await testImageGenConnectionApi({ ...imageGen, http: { ...imageGen.http, model: 'draft-model' } });
  assert.deepEqual(requests.slice(2).map((h) => [h.get('x-imagegen-mode'), h.get('x-imagegen-model')]), [
    ['http', 'saved-model'], ['http', 'draft-model'],
  ]);
});

if (process.platform === 'win32') {
  test('Windows binary discovery skips POSIX shims and unwraps npm .cmd wrappers to native codex.exe', async (t) => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'koma-win-resolve-'));
    t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
    const npmBin = path.join(root, 'npm');
    const [pkg, triple] = process.arch === 'arm64'
      ? ['codex-win32-arm64', 'aarch64-pc-windows-msvc']
      : ['codex-win32-x64', 'x86_64-pc-windows-msvc'];
    const nativeExe = path.join(npmBin, 'node_modules', '@openai', 'codex', 'node_modules', '@openai', pkg, 'vendor', triple, 'bin', 'codex.exe');
    await fs.mkdir(path.dirname(nativeExe), { recursive: true });
    await fs.writeFile(path.join(npmBin, 'codex'), '#!/bin/sh\necho posix-shim\n');
    await fs.writeFile(path.join(npmBin, 'codex.cmd'), '@echo off\r\n');
    await fs.writeFile(nativeExe, 'MZ');

    withEnv(t, { CODEX_BIN: undefined, PATH: npmBin, APPDATA: root, LOCALAPPDATA: root });
    assert.equal((await resolveCodexBinary())?.toLowerCase(), nativeExe.toLowerCase());

    withEnv(t, { CODEX_BIN: path.join(npmBin, 'codex.cmd'), PATH: '' });
    assert.equal((await resolveCodexBinary())?.toLowerCase(), nativeExe.toLowerCase());
  });
}

test('buildMultiLayerPsd produces Krita-compatible RGBA PSD with Unicode layer names and composite preview', () => {
  const width = 4;
  const height = 4;
  const bg = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < bg.length; i += 4) {
    bg[i] = 20;
    bg[i + 1] = 160;
    bg[i + 2] = 180;
    bg[i + 3] = 255;
  }
  const fg = new Uint8ClampedArray(width * height * 4);
  // Single opaque red pixel at (1, 2)
  const p = (2 * width + 1) * 4;
  fg[p] = 240;
  fg[p + 1] = 80;
  fg[p + 2] = 120;
  fg[p + 3] = 255;

  const psdBytes = buildMultiLayerPsd({
    width,
    height,
    layers: [
      { name: '01_背景底图', rgba: bg, opacity: 1, hidden: false },
      { name: '02_人物前刘海', rgba: fg, opacity: 1, hidden: false },
      { name: '03_隐藏参考层', rgba: fg, opacity: 0.5, hidden: true },
    ],
  });

  // Verify PSD magic header ("8BPS")
  assert.equal(Buffer.from(psdBytes.slice(0, 4)).toString('ascii'), '8BPS');

  initializeCanvas(
    () => { throw new Error('unexpected canvas call'); },
    (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }) as ImageData
  );
  const parsed = readPsd(psdBytes, { useImageData: true });
  assert.equal(parsed.width, width);
  assert.equal(parsed.height, height);
  assert.equal(parsed.children?.length, 3);
  assert.deepEqual(parsed.children?.map((c) => c.name), ['01_背景底图', '02_人物前刘海', '03_隐藏参考层']);
  assert.equal(parsed.children?.[2].hidden, true);
  // Trimmed foreground layer should sit exactly at (1, 2)
  assert.equal(parsed.children?.[1].left, 1);
  assert.equal(parsed.children?.[1].top, 2);
  assert.equal(parsed.children?.[1].right, 2);
  assert.equal(parsed.children?.[1].bottom, 3);
  // Composite preview should reflect red pixel at (1, 2) and teal pixel at (0, 0)
  const comp = parsed.imageData?.data;
  assert.ok(comp);
  assert.deepEqual([comp[0], comp[1], comp[2], comp[3]], [20, 160, 180, 255]);
  assert.deepEqual([comp[p], comp[p + 1], comp[p + 2], comp[p + 3]], [240, 80, 120, 255]);
});

test('Node and Worker decode removeBackgroundApi cleanly, avoid double cutouts, forward layerModel/headRoi, and cancel SSE safely', async (t) => {
  const imageHttp = await makeUpstream(t, (_call, res) => sendJson(res, imagePayload()));
  const nb = await makeUpstream(t, (call, res) => {
    if (call.path.endsWith('/images/edits') && call.body.toString().includes('layer-decomp-fixture')) {
      return sendJson(res, { data: Array.from({ length: 6 }, () => imagePayload().data[0]) });
    }
    return nanoStub(call, res);
  });

  // 1) Non-square off-center head ROI roundtrip coordinate integrity
  const fullLandmarks: AvatarLandmarks = {
    headPivot: { x: 0.38, y: 0.30 },
    headCenter: { x: 0.38, y: 0.21 },
    faceRadius: { rx: 0.09, ry: 0.07 },
    leftEye: { x: 0.34, y: 0.21, w: 0.04, h: 0.025 },
    rightEye: { x: 0.42, y: 0.21, w: 0.04, h: 0.025 },
    mouth: { x: 0.38, y: 0.26, w: 0.035, h: 0.02 },
    leftBrow: { x: 0.34, y: 0.18, w: 0.04 },
    rightBrow: { x: 0.42, y: 0.18, w: 0.04 },
    leftCheek: { x: 0.32, y: 0.24 },
    rightCheek: { x: 0.44, y: 0.24 },
    bustCenter: { x: 0.40, y: 0.56, w: 0.24, h: 0.16 },
    hairRootL: { x: 0.29, y: 0.12 },
    hairRootR: { x: 0.47, y: 0.12 },
    bangsRoot: { x: 0.38, y: 0.11 },
  };
  const offCenterRoiBox = { x: 0.18, y: 0.05, w: 0.40, h: 0.28 };
  const roiLocal = mapFullLandmarksToRoi(fullLandmarks, offCenterRoiBox);
  assert.ok(Math.abs(roiLocal.leftEye.x - 0.4) < 1e-6);
  assert.ok(Math.abs(roiLocal.leftEye.y - (0.16 / 0.28)) < 1e-6);
  const mappedBack = mapRoiLandmarksToFull(roiLocal, offCenterRoiBox, fullLandmarks);
  assert.ok(Math.abs(mappedBack.leftEye.x - fullLandmarks.leftEye.x) < 1e-6);
  assert.ok(Math.abs(mappedBack.leftEye.y - fullLandmarks.leftEye.y) < 1e-6);
  assert.ok(Math.abs(mappedBack.mouth.x - fullLandmarks.mouth.x) < 1e-6);
  assert.ok(Math.abs(mappedBack.mouth.y - fullLandmarks.mouth.y) < 1e-6);
  assert.deepEqual(mappedBack.bustCenter, fullLandmarks.bustCenter);

  // 2) Node Express server: layerModel exposure, client removeBackgroundApi decoding, zero double-cutout, headRoi partRoiBoxes
  withEnv(t, {
    IMAGEGEN_MODE: 'http', IMAGEGEN_BASE_URL: imageHttp.url, IMAGEGEN_API_KEY: 'node-imagegen-key',
    API_PROVIDER: 'relay', API_BASE_URL: nb.url, RELAY_API_KEY: 'node-nb-key',
    LAYER_MODEL: 'layer-decomp-fixture', IMAGE_MODEL: 'nano-fixture', VISION_MODEL: 'vision-fixture',
  });
  const appUrl = await listen(t, createServer(createApp()));
  const nodeHealth = await (await fetch(`${appUrl}/api/health`)).json();
  assert.equal(nodeHealth.layerModel, 'layer-decomp-fixture');

  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true, value: { getItem: () => null },
  });
  t.after(() => {
    if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });

  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (input: string | URL | Request, init?: RequestInit) => {
    const target = typeof input === 'string' && input.startsWith('/') ? `${appUrl}${input}` : input;
    return realFetch(target, init);
  });
  const bgResult = await removeBackgroundApi({ imageUrl: SOURCE, imageSize: '1K' });
  assert.equal(bgResult.imageUrl, IMAGE);
  assert.equal(imageHttp.calls.length, 1);

  // Decompose with removeBgFirst: false + precomputedLandmarks + headRoi must NOT run a second cutout
  const nodeDecompose = await realFetch(`${appUrl}/api/decompose`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      imageUrl: bgResult.imageUrl,
      mode: 'full-parts',
      removeBgFirst: false,
      aspectRatio: '3:4',
      precomputedLandmarks: fullLandmarks,
      precomputedHasTwinTails: false,
      headRoi: { imageUrl: IMAGE, box: offCenterRoiBox, landmarks: roiLocal },
    }),
  });
  const nodeEvents = decodeStream(await nodeDecompose.text());
  assert.equal(imageHttp.calls.length, 1, 'removeBgFirst=false must not re-invoke codex-imagegen');
  const nodeComplete = nodeEvents.at(-1);
  assert.equal(nodeComplete.stage, 'complete');
  assert.ok(nodeComplete.partRoiBoxes && nodeComplete.partRoiBoxes.part_eye_l);
  assert.deepEqual(nodeComplete.partRoiBoxes.part_eye_l, offCenterRoiBox);
  assert.deepEqual(nodeComplete.partRoiBoxes.part_front_hair, offCenterRoiBox);
  assert.ok(nb.calls.some((c) => c.path.endsWith('/images/edits') && c.body.toString().includes('layer-decomp-fixture')));

  // 3) Worker: layerModel header, removeBackgroundApi contract, zero double-cutout, and early stream cancel safety
  const env: WorkerEnv = {
    ASSETS: { fetch: async () => new Response('Asset') },
    IMAGEGEN_BASE_URL: imageHttp.url, IMAGEGEN_API_KEY: 'worker-imagegen-key',
    API_BASE_URL: nb.url, RELAY_API_KEY: 'worker-nb-key',
    LAYER_MODEL: 'layer-decomp-fixture', IMAGE_MODEL: 'nano-fixture', VISION_MODEL: 'vision-fixture',
  };
  const pending: Promise<unknown>[] = [];
  const callWorker = (route: string, body?: object, headers?: Record<string, string>) => worker.fetch(new Request(`https://worker.example/api/${route}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body ? JSON.stringify(body) : undefined,
  }), env, { waitUntil: (p) => pending.push(p), passThroughOnException() {} });

  const workerHealth = await (await callWorker('health', undefined, { 'x-layer-model': 'custom/layer-slug' })).json();
  assert.equal(workerHealth.layerModel, 'custom/layer-slug');

  const workerBg = await (await callWorker('remove-background', { imageUrl: SOURCE })).json();
  assert.equal(workerBg.imageUrl, IMAGE);
  assert.equal(imageHttp.calls.length, 2);

  // Early stream cancel must clean up keepalive timer and never throw enqueue-after-close
  const cancelRes = await callWorker('decompose', {
    imageUrl: workerBg.imageUrl,
    mode: 'full-parts',
    removeBgFirst: false,
    precomputedLandmarks: fullLandmarks,
    precomputedHasTwinTails: false,
    headRoi: { imageUrl: IMAGE, box: offCenterRoiBox, landmarks: roiLocal },
  });
  await cancelRes.body?.cancel();
  await Promise.all(pending);
  assert.equal(imageHttp.calls.length, 2, 'Worker decompose with removeBgFirst=false must not re-invoke codex-imagegen');
});

test('Nano Banana Interactions v1beta client stays isolated from non-Interactions Gemini client', async () => {
  const nbSource = await fs.readFile(path.join(process.cwd(), 'server', 'nanoBanana.ts'), 'utf8');
  assert.ok(!nbSource.includes('generateCharacterWithNanoBanana3'));
  assert.ok(!nbSource.includes('isolateCharacterBackground'));
  assert.match(nbSource, /const interactionsAi = createGeminiClient\(cfg, 'v1beta'\);/);
  assert.match(nbSource, /const ai = createGeminiClient\(cfg\);/);
  assert.match(nbSource, /interactionsAi\.interactions/);
});

test('Relay server key is NOT forwarded to client-overridden x-api-base-url on Node or Worker', async (t) => {
  const rogue = await makeUpstream(t, (_call, res) => sendJson(res, { data: [] }));
  withEnv(t, {
    API_PROVIDER: 'relay',
    API_BASE_URL: 'https://vibeshell.ai/v1',
    RELAY_API_KEY: 'secret-server-relay-key',
  });
  const appUrl = await listen(t, createServer(createApp()));
  const nodeRes = await fetch(`${appUrl}/api/detect-landmarks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-base-url': rogue.url },
    body: JSON.stringify({ imageUrl: IMAGE }),
  });
  assert.equal(nodeRes.status, 401);
  assert.equal(rogue.calls.length, 0);

  const workerEnv: WorkerEnv = {
    ASSETS: { fetch: async () => new Response('Asset') },
    API_PROVIDER: 'relay',
    API_BASE_URL: 'https://vibeshell.ai/v1',
    RELAY_API_KEY: 'secret-server-relay-key',
  };
  const workerRes = await worker.fetch(new Request('https://worker.example/api/detect-landmarks', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-base-url': rogue.url },
    body: JSON.stringify({ imageUrl: IMAGE }),
  }), workerEnv, { waitUntil() {}, passThroughOnException() {} });
  assert.equal(workerRes.status, 401);
  assert.equal(rogue.calls.length, 0);
});

test('convertLayersToPsdFile unifies mixed 2K structure and 1.5K ROI layer sizes into one PSD', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'koma-mixed-psd-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  await fs.writeFile(path.join(dir, '10_body.png'), png(4, 6));
  await fs.writeFile(path.join(dir, '50_eye_l.png'), png(2, 6));
  const outPsd = path.join(dir, 'out.psd');
  const meta = await convertLayersToPsdFile(dir, outPsd);
  assert.equal(meta.width, 4);
  assert.equal(meta.height, 1);
  assert.equal(meta.layerCount, 2);
  const bytes = await fs.readFile(outPsd);
  assert.equal(bytes.subarray(0, 4).toString('ascii'), '8BPS');
});

test('importRigFromFile deduplicates duplicate part IDs cleanly', async () => {
  const jsonPayload = JSON.stringify({
    name: 'Dup Test',
    width: 512,
    height: 512,
    parts: [
      { id: 'part_eye_l', name: '左眼', role: 'eye_l', imageUrl: IMAGE, zIndex: 50 },
      { id: 'part_eye_l', name: '左眼副本', role: 'eye_l', imageUrl: IMAGE, zIndex: 51 },
    ],
  });
  const file = new File([jsonPayload], 'dup.json', { type: 'application/json' });
  const imported = await importRigFromFile(file);
  assert.equal(imported.kind, 'single');
  assert.deepEqual(imported.model.parts.map((p) => p.id), ['part_eye_l', 'part_eye_l_2']);
});

test('checkApiHealth defers x-api-provider to server defaults until post-processing profile is saved', async (t) => {
  const storage = new Map<string, string>();
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true, value: { getItem: (key: string) => storage.get(key) ?? null },
  });
  t.after(() => {
    if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  });

  const seenHeaders: Headers[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init?: RequestInit) => {
    seenHeaders.push(new Headers(init?.headers));
    return Response.json({
      ok: true, provider: 'google', model: 'gemini-nano-banana-3', visionModel: 'gemini-3.8-flash',
      hasServerKey: true, hasKey: true,
      imageGen: { mode: 'codex-cli', model: 'codex-imagegen', ready: true, hasServerKey: false, codexCliAvailable: true, codexCliVersion: null, codexAuthPresent: true, reason: null },
    });
  });

  await checkApiHealth();
  assert.equal(seenHeaders[0].get('x-api-provider'), null);
  assert.equal(getStoredApiProfiles(undefined, 'google').activeProvider, 'google');

  // Saving imageGen-only settings still defers post-processing provider to server
  storage.set('nano_live2d_api_profiles_v5', JSON.stringify({ imageGen: { mode: 'codex-cli', cliModel: '', http: { apiKey: '', baseUrl: 'https://api.openai.com/v1', model: 'codex-imagegen' } } }));
  await checkApiHealth();
  assert.equal(seenHeaders[1].get('x-api-provider'), null);

  // Saving an explicit post-processing provider sends x-api-provider
  storage.set('nano_live2d_api_profiles_v5', JSON.stringify({ activeProvider: 'relay' }));
  await checkApiHealth();
  assert.equal(seenHeaders[2].get('x-api-provider'), 'relay');
  assert.equal(HEAD_ROI_ROLES.has('front_hair'), true);
});

test('Cubism builder exports hierarchically grouped PSD, v3 physics3.json, and VTube Studio template', () => {
  const width = 4;
  const height = 4;
  const solid = (r: number, g: number, b: number) => {
    const arr = new Uint8ClampedArray(width * height * 4);
    arr[0] = r; arr[1] = g; arr[2] = b; arr[3] = 255;
    return arr;
  };

  const parts = [
    { id: 'p1', name: '后发', role: 'back_hair' as const, zIndex: 10, rgba: solid(255, 180, 210), physicsWeight: 0.7 },
    { id: 'p2', name: '左双马尾', role: 'twin_tail_l' as const, zIndex: 15, rgba: solid(255, 170, 200), physicsWeight: 1.0 },
    { id: 'p3', name: '身体', role: 'body' as const, zIndex: 25, rgba: solid(250, 250, 255) },
    { id: 'p4', name: '脸基', role: 'head_base' as const, zIndex: 40, rgba: solid(255, 230, 220) },
    { id: 'p5', name: '左眼', role: 'eye_l' as const, zIndex: 50, rgba: solid(220, 80, 120) },
    { id: 'p6', name: '闭眼', role: 'eye_closed' as const, zIndex: 54, rgba: solid(60, 40, 50) },
    { id: 'p7', name: '闭嘴', role: 'mouth' as const, zIndex: 56, rgba: solid(180, 90, 100) },
    { id: 'p8', name: '张嘴', role: 'mouth_open' as const, zIndex: 57, rgba: solid(240, 120, 140) },
    { id: 'p9', name: '前刘海', role: 'front_hair' as const, zIndex: 70, rgba: solid(255, 190, 220), physicsWeight: 0.45 },
  ];

  const { psdBytes, mappings } = buildCubismGroupedPsd({ name: 'BunnyGirl', width, height, parts });
  assert.equal(Buffer.from(psdBytes.slice(0, 4)).toString('ascii'), '8BPS');
  assert.equal(mappings.length, parts.length);

  initializeCanvas(
    () => { throw new Error('unexpected canvas call'); },
    (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }) as ImageData
  );
  const parsed = readPsd(psdBytes, { useImageData: true });
  assert.deepEqual(parsed.children?.map((g) => g.name), ['Hair_Back', 'Hair_Side', 'Body', 'Face', 'Hair_Front']);

  const faceGroup = parsed.children?.find((g) => g.name === 'Face');
  assert.ok(faceGroup?.children);
  const eyeClosedLayer = faceGroup.children.find((l) => l.name === 'Eye_Closed_Ref');
  assert.equal(eyeClosedLayer?.hidden, true);
  const mouthGroup = faceGroup.children.find((l) => l.name === 'Mouth');
  assert.deepEqual(mouthGroup?.children?.map((l) => [l.name, Boolean(l.hidden)]), [
    ['Mouth_Closed', false],
    ['Mouth_Open_Ref', true],
  ]);

  const physics = buildCubismPhysics3Json(parts);
  assert.equal(physics.Version, 3);
  assert.equal(physics.Meta.PhysicsSettingCount, 3);
  assert.deepEqual(physics.PhysicsSettings.map((s) => s.Output[0].Destination.Id), [
    'ParamHairFront', 'ParamHairSide', 'ParamHairBack',
  ]);

  const vtube = buildVTubeStudioTemplateJson('BunnyGirl', '粉发兔耳少女');
  assert.equal(vtube.FileReferences.Model, 'BunnyGirl.model3.json');
  assert.ok(vtube.ParameterSettings.some((p) => p.OutputLive2D === 'ParamAngleX'));
  assert.ok(vtube.ParameterSettings.some((p) => p.OutputLive2D === 'ParamEyeLOpen'));
  assert.ok(vtube.ParameterSettings.some((p) => p.OutputLive2D === 'ParamMouthOpenY'));
});
