import React, { useEffect, useState } from 'react';
import {
  Eye,
  EyeOff,
  Download,
  RefreshCw,
  Layers,
  ChevronUp,
  ChevronDown,
  Loader2,
  Image as ImageIcon,
  ImagePlus,
  ArrowLeftRight,
  Upload,
  History,
  Sparkles,
  AlertTriangle,
  SlidersHorizontal,
  Lock,
} from 'lucide-react';
import type { AvatarModel, HistoryRecordMeta, PartRole, RigPart } from '../types/rig';
import { PART_ROLE_META } from '../engine/presets';
import { BUILTIN_PRESET_MODELS } from '../engine/defaultPreset';

interface PartsLayerRailProps {
  model: AvatarModel;
  historyRecords: HistoryRecordMeta[];
  loadingRecordId: string | null;
  highlightedPartId: string | null;
  hasApiKey: boolean;
  onTogglePartVisible: (partId: string) => void;
  onMovePartZ: (partId: string, dir: 'up' | 'down') => void;
  onUpdatePart: (partId: string, patch: Partial<RigPart>) => void;
  onHighlightPart: (partId: string | null) => void;
  onRegeneratePart: (part: RigPart) => Promise<void>;
  onOpenCreator: () => void;
  onSelectHistoryRecord: (id: string) => void;
  onSelectPreset: (presetId: string) => void;
  onOpenHistory: () => void;
  onQuickImport: () => void;
}

