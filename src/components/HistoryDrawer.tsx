import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  X,
  History,
  Upload,
  Download,
  Archive,
  Trash2,
  Pencil,
  Check,
  Loader2,
  Search,
  Sparkles,
  Image as ImageIcon,
  Plus,
  FolderArchive,
} from 'lucide-react';
import type { AvatarModel, HistoryRecordMeta, UploadDraftRecord } from '../types/rig';
import { BUILTIN_PRESET_MODELS } from '../engine/defaultPreset';
import { formatBytes } from '../services/historyStorage';

interface HistoryDrawerProps {
  open: boolean;
  records: HistoryRecordMeta[];
  uploadDrafts: UploadDraftRecord[];
  activeModel: AvatarModel;
  isImporting: boolean;
  isExporting: boolean;
  isExportingAll: boolean;
  loadingRecordId: string | null;
  exportingRecordId: string | null;
  onClose: () => void;
  onSelectRecord: (id: string) => void;
  onSelectPreset: (presetId: string) => void;
  onRenameRecord: (id: string, nextName: string) => Promise<void>;
  onDeleteRecord: (id: string) => Promise<void>;
  onClearAll: () => Promise<void>;
  onExportCurrent: () => Promise<void>;
  onExportRecord: (id: string) => Promise<void>;
  onExportAll: () => Promise<void>;
  onImportFile: (file: File) => Promise<void>;
  onUseUploadDraft: (draft: UploadDraftRecord) => void;
  onDeleteUploadDraft: (id: string) => Promise<void>;
  onOpenCreator: () => void;
}

