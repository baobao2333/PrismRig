import React, { useEffect, useState } from 'react';
import {
  X,
  KeyRound,
  CheckCircle2,
  Sparkles,
  ShieldCheck,
  ExternalLink,
  Server,
  Plug,
  Loader2,
  AlertCircle,
  ChevronDown,
  ChevronUp,
  Copy,
} from 'lucide-react';
import type { ImageGenHealth } from '../../server/codexImageGenHttp.js';
import {
  type ApiProviderMode,
  type ImageGenProfile,
  type StoredApiProfiles,
  IMAGEGEN_HTTP_PRESETS,
  PROVIDER_DEFAULTS,
  checkApiHealth,
  RELAY_PRESETS,
  getActiveApiConfig,
  getStoredApiProfiles,
  setStoredApiProfiles,
  testConnectionApi,
  testImageGenConnectionApi,
} from '../services/api';

interface ApiSettingsModalProps {
  open: boolean;
  hasServerKey: boolean;
  serverProvider?: ApiProviderMode;
  imageGenHealth: ImageGenHealth | null;
  onClose: () => void;
  onKeySaved: () => void;
}

type SettingsTab = 'imagegen' | 'postprocess';
type TestResult = { ok: boolean; msg: string };
const SETTINGS_TABS = [
  { id: 'imagegen', label: '生图与前处理', engine: 'codex-imagegen' },
  { id: 'postprocess', label: '后处理拆件', engine: 'Nano Banana 3' },
] as const;
const IMAGEGEN_MODES = [
  { id: 'codex-cli', name: '本机 Codex CLI（默认 · 免 Key）', description: '使用运行 KomaRig 的这台电脑上的 Codex OAuth 登录。' },
  { id: 'http', name: 'HTTP 接口 / 中转站', description: '使用支持透明 PNG 的 OpenAI / 兼容图像接口。' },
] as const;
const INPUT_CLASS = 'w-full rounded-xl border border-[#DCD6C9] bg-[#FAF8F4] px-3.5 py-2.5 text-xs font-mono-num text-[#1A1917] focus:border-[#254EDB] focus:bg-white focus:outline-none';