export const PartsLayerRail: React.FC<PartsLayerRailProps> = ({
  model,
  historyRecords,
  loadingRecordId,
  highlightedPartId,
  hasApiKey,
  onTogglePartVisible,
  onMovePartZ,
  onUpdatePart,
  onHighlightPart,
  onRegeneratePart,
  onOpenCreator,
  onSelectHistoryRecord,
  onSelectPreset,
  onOpenHistory,
  onQuickImport,
}) => {
  const [regeneratingId, setRegeneratingId] = useState<string | null>(null);
  const [showSourcePreview, setShowSourcePreview] = useState(false);
  const [showQuickSwitcher, setShowQuickSwitcher] = useState(false);
  const [editingPartId, setEditingPartId] = useState<string | null>(null);

  const sortedPartsDesc = [...model.parts].sort((a, b) => b.zIndex - a.zIndex);
  const visibleCount = model.parts.filter((p) => p.visible).length;
  const totalAvailableModels = historyRecords.length + BUILTIN_PRESET_MODELS.length;

  useEffect(() => {
    if (!showQuickSwitcher) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShowQuickSwitcher(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showQuickSwitcher]);

  const handleDownloadPart = (part: RigPart) => {
    const a = document.createElement('a');
    a.href = part.imageUrl;
    a.download = `${part.role}_${part.name}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  const handleRegen = async (part: RigPart) => {
    if (regeneratingId) return;
    setRegeneratingId(part.id);
    try {
      await onRegeneratePart(part);
    } finally {
      setRegeneratingId(null);
    }
  };

  return (
    <aside className="w-[268px] shrink-0 h-full bg-[#FAF8F4] border-r border-[#E4DFD5] flex flex-col z-20">
      {/* TOP ACTIVE AVATAR CARD: 1-Click Replace & Inline Character Switcher */}
      <div className="p-3 border-b border-[#E4DFD5] bg-white">
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={() => setShowSourcePreview((v) => !v)}
            title="点击查看 / 收起原图参考"
            className="w-10 h-12 rounded-lg checker-thumb-light border border-[#DFD9CE] hover:border-[#254EDB]/60 overflow-hidden shrink-0 flex items-center justify-center transition cursor-pointer"
          >
            <img
              src={model.sourceImageUrl}
              alt={model.name}
              className="w-full h-full object-contain"
            />
          </button>

          <div className="flex-1 min-w-0">
            <div className="text-[12.5px] font-bold text-[#1A1917] truncate" title={model.name}>
              {model.name}
            </div>
            <div className="flex items-center gap-1.5 mt-0.5 text-[10px] text-[#7A746C]">
              <span className="font-mono-num">{model.parts.length} 层 RGBA</span>
              <span>·</span>
              <span className="text-[#254EDB] font-medium">
                {model.createdWith === 'nano-banana-3'
                  ? 'NB3'
                  : model.createdWith === 'preset'
                  ? '预设'
                  : '本地'}
              </span>
            </div>
          </div>

          <button
            type="button"
            onClick={() => setShowSourcePreview((v) => !v)}
            title="原图参考预览"
            className={`p-1.5 rounded-md border text-xs transition cursor-pointer shrink-0 ${
              showSourcePreview
                ? 'border-[#254EDB]/35 bg-[#254EDB]/10 text-[#254EDB]'
                : 'border-[#E4DFD5] bg-[#FAF8F4] text-[#66615B] hover:text-[#1A1917]'
            }`}
          >
            <ImageIcon className="w-3.5 h-3.5" />
          </button>
        </div>

        {/* 1-Click Primary Actions: Replace Illustration + Switch Saved Character */}
        <div className="mt-2.5 grid grid-cols-2 gap-1.5">
          <button
            type="button"
            onClick={onOpenCreator}
            className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#254EDB] hover:bg-[#1D40BC] px-2.5 py-1.5 text-[11.5px] font-semibold text-white shadow-xs transition cursor-pointer"
          >
            <ImagePlus className="w-3.5 h-3.5 shrink-0" />
            更换立绘
          </button>

          <button
            type="button"
            onClick={() => setShowQuickSwitcher((v) => !v)}
            className={`inline-flex items-center justify-center gap-1 rounded-lg border px-2 py-1.5 text-[11.5px] font-medium transition cursor-pointer ${
              showQuickSwitcher
                ? 'border-[#254EDB] bg-[#EEF2FD] text-[#254EDB]'
                : 'border-[#DFD9CE] bg-[#FAF8F4] hover:border-[#254EDB]/40 hover:text-[#254EDB] text-[#3B3834]'
            }`}
          >
            <ArrowLeftRight className="w-3 h-3 shrink-0" />
            <span>切换</span>
            <span className="font-mono-num text-[10px] opacity-75">({totalAvailableModels})</span>
          </button>
        </div>
      </div>

      {/* Inline Quick Avatar Switcher */}
      {showQuickSwitcher && (
        <div className="border-b border-[#E4DFD5] bg-[#F2EFE8] p-2.5 space-y-2">
          <div className="max-h-[210px] overflow-y-auto atelier-scroll space-y-1 pr-0.5">
            {historyRecords.map((rec) => {
              const active = model.id === rec.id;
              const loading = loadingRecordId === rec.id;
              return (
                <button
                  key={rec.id}
                  type="button"
                  onClick={() => {
                    onSelectHistoryRecord(rec.id);
                    setShowQuickSwitcher(false);
                  }}
                  className={`w-full rounded-lg border p-1.5 flex items-center gap-2 text-left transition cursor-pointer ${
                    active
                      ? 'border-[#254EDB] bg-[#EEF2FD]'
                      : 'border-[#E2DDD3] bg-white hover:border-[#254EDB]/50'
                  }`}
                >
                  <div className="relative w-7 h-9 rounded checker-thumb-light border border-[#DFD9CE] overflow-hidden shrink-0 flex items-center justify-center">
                    {rec.thumbnailUrl ? (
                      <img
                        src={rec.thumbnailUrl}
                        alt={rec.name}
                        className="w-full h-full object-contain"
                      />
                    ) : (
                      <ImageIcon className="w-3 h-3 text-[#BFB8AA]" />
                    )}
                    {loading && (
                      <div className="absolute inset-0 bg-white/75 flex items-center justify-center">
                        <Loader2 className="w-3 h-3 animate-spin text-[#254EDB]" />
                      </div>
                    )}
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="text-[11px] font-semibold text-[#1A1917] truncate">
                      {rec.name}
                    </div>
                    <div className="text-[9.5px] text-[#7A746C] font-mono-num">
                      {rec.partCount} 部件
                    </div>
                  </div>
                  {active && (
                    <span className="shrink-0 rounded bg-[#254EDB] px-1.5 py-0.5 text-[9px] font-semibold text-white leading-none">
                      当前
                    </span>
                  )}
                </button>
              );
            })}

            {/* Built-in Preset Options */}
            {BUILTIN_PRESET_MODELS.map((preset) => {
              const active = model.id === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  onClick={() => {
                    onSelectPreset(preset.id);
                    setShowQuickSwitcher(false);
                  }}
                  className={`w-full rounded-lg border p-1.5 flex items-center gap-2 text-left transition cursor-pointer ${
                    active
                      ? 'border-[#254EDB] bg-[#EEF2FD]'
                      : 'border-[#E2DDD3] bg-white hover:border-[#254EDB]/50'
                  }`}
                >
                  <div className="w-7 h-9 rounded checker-thumb-light border border-[#DFD9CE] overflow-hidden shrink-0 flex items-center justify-center">
                    <img
                      src={preset.sourceImageUrl}
                      alt={preset.name}
                      className="w-full h-full object-contain"
                    />
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="text-[11px] font-semibold text-[#1A1917] truncate">
                      {preset.name}
                    </div>
                    <div className="flex items-center gap-1 text-[9.5px] text-[#254EDB]">
                      <Sparkles className="w-2.5 h-2.5" />
                      内置示例 · {preset.parts.length} 层
                    </div>
                  </div>
                  {active && (
                    <span className="shrink-0 rounded bg-[#254EDB] px-1.5 py-0.5 text-[9px] font-semibold text-white leading-none">
                      当前
                    </span>
                  )}
                </button>
              );
            })}
          </div>

          <div className="flex items-center gap-1.5 pt-1 border-t border-[#E2DDD3]">
            <button
              type="button"
              onClick={() => {
                setShowQuickSwitcher(false);
                onQuickImport();
              }}
              className="flex-1 inline-flex items-center justify-center gap-1 rounded-md border border-[#DCD6C9] bg-white hover:border-[#254EDB]/40 hover:text-[#254EDB] py-1 text-[10.5px] font-medium text-[#4C4843] transition cursor-pointer"
            >
              <Upload className="w-3 h-3" />
              导入 .zip / .psd
            </button>
            <button
              type="button"
              onClick={() => {
                setShowQuickSwitcher(false);
                onOpenHistory();
              }}
              className="flex-1 inline-flex items-center justify-center gap-1 rounded-md border border-[#DCD6C9] bg-white hover:border-[#254EDB]/40 hover:text-[#254EDB] py-1 text-[10.5px] font-medium text-[#4C4843] transition cursor-pointer"
            >
              <History className="w-3 h-3" />
              管理历史
            </button>
          </div>
        </div>
      )}

      {/* Collapsible Source Reference Card */}
      {showSourcePreview && (
        <div className="p-3 border-b border-[#E4DFD5] bg-[#F2EFE8]">
          <div className="flex items-center justify-between mb-1.5">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-[#66615B]">
              拆解前原图参考
            </span>
            <button
              onClick={() => setShowSourcePreview(false)}
              className="text-[10px] font-medium text-[#7A746C] hover:text-[#1A1917] cursor-pointer"
            >
              收起
            </button>
          </div>
          <div className="h-36 rounded-lg border border-[#DDD7CB] checker-thumb-light flex items-center justify-center p-1.5 overflow-hidden">
            <img
              src={model.sourceImageUrl}
              alt={model.name}
              className="max-h-full max-w-full object-contain"
            />
          </div>
        </div>
      )}

      {/* Compact Layer Stack Subheader */}
      <div className="px-3.5 py-2 border-b border-[#E4DFD5] bg-[#FAF8F4] flex items-center justify-between">
        <div className="flex items-center gap-1.5 min-w-0">
          <Layers className="w-3.5 h-3.5 text-[#254EDB] shrink-0" />
          <span className="text-[11px] font-semibold text-[#3B3834]">部件图层栈</span>
        </div>
        <span className="text-[10px] text-[#7A746C] font-mono-num">
          {visibleCount}/{model.parts.length} 可见
        </span>
      </div>

      {/* Layer Stack */}
      <div className="flex-1 overflow-y-auto atelier-scroll p-2.5 space-y-1.5">
        {sortedPartsDesc.map((part) => {
          const meta = PART_ROLE_META[part.role];
          const isHighlighted = highlightedPartId === part.id;
          const isRegen = regeneratingId === part.id;
          const isEditing = editingPartId === part.id;

          return (
            <div
              key={part.id}
              onMouseEnter={() => onHighlightPart(part.id)}
              onMouseLeave={() => onHighlightPart(null)}
              className={`rounded-lg border transition overflow-hidden ${
                isHighlighted || isEditing
                  ? 'border-[#254EDB]/55 bg-[#EEF2FD] shadow-xs'
                  : 'border-[#E6E1D8] bg-white hover:border-[#CFC8BC]'
              } ${!part.visible ? 'opacity-50 bg-[#F4F1EA]' : ''}`}
            >
              <div className="group relative flex items-center gap-2.5 px-2 py-1.5 h-[52px]">
                {/* Checkerboard Part Thumbnail */}
                <div className="w-8 h-9 rounded-md checker-thumb-light border border-[#DFD9CE] overflow-hidden shrink-0 flex items-center justify-center">
                  <img
                    src={part.imageUrl}
                    alt={part.name}
                    className="w-full h-full object-contain"
                    loading="lazy"
                  />
                </div>

                {/* Layer Metadata (single-line safe, never wraps on hover) */}
                <div className="flex-1 min-w-0 pr-7">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span
                      className="w-2 h-2 rounded-xs shrink-0"
                      style={{ backgroundColor: meta?.color || '#254EDB' }}
                    />
                    <span className="text-[12px] font-medium text-[#1A1917] truncate">
                      {part.name}
                    </span>
                    {part.alignmentWarning && (
                      <span
                        title={`对齐异常：${part.alignmentWarning}（悬停点击右侧重绘按钮可校正）`}
                        className="inline-flex items-center text-[#D97706] shrink-0"
                      >
                        <AlertTriangle className="w-3 h-3" />
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1 mt-0.5 text-[10px] text-[#7D776E] whitespace-nowrap overflow-hidden">
                    <span className="font-mono-num shrink-0">Z{part.zIndex}</span>
                    {part.rigid && (
                      <span className="shrink-0 rounded bg-[#E0E7FF] text-[#254EDB] px-1 py-px text-[9px] font-semibold">
                        刚体
                      </span>
                    )}
                    {part.blendMode === 'multiply' && (
                      <span className="shrink-0 rounded bg-[#FEF3C7] text-[#B45309] px-1 py-px text-[9px] font-semibold">
                        乘算
                      </span>
                    )}
                    {part.toggleParam && (
                      <span className="shrink-0 rounded bg-[#DCFCE7] text-[#15803D] px-1 py-px text-[9px] font-semibold truncate max-w-[64px]">
                        {part.toggleLabel || '开关'}
                      </span>
                    )}
                    {!part.rigid && !part.blendMode && !part.toggleParam && (
                      <>
                        <span className="shrink-0">·</span>
                        <span className="font-mono-num shrink-0">
                          W{part.physicsWeight.toFixed(2)}
                        </span>
                      </>
                    )}
                  </div>
                </div>

                {/* Floating Hover Action Pill (zero layout shift!) */}
                <div
                  className={`absolute right-1.5 top-1/2 -translate-y-1/2 flex items-center gap-0.5 rounded-md px-1 py-0.5 transition ${
                    isHighlighted || isEditing ? 'bg-[#EEF2FD]/95 shadow-xs backdrop-blur-xs' : 'bg-transparent'
                  }`}
                >
                  <div className={`${isEditing ? 'flex' : 'hidden group-hover:flex'} items-center gap-0.5`}>
                    <button
                      title="上移图层"
                      onClick={() => onMovePartZ(part.id, 'up')}
                      className="p-1 rounded hover:bg-white text-[#5D5851] hover:text-[#1A1917] transition cursor-pointer"
                    >
                      <ChevronUp className="w-3.5 h-3.5" />
                    </button>
                    <button
                      title="下移图层"
                      onClick={() => onMovePartZ(part.id, 'down')}
                      className="p-1 rounded hover:bg-white text-[#5D5851] hover:text-[#1A1917] transition cursor-pointer"
                    >
                      <ChevronDown className="w-3.5 h-3.5" />
                    </button>
                    <button
                      title="编辑绑定属性（刚体/乘算/物理/VTS开关）"
                      onClick={() => setEditingPartId(isEditing ? null : part.id)}
                      className={`p-1 rounded hover:bg-white transition cursor-pointer ${
                        isEditing ? 'bg-white text-[#254EDB]' : 'text-[#5D5851] hover:text-[#254EDB]'
                      }`}
                    >
                      <SlidersHorizontal className="w-3.5 h-3.5" />
                    </button>
                    {hasApiKey && (
                      <button
                        title="用 Nano Banana 3 重绘此部件"
                        onClick={() => handleRegen(part)}
                        disabled={Boolean(regeneratingId)}
                        className="p-1 rounded hover:bg-white text-[#5D5851] hover:text-[#254EDB] transition cursor-pointer disabled:opacity-40"
                      >
                        {isRegen ? (
                          <Loader2 className="w-3.5 h-3.5 animate-spin text-[#254EDB]" />
                        ) : (
                          <RefreshCw className="w-3.5 h-3.5" />
                        )}
                      </button>
                    )}
                    <button
                      title="下载单部件透明 PNG"
                      onClick={() => handleDownloadPart(part)}
                      className="p-1 rounded hover:bg-white text-[#5D5851] hover:text-[#1A1917] transition cursor-pointer"
                    >
                      <Download className="w-3.5 h-3.5" />
                    </button>
                  </div>

                  <button
                    title={part.visible ? '隐藏图层' : '显示图层'}
                    onClick={() => onTogglePartVisible(part.id)}
                    className="p-1 rounded hover:bg-white text-[#4C4843] hover:text-[#254EDB] transition cursor-pointer"
                  >
                    {part.visible ? (
                      <Eye className="w-3.5 h-3.5" />
                    ) : (
                      <EyeOff className="w-3.5 h-3.5 text-[#A59F95]" />
                    )}
                  </button>
                </div>
              </div>

              {/* Inline Commercial Rig Properties Inspector */}
              {isEditing && (
                <div className="px-2.5 pb-2.5 pt-2 border-t border-[#D8E0F7] bg-white/95 space-y-2 text-[10.5px]">
                  <div className="grid grid-cols-2 gap-1.5">
                    <label className="flex flex-col gap-0.5 text-[#66615B]">
                      <span>部件角色</span>
                      <select
                        value={part.role}
                        onChange={(e) => {
                          const nextRole = e.target.value as PartRole;
                          const nextMeta = PART_ROLE_META[nextRole];
                          onUpdatePart(part.id, {
                            role: nextRole,
                            followHead: nextMeta?.defaultFollowHead ?? part.followHead,
                          });
                        }}
                        className="rounded border border-[#DDD7CB] bg-[#FAF8F4] px-1.5 py-1 text-[10.5px] text-[#1A1917] outline-none focus:border-[#254EDB]"
                      >
                        {(Object.keys(PART_ROLE_META) as PartRole[]).map((roleKey) => (
                          <option key={roleKey} value={roleKey}>
                            {PART_ROLE_META[roleKey].label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="flex flex-col gap-0.5 text-[#66615B]">
                      <span>混合模式</span>
                      <select
                        value={part.blendMode || 'normal'}
                        onChange={(e) => {
                          const bm = e.target.value as 'normal' | 'multiply' | 'additive';
                          onUpdatePart(part.id, { blendMode: bm === 'normal' ? undefined : bm });
                        }}
                        className="rounded border border-[#DDD7CB] bg-[#FAF8F4] px-1.5 py-1 text-[10.5px] text-[#1A1917] outline-none focus:border-[#254EDB]"
                      >
                        <option value="normal">正常 Normal</option>
                        <option value="multiply">乘算 Multiply</option>
                        <option value="additive">加算 Additive</option>
                      </select>
                    </label>
                  </div>

                  <div className="flex items-center justify-between gap-2">
                    <label className="inline-flex items-center gap-1.5 text-[#2A2825] font-medium cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={Boolean(part.rigid)}
                        onChange={(e) =>
                          onUpdatePart(part.id, {
                            rigid: e.target.checked || undefined,
                            ...(e.target.checked ? { physicsWeight: 0, followHead: 0 } : {}),
                          })
                        }
                        className="accent-[#254EDB] rounded cursor-pointer"
                      />
                      <Lock className="w-3 h-3 text-[#254EDB]" />
                      <span>躯干刚体锁（防波浪扭曲）</span>
                    </label>
                  </div>

                  <div>
                    <div className="flex items-center justify-between text-[#66615B] mb-0.5">
                      <span>物理摆动权重</span>
                      <span className="font-mono-num text-[#1A1917]">{part.physicsWeight.toFixed(2)}</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={1}
                      step={0.05}
                      value={part.physicsWeight}
                      onChange={(e) => onUpdatePart(part.id, { physicsWeight: parseFloat(e.target.value) })}
                      className="w-full accent-[#254EDB] cursor-pointer h-1.5"
                    />
                  </div>

                  <div className="pt-1.5 border-t border-[#ECE7DD] space-y-1">
                    <div className="flex items-center justify-between text-[#66615B]">
                      <span>VTS 按键开关 (.exp3.json)</span>
                      {part.toggleParam && (
                        <button
                          type="button"
                          onClick={() =>
                            onUpdatePart(part.id, {
                              toggleParam: undefined,
                              toggleLabel: undefined,
                              toggleDefault: undefined,
                            })
                          }
                          className="text-[9.5px] text-[#DC2626] hover:underline cursor-pointer"
                        >
                          清除
                        </button>
                      )}
                    </div>
                    <div className="grid grid-cols-2 gap-1.5">
                      <input
                        type="text"
                        placeholder="参数ID 如 ParamToggleCloak"
                        value={part.toggleParam || ''}
                        onChange={(e) => {
                          const raw = e.target.value.trim();
                          onUpdatePart(part.id, {
                            toggleParam: raw || undefined,
                            toggleDefault: raw ? part.toggleDefault ?? 0 : undefined,
                          });
                        }}
                        className="rounded border border-[#DDD7CB] bg-[#FAF8F4] px-1.5 py-1 text-[10px] font-mono-num text-[#1A1917] outline-none focus:border-[#254EDB]"
                      />
                      <input
                        type="text"
                        placeholder="显示名 如 魔女斗篷"
                        value={part.toggleLabel || ''}
                        onChange={(e) =>
                          onUpdatePart(part.id, { toggleLabel: e.target.value || undefined })
                        }
                        className="rounded border border-[#DDD7CB] bg-[#FAF8F4] px-1.5 py-1 text-[10px] text-[#1A1917] outline-none focus:border-[#254EDB]"
                      />
                    </div>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </aside>
  );
};
