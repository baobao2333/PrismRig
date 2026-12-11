import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  X,
  Sparkles,
  Upload,
  Wand2,
  Layers,
  CheckCircle2,
  Loader2,
  AlertCircle,
  Cpu,
  KeyRound,
  Image as ImageIcon,
  ArrowRight,
  ClipboardPaste,
  Copy,
  Square,
} from 'lucide-react';
import type { AvatarLandmarks, AvatarModel, RectNorm, RigPart, UploadDraftRecord } from '../types/rig';
import { CHARACTER_PROMPT_PRESETS } from '../engine/presets';
import { BUILTIN_PRESET_MODELS } from '../engine/defaultPreset';
import {
  decomposeCharacterStreamApi,
  detectLandmarksApi,
  generateCharacterApi,
  regeneratePartApi,
  removeBackgroundApi,
} from '../services/api';
import { localSmartDecompose } from '../engine/localDecomposer';
import {
  type HeadRoiCrop,
  buildHeadRoiCrop,
  buildRegistrationRetryInstruction,
  compositeRoiPartToFullCanvas,
  computeNearestAspectRatio,
  isHeadRoiRole,
  mapFullLandmarksToRoi,
  mapRoiLandmarksToFull,
  shouldUseHeadRoi,
  validatePartRegistration,
} from '../utils/partRegistration';

interface CreatorModalProps {
  open: boolean;
  hasPostProcessKey: boolean;
  hasImageGenReady: boolean;
  disableEsc?: boolean;
  uploadDrafts?: UploadDraftRecord[];
  initialDraft?: UploadDraftRecord | null;
  onClose: () => void;
  onOpenSettings: () => void;
  onModelReady: (model: AvatarModel) => void;
  onModelCreated?: (model: AvatarModel) => void;
  onDraftSaved?: (draft: { imageUrl: string; name: string; width: number; height: number }) => void;
  onImportBundleFile?: (file: File) => Promise<void>;
}

type InputTab = 'upload' | 'generate';
type EngineMode = 'full-parts' | 'local-smart';