export const ApiSettingsModal: React.FC<ApiSettingsModalProps> = ({
  open,
  hasServerKey,
  serverProvider,
  imageGenHealth,
  onClose,
  onKeySaved,
}) => {
  const [profiles, setProfiles] = useState<StoredApiProfiles>(() => getStoredApiProfiles(undefined, serverProvider));
  const [tab, setTab] = useState<SettingsTab>('imagegen');
  const [imageGenChanged, setImageGenChanged] = useState(false);
  const [draftCliHealth, setDraftCliHealth] = useState<ImageGenHealth | null>(null);
  const [cliHealthError, setCliHealthError] = useState<string | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [testing, setTesting] = useState<Partial<Record<SettingsTab, boolean>>>({});
  const [testResults, setTestResults] = useState<Partial<Record<SettingsTab, TestResult>>>({});
  const [savedToast, setSavedToast] = useState(false);

  useEffect(() => {
    if (open) {
      setProfiles(getStoredApiProfiles(imageGenHealth?.mode, serverProvider));
      setImageGenChanged(false);
      setTestResults({});
    }
  }, [open, imageGenHealth?.mode, serverProvider]);

  const savedMode = imageGenHealth?.mode;
  useEffect(() => {
    if (!open || imageGenChanged) return;
    setProfiles((p) => ({ ...p, imageGen: getStoredApiProfiles(savedMode).imageGen }));
  }, [open, savedMode, imageGenChanged]);

  const imageGen = profiles.imageGen;
  useEffect(() => {
    if (!open || tab !== 'imagegen' || imageGen.mode !== 'codex-cli' || savedMode === 'codex-cli') return;
    const controller = new AbortController();
    setDraftCliHealth(null);
    setCliHealthError(null);
    checkApiHealth({ ...imageGen, cliModel: '' }, controller.signal).then(
      (health) => { if (!controller.signal.aborted) setDraftCliHealth(health.imageGen); },
      (err: unknown) => {
        if (!controller.signal.aborted) {
          setCliHealthError(err instanceof Error ? err.message : '无法检查本机 CLI 状态');
        }
      }
    );
    return () => controller.abort();
  }, [open, tab, imageGen.mode, savedMode]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const cliHealth = savedMode === 'codex-cli' ? imageGenHealth : draftCliHealth;
  const isTesting = Boolean(testing[tab]);
  const visibleTestResult = testResults[tab];
  const setTestResult = (target: SettingsTab, result?: TestResult) => {
    setTestResults((p) => ({ ...p, [target]: result }));
  };
  const updateImageGen = (patch: (p: ImageGenProfile) => ImageGenProfile) => {
    setImageGenChanged(true);
    setTestResult('imagegen');
    setProfiles((p) => ({ ...p, imageGen: patch(p.imageGen) }));
  };
  const updateImageGenHttpEndpoint = (baseUrl: string, model?: string) => {
    updateImageGen((p) => {
      const origin = URL.parse(baseUrl)?.origin;
      const sameOrigin = origin && origin !== 'null' && origin === URL.parse(p.http.baseUrl)?.origin;
      return { ...p, http: { baseUrl, model: model ?? p.http.model, apiKey: sameOrigin ? p.http.apiKey : '' } };
    });
  };

  const activeProvider: ApiProviderMode = profiles.activeProvider;
  const meta = PROVIDER_DEFAULTS[activeProvider];
  const relayHasKey = Boolean(profiles.relay.apiKey.trim());
  const googleHasKey = Boolean(profiles.google.apiKey.trim());

  const handleProviderSwitch = (nextProvider: ApiProviderMode) => {
    setTestResult('postprocess');
    setProfiles((prev) => ({
      ...prev,
      activeProvider: nextProvider,
    }));
  };

  const updateRelayEndpoint = (baseUrl: string, patch?: { layerModel?: string; imageModel?: string; visionModel?: string }) => {
    setTestResult('postprocess');
    setProfiles((p) => {
      const origin = URL.parse(baseUrl)?.origin;
      const sameOrigin = origin && origin !== 'null' && origin === URL.parse(p.relay.baseUrl)?.origin;
      return {
        ...p,
        relay: {
          ...p.relay,
          ...patch,
          baseUrl,
          apiKey: sameOrigin ? p.relay.apiKey : '',
        },
      };
    });
  };

  const handleTest = async () => {
    setTesting((p) => ({ ...p, [tab]: true }));
    setTestResult(tab);
    try {
      if (tab === 'imagegen') {
        const { message } = await testImageGenConnectionApi(imageGenChanged ? imageGen : undefined);
        setTestResult(tab, { ok: true, msg: message });
      } else {
        const res = await testConnectionApi(getActiveApiConfig(profiles));
        const modelSummary = res.layerModel
          ? `拆层模型: ${res.layerModel} · 图像模型: ${res.imageModel}`
          : `拆件模型: ${res.imageModel}`;
        setTestResult(tab, { ok: true, msg: `${res.message} · ${modelSummary}` });
      }
    } catch (err) {
      setTestResult(tab, { ok: false, msg: err instanceof Error ? err.message : '连接测试失败' });
    } finally {
      setTesting((p) => ({ ...p, [tab]: false }));
    }
  };

  const handleSave = () => {
    try {
      setStoredApiProfiles(profiles, imageGenChanged);
    } catch (err) {
      if (!(err instanceof DOMException)) throw err;
      setTestResult(tab, { ok: false, msg: '无法保存 API 配置，请检查浏览器是否允许使用本地存储。' });
      return;
    }
    setSavedToast(true);
    onKeySaved();
    setTimeout(() => {
      setSavedToast(false);
      onClose();
    }, 550);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#1A1917]/45 backdrop-blur-sm p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-xl max-h-[90vh] rounded-2xl border border-[#DFD9CE] bg-[#FAF8F4] shadow-2xl overflow-hidden flex flex-col text-[#1A1917]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-4 border-b border-[#E5E0D6] bg-white shrink-0">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-[#254EDB]/10 text-[#254EDB] flex items-center justify-center">
              <KeyRound className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-sm font-bold text-[#1A1917]">API 接入设置</h2>
              <p className="text-[11px] text-[#7A746C]">
                生图与前处理、后处理拆件分别配置，互不共用密钥
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg text-[#7A746C] hover:text-[#1A1917] hover:bg-[#EFECE4] cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="grid grid-cols-2 gap-2 px-5 pt-3 shrink-0" aria-label="配置引擎">
          {SETTINGS_TABS.map((item) => (
            <button
              key={item.id}
              type="button"
              aria-pressed={tab === item.id}
              onClick={() => setTab(item.id)}
              className={`rounded-lg border px-2 py-2 text-xs font-semibold transition cursor-pointer ${
                tab === item.id ? 'border-[#254EDB]/40 bg-[#254EDB]/10 text-[#254EDB]' : 'border-[#E5E0D6] bg-white text-[#4C4843]'
              }`}
            >
              {item.label}<span className="block text-[10px] font-normal">{item.engine}</span>
            </button>
          ))}
        </div>

        <div className="flex-1 overflow-y-auto atelier-scroll p-5 space-y-4">
          {tab === 'imagegen' ? (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {IMAGEGEN_MODES.map((mode) => (
                  <button
                    key={mode.id}
                    type="button"
                    aria-pressed={imageGen.mode === mode.id}
                    onClick={() => updateImageGen((p) => ({ ...p, mode: mode.id }))}
                    className={`rounded-xl border p-3 text-left transition cursor-pointer ${imageGen.mode === mode.id
                      ? 'border-[#254EDB] bg-[#254EDB]/[0.07] shadow-xs'
                      : 'border-[#E5E0D6] bg-white hover:border-[#CBC4B7]'}`}
                  >
                    {mode.id === 'codex-cli' ? <Server className="mb-1 w-4 h-4 text-[#254EDB]" /> : <Plug className="mb-1 w-4 h-4 text-[#254EDB]" />}
                    <span className="block text-[13px] font-bold">{mode.name}</span>
                    <span className="block text-[10.5px] text-[#6D675F] mt-0.5">{mode.description}</span>
                  </button>
                ))}
              </div>
              <div className="space-y-3 rounded-xl border border-[#E5E0D6] bg-white p-4">
                {imageGen.mode === 'codex-cli' ? (
                  <>
                    <div className="text-xs leading-relaxed" aria-live="polite">
                      {cliHealth ? (
                        <>
                          <p className="font-semibold">Codex CLI：{cliHealth.codexCliVersion || (cliHealth.codexCliAvailable ? '已安装' : '不可用')} · OAuth {cliHealth.codexAuthPresent ? '已检测到' : '未检测到'}</p>
                          <p className="text-[#6D675F]">{cliHealth.ready ? '本机环境已就绪，无需额外 API Key。' : cliHealth.reason}</p>
                        </>
                      ) : <p className="text-[#6D675F]">{cliHealthError || '正在检查 CLI 版本与 OAuth 状态…'}</p>}
                    </div>
                    <label className="block space-y-1.5 text-xs font-semibold">
                      CLI 模型 ID（可选）
                      <input className={INPUT_CLASS} value={imageGen.cliModel} placeholder="留空使用 Codex 默认模型"
                        onChange={(e) => updateImageGen((p) => ({ ...p, cliModel: e.target.value }))} />
                    </label>
                  </>
                ) : (
                  <>
                    <div className="flex flex-wrap gap-1.5" aria-label="HTTP 生图预设">
                      {IMAGEGEN_HTTP_PRESETS.map(({ label, baseUrl, model }) => {
                        const selected = imageGen.http.baseUrl === baseUrl && imageGen.http.model === model;
                        return (
                          <button key={label} type="button" aria-pressed={selected}
                            onClick={() => updateImageGenHttpEndpoint(baseUrl, model)}
                            className={`rounded-md border px-2 py-1 text-[10.5px] font-medium cursor-pointer ${selected
                              ? 'border-[#254EDB]/40 bg-[#254EDB]/10 text-[#254EDB]' : 'border-[#DFD9CE] bg-[#FAF8F4] text-[#5D5851]'}`}
                          >{label}</button>
                        );
                      })}
                    </div>
                    <label className="block space-y-1.5 text-xs font-semibold">
                      Base URL
                      <input type="url" className={INPUT_CLASS} value={imageGen.http.baseUrl}
                        onChange={(e) => updateImageGenHttpEndpoint(e.target.value)} />
                    </label>
                    <label className="block space-y-1.5 text-xs font-semibold">
                      生图 API Key
                      <input type="password" autoComplete="off" className={INPUT_CLASS} value={imageGen.http.apiKey}
                        onChange={(e) => updateImageGen((p) => ({ ...p, http: { ...p.http, apiKey: e.target.value } }))} />
                    </label>
                    <label className="block space-y-1.5 text-xs font-semibold">
                      Model ID
                      <input className={INPUT_CLASS} value={imageGen.http.model}
                        onChange={(e) => updateImageGen((p) => ({ ...p, http: { ...p.http, model: e.target.value } }))} />
                    </label>
                  </>
                )}
              </div>
            </>
          ) : (
            <>
              {/* 2 Independent Provider Cards */}
              <div>
                <label className="text-xs font-semibold text-[#1A1917] block mb-2">
                  选择当前启用的渠道（独立配置、互不覆盖）
                </label>
                <div className="grid grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    onClick={() => handleProviderSwitch('relay')}
                    className={`rounded-xl border p-3 text-left transition cursor-pointer ${
                      activeProvider === 'relay'
                        ? 'border-[#254EDB] bg-[#254EDB]/[0.07] shadow-xs'
                        : 'border-[#E5E0D6] bg-white hover:border-[#CBC4B7]'
                    }`}
                  >
                    <div className="flex items-center justify-between mb-1">
                      <Server
                        className={`w-4 h-4 ${
                          activeProvider === 'relay' ? 'text-[#254EDB]' : 'text-[#8C867D]'
                        }`}
                      />
                      <div className="flex items-center gap-1">
                        {relayHasKey && (
                          <span
                            title="已填写中转站 Key"
                            className="w-2 h-2 rounded-full bg-[#1F8A5B]"
                          />
                        )}
                        <span
                          className={`text-[9.5px] font-semibold px-1.5 py-0.5 rounded ${
                            activeProvider === 'relay'
                              ? 'bg-[#254EDB] text-white'
                              : 'bg-[#F2EFE8] text-[#7A746C]'
                          }`}
                        >
                          默认 · 兼容 OpenRouter
                        </span>
                      </div>
                    </div>
                    <div className="text-[13px] font-bold text-[#1A1917]">第三方中转</div>
                    <div className="text-[10.5px] text-[#6D675F] mt-0.5">
                      VibeShell / OpenRouter / 通用中转站
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => handleProviderSwitch('google')}
                    className={`rounded-xl border p-3 text-left transition cursor-pointer ${
                      activeProvider === 'google'
                        ? 'border-[#254EDB] bg-[#254EDB]/[0.07] shadow-xs'
                        : 'border-[#E5E0D6] bg-white hover:border-[#CBC4B7]'
                    }`}
                  >
                    <div className="flex items-center justify-between mb-1">
                      <Sparkles
                        className={`w-4 h-4 ${
                          activeProvider === 'google' ? 'text-[#254EDB]' : 'text-[#8C867D]'
                        }`}
                      />
                      <div className="flex items-center gap-1">
                        {googleHasKey && (
                          <span
                            title="已填写 Google Key"
                            className="w-2 h-2 rounded-full bg-[#1F8A5B]"
                          />
                        )}
                        <span
                          className={`text-[9.5px] font-semibold px-1.5 py-0.5 rounded ${
                            activeProvider === 'google'
                              ? 'bg-[#254EDB] text-white'
                              : 'bg-[#F2EFE8] text-[#7A746C]'
                          }`}
                        >
                          官方直连
                        </span>
                      </div>
                    </div>
                    <div className="text-[13px] font-bold text-[#1A1917]">Google 官方</div>
                    <div className="text-[10.5px] text-[#6D675F] mt-0.5">
                      Gemini Developer API (AI Studio)
                    </div>
                  </button>
                </div>
                <p className="text-[11px] text-[#6D675F] mt-2 bg-white border border-[#EAE5DC] rounded-lg px-3 py-2 leading-relaxed">
                  {meta.desc}
                </p>
              </div>

              {/* Independent Form Panel: RELAY */}
              {activeProvider === 'relay' ? (
                <div className="space-y-4 rounded-xl border border-[#E5E0D6] bg-white p-4">
                  {/* Base URL */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <label className="text-xs font-semibold text-[#1A1917]">
                        中转站 Base URL
                      </label>
                      <div className="flex items-center gap-1.5">
                        {RELAY_PRESETS.map((preset) => {
                          const active = profiles.relay.baseUrl.replace(/\/+$/, '') === preset.baseUrl;
                          return (
                            <button
                              key={preset.baseUrl}
                              type="button"
                              onClick={() =>
                                updateRelayEndpoint(preset.baseUrl, {
                                  layerModel: preset.layerModel,
                                  imageModel: preset.imageModel,
                                  visionModel: preset.visionModel,
                                })
                              }
                              className={`rounded-md border px-2 py-0.5 text-[10.5px] font-medium transition cursor-pointer ${
                                active
                                  ? 'border-[#254EDB]/40 bg-[#254EDB]/10 text-[#254EDB]'
                                  : 'border-[#DFD9CE] bg-[#FAF8F4] text-[#5D5851] hover:border-[#254EDB]/40'
                              }`}
                            >
                              {preset.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                    <input
                      type="url"
                      value={profiles.relay.baseUrl}
                      onChange={(e) => updateRelayEndpoint(e.target.value)}
                      placeholder="https://vibeshell.ai/v1"
                      className="w-full rounded-xl border border-[#DCD6C9] bg-[#FAF8F4] px-3.5 py-2.5 text-xs font-mono-num text-[#1A1917] placeholder:text-[#9E978D] focus:border-[#254EDB] focus:bg-white focus:outline-none"
                    />
                    <p className="text-[10.5px] text-[#7A746C]">
                      兼容 <code className="text-[#254EDB]">/v1/images/edits</code>（原生多图层拆解）与{' '}
                      <code className="text-[#254EDB]">/v1/chat/completions</code>，支持{' '}
                      <code className="text-[#1A1917]">https://vibeshell.ai/v1</code>、
                      <code className="text-[#1A1917]">https://openrouter.ai/api/v1</code> 及任意 OpenRouter 兼容中转站。
                    </p>
                  </div>

                  {/* Relay API Key (completely separate from Google Key) */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <label className="text-xs font-semibold text-[#1A1917]">
                        中转站 / OpenRouter API Key
                      </label>
                      <a
                        href={
                          profiles.relay.baseUrl.includes('openrouter.ai')
                            ? 'https://openrouter.ai/keys'
                            : PROVIDER_DEFAULTS.relay.keyUrl
                        }
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 rounded-md border border-[#254EDB]/25 bg-[#254EDB]/8 hover:bg-[#254EDB]/15 px-2 py-0.5 text-[11px] font-semibold text-[#254EDB] transition"
                      >
                        {profiles.relay.baseUrl.includes('openrouter.ai')
                          ? '获取 OpenRouter Key'
                          : PROVIDER_DEFAULTS.relay.keyUrlLabel}
                        <ExternalLink className="w-3 h-3" />
                      </a>
                    </div>
                    <input
                      key="relay-api-key-input"
                      type="password"
                      autoComplete="off"
                      value={profiles.relay.apiKey}
                      onChange={(e) =>
                        setProfiles((p) => ({
                          ...p,
                          relay: { ...p.relay, apiKey: e.target.value },
                        }))
                      }
                      placeholder="sk-vs-... 或 sk-or-v1-..."
                      className="w-full rounded-xl border border-[#DCD6C9] bg-[#FAF8F4] px-3.5 py-2.5 text-xs font-mono-num text-[#1A1917] placeholder:text-[#9E978D] focus:border-[#254EDB] focus:bg-white focus:outline-none"
                    />
                  </div>

                  {/* Advanced Models for Relay */}
                  <div className="pt-1 border-t border-[#F0ECE3]">
                    <button
                      type="button"
                      onClick={() => setShowAdvanced((v) => !v)}
                      className="w-full py-1 flex items-center justify-between gap-2 text-xs font-semibold text-[#4C4843] hover:text-[#1A1917] transition cursor-pointer"
                    >
                      <span className="truncate text-left">
                        中转站模型配置（拆层：
                        {profiles.relay.layerModel ||
                          (profiles.relay.baseUrl.includes('vibeshell.ai')
                            ? 'google/nano-banana-3-layer-decomposition'
                            : '回退图像模型')}
                        ）
                      </span>
                      {showAdvanced ? (
                        <ChevronUp className="w-4 h-4 shrink-0" />
                      ) : (
                        <ChevronDown className="w-4 h-4 shrink-0" />
                      )}
                    </button>
                    {showAdvanced && (
                      <div className="mt-2 space-y-2.5">
                        <div className="space-y-1">
                          <label className="text-[11px] font-medium text-[#5D5851] flex items-center justify-between gap-2">
                            <span>多图层拆解专用模型 ID（Layer Decomposition）</span>
                            <span className="text-[10px] text-[#8C867D] font-normal">
                              可选 · 不支持时自动回退
                            </span>
                          </label>
                          <input
                            type="text"
                            value={profiles.relay.layerModel}
                            onChange={(e) =>
                              setProfiles((p) => ({
                                ...p,
                                relay: { ...p.relay, layerModel: e.target.value },
                              }))
                            }
                            placeholder="google/nano-banana-3-layer-decomposition"
                            className="w-full rounded-lg border border-[#DCD6C9] bg-[#FAF8F4] px-2.5 py-1.5 text-xs font-mono-num text-[#1A1917] focus:border-[#254EDB] focus:bg-white focus:outline-none"
                          />
                        </div>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                          <div className="space-y-1">
                            <label className="text-[11px] font-medium text-[#5D5851]">
                              后处理拆件 / 表情差分模型 ID
                            </label>
                            <input
                              type="text"
                              value={profiles.relay.imageModel}
                              onChange={(e) =>
                                setProfiles((p) => ({
                                  ...p,
                                  relay: { ...p.relay, imageModel: e.target.value },
                                }))
                              }
                              placeholder="google/gemini-nano-banana-3"
                              className="w-full rounded-lg border border-[#DCD6C9] bg-[#FAF8F4] px-2.5 py-1.5 text-xs font-mono-num text-[#1A1917] focus:border-[#254EDB] focus:bg-white focus:outline-none"
                            />
                          </div>
                          <div className="space-y-1">
                            <label className="text-[11px] font-medium text-[#5D5851]">
                              锚点识别视觉模型 ID
                            </label>
                            <input
                              type="text"
                              value={profiles.relay.visionModel}
                              onChange={(e) =>
                                setProfiles((p) => ({
                                  ...p,
                                  relay: { ...p.relay, visionModel: e.target.value },
                                }))
                              }
                              placeholder="google/gemini-3.8-flash"
                              className="w-full rounded-lg border border-[#DCD6C9] bg-[#FAF8F4] px-2.5 py-1.5 text-xs font-mono-num text-[#1A1917] focus:border-[#254EDB] focus:bg-white focus:outline-none"
                            />
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              ) : (
                /* Independent Form Panel: GOOGLE OFFICIAL */
                <div className="space-y-4 rounded-xl border border-[#E5E0D6] bg-white p-4">
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <label className="text-xs font-semibold text-[#1A1917]">
                        Google 官方 Gemini API Key
                      </label>
                      <div className="flex items-center gap-2">
                        {hasServerKey && (
                          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[#1F8A5B]">
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            服务端已配置
                          </span>
                        )}
                        <a
                          href={PROVIDER_DEFAULTS.google.keyUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 rounded-md border border-[#254EDB]/25 bg-[#254EDB]/8 hover:bg-[#254EDB]/15 px-2 py-0.5 text-[11px] font-semibold text-[#254EDB] transition"
                        >
                          {PROVIDER_DEFAULTS.google.keyUrlLabel}
                          <ExternalLink className="w-3 h-3" />
                        </a>
                      </div>
                    </div>
                    <input
                      key="google-api-key-input"
                      type="password"
                      autoComplete="off"
                      value={profiles.google.apiKey}
                      onChange={(e) =>
                        setProfiles((p) => ({
                          ...p,
                          google: { ...p.google, apiKey: e.target.value },
                        }))
                      }
                      placeholder="AIzaSy...（与第三方中转 Key 独立保存）"
                      className="w-full rounded-xl border border-[#DCD6C9] bg-[#FAF8F4] px-3.5 py-2.5 text-xs font-mono-num text-[#1A1917] placeholder:text-[#9E978D] focus:border-[#254EDB] focus:bg-white focus:outline-none"
                    />
                  </div>

                  {/* Advanced Models for Google */}
                  <div className="pt-1 border-t border-[#F0ECE3]">
                    <button
                      type="button"
                      onClick={() => setShowAdvanced((v) => !v)}
                      className="w-full py-1 flex items-center justify-between text-xs font-semibold text-[#4C4843] hover:text-[#1A1917] transition cursor-pointer"
                    >
                      <span>Google 官方模型名称（当前：{profiles.google.imageModel}）</span>
                      {showAdvanced ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
                    </button>
                    {showAdvanced && (
                      <div className="mt-2 grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div className="space-y-1">
                          <label className="text-[11px] font-medium text-[#5D5851]">
                            拆件图像模型 ID
                          </label>
                          <input
                            type="text"
                            value={profiles.google.imageModel}
                            onChange={(e) =>
                              setProfiles((p) => ({
                                ...p,
                                google: { ...p.google, imageModel: e.target.value },
                              }))
                            }
                            placeholder="gemini-nano-banana-3"
                            className="w-full rounded-lg border border-[#DCD6C9] bg-[#FAF8F4] px-2.5 py-1.5 text-xs font-mono-num text-[#1A1917] focus:border-[#254EDB] focus:bg-white focus:outline-none"
                          />
                        </div>
                        <div className="space-y-1">
                          <label className="text-[11px] font-medium text-[#5D5851]">
                            锚点识别视觉模型 ID
                          </label>
                          <input
                            type="text"
                            value={profiles.google.visionModel}
                            onChange={(e) =>
                              setProfiles((p) => ({
                                ...p,
                                google: { ...p.google, visionModel: e.target.value },
                              }))
                            }
                            placeholder="gemini-3.8-flash"
                            className="w-full rounded-lg border border-[#DCD6C9] bg-[#FAF8F4] px-2.5 py-1.5 text-xs font-mono-num text-[#1A1917] focus:border-[#254EDB] focus:bg-white focus:outline-none"
                          />
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              )}

              <p className="text-[11px] text-[#7A746C] flex items-center gap-1.5 px-0.5">
                <ShieldCheck className="w-3.5 h-3.5 text-[#8C867D] shrink-0" />
                第三方中转 Key 与 Google 官方 Key 在浏览器本地分槽位独立存储，切换渠道时不会互相覆盖或混用。
              </p>

            </>
          )}

          {/* Connection Test Result (compact scrollable, never stretches modal) */}
          {visibleTestResult && (
            <div
              className={`rounded-xl border p-3 flex items-start gap-2 text-xs ${
                visibleTestResult.ok
                  ? 'border-[#1F8A5B]/35 bg-[#1F8A5B]/10 text-[#14532D]'
                  : 'border-[#E85D2A]/35 bg-[#E85D2A]/10 text-[#9A3412]'
              }`}
            >
              {visibleTestResult.ok ? (
                <CheckCircle2 className="w-4 h-4 text-[#1F8A5B] shrink-0 mt-0.5" />
              ) : (
                <AlertCircle className="w-4 h-4 text-[#E85D2A] shrink-0 mt-0.5" />
              )}
              <div className="flex-1 min-w-0 max-h-24 overflow-y-auto atelier-scroll break-words leading-relaxed pr-1">
                {visibleTestResult.msg}
              </div>
              <div className="flex items-center gap-0.5 shrink-0">
                {!visibleTestResult.ok && (
                  <button
                    type="button"
                    title="复制错误信息"
                    onClick={() => navigator.clipboard?.writeText(visibleTestResult.msg)}
                    className="p-1 rounded hover:bg-black/5 text-current opacity-70 hover:opacity-100 cursor-pointer"
                  >
                    <Copy className="w-3.5 h-3.5" />
                  </button>
                )}
                <button
                  type="button"
                  title="关闭提示"
                  onClick={() => setTestResult(tab)}
                  className="p-1 rounded hover:bg-black/5 text-current opacity-70 hover:opacity-100 cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3.5 border-t border-[#E5E0D6] bg-white flex items-center justify-between gap-2 shrink-0">
          <button
            type="button"
            onClick={handleTest}
            disabled={isTesting}
            className="inline-flex items-center gap-1.5 rounded-xl border border-[#DCD6C9] bg-[#FAF8F4] hover:border-[#254EDB]/50 hover:text-[#254EDB] disabled:opacity-50 px-3.5 py-2 text-xs font-semibold text-[#2A2825] transition cursor-pointer"
          >
            {isTesting ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin text-[#254EDB]" />
            ) : (
              <Plug className="w-3.5 h-3.5" />
            )}
            {tab === 'imagegen' ? '测试生图渠道' : '测试后处理渠道'}
          </button>

          <div className="flex items-center gap-2">
            <button
              onClick={onClose}
              className="rounded-xl border border-[#DCD6C9] bg-white hover:bg-[#F2EFE8] px-4 py-2 text-xs font-medium text-[#4C4843] cursor-pointer"
            >
              取消
            </button>
            <button
              onClick={handleSave}
              className="inline-flex items-center gap-1.5 rounded-xl bg-[#254EDB] hover:bg-[#1D40BC] px-5 py-2 text-xs font-semibold text-white shadow-xs cursor-pointer"
            >
              {savedToast ? (
                <>
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  已保存
                </>
              ) : (
                '保存并启用'
              )}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