function formatRelativeTime(ts: number): string {
  if (!ts) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${min}`;
}

export const HistoryDrawer: React.FC<HistoryDrawerProps> = ({
  open,
  records,
  uploadDrafts,
  activeModel,
  isImporting,
  isExporting,
  isExportingAll,
  loadingRecordId,
  exportingRecordId,
  onClose,
  onSelectRecord,
  onSelectPreset,
  onRenameRecord,
  onDeleteRecord,
  onClearAll,
  onExportCurrent,
  onExportRecord,
  onExportAll,
  onImportFile,
  onUseUploadDraft,
  onDeleteUploadDraft,
  onOpenCreator,
}) => {
  const [query, setQuery] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const totalBytes = useMemo(
    () =>
      records.reduce((sum, r) => sum + (r.sizeBytes || 0), 0) +
      uploadDrafts.reduce((sum, d) => sum + (d.sizeBytes || 0), 0),
    [records, uploadDrafts]
  );

  const filteredRecords = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return records;
    return records.filter(
      (r) =>
        r.name.toLowerCase().includes(q) ||
        (r.modelNote && r.modelNote.toLowerCase().includes(q))
    );
  }, [records, query]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (editingId) {
          setEditingId(null);
          return;
        }
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, editingId, onClose]);

  if (!open) return null;

  const startRename = (rec: HistoryRecordMeta, e: React.MouseEvent) => {
    e.stopPropagation();
    setConfirmDeleteId(null);
    setEditingId(rec.id);
    setEditingName(rec.name);
  };

  const commitRename = async (id: string) => {
    const trimmed = editingName.trim();
    setEditingId(null);
    if (!trimmed) return;
    await onRenameRecord(id, trimmed);
  };

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
    const f = e.dataTransfer.files?.[0];
    if (f) {
      await onImportFile(f);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end bg-[#1A1917]/35 backdrop-blur-xs"
      onClick={onClose}
    >
      <div
        className="relative w-[440px] max-w-[94vw] h-full bg-[#FAF8F4] border-l border-[#DFD9CE] shadow-2xl flex flex-col text-[#1A1917]"
        onClick={(e) => e.stopPropagation()}
        onDragOver={(e) => {
          e.preventDefault();
          if (!isDragOver) setIsDragOver(true);
        }}
        onDragLeave={(e) => {
          if (e.currentTarget === e.target) setIsDragOver(false);
        }}
        onDrop={handleDrop}
      >
        {/* Drag-and-drop overlay */}
        {isDragOver && (
          <div className="pointer-events-none absolute inset-3 z-30 rounded-2xl border-2 border-dashed border-[#254EDB] bg-[#EEF2FD]/92 flex flex-col items-center justify-center gap-2 text-center p-6">
            <div className="w-12 h-12 rounded-xl bg-[#254EDB] text-white flex items-center justify-center shadow-sm">
              <FolderArchive className="w-6 h-6" />
            </div>
            <p className="text-sm font-bold text-[#1A1917]">松开即可导入 KomaRig 资产包</p>
            <p className="text-xs text-[#4C4843]">
              支持单个角色 _parts.zip 或批量历史备份 komarig_history_*.zip
            </p>
          </div>
        )}

        {/* Header */}
        <div className="px-5 py-4 border-b border-[#E5E0D6] bg-white flex items-center justify-between gap-3 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-8 h-8 rounded-lg bg-[#254EDB]/10 text-[#254EDB] flex items-center justify-center shrink-0">
              <History className="w-4 h-4" />
            </div>
            <div className="min-w-0">
              <h2 className="text-[14px] font-bold text-[#1A1917] leading-tight flex items-center gap-2">
                立绘历史记录
                <span className="rounded bg-[#F2EFE8] border border-[#E2DDD3] px-1.5 py-0.5 font-mono-num text-[10px] font-semibold text-[#5D5851]">
                  {records.length}
                </span>
              </h2>
              <p className="text-[11px] text-[#7A746C] mt-0.5 truncate">
                自动持久化到本地 · 刷新不丢失
                {totalBytes > 0 ? ` · 占用 ${formatBytes(totalBytes)}` : ''}
              </p>
            </div>
          </div>

          <button
            onClick={onClose}
            className="p-1.5 rounded-lg text-[#7A746C] hover:text-[#1A1917] hover:bg-[#EFECE4] transition cursor-pointer"
            title="关闭历史记录"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Import / Export Command Strip */}
        <div className="px-4 py-3 border-b border-[#E5E0D6] bg-[#F4F1EA]/75 flex items-center gap-2 shrink-0">
          <input
            ref={fileInputRef}
            type="file"
            accept=".psd,.zip,.json,application/zip,application/json"
            className="hidden"
            onChange={async (e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (f) await onImportFile(f);
            }}
          />

          <button
            onClick={() => fileInputRef.current?.click()}
            disabled={isImporting}
            className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg bg-[#254EDB] hover:bg-[#1D40BC] disabled:opacity-50 px-3 py-2 text-[11.5px] font-semibold text-white shadow-xs transition cursor-pointer"
            title="导入商业分件 PSD (.psd)、角色资产包 (.zip) 或历史备份包"
          >
            {isImporting ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Upload className="w-3.5 h-3.5" />
            )}
            导入资产包
          </button>

          <button
            onClick={onExportCurrent}
            disabled={isExporting}
            className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-[#DCD6C9] bg-white hover:border-[#1A1917]/30 disabled:opacity-50 px-3 py-2 text-[11.5px] font-medium text-[#2A2825] transition cursor-pointer"
            title="导出当前画板上的角色 (.zip)"
          >
            {isExporting ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Download className="w-3.5 h-3.5" />
            )}
            导出当前
          </button>

          <button
            onClick={onExportAll}
            disabled={isExportingAll || records.length === 0}
            className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-[#DCD6C9] bg-white hover:border-[#254EDB]/40 hover:text-[#254EDB] disabled:opacity-40 px-3 py-2 text-[11.5px] font-medium text-[#2A2825] transition cursor-pointer"
            title="将全部历史角色打包导出为一个便携备份 (.zip)"
          >
            {isExportingAll ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Archive className="w-3.5 h-3.5" />
            )}
            全部导出
          </button>
        </div>

        {/* Search Filter (when 4+ saved records) */}
        {records.length >= 4 && (
          <div className="px-4 pt-3 shrink-0">
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-[#9A9389] absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索历史角色名称..."
                className="w-full rounded-lg border border-[#DFD9CE] bg-white pl-8 pr-3 py-1.5 text-xs text-[#1A1917] placeholder:text-[#9E978D] focus:border-[#254EDB] focus:outline-none"
              />
            </div>
          </div>
        )}

        {/* Scrollable Content */}
        <div className="flex-1 overflow-y-auto atelier-scroll p-4 space-y-5">
          {/* SECTION 1: Saved Rigged Models */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <span className="text-[11px] font-semibold tracking-wider text-[#66615B]">
                已保存的角色 ({filteredRecords.length})
              </span>
              {records.length > 0 && (
                <button
                  onClick={() => {
                    onClose();
                    onOpenCreator();
                  }}
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-[#254EDB] hover:underline cursor-pointer"
                >
                  <Plus className="w-3 h-3" />
                  新建角色
                </button>
              )}
            </div>

            {records.length === 0 ? (
              <div className="rounded-xl border border-dashed border-[#D7D1C5] bg-white/80 p-5 text-center">
                <History className="w-8 h-8 text-[#C5BEB2] mx-auto mb-2" />
                <p className="text-xs font-semibold text-[#2A2825]">还没有保存过的自定义角色</p>
                <p className="text-[11px] text-[#7A746C] mt-1 leading-relaxed">
                  你上传并拆解的角色、以及导入的 .zip 资产包都会自动保存在这里，刷新页面后会自动恢复。
                </p>
                <div className="mt-3.5 flex items-center justify-center gap-2">
                  <button
                    onClick={() => {
                      onClose();
                      onOpenCreator();
                    }}
                    className="inline-flex items-center gap-1 rounded-lg bg-[#254EDB] hover:bg-[#1D40BC] px-3 py-1.5 text-[11.5px] font-semibold text-white transition cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    上传 / 新建立绘
                  </button>
                  <button
                    onClick={() => fileInputRef.current?.click()}
                    className="inline-flex items-center gap-1 rounded-lg border border-[#DCD6C9] bg-[#FAF8F4] hover:border-[#254EDB]/50 hover:text-[#254EDB] px-3 py-1.5 text-[11.5px] font-medium text-[#4C4843] transition cursor-pointer"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    导入 .psd / .zip
                  </button>
                </div>
              </div>
            ) : filteredRecords.length === 0 ? (
              <div className="rounded-xl border border-[#E5E0D6] bg-white p-4 text-center text-xs text-[#7A746C]">
                未找到匹配「{query}」的历史角色
              </div>
            ) : (
              <div className="space-y-2">
                {filteredRecords.map((rec) => {
                  const isActive = activeModel.id === rec.id;
                  const isLoading = loadingRecordId === rec.id;
                  const isExportingItem = exportingRecordId === rec.id;
                  const isEditing = editingId === rec.id;
                  const isConfirmDelete = confirmDeleteId === rec.id;

                  return (
                    <div
                      key={rec.id}
                      onClick={() => {
                        if (isEditing) return;
                        setConfirmDeleteId(null);
                        onSelectRecord(rec.id);
                      }}
                      className={`group rounded-xl border p-2.5 flex items-center gap-3 transition cursor-pointer ${
                        isActive
                          ? 'border-[#254EDB] bg-[#EEF2FD]/75 shadow-xs'
                          : 'border-[#E5E0D6] bg-white hover:border-[#C9C2B6]'
                      }`}
                    >
                      {/* Thumbnail */}
                      <div className="relative w-12 h-14 rounded-lg checker-thumb-light border border-[#DFD9CE] overflow-hidden shrink-0 flex items-center justify-center">
                        {rec.thumbnailUrl ? (
                          <img
                            src={rec.thumbnailUrl}
                            alt={rec.name}
                            className="w-full h-full object-contain"
                          />
                        ) : (
                          <ImageIcon className="w-4 h-4 text-[#BFB8AA]" />
                        )}
                        {isLoading && (
                          <div className="absolute inset-0 bg-white/75 flex items-center justify-center">
                            <Loader2 className="w-4 h-4 animate-spin text-[#254EDB]" />
                          </div>
                        )}
                      </div>

                      {/* Info */}
                      <div className="flex-1 min-w-0">
                        {isEditing ? (
                          <div
                            className="flex items-center gap-1"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <input
                              type="text"
                              autoFocus
                              value={editingName}
                              onChange={(e) => setEditingName(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') commitRename(rec.id);
                                if (e.key === 'Escape') setEditingId(null);
                              }}
                              className="flex-1 min-w-0 rounded border border-[#254EDB] bg-white px-2 py-0.5 text-xs text-[#1A1917] focus:outline-none"
                            />
                            <button
                              onClick={() => commitRename(rec.id)}
                              className="p-1 rounded bg-[#254EDB] text-white hover:bg-[#1D40BC] cursor-pointer"
                              title="保存名称"
                            >
                              <Check className="w-3 h-3" />
                            </button>
                            <button
                              onClick={() => setEditingId(null)}
                              className="p-1 rounded border border-[#DFD9CE] bg-white text-[#66615B] hover:text-[#1A1917] cursor-pointer"
                              title="取消"
                            >
                              <X className="w-3 h-3" />
                            </button>
                          </div>
                        ) : (
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span
                              className="text-[12.5px] font-semibold text-[#1A1917] truncate"
                              title={rec.name}
                            >
                              {rec.name}
                            </span>
                            {isActive && (
                              <span className="shrink-0 rounded bg-[#254EDB] px-1.5 py-0.5 text-[9.5px] font-semibold text-white leading-none">
                                当前
                              </span>
                            )}
                          </div>
                        )}

                        <div className="flex items-center flex-wrap gap-x-1.5 gap-y-0.5 mt-1 text-[10.5px] text-[#7A746C]">
                          <span
                            className={`rounded px-1.5 py-0.2 text-[9.5px] font-medium ${
                              rec.sourceType === 'imported'
                                ? 'bg-[#0D9488]/12 text-[#0F766E]'
                                : rec.createdWith === 'nano-banana-3'
                                ? 'bg-[#254EDB]/10 text-[#254EDB]'
                                : 'bg-[#EFECE4] text-[#5D5851]'
                            }`}
                          >
                            {rec.sourceType === 'imported'
                              ? '导入'
                              : rec.createdWith === 'nano-banana-3'
                              ? 'NB3'
                              : '本地'}
                          </span>
                          <span className="font-mono-num">{rec.partCount} 部件</span>
                          <span>·</span>
                          <span>{formatRelativeTime(rec.updatedAt || rec.createdAt)}</span>
                          {rec.sizeBytes > 0 && (
                            <>
                              <span>·</span>
                              <span className="font-mono-num">{formatBytes(rec.sizeBytes)}</span>
                            </>
                          )}
                        </div>
                      </div>

                      {/* Item Actions */}
                      {!isEditing && (
                        <div
                          className="flex items-center gap-0.5 shrink-0"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {isConfirmDelete ? (
                            <div className="flex items-center gap-1">
                              <button
                                onClick={async () => {
                                  setConfirmDeleteId(null);
                                  await onDeleteRecord(rec.id);
                                }}
                                className="rounded-md bg-[#E85D2A] hover:bg-[#C94B1D] px-2 py-1 text-[10.5px] font-semibold text-white transition cursor-pointer"
                              >
                                确认删除
                              </button>
                              <button
                                onClick={() => setConfirmDeleteId(null)}
                                className="rounded-md border border-[#DCD6C9] bg-white px-1.5 py-1 text-[10.5px] text-[#5D5851] hover:text-[#1A1917] cursor-pointer"
                              >
                                取消
                              </button>
                            </div>
                          ) : (
                            <>
                              <button
                                onClick={() => onExportRecord(rec.id)}
                                disabled={Boolean(exportingRecordId)}
                                title="导出此角色资产包 (.zip)"
                                className="p-1.5 rounded-md text-[#5D5851] hover:text-[#254EDB] hover:bg-white transition cursor-pointer disabled:opacity-40"
                              >
                                {isExportingItem ? (
                                  <Loader2 className="w-3.5 h-3.5 animate-spin text-[#254EDB]" />
                                ) : (
                                  <Download className="w-3.5 h-3.5" />
                                )}
                              </button>
                              <button
                                onClick={(e) => startRename(rec, e)}
                                title="重命名"
                                className="p-1.5 rounded-md text-[#5D5851] hover:text-[#1A1917] hover:bg-white transition cursor-pointer"
                              >
                                <Pencil className="w-3.5 h-3.5" />
                              </button>
                              <button
                                onClick={() => setConfirmDeleteId(rec.id)}
                                title="删除历史记录"
                                className="p-1.5 rounded-md text-[#7A746C] hover:text-[#E85D2A] hover:bg-white transition cursor-pointer"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* SECTION 2: Recently Uploaded Raw Source Illustrations */}
          {uploadDrafts.length > 0 && (
            <div>
              <div className="flex items-center justify-between mb-2">
                <span className="text-[11px] font-semibold tracking-wider text-[#66615B]">
                  最近上传的原图 ({uploadDrafts.length})
                </span>
                <span className="text-[10px] text-[#8C867D]">点击可重新拆件</span>
              </div>
              <div className="grid grid-cols-3 gap-2">
                {uploadDrafts.map((draft) => (
                  <div
                    key={draft.id}
                    onClick={() => onUseUploadDraft(draft)}
                    className="group relative rounded-xl border border-[#E5E0D6] bg-white hover:border-[#254EDB]/60 overflow-hidden transition cursor-pointer"
                  >
                    <div className="aspect-[4/5] checker-thumb-light flex items-center justify-center p-1.5">
                      <img
                        src={draft.thumbnailUrl}
                        alt={draft.name}
                        className="w-full h-full object-contain"
                      />
                    </div>
                    <div className="px-2 py-1.5 border-t border-[#ECE7DD] bg-white">
                      <div
                        className="text-[10.5px] font-medium text-[#1A1917] truncate"
                        title={draft.name}
                      >
                        {draft.name}
                      </div>
                      <div className="text-[9.5px] text-[#8C867D] font-mono-num">
                        {formatRelativeTime(draft.createdAt)}
                      </div>
                    </div>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        onDeleteUploadDraft(draft.id);
                      }}
                      title="移除该原图记录"
                      className="opacity-0 group-hover:opacity-100 absolute top-1.5 right-1.5 p-1 rounded-md bg-white/90 border border-[#E2DDD3] text-[#7A746C] hover:text-[#E85D2A] shadow-xs transition cursor-pointer"
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* SECTION 3: Built-in Demo Presets */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <span className="text-[11px] font-semibold tracking-wider text-[#66615B]">
                内置演示模型 ({BUILTIN_PRESET_MODELS.length})
              </span>
            </div>
            <div className="space-y-2">
              {BUILTIN_PRESET_MODELS.map((preset) => {
                const isPresetActive = activeModel.id === preset.id;
                return (
                  <div
                    key={preset.id}
                    onClick={() => onSelectPreset(preset.id)}
                    className={`rounded-xl border p-2.5 flex items-center gap-3 transition cursor-pointer ${
                      isPresetActive
                        ? 'border-[#254EDB] bg-[#EEF2FD]/75 shadow-xs'
                        : 'border-[#E5E0D6] bg-white hover:border-[#C9C2B6]'
                    }`}
                  >
                    <div className="w-12 h-14 rounded-lg checker-thumb-light border border-[#DFD9CE] overflow-hidden shrink-0 flex items-center justify-center">
                      <img
                        src={preset.sourceImageUrl}
                        alt={preset.name}
                        className="w-full h-full object-contain"
                      />
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <span className="text-[12.5px] font-semibold text-[#1A1917] truncate">
                          {preset.name}
                        </span>
                        {isPresetActive && (
                          <span className="shrink-0 rounded bg-[#254EDB] px-1.5 py-0.5 text-[9.5px] font-semibold text-white leading-none">
                            当前
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5 mt-1 text-[10.5px] text-[#7A746C]">
                        <span className="inline-flex items-center gap-0.5 rounded bg-[#254EDB]/10 px-1.5 py-0.2 text-[9.5px] font-medium text-[#254EDB]">
                          <Sparkles className="w-2.5 h-2.5" />
                          内置示例
                        </span>
                        <span className="font-mono-num">{preset.parts.length} 部件</span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="px-4 py-2.5 border-t border-[#E5E0D6] bg-white flex items-center justify-between gap-2 text-[11px] text-[#7A746C] shrink-0">
          <span className="truncate">支持拖拽商业 .psd 或 .zip 资产包到此面板快速导入</span>
          {records.length > 0 &&
            (confirmClearAll ? (
              <div className="flex items-center gap-1 shrink-0">
                <button
                  onClick={async () => {
                    setConfirmClearAll(false);
                    await onClearAll();
                  }}
                  className="rounded bg-[#E85D2A] hover:bg-[#C94B1D] px-2 py-0.5 text-[10.5px] font-semibold text-white cursor-pointer"
                >
                  确认清空
                </button>
                <button
                  onClick={() => setConfirmClearAll(false)}
                  className="rounded border border-[#DFD9CE] px-1.5 py-0.5 text-[10.5px] text-[#5D5851] cursor-pointer"
                >
                  取消
                </button>
              </div>
            ) : (
              <button
                onClick={() => setConfirmClearAll(true)}
                className="shrink-0 text-[11px] text-[#8C867D] hover:text-[#E85D2A] transition cursor-pointer"
              >
                清空历史
              </button>
            ))}
        </div>
      </div>
    </div>
  );
};