export const CreatorModal: React.FC<CreatorModalProps> = ({
  open,
  hasPostProcessKey,
  hasImageGenReady,
  disableEsc = false,
  uploadDrafts = [],
  initialDraft = null,
  onClose,
  onOpenSettings,
  onModelReady,
  onModelCreated,
  onDraftSaved,
  onImportBundleFile,
}) => {
  const [tab, setTab] = useState<InputTab>('upload');
  const [prompt, setPrompt] = useState(CHARACTER_PROMPT_PRESETS[0].prompt);
  const [characterName, setCharacterName] = useState('');
  const [imageSize, setImageSize] = useState<'1K' | '2K'>('1K');
  const [aspectRatio, setAspectRatio] = useState<'3:4' | '1:1'>('3:4');

  const [sourceImageUrl, setSourceImageUrl] = useState<string | null>(null);
  const [sourceDims, setSourceDims] = useState<{ w: number; h: number }>({ w: 864, h: 1152 });
  const [removeBgFirst, setRemoveBgFirst] = useState(true);
  const [engineMode, setEngineMode] = useState<EngineMode>(
    hasPostProcessKey ? 'full-parts' : 'local-smart'
  );

  useEffect(() => {
    if (hasPostProcessKey && engineMode === 'local-smart') {
      setEngineMode('full-parts');
    }
  }, [hasPostProcessKey]);

  const [isGenerating, setIsGenerating] = useState(false);
  const [isDecomposing, setIsDecomposing] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [progress, setProgress] = useState<{
    step: number;
    total: number;
    message: string;
  } | null>(null);

  const [streamedParts, setStreamedParts] = useState<RigPart[]>([]);
  const [completedModel, setCompletedModel] = useState<AvatarModel | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const [copiedError, setCopiedError] = useState(false);

  const inspectImageMeta = useCallback(
    (url: string, onLoaded?: (dims: { w: number; h: number }) => void) => {
      const img = new Image();
      img.onload = () => {
        const w = img.naturalWidth || 864;
        const h = img.naturalHeight || 1152;
        setSourceDims({ w, h });
        onLoaded?.({ w, h });
        // Detect whether corners are already transparent so `removeBgFirst` defaults smartly
        try {
          const c = document.createElement('canvas');
          c.width = 16;
          c.height = 16;
          const ctx = c.getContext('2d');
          if (ctx) {
            ctx.drawImage(img, 0, 0, 16, 16);
            const d = ctx.getImageData(0, 0, 16, 16).data;
            const corners = [0, 15, 15 * 16, 15 * 16 + 15];
            const transparentCorners = corners.filter((i) => d[i * 4 + 3] < 40).length;
            setRemoveBgFirst(transparentCorners < 3);
          }
        } catch {
          // ignore canvas taint errors
        }
      };
      img.onerror = () => setErrorMsg('无法读取立绘尺寸，请检查图片文件。');
      img.src = url;
    },
    []
  );

  // Hydrate selected draft when opened from HistoryDrawer
  useEffect(() => {
    if (open && initialDraft) {
      setTab('upload');
      setSourceImageUrl(initialDraft.imageUrl);
      setSourceDims({ w: initialDraft.width, h: initialDraft.height });
      setCharacterName(initialDraft.name);
      setCompletedModel(null);
      setStreamedParts([]);
      setProgress(null);
      setErrorMsg(null);
      inspectImageMeta(initialDraft.imageUrl);
    }
  }, [open, initialDraft, inspectImageMeta]);

  const handleFile = useCallback(
    (file: File, fallbackName?: string) => {
      const lower = file.name.toLowerCase();
      if ((lower.endsWith('.zip') || lower.endsWith('.json') || lower.endsWith('.psd')) && onImportBundleFile) {
        onImportBundleFile(file).then(() => onClose()).catch((err: any) => {
          setErrorMsg(err?.message || '导入资产包失败');
        });
        return;
      }
      if (!file.type.startsWith('image/')) {
        setErrorMsg('请上传 PNG、JPG、WebP 人物插画，或拖入商业分件 .psd / KomaRig .zip 资产包。');
        return;
      }
      if (file.size > 15 * 1024 * 1024) {
        setErrorMsg('图片体积超过 15MB 上限，请压缩或裁剪后再上传。');
        return;
      }
      setErrorMsg(null);
      setCompletedModel(null);
      setStreamedParts([]);
      const resolvedName =
        (file.name ? file.name.replace(/\.[^.]+$/, '') : '') || fallbackName || '剪贴板立绘';
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = String(reader.result);
        setSourceImageUrl(dataUrl);
        setCharacterName((curr) => curr || resolvedName);
        inspectImageMeta(dataUrl, (dims) => {
          onDraftSaved?.({
            imageUrl: dataUrl,
            name: resolvedName,
            width: dims.w,
            height: dims.h,
          });
        });
      };
      reader.readAsDataURL(file);
    },
    [inspectImageMeta, onClose, onDraftSaved, onImportBundleFile]
  );

  // Support Ctrl+V / Cmd+V image paste anywhere while CreatorModal is open
  useEffect(() => {
    if (!open) return;
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) {
            e.preventDefault();
            setTab('upload');
            handleFile(file, '剪贴板立绘');
            return;
          }
        }
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [open, handleFile]);

  // Support ESC key to close modal (yields when a higher modal like ApiSettingsModal is open)
  useEffect(() => {
    if (!open || disableEsc) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        abortRef.current?.abort();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, disableEsc, onClose]);

  if (!open) return null;

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    const f = e.dataTransfer.files?.[0];
    if (f) handleFile(f);
  };

  const handleGenerateCharacter = async () => {
    if (!hasImageGenReady) {
      setErrorMsg('请先在「API 设置」中配置 codex-imagegen 生图渠道：登录本机 Codex CLI，或填写 HTTP API Key。');
      return;
    }
    if (!prompt.trim()) {
      setErrorMsg('请输入人物角色描述提示词。');
      return;
    }
    setErrorMsg(null);
    setIsGenerating(true);
    setCompletedModel(null);
    setStreamedParts([]);
    try {
      const res = await generateCharacterApi({
        prompt: prompt.trim(),
        aspectRatio,
        imageSize,
      });
      const resolvedName = characterName.trim() || 'Codex 立绘';
      setSourceImageUrl(res.imageUrl);
      if (!characterName.trim()) {
        setCharacterName(resolvedName);
      }
      inspectImageMeta(res.imageUrl, (dims) => {
        onDraftSaved?.({
          imageUrl: res.imageUrl,
          name: resolvedName,
          width: dims.w,
          height: dims.h,
        });
      });
    } catch (err: any) {
      setErrorMsg(err?.message || '生成失败');
    } finally {
      setIsGenerating(false);
    }
  };

  const handleStartDecompose = async () => {
    if (!sourceImageUrl) {
      setErrorMsg('请先上传人物图片或使用 codex-imagegen 生成角色立绘。');
      return;
    }
    setErrorMsg(null);
    setIsDecomposing(true);
    setStreamedParts([]);
    setCompletedModel(null);

    const displayName = characterName.trim() || '自定义 Live2D 虚拟形象';

    try {
      if (engineMode === 'local-smart') {
        setProgress({ step: 1, total: 3, message: '正在分析图像轮廓与透明背景预处理...' });
        await new Promise((r) => setTimeout(r, 180));
        setProgress({ step: 2, total: 3, message: '正在按面部/头发/身体结构切分 Live2D 部件并绑定物理骨骼...' });
        const model = await localSmartDecompose(sourceImageUrl, displayName);
        setStreamedParts(model.parts);
        setProgress({ step: 3, total: 3, message: `本地智能拆件完成！共生成 ${model.parts.length} 个可动图层。` });
        setCompletedModel(model);
        onModelCreated?.(model);
        return;
      }

      if (!hasPostProcessKey) {
        throw new Error('所选的 Nano Banana 3 AI 拆件需要配置后处理渠道的 API Key（或切换为「本地快速智能拆件」免 Key 体验）。');
      }

      if (removeBgFirst && !hasImageGenReady) {
        throw new Error('已启用透明抠图，请先配置 codex-imagegen 生图渠道，或取消「先用 codex-imagegen 透明抠图」。');
      }

      const controller = new AbortController();
      abortRef.current = controller;

      const totalSteps = 12;
      let workingImage = sourceImageUrl;
      let workingDims = sourceDims;

      if (removeBgFirst) {
        setProgress({
          step: 0,
          total: totalSteps,
          message: '正在使用 codex-imagegen 透明抠图预处理立绘...',
        });
        const bgRes = await removeBackgroundApi(
          { imageUrl: sourceImageUrl, imageSize },
          controller.signal
        );
        workingImage = bgRes.imageUrl;
        const cleanImg = new Image();
        cleanImg.src = workingImage;
        await cleanImg.decode();
        controller.signal.throwIfAborted();
        if (cleanImg.naturalWidth > 0 && cleanImg.naturalHeight > 0) {
          workingDims = { w: cleanImg.naturalWidth, h: cleanImg.naturalHeight };
          setSourceDims(workingDims);
        }
      }

      // Measure actual working dimensions & aspect ratio
      const fullAspectRatio = computeNearestAspectRatio(workingDims.w, workingDims.h);

      // Step 1: Detect landmarks upfront so full-body / small-head images can automatically
      // extract facial layers in a strictly 1:1 Head ROI crop (preventing AI zoom/recenter drift).
      setProgress({
        step: 1,
        total: totalSteps,
        message: '正在分析人物面部与骨骼锚点（双眼、嘴部、颈部、发根）...',
      });

      let detectedLandmarks: AvatarLandmarks | undefined;
      let detectedHasTwinTails: boolean | undefined;
      let headRoiCrop: HeadRoiCrop | null = null;
      let roiLandmarks: AvatarLandmarks | undefined;

      try {
        const lmRes = await detectLandmarksApi({ imageUrl: workingImage }, controller.signal);
        detectedLandmarks = lmRes.landmarks;
        detectedHasTwinTails = lmRes.hasTwinTails;

        if (shouldUseHeadRoi(lmRes.landmarks, Boolean(lmRes.isFallback))) {
          setProgress({
            step: 1,
            total: totalSteps,
            message: '检测到全身小头构图，正在构建 1:1 头部特写对齐区域并精修五官锚点...',
          });
          headRoiCrop = await buildHeadRoiCrop(workingImage, lmRes.landmarks);

          // Best-effort second landmark pass on the zoomed 1:1 head ROI for crisp eye/mouth accuracy
          try {
            const roiLmRes = await detectLandmarksApi(
              { imageUrl: headRoiCrop.roiImageUrl },
              controller.signal
            );
            if (!roiLmRes.isFallback && roiLmRes.landmarks) {
              roiLandmarks = roiLmRes.landmarks;
              detectedLandmarks = mapRoiLandmarksToFull(
                roiLmRes.landmarks,
                headRoiCrop.roiBox,
                lmRes.landmarks
              );
            }
          } catch {
            // Keep full-image landmarks if ROI refinement call fails
          }
          if (!roiLandmarks && detectedLandmarks) {
            roiLandmarks = mapFullLandmarksToRoi(detectedLandmarks, headRoiCrop.roiBox);
          }
        }
      } catch (lmErr: any) {
        if (lmErr?.name === 'AbortError') throw lmErr;
        // Let /api/decompose run its built-in landmark detection fallback
      }

      const fullW = headRoiCrop?.fullWidth || workingDims.w || 1024;
      const fullH = headRoiCrop?.fullHeight || workingDims.h || 1536;
      const roiCompositePromises = new Map<string, Promise<string>>();

      const resolvePartImage = (part: RigPart, roiBox?: RectNorm): Promise<string> => {
        if (!roiBox) return Promise.resolve(part.imageUrl);
        const cacheKey = `${part.id}::${part.imageUrl.slice(-48)}`;
        const existing = roiCompositePromises.get(cacheKey);
        if (existing) return existing;
        const p = compositeRoiPartToFullCanvas(part.imageUrl, roiBox, fullW, fullH);
        roiCompositePromises.set(cacheKey, p);
        return p;
      };

      const upsertStreamedPart = (part: RigPart) => {
        setStreamedParts((prev) => {
          const idx = prev.findIndex((p) => p.id === part.id);
          if (idx >= 0) {
            const copy = [...prev];
            copy[idx] = part;
            return copy;
          }
          return [...prev, part];
        });
      };

      const result = await decomposeCharacterStreamApi(
        {
          imageUrl: workingImage,
          mode: engineMode,
          imageSize,
          removeBgFirst: false,
          aspectRatio: fullAspectRatio,
          precomputedLandmarks: detectedLandmarks,
          precomputedHasTwinTails: detectedHasTwinTails,
          headRoi: headRoiCrop
            ? {
                imageUrl: headRoiCrop.roiImageUrl,
                box: headRoiCrop.roiBox,
                landmarks: roiLandmarks,
              }
            : undefined,
        },
        (ev) => {
          if (ev.step !== undefined && ev.totalSteps) {
            setProgress({
              step: ev.step,
              total: ev.totalSteps,
              message: ev.message || '处理中...',
            });
          }
          if (ev.part) {
            const incomingPart = ev.part;
            const incomingRoiBox = ev.roiBox;
            if (incomingRoiBox) {
              void resolvePartImage(incomingPart, incomingRoiBox)
                .then((fullCanvasUrl) => {
                  upsertStreamedPart({ ...incomingPart, imageUrl: fullCanvasUrl });
                })
                .catch(() => {
                  upsertStreamedPart(incomingPart);
                });
            } else {
              upsertStreamedPart(incomingPart);
            }
          }
        },
        controller.signal
      );

      const finalLandmarks = (detectedLandmarks || result.landmarks) as AvatarLandmarks;
      const partRoiBoxes = result.partRoiBoxes || {};

      // Composite all ROI-extracted parts back onto full canvas first
      const compositedParts: RigPart[] = await Promise.all(
        result.parts.map(async (part) => {
          const roiBox = partRoiBoxes[part.id];
          if (!roiBox) return part;
          const fullCanvasUrl = await resolvePartImage(part, roiBox);
          return { ...part, imageUrl: fullCanvasUrl };
        })
      );

      // Step 3: Registration BBox sanity check + at most 1 automatic retry for any misaligned/zoomed part
      const verifiedParts: RigPart[] = [];
      let retriedCount = 0;

      for (const part of compositedParts) {
        const check = await validatePartRegistration(part.imageUrl, part.role, finalLandmarks);
        if (check.ok) {
          verifiedParts.push({ ...part, alignmentWarning: undefined });
          continue;
        }

        // Automatically retry once with corrective registration instruction (and 1:1 Head ROI if facial role)
        retriedCount++;
        setProgress({
          step: totalSteps,
          total: totalSteps,
          message: `检测到「${part.name}」对齐偏差（${check.reason || '比例异常'}），正在自动校正重绘 (${retriedCount})...`,
        });

        try {
          let retryRoi = headRoiCrop;
          if (!retryRoi && isHeadRoiRole(part.role) && shouldUseHeadRoi(finalLandmarks, false)) {
            retryRoi = await buildHeadRoiCrop(workingImage, finalLandmarks);
          }

          const useRoiForRetry = Boolean(retryRoi && isHeadRoiRole(part.role));
          const customInstruction = buildRegistrationRetryInstruction(part.role, check);

          const retryRes = await regeneratePartApi(
            {
              sourceImageUrl: useRoiForRetry ? retryRoi!.roiImageUrl : workingImage,
              role: part.role,
              landmarks: useRoiForRetry
                ? mapFullLandmarksToRoi(finalLandmarks, retryRoi!.roiBox)
                : finalLandmarks,
              customInstruction,
              imageSize,
              aspectRatio: useRoiForRetry ? '1:1' : fullAspectRatio,
            },
            controller.signal
          );

          const retryFullUrl = useRoiForRetry
            ? await compositeRoiPartToFullCanvas(
                retryRes.part.imageUrl,
                retryRoi!.roiBox,
                fullW,
                fullH
              )
            : retryRes.part.imageUrl;

          const retryCheck = await validatePartRegistration(
            retryFullUrl,
            part.role,
            finalLandmarks
          );

          const useRetry = retryCheck.ok || retryCheck.score < check.score;
          const chosenUrl = useRetry ? retryFullUrl : part.imageUrl;
          const chosenCheck = useRetry ? retryCheck : check;
          const finalPart: RigPart = {
            ...part,
            imageUrl: chosenUrl,
            alignmentWarning: chosenCheck.ok ? undefined : chosenCheck.reason,
          };
          verifiedParts.push(finalPart);
          upsertStreamedPart(finalPart);
        } catch (retryErr: any) {
          if (retryErr?.name === 'AbortError') throw retryErr;
          verifiedParts.push({
            ...part,
            alignmentWarning: check.reason,
          });
        }
      }

      const warnedCount = verifiedParts.filter((p) => p.alignmentWarning).length;
      setProgress({
        step: totalSteps,
        total: totalSteps,
        message:
          warnedCount > 0
            ? `拆件完成（${warnedCount} 个部件仍建议在图层栏手动点重绘）`
            : retriedCount > 0
            ? `拆件与自动对齐校正完成！共生成 ${verifiedParts.length} 个像素对齐图层。`
            : `拆件与自动绑骨完成！共生成 ${verifiedParts.length} 个透明 RGBA Live2D 图层。`,
      });

      const finalSourceUrl = result.cleanSourceUrl || workingImage;
      const newModel: AvatarModel = {
        id: `nb3-${Date.now()}`,
        name: displayName,
        sourceImageUrl: finalSourceUrl,
        width: fullW,
        height: fullH,
        parts: verifiedParts,
        landmarks: finalLandmarks,
        createdWith: 'nano-banana-3',
        createdAt: Date.now(),
        modelNote: `由 Nano Banana 3 (原生多层精细拆解${headRoiCrop ? ' · 头部特写对齐' : ''}) 拆解生成`,
      };
      setStreamedParts(verifiedParts);
      setCompletedModel(newModel);
      onModelCreated?.(newModel);
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        setProgress(null);
        setErrorMsg('已手动中止本次拆件任务。');
      } else {
        setErrorMsg(err?.message || '拆件失败');
      }
    } finally {
      abortRef.current = null;
      setIsDecomposing(false);
    }
  };

  const handleAbortDecompose = () => {
    abortRef.current?.abort();
  };

  const handleCloseModal = () => {
    abortRef.current?.abort();
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#1A1917]/45 backdrop-blur-sm p-4"
      onClick={() => {
        if (!isDecomposing && !isGenerating) handleCloseModal();
      }}
    >
      <div
        className="relative w-full max-w-5xl max-h-[90vh] rounded-2xl border border-[#DFD9CE] bg-[#FAF8F4] shadow-2xl flex flex-col overflow-hidden text-[#1A1917]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-[#E5E0D6] bg-white">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-[#254EDB] text-white flex items-center justify-center shadow-xs">
              <Sparkles className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-[15px] font-bold text-[#1A1917]">
                角色生成 &amp; Live2D 自动拆件工坊
              </h2>
              <div className="my-1 flex flex-wrap gap-1.5 text-[10px] font-mono-num font-semibold text-[#254EDB]">
                <span className="rounded bg-[#254EDB]/10 px-1.5 py-0.5">codex-imagegen · 生成/前处理</span>
                <span className="rounded bg-[#254EDB]/10 px-1.5 py-0.5">nano-banana-3-layer-decomposition · 后处理拆件</span>
              </div>
              <p className="text-xs text-[#6D675F] mt-0.5">
                上传本地人物插画或输入描述生成透明立绘，自动拆解为像素对齐的 RGBA 部件并绑定 Live2D 物理骨骼
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              onClick={onOpenSettings}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-medium transition cursor-pointer ${
                hasImageGenReady && hasPostProcessKey
                  ? 'border-[#1F8A5B]/35 bg-[#1F8A5B]/10 text-[#166A45] hover:bg-[#1F8A5B]/15'
                  : 'border-[#E85D2A]/35 bg-[#E85D2A]/10 text-[#C2471B] hover:bg-[#E85D2A]/15'
              }`}
            >
              <KeyRound className="w-3.5 h-3.5" />
              {hasImageGenReady && hasPostProcessKey ? '双引擎就绪' : 'API 设置'}
            </button>
            <button
              onClick={handleCloseModal}
              className="p-2 rounded-lg text-[#7A746C] hover:text-[#1A1917] hover:bg-[#EFECE4] transition cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto atelier-scroll p-6 grid grid-cols-1 lg:grid-cols-[1.08fr_0.92fr] gap-6">
          {/* LEFT COLUMN */}
          <div className="space-y-5">
            {/* Step 01 */}
            <div>
              <div className="flex items-center justify-between mb-2.5">
                <span className="text-xs font-bold tracking-wider text-[#1A1917] flex items-center gap-1.5">
                  <span className="font-mono-num text-[#E85D2A]">01</span>
                  选择人物立绘来源
                </span>
                <div className="inline-flex rounded-lg bg-[#EAE5DC] p-0.5">
                  <button
                    onClick={() => setTab('upload')}
                    className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-medium transition cursor-pointer ${
                      tab === 'upload'
                        ? 'bg-white text-[#1A1917] shadow-xs font-semibold'
                        : 'text-[#66615B] hover:text-[#1A1917]'
                    }`}
                  >
                    <Upload className="w-3.5 h-3.5" />
                    上传人物图片
                  </button>
                  <button
                    onClick={() => setTab('generate')}
                    className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-medium transition cursor-pointer ${
                      tab === 'generate'
                        ? 'bg-white text-[#1A1917] shadow-xs font-semibold'
                        : 'text-[#66615B] hover:text-[#1A1917]'
                    }`}
                  >
                    <Wand2 className="w-3.5 h-3.5" />
                    描述生成立绘
                  </button>
                </div>
              </div>

              {tab === 'upload' ? (
                <div
                  onDragOver={(e) => e.preventDefault()}
                  onDrop={handleDrop}
                  onClick={() => fileInputRef.current?.click()}
                  className="rounded-xl border-2 border-dashed border-[#D3CCB8] hover:border-[#254EDB] bg-white p-6 text-center transition cursor-pointer group"
                >
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp,.psd,.zip,.json"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      e.target.value = '';
                      if (f) handleFile(f);
                    }}
                  />
                  <div className="w-11 h-11 mx-auto rounded-xl bg-[#254EDB]/10 text-[#254EDB] flex items-center justify-center mb-3 group-hover:scale-105 transition">
                    <ImageIcon className="w-5 h-5" />
                  </div>
                  <p className="text-sm font-semibold text-[#1A1917]">
                    拖拽人物立绘到这里、点击选择，或直接粘贴图片
                  </p>
                  <p className="text-xs text-[#7A746C] mt-1 flex items-center justify-center gap-1.5 flex-wrap">
                    <span>支持 PNG / JPG / WebP（也支持直导商业分件 .psd 或 .zip 资产包），截图可按</span>
                    <kbd className="inline-flex items-center gap-1 rounded border border-[#D7D1C5] bg-[#F5F2EB] px-1.5 py-0.5 font-mono-num text-[10.5px] font-semibold text-[#2A2825]">
                      <ClipboardPaste className="w-3 h-3 text-[#254EDB]" />
                      Ctrl+V / ⌘V
                    </kbd>
                    <span>粘贴</span>
                  </p>
                  <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
                    {BUILTIN_PRESET_MODELS.map((preset) => {
                      const shortName = preset.name.replace(/\s*\([^)]*\)\s*$/, '');
                      return (
                        <button
                          key={preset.id}
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setSourceImageUrl(preset.sourceImageUrl);
                            setSourceDims({ w: preset.width, h: preset.height });
                            setRemoveBgFirst(false);
                            setCharacterName(shortName);
                          }}
                          className="rounded-lg border border-[#DCD6C9] bg-[#FAF8F4] hover:border-[#254EDB]/50 hover:text-[#254EDB] px-3 py-1 text-[11px] font-medium text-[#4C4843] transition cursor-pointer"
                        >
                          载入示例：{shortName}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : (
                <div className="rounded-xl border border-[#E5E0D6] bg-white p-4 space-y-3">
                  <div className="flex flex-wrap gap-1.5">
                    {CHARACTER_PROMPT_PRESETS.map((p) => (
                      <button
                        key={p.title}
                        onClick={() => {
                          setPrompt(p.prompt);
                          setCharacterName(p.title);
                        }}
                        className="rounded-md border border-[#E2DDD3] bg-[#FAF8F4] hover:border-[#254EDB]/50 hover:bg-[#254EDB]/5 hover:text-[#254EDB] px-2.5 py-1 text-[11px] font-medium text-[#4C4843] transition cursor-pointer"
                      >
                        {p.title}
                      </button>
                    ))}
                  </div>

                  <textarea
                    value={prompt}
                    onChange={(e) => setPrompt(e.target.value)}
                    rows={4}
                    placeholder="描述你想要的二次元 / Live2D 虚拟角色（发型、瞳色、服装、风格）..."
                    className="w-full rounded-lg border border-[#DFD9CE] bg-[#FAF8F4] px-3 py-2.5 text-xs leading-relaxed text-[#1A1917] placeholder:text-[#9E978D] focus:border-[#254EDB] focus:bg-white focus:outline-none resize-none"
                  />

                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-xs">
                      <select
                        value={aspectRatio}
                        onChange={(e) => setAspectRatio(e.target.value as '3:4' | '1:1')}
                        className="rounded-lg border border-[#DFD9CE] bg-[#FAF8F4] px-2.5 py-1.5 text-xs text-[#2A2825]"
                      >
                        <option value="3:4">3:4 半身立绘</option>
                        <option value="1:1">1:1 头像/胸像</option>
                      </select>
                      <select
                        value={imageSize}
                        onChange={(e) => setImageSize(e.target.value as '1K' | '2K')}
                        className="rounded-lg border border-[#DFD9CE] bg-[#FAF8F4] px-2.5 py-1.5 text-xs text-[#2A2825]"
                      >
                        <option value="1K">1K 分辨率</option>
                        <option value="2K">2K 高清</option>
                      </select>
                    </div>

                    <button
                      onClick={handleGenerateCharacter}
                      disabled={isGenerating}
                      className="inline-flex items-center gap-1.5 rounded-lg bg-[#254EDB] hover:bg-[#1D40BC] disabled:opacity-50 px-4 py-2 text-xs font-semibold text-white shadow-xs transition cursor-pointer"
                    >
                      {isGenerating ? (
                        <>
                          <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          codex-imagegen 生成中...
                        </>
                      ) : (
                        <>
                          <Sparkles className="w-3.5 h-3.5" />
                          生成透明底立绘
                        </>
                      )}
                    </button>
                  </div>
                </div>
              )}

              {tab === 'upload' && uploadDrafts.length > 0 && (
                <div className="mt-2.5 rounded-xl border border-[#E5E0D6] bg-white px-3 py-2">
                  <div className="flex items-center justify-between mb-1.5">
                    <span className="text-[11px] font-semibold text-[#5D5851]">
                      最近上传的立绘（刷新自动保留）
                    </span>
                    <span className="text-[10px] text-[#8C867D] font-mono-num">
                      {uploadDrafts.length} 张 · 点击快速载入
                    </span>
                  </div>
                  <div className="flex items-center gap-2 overflow-x-auto atelier-scroll pb-0.5">
                    {uploadDrafts.map((draft) => {
                      const isSelected = sourceImageUrl === draft.imageUrl;
                      return (
                        <button
                          key={draft.id}
                          type="button"
                          onClick={() => {
                            setSourceImageUrl(draft.imageUrl);
                            setSourceDims({ w: draft.width, h: draft.height });
                            setCharacterName(draft.name);
                            setCompletedModel(null);
                            setStreamedParts([]);
                            setErrorMsg(null);
                            inspectImageMeta(draft.imageUrl);
                          }}
                          title={`${draft.name} (${draft.width}×${draft.height})`}
                          className={`group shrink-0 w-[66px] rounded-lg border p-1 text-left transition cursor-pointer ${
                            isSelected
                              ? 'border-[#254EDB] bg-[#EEF2FD]'
                              : 'border-[#E5E0D6] bg-[#FAF8F4] hover:border-[#254EDB]/50'
                          }`}
                        >
                          <div className="w-full h-12 rounded checker-thumb-light flex items-center justify-center overflow-hidden">
                            <img
                              src={draft.thumbnailUrl}
                              alt={draft.name}
                              className="w-full h-full object-contain"
                            />
                          </div>
                          <div className="mt-1 text-[10px] text-[#3B3834] truncate">
                            {draft.name}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              <div className="mt-3 flex flex-wrap items-center gap-3">
                <input
                  type="text"
                  value={characterName}
                  onChange={(e) => setCharacterName(e.target.value)}
                  placeholder="角色名称（可选）"
                  className="flex-1 rounded-lg border border-[#DFD9CE] bg-white px-3 py-1.5 text-xs text-[#1A1917] placeholder:text-[#9E978D] focus:border-[#254EDB] focus:outline-none"
                />
                {sourceImageUrl && engineMode !== 'local-smart' && (
                  <label className="inline-flex items-center gap-1.5 text-xs text-[#4C4843] cursor-pointer select-none shrink-0">
                    <input
                      type="checkbox"
                      checked={removeBgFirst}
                      onChange={(e) => setRemoveBgFirst(e.target.checked)}
                      className="accent-[#254EDB] rounded"
                    />
                    先用 codex-imagegen 透明抠图
                  </label>
                )}
              </div>
            </div>

            {/* Step 02 */}
            <div>
              <span className="text-xs font-bold tracking-wider text-[#1A1917] flex items-center gap-1.5 mb-2.5">
                <span className="font-mono-num text-[#E85D2A]">02</span>
                选择 Live2D 拆件模式
              </span>
              <div className="grid grid-cols-1 gap-2">
                {[
                  {
                    id: 'full-parts' as EngineMode,
                    title: 'Nano Banana 3 自动拆件（12 层完整 Live2D）',
                    badge: '推荐 · 并行 4 次',
                    desc: '并行调用 nano-banana-3-layer-decomposition 一次拆出全身结构（后发/双马尾/身体/前刘海）与 1:1 头部精细五官（纯净脸基/左右眼/眉毛/嘴）+ 闭眼/张嘴差分，自动像素对齐校验。',
                    needsKey: true,
                  },
                  {
                    id: 'local-smart' as EngineMode,
                    title: '本地轮廓快速拆件（免 API Key 基础预览）',
                    badge: '免 API Key',
                    desc: '自动识别人物轮廓与颈部位置，拆分为头/身体/左右侧发并绑定物理摆动（不做假眼/假嘴贴图，避免错位；精细眨眼与口型拆件请用 Nano Banana 3）。',
                    needsKey: false,
                  },
                ].map((opt) => {
                  const selected = engineMode === opt.id;
                  return (
                    <button
                      key={opt.id}
                      onClick={() => setEngineMode(opt.id)}
                      className={`text-left rounded-xl border p-3 transition cursor-pointer ${
                        selected
                          ? 'border-[#254EDB] bg-[#254EDB]/[0.05] shadow-xs'
                          : 'border-[#E5E0D6] bg-white hover:border-[#CBC4B7]'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-[#1A1917] flex items-center gap-1.5">
                          <Cpu className={`w-3.5 h-3.5 ${selected ? 'text-[#254EDB]' : 'text-[#8C867D]'}`} />
                          {opt.title}
                        </span>
                        <span
                          className={`rounded px-2 py-0.5 text-[10px] font-semibold ${
                            opt.needsKey
                              ? 'bg-[#254EDB]/10 text-[#254EDB]'
                              : 'bg-[#1F8A5B]/12 text-[#166A45]'
                          }`}
                        >
                          {opt.badge}
                        </span>
                      </div>
                      <p className="text-[11px] text-[#6D675F] mt-1 leading-relaxed">{opt.desc}</p>
                    </button>
                  );
                })}
              </div>
            </div>

            {errorMsg && (
              <div className="rounded-xl border border-[#E85D2A]/35 bg-[#E85D2A]/10 p-3 flex items-start gap-2 text-xs text-[#9A3412]">
                <AlertCircle className="w-4 h-4 text-[#E85D2A] shrink-0 mt-0.5" />
                <div className="flex-1 min-w-0 max-h-20 overflow-y-auto atelier-scroll break-words leading-relaxed pr-1">
                  {errorMsg}
                </div>
                <div className="flex items-center gap-0.5 shrink-0">
                  <button
                    type="button"
                    title={copiedError ? '已复制' : '复制错误详情'}
                    onClick={() => {
                      navigator.clipboard?.writeText(errorMsg);
                      setCopiedError(true);
                      setTimeout(() => setCopiedError(false), 1500);
                    }}
                    className="p-1 rounded hover:bg-[#E85D2A]/15 text-[#9A3412] cursor-pointer"
                  >
                    <Copy className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    title="关闭提示"
                    onClick={() => setErrorMsg(null)}
                    className="p-1 rounded hover:bg-[#E85D2A]/15 text-[#9A3412] cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* RIGHT COLUMN: Preview & Live Decomposed Layers */}
          <div className="flex flex-col rounded-xl border border-[#E5E0D6] bg-white p-4 overflow-hidden">
            <div className="flex items-center justify-between mb-3">
              <span className="text-xs font-semibold text-[#1A1917]">
                {streamedParts.length > 0
                  ? `已拆解 Live2D 透明部件 (${streamedParts.length})`
                  : '源角色立绘预览'}
              </span>
              {progress && (
                <span className="text-[11px] font-mono-num font-semibold text-[#254EDB]">
                  {progress.step}/{progress.total}
                </span>
              )}
            </div>

            {progress && (
              <div
                className={`mb-3 rounded-lg border p-2.5 ${
                  errorMsg && !isDecomposing
                    ? 'border-[#E85D2A]/30 bg-[#E85D2A]/8'
                    : 'border-[#254EDB]/20 bg-[#254EDB]/[0.05]'
                }`}
              >
                <div
                  className={`flex items-center gap-2 text-xs ${
                    errorMsg && !isDecomposing ? 'text-[#9A3412]' : 'text-[#1E3A8A]'
                  }`}
                >
                  {completedModel ? (
                    <CheckCircle2 className="w-3.5 h-3.5 text-[#1F8A5B] shrink-0" />
                  ) : errorMsg && !isDecomposing ? (
                    <AlertCircle className="w-3.5 h-3.5 text-[#E85D2A] shrink-0" />
                  ) : isDecomposing ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-[#254EDB] shrink-0" />
                  ) : (
                    <CheckCircle2 className="w-3.5 h-3.5 text-[#254EDB] shrink-0" />
                  )}
                  <span className="truncate font-medium">
                    {errorMsg && !isDecomposing ? '拆件已中断，请查看左侧错误提示' : progress.message}
                  </span>
                </div>
                <div className="w-full h-1.5 rounded-full bg-[#DCE4F9] mt-2 overflow-hidden">
                  <div
                    className={`h-full transition-all duration-300 ${
                      errorMsg && !isDecomposing ? 'bg-[#E85D2A]' : 'bg-[#254EDB]'
                    }`}
                    style={{
                      width: `${Math.min(100, Math.round((progress.step / Math.max(1, progress.total)) * 100))}%`,
                    }}
                  />
                </div>
              </div>
            )}

            {streamedParts.length > 0 ? (
              <div className="flex-1 overflow-y-auto atelier-scroll grid grid-cols-3 gap-2.5 pr-1">
                {streamedParts.map((part) => (
                  <div
                    key={part.id}
                    className="rounded-lg border border-[#E5E0D6] bg-[#FAF8F4] overflow-hidden flex flex-col"
                  >
                    <div className="aspect-[3/4] checker-thumb-light flex items-center justify-center p-1">
                      <img
                        src={part.imageUrl}
                        alt={part.name}
                        className="w-full h-full object-contain"
                      />
                    </div>
                    <div className="px-2 py-1.5 border-t border-[#E8E3D9] bg-white flex items-center justify-between">
                      <span className="text-[11px] font-medium text-[#1A1917] truncate">
                        {part.name}
                      </span>
                      <span className="text-[9.5px] font-mono-num text-[#7A746C]">
                        Z{part.zIndex}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            ) : sourceImageUrl ? (
              <div className="flex-1 checker-thumb-light rounded-lg border border-[#E5E0D6] flex items-center justify-center p-3 min-h-[300px]">
                <img
                  src={sourceImageUrl}
                  alt="源角色立绘"
                  className="max-h-[400px] max-w-full object-contain rounded"
                />
              </div>
            ) : (
              <div className="flex-1 rounded-lg border border-dashed border-[#DCD6C9] bg-[#FAF8F4] flex flex-col items-center justify-center text-center p-6 min-h-[300px]">
                <Layers className="w-9 h-9 text-[#BFB8AA] mb-2.5" />
                <p className="text-xs text-[#7A746C] leading-relaxed">
                  上传插画或点击「生成透明底立绘」后，
                  <br />
                  这里会实时预览原图与 Nano Banana 3 拆出的各个透明部件
                </p>
              </div>
            )}
          </div>
        </div>

        {/* Sticky Bottom Action Footer (always visible, never pushed off-screen by errors!) */}
        <div className="px-6 py-3.5 border-t border-[#E5E0D6] bg-white flex items-center justify-between gap-3 shrink-0">
          <span className="text-[11px] text-[#7A746C] hidden sm:inline">
            {isDecomposing
              ? '正在流式拆解透明部件，可随时点击右侧「停止」中止任务'
              : completedModel
              ? `已就绪：共 ${completedModel.parts.length} 个 Live2D 部件图层`
              : '选择立绘与拆件模式后点击右侧按钮开始'}
          </span>

          <div className="flex items-center gap-2.5 ml-auto">
            {isDecomposing && (
              <button
                type="button"
                onClick={handleAbortDecompose}
                className="inline-flex items-center gap-1.5 rounded-xl border border-[#E85D2A]/40 bg-[#E85D2A]/10 hover:bg-[#E85D2A]/20 px-4 py-2.5 text-xs font-semibold text-[#C2471B] transition cursor-pointer"
              >
                <Square className="w-3.5 h-3.5 fill-current" />
                停止
              </button>
            )}

            <button
              onClick={handleStartDecompose}
              disabled={!sourceImageUrl || isDecomposing || isGenerating}
              className="inline-flex items-center justify-center gap-2 rounded-xl bg-[#1A1917] hover:bg-[#2F2D29] disabled:opacity-40 px-5 py-2.5 text-xs font-semibold text-white shadow-sm transition cursor-pointer"
            >
              {isDecomposing ? (
                <>
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  正在拆件与自动绑骨...
                </>
              ) : (
                <>
                  <Layers className="w-3.5 h-3.5" />
                  一键拆分成 Live2D 虚拟形象
                </>
              )}
            </button>

            {completedModel && (
              <button
                onClick={() => {
                  onModelReady(completedModel);
                  onClose();
                }}
                className="inline-flex items-center gap-1.5 rounded-xl bg-[#254EDB] hover:bg-[#1D40BC] px-5 py-2.5 text-xs font-semibold text-white shadow-sm transition cursor-pointer"
              >
                载入画板
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
