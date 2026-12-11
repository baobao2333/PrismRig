import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Sparkles,
  Download,
  ChevronDown,
  Upload,
  History,
  KeyRound,
  Crosshair,
  Video,
  Circle,
  Square,
  RotateCcw,
  Loader2,
  ImagePlus,
  MousePointer2,
  Eye,
  Wind,
  Activity,
  Grid3X3,
  ShieldCheck,
} from 'lucide-react';
import type {
  AvatarLandmarks,
  AvatarModel,
  ExpressionId,
  HistoryRecordMeta,
  MotionId,
  RigParams,
  RigPart,
  StageBackground,
  UploadDraftRecord,
  ViewerSettings,
} from './types/rig';
import {
  DEFAULT_RIG_PARAMS,
  EXPRESSION_PRESETS,
  MOTION_PRESETS,
} from './engine/presets';
import {
  DEFAULT_PRESET_MODEL,
  getBuiltinPresetById,
  isBuiltinPresetId,
} from './engine/defaultPreset';
import { Live2DStage, type Live2DStageHandle } from './components/Live2DStage';
import { PartsLayerRail } from './components/PartsLayerRail';
import { ParamSidebar, type ToggleControlItem } from './components/ParamSidebar';
import { CreatorModal } from './components/CreatorModal';
import { ApiSettingsModal } from './components/ApiSettingsModal';
import { HistoryDrawer } from './components/HistoryDrawer';
import { RigQaModal } from './components/RigQaModal';
import {
  type HealthResponse,
  checkApiHealth,
  regeneratePartApi,
} from './services/api';
import {
  exportRigBundleZip,
  exportRigLayersPsd,
  exportCubismPackageZip,
  exportVtsPackageZip,
  exportCubismCmo3,
  exportHistoryBackupZip,
  importRigFromFile,
} from './utils/exporter';
import { triggerVideoDownload } from './utils/stageRecorder';
import {
  buildHeadRoiCrop,
  buildRegistrationRetryInstruction,
  compositeRoiPartToFullCanvas,
  computeNearestAspectRatio,
  isHeadRoiRole,
  mapFullLandmarksToRoi,
  shouldUseHeadRoi,
  validatePartRegistration,
} from './utils/partRegistration';
import {
  clearAllHistory,
  deleteHistoryModel,
  deleteUploadDraft,
  getActiveModelId,
  listHistoryMeta,
  listUploadDrafts,
  loadAllHistoryModels,
  loadHistoryModel,
  renameHistoryModel,
  saveHistoryModel,
  saveUploadDraft,
  setActiveModelId,
} from './services/historyStorage';

const RIG_BACKUP = { label: 'KomaRig 资产包', detail: '可重新导入', run: exportRigBundleZip };
const EXPORT_FORMATS = [
  { label: 'Cubism 工程文件 (.cmo3)', detail: '可编辑变形器与网格', run: exportCubismCmo3 },
  { label: 'VTube Studio 运行包', detail: '.moc3 + 纹理', run: exportVtsPackageZip },
  { label: 'Cubism 编辑素材', detail: '分组 PSD + 预设', run: exportCubismPackageZip },
  { label: '多图层 PSD', detail: 'Photoshop / Krita', run: exportRigLayersPsd },
  RIG_BACKUP,
];

const STAGE_SWATCHES: Array<{ id: StageBackground; label: string; color: string; ring: string }> = [
  { id: 'paper', label: '画纸', color: '#F3F0E8', ring: '#CFC8BC' },
  { id: 'grid', label: '透明格', color: '#E2DDD2', ring: '#BFB8AA' },
  { id: 'chroma', label: '绿幕', color: '#00D62B', ring: '#059669' },
  { id: 'ink', label: '墨暗', color: '#181C26', ring: '#334155' },
];

export default function App() {
  const [model, setModel] = useState<AvatarModel>(DEFAULT_PRESET_MODEL);
  const [params, setParams] = useState<RigParams>({ ...DEFAULT_RIG_PARAMS });
  const [liveParams, setLiveParams] = useState<RigParams>({ ...DEFAULT_RIG_PARAMS });
  const [activeExpression, setActiveExpression] = useState<ExpressionId>('normal');
  const [activeMotion, setActiveMotion] = useState<{ id: MotionId; startedAt: number } | null>(null);
  const [fps, setFps] = useState<number>(60);
  const [highlightedPartId, setHighlightedPartId] = useState<string | null>(null);
  const [resetCameraTrigger, setResetCameraTrigger] = useState(0);

  const [settings, setSettings] = useState<ViewerSettings>({
    autoIdle: true,
    dragFollow: true,
    autoBlink: true,
    autoBreath: true,
    physicsEnabled: true,
    showMesh: false,
    editLandmarks: false,
    background: 'paper',
  });
  const [idleActLabel, setIdleActLabel] = useState<string | null>(null);
  const [isRecording, setIsRecording] = useState(false);
  const [recordElapsedSec, setRecordElapsedSec] = useState(0);
  const [recordMeta, setRecordMeta] = useState<{
    width: number;
    height: number;
    ext: string;
  } | null>(null);

  const stageRef = useRef<Live2DStageHandle>(null);
  const isRecordingRef = useRef(false);
  isRecordingRef.current = isRecording;
  const recordStartedAtRef = useRef<number>(0);

  const [creatorOpen, setCreatorOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [qaOpen, setQaOpen] = useState(false);
  const [historyRecords, setHistoryRecords] = useState<HistoryRecordMeta[]>([]);
  const [uploadDrafts, setUploadDrafts] = useState<UploadDraftRecord[]>([]);
  const [selectedDraftForCreator, setSelectedDraftForCreator] = useState<UploadDraftRecord | null>(null);
  const [loadingRecordId, setLoadingRecordId] = useState<string | null>(null);
  const [exportingRecordId, setExportingRecordId] = useState<string | null>(null);
  const [apiHealth, setApiHealth] = useState<HealthResponse | null>(null);
  const healthRequest = useRef<AbortController | null>(null);
  const imageGenHealth = apiHealth?.imageGen ?? null;
  const hasImageGenReady = imageGenHealth?.ready ?? false;
  const hasPostProcessKey = apiHealth?.hasKey ?? false;
  const apiStatus = hasImageGenReady
    ? (hasPostProcessKey ? '双引擎就绪' : '生图就绪 · 待配拆件')
    : (hasPostProcessKey ? '拆件就绪 · 待配生图' : 'API 设置');
  const [isExporting, setIsExporting] = useState(false);
  const exportMenu = useRef<HTMLDivElement>(null);
  const [isExportingAll, setIsExportingAll] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const [isStageDragOver, setIsStageDragOver] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const importInputRef = useRef<HTMLInputElement>(null);
  const autoSaveTimerRef = useRef<number | null>(null);
  const dragDepthRef = useRef(0);
  const lastUserActivityAtRef = useRef<number>(0);
  const lastPointerXYRef = useRef({ x: -9999, y: -9999 });
  const autoSelectedExprRef = useRef<boolean>(false);
  const lastAutoComboRef = useRef<{ expr: ExpressionId | null; motion: MotionId | null }>({
    expr: null,
    motion: null,
  });

  const showToast = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => {
      setToast((curr) => (curr === msg ? null : curr));
    }, 3400);
  }, []);

  const refreshHistoryLists = useCallback(async () => {
    const [records, drafts] = await Promise.all([listHistoryMeta(), listUploadDrafts()]);
    setHistoryRecords(records);
    setUploadDrafts(drafts);
    return records;
  }, []);

  // Restore saved history & last active avatar on page load / refresh
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const records = await refreshHistoryLists();
      if (cancelled) return;
      const savedActiveId = getActiveModelId();
      if (savedActiveId) {
        const builtin = getBuiltinPresetById(savedActiveId);
        if (builtin) {
          if (builtin.id !== DEFAULT_PRESET_MODEL.id) {
            setModel(builtin);
          }
          return;
        }
        const loaded = await loadHistoryModel(savedActiveId);
        if (cancelled) return;
        if (loaded) {
          setModel(loaded);
          showToast(`已自动恢复上次角色「${loaded.name}」`);
        } else if (records.length > 0) {
          setActiveModelId(null);
        }
      }
    })();
    return () => {
      cancelled = true;
      if (autoSaveTimerRef.current) {
        window.clearTimeout(autoSaveTimerRef.current);
      }
    };
  }, [refreshHistoryLists, showToast]);

  const schedulePersistModelEdit = useCallback(
    (updatedModel: AvatarModel) => {
      if (isBuiltinPresetId(updatedModel.id)) return;
      if (autoSaveTimerRef.current) {
        window.clearTimeout(autoSaveTimerRef.current);
      }
      autoSaveTimerRef.current = window.setTimeout(async () => {
        try {
          await saveHistoryModel(updatedModel);
          await refreshHistoryLists();
        } catch {
          // ignore background auto-save failure
        }
      }, 450);
    },
    [refreshHistoryLists]
  );

  const refreshHealth = useCallback(async () => {
    healthRequest.current?.abort();
    const controller = new AbortController();
    healthRequest.current = controller;
    try {
      const health = await checkApiHealth(undefined, controller.signal);
      if (!controller.signal.aborted) setApiHealth(health);
    } catch (err) {
      if (controller.signal.aborted) return;
      setApiHealth(null);
      console.warn('[KomaRig] API 状态检查失败。', err instanceof Error ? err.name : '请求失败');
    }
  }, []);

  useEffect(() => {
    void refreshHealth();
    return () => healthRequest.current?.abort();
  }, [refreshHealth]);

  const openApiSettings = useCallback(() => {
    setSettingsOpen(true);
    void refreshHealth();
  }, [refreshHealth]);

  const applyExpressionPreset = useCallback((exprId: ExpressionId, isAuto = false) => {
    autoSelectedExprRef.current = isAuto;
    setActiveExpression(exprId);
    const preset = EXPRESSION_PRESETS.find((e) => e.id === exprId);
    if (!preset) return;
    setParams((prev) => ({
      ...prev,
      angleX: 0,
      angleY: 0,
      angleZ: 0,
      eyeBallX: 0,
      eyeBallY: 0,
      ...preset.overrides,
    }));
  }, []);

  const handleParamChange = useCallback(<K extends keyof RigParams>(key: K, value: RigParams[K]) => {
    lastUserActivityAtRef.current = performance.now() + 3000;
    autoSelectedExprRef.current = false;
    setIdleActLabel(null);
    setParams((prev) => ({ ...prev, [key]: value }));
  }, []);

  const handleExpressionClick = useCallback(
    (exprId: ExpressionId) => {
      lastUserActivityAtRef.current = performance.now() + 2500;
      setIdleActLabel(null);
      applyExpressionPreset(exprId, false);
    },
    [applyExpressionPreset]
  );

  const handleMotionClick = useCallback((motionId: MotionId) => {
    lastUserActivityAtRef.current = performance.now() + 2000;
    setIdleActLabel(null);
    setActiveMotion({ id: motionId, startedAt: performance.now() });
  }, []);

  const handleResetParams = useCallback(() => {
    lastUserActivityAtRef.current = performance.now() + 2000;
    autoSelectedExprRef.current = false;
    setIdleActLabel(null);
    setActiveExpression('normal');
    setActiveMotion(null);
    setParams({ ...DEFAULT_RIG_PARAMS });
    showToast('所有骨骼参数已归零');
  }, [showToast]);

  const toggleSetting = useCallback(
    (
      key:
        | 'autoIdle'
        | 'dragFollow'
        | 'autoBlink'
        | 'autoBreath'
        | 'physicsEnabled'
        | 'showMesh'
        | 'editLandmarks'
    ) => {
      setSettings((s) => {
        const nextVal = !s[key];
        if (key === 'autoIdle' && !nextVal) {
          setIdleActLabel(null);
          if (autoSelectedExprRef.current) {
            autoSelectedExprRef.current = false;
            setActiveExpression('normal');
            setActiveMotion(null);
            setParams({ ...DEFAULT_RIG_PARAMS });
          }
        }
        return { ...s, [key]: nextVal };
      });
    },
    []
  );

  const handleToggleRecording = useCallback(async () => {
    if (isRecordingRef.current) {
      isRecordingRef.current = false;
      setIsRecording(false);
      setRecordMeta(null);
      try {
        const res = await stageRef.current?.stopRecording();
        if (!res || res.blob.size === 0) {
          showToast('录制时间过短，未生成有效视频数据');
          return;
        }
        triggerVideoDownload(res.blob, model.name, res.ext);
        const sec = (res.durationMs / 1000).toFixed(1);
        showToast(
          `录制完成并开始下载（${sec}s · ${res.width}×${res.height} · ${res.ext.toUpperCase()}）`
        );
      } catch (err: any) {
        showToast(err?.message || '结束录制失败');
      }
      return;
    }

    // Start tight-framed HD recording & immediately launch continuous Expression × Motion showcase loop
    try {
      if (settings.editLandmarks) {
        setSettings((s) => ({ ...s, editLandmarks: false }));
      }
      const info = stageRef.current?.startRecording();
      if (!info) {
        showToast('舞台尚未就绪，请稍后再试');
        return;
      }
      isRecordingRef.current = true;
      recordStartedAtRef.current = performance.now();
      setRecordElapsedSec(0);
      setRecordMeta({ width: info.width, height: info.height, ext: info.ext });
      setActiveMotion(null);
      setToast(null);
      setIsRecording(true);
    } catch (err: any) {
      showToast(err?.message || '当前浏览器不支持视频录制');
    }
  }, [model.name, settings.editLandmarks, showToast]);

  // Live recording elapsed timer
  useEffect(() => {
    if (!isRecording) return;
    const id = window.setInterval(() => {
      setRecordElapsedSec(Math.floor((performance.now() - recordStartedAtRef.current) / 1000));
    }, 250);
    return () => window.clearInterval(id);
  }, [isRecording]);

  // Track global pointer/keyboard activity so random Expression × Motion rotation runs
  // whenever the user's mouse has been still for a moment, and yields immediately when they move!
  useEffect(() => {
    const onUserMove = (e: PointerEvent) => {
      if (isRecordingRef.current) return;
      const dist = Math.hypot(
        e.clientX - lastPointerXYRef.current.x,
        e.clientY - lastPointerXYRef.current.y
      );
      if (dist < 3) return;
      lastPointerXYRef.current = { x: e.clientX, y: e.clientY };
      lastUserActivityAtRef.current = performance.now();
      if (autoSelectedExprRef.current) {
        applyExpressionPreset('normal', false);
        setIdleActLabel(null);
      }
    };
    const onUserAction = () => {
      if (isRecordingRef.current) return;
      lastUserActivityAtRef.current = performance.now();
    };
    window.addEventListener('pointermove', onUserMove, { passive: true });
    window.addEventListener('pointerdown', onUserAction, { passive: true });
    window.addEventListener('wheel', onUserAction, { passive: true });
    window.addEventListener('keydown', onUserAction, { passive: true });
    return () => {
      window.removeEventListener('pointermove', onUserMove);
      window.removeEventListener('pointerdown', onUserAction);
      window.removeEventListener('wheel', onUserAction);
      window.removeEventListener('keydown', onUserAction);
    };
  }, [applyExpressionPreset]);

  // Random Dock Expression × Motion Auto-Rotator:
  // - During recording: launches lively Expression × Motion combos immediately (450ms–1050ms gaps)
  // - During idle browsing: runs after mouse stillness (~1.8s) with 800ms–2000ms random gaps
  useEffect(() => {
    const canAutoPlay =
      (isRecording || settings.autoIdle) &&
      !settings.editLandmarks &&
      !creatorOpen &&
      !settingsOpen &&
      !historyOpen;

    if (!canAutoPlay) {
      setIdleActLabel(null);
      return;
    }

    // Wait until any currently playing motion finishes before scheduling the next random combo
    if (activeMotion !== null) return;

    let timerId: number | null = null;
    let cancelled = false;

    const MOUSE_IDLE_THRESHOLD_MS = 1800;

    const triggerRandomCombo = () => {
      const prevMotion = lastAutoComboRef.current.motion;
      const prevExpr = lastAutoComboRef.current.expr;

      // During recording, prioritize vivid non-neutral expressions so every beat feels expressive
      const exprPool = isRecordingRef.current
        ? EXPRESSION_PRESETS.filter((e) => e.id !== 'normal' && e.id !== prevExpr)
        : EXPRESSION_PRESETS.filter((e) => e.id !== prevExpr);
      const pickedExpr =
        exprPool[Math.floor(Math.random() * exprPool.length)] || EXPRESSION_PRESETS[0];

      // Avoid awkward combos like sleeping while jumping/talking
      const allowedMotions = MOTION_PRESETS.filter((m) => {
        if (m.id === prevMotion) return false;
        if (pickedExpr.id === 'sleepy' && (m.id === 'bounce' || m.id === 'talk')) return false;
        return true;
      });
      const pickedMotion =
        allowedMotions[Math.floor(Math.random() * allowedMotions.length)] ||
        MOTION_PRESETS[0];

      lastAutoComboRef.current = { expr: pickedExpr.id, motion: pickedMotion.id };
      applyExpressionPreset(pickedExpr.id, true);
      setActiveMotion({ id: pickedMotion.id, startedAt: performance.now() });
      setIdleActLabel(`${pickedExpr.label} · ${pickedMotion.label}`);
    };

    const scheduleNext = (delayMs: number) => {
      if (cancelled) return;
      timerId = window.setTimeout(() => {
        if (cancelled) return;
        if (!isRecordingRef.current) {
          const now = performance.now();
          const idleFor =
            lastUserActivityAtRef.current === 0
              ? MOUSE_IDLE_THRESHOLD_MS
              : now - lastUserActivityAtRef.current;

          if (idleFor < MOUSE_IDLE_THRESHOLD_MS) {
            scheduleNext(Math.max(300, MOUSE_IDLE_THRESHOLD_MS - idleFor + 150));
            return;
          }
        }
        triggerRandomCombo();
      }, delayMs);
    };

    if (isRecording) {
      // Right when recording starts, fire the first combo almost immediately (~200ms);
      // subsequent combos during recording have brisk 450–1050ms breathing gaps.
      const justStarted = performance.now() - recordStartedAtRef.current < 600;
      const gapMs = justStarted ? 200 : Math.round(450 + Math.random() * 600);
      scheduleNext(gapMs);
    } else {
      const randomGapMs = Math.round(800 + Math.random() * 1200);
      const now = performance.now();
      const waitForMouseIdle =
        lastUserActivityAtRef.current === 0
          ? 0
          : Math.max(0, MOUSE_IDLE_THRESHOLD_MS - (now - lastUserActivityAtRef.current));
      scheduleNext(waitForMouseIdle + randomGapMs);
    }

    return () => {
      cancelled = true;
      if (timerId !== null) {
        window.clearTimeout(timerId);
      }
    };
  }, [
    isRecording,
    settings.autoIdle,
    settings.editLandmarks,
    creatorOpen,
    settingsOpen,
    historyOpen,
    activeMotion,
    applyExpressionPreset,
  ]);

  const handleTogglePartVisible = useCallback(
    (partId: string) => {
      setModel((m) => {
        const next: AvatarModel = {
          ...m,
          parts: m.parts.map((p) => (p.id === partId ? { ...p, visible: !p.visible } : p)),
        };
        schedulePersistModelEdit(next);
        return next;
      });
    },
    [schedulePersistModelEdit]
  );

  const handleUpdatePart = useCallback(
    (partId: string, patch: Partial<RigPart>) => {
      setModel((m) => {
        const next: AvatarModel = {
          ...m,
          parts: m.parts.map((p) => (p.id === partId ? { ...p, ...patch } : p)),
        };
        schedulePersistModelEdit(next);
        return next;
      });
    },
    [schedulePersistModelEdit]
  );

  const modelToggles = useMemo<ToggleControlItem[]>(() => {
    const map = new Map<string, ToggleControlItem>();
    for (const part of model.parts) {
      if (!part.toggleParam) continue;
      if (map.has(part.toggleParam)) continue;
      map.set(part.toggleParam, {
        id: part.toggleParam,
        label: part.toggleLabel?.trim() || part.toggleParam.replace(/^Param/, ''),
        value: params.toggleValues?.[part.toggleParam] ?? part.toggleDefault ?? 0,
      });
    }
    return Array.from(map.values());
  }, [model.parts, params.toggleValues]);

  const handleToggleParamChange = useCallback((paramId: string, value: number) => {
    setParams((prev) => ({
      ...prev,
      toggleValues: {
        ...(prev.toggleValues ?? {}),
        [paramId]: value,
      },
    }));
  }, []);

  const handleHeadTuningChange = useCallback(
    (patch: Partial<NonNullable<AvatarModel['headTuning']>> | null) => {
      setModel((m) => {
        const next: AvatarModel =
          patch === null
            ? { ...m, headTuning: undefined }
            : { ...m, headTuning: { ...(m.headTuning ?? {}), ...patch } };
        schedulePersistModelEdit(next);
        return next;
      });
    },
    [schedulePersistModelEdit]
  );

  const handleMovePartZ = useCallback(
    (partId: string, dir: 'up' | 'down') => {
      setModel((m) => {
        const next: AvatarModel = {
          ...m,
          parts: m.parts.map((p) =>
            p.id === partId ? { ...p, zIndex: Math.max(1, p.zIndex + (dir === 'up' ? 3 : -3)) } : p
          ),
        };
        schedulePersistModelEdit(next);
        return next;
      });
    },
    [schedulePersistModelEdit]
  );

  const handleLandmarksChange = useCallback(
    (nextLandmarks: AvatarLandmarks) => {
      setModel((m) => {
        const next: AvatarModel = {
          ...m,
          landmarks: nextLandmarks,
          parts: m.parts.map((p) => {
            if (p.role === 'twin_tail_l') return { ...p, pivot: nextLandmarks.hairRootL };
            if (p.role === 'twin_tail_r') return { ...p, pivot: nextLandmarks.hairRootR };
            if (p.role === 'head_base' || p.role === 'body') return { ...p, pivot: nextLandmarks.headPivot };
            return p;
          }),
        };
        schedulePersistModelEdit(next);
        return next;
      });
    },
    [schedulePersistModelEdit]
  );

  const handleRegeneratePart = useCallback(
    async (part: RigPart) => {
      const targetModelId = model.id;
      try {
        const useRoi = isHeadRoiRole(part.role) && shouldUseHeadRoi(model.landmarks, false);
        const fullAspectRatio = computeNearestAspectRatio(model.width, model.height);
        let roiCrop = null;
        if (useRoi) {
          showToast(`正在使用 1:1 头部特写对齐重绘「${part.name}」...`);
          roiCrop = await buildHeadRoiCrop(model.sourceImageUrl, model.landmarks);
        } else {
          showToast(`正在调用 Nano Banana 3 重新拆解「${part.name}」...`);
        }

        const runAttempt = async (customInstruction?: string): Promise<string> => {
          const res = await regeneratePartApi({
            sourceImageUrl: roiCrop ? roiCrop.roiImageUrl : model.sourceImageUrl,
            role: part.role,
            landmarks: roiCrop
              ? mapFullLandmarksToRoi(model.landmarks, roiCrop.roiBox)
              : model.landmarks,
            customInstruction,
            aspectRatio: roiCrop ? '1:1' : fullAspectRatio,
          });
          if (roiCrop) {
            return compositeRoiPartToFullCanvas(
              res.part.imageUrl,
              roiCrop.roiBox,
              roiCrop.fullWidth,
              roiCrop.fullHeight
            );
          }
          return res.part.imageUrl;
        };

        let chosenUrl = await runAttempt();
        let chosenCheck = await validatePartRegistration(chosenUrl, part.role, model.landmarks);

        if (!chosenCheck.ok) {
          showToast(`「${part.name}」检测到对齐偏差，正在自动二次校正...`);
          const retryUrl = await runAttempt(
            buildRegistrationRetryInstruction(part.role, chosenCheck)
          );
          const retryCheck = await validatePartRegistration(retryUrl, part.role, model.landmarks);
          if (retryCheck.ok || retryCheck.score < chosenCheck.score) {
            chosenUrl = retryUrl;
            chosenCheck = retryCheck;
          }
        }

        let applied = false;
        setModel((m) => {
          if (m.id !== targetModelId) return m;
          applied = true;
          const next: AvatarModel = {
            ...m,
            parts: m.parts.map((p) =>
              p.id === part.id
                ? {
                    ...p,
                    imageUrl: chosenUrl,
                    source: 'nano-banana-3',
                    alignmentWarning: chosenCheck.ok ? undefined : chosenCheck.reason,
                  }
                : p
            ),
          };
          schedulePersistModelEdit(next);
          return next;
        });
        if (!applied) return;
        showToast(
          chosenCheck.ok
            ? `「${part.name}」重绘并对齐校验通过`
            : `「${part.name}」已更新（仍检测到轻微偏移，可再次点重绘）`
        );
      } catch (err: any) {
        showToast(err?.message || '重绘部件失败');
      }
    },
    [model.id, model.sourceImageUrl, model.landmarks, model.width, model.height, schedulePersistModelEdit, showToast]
  );

  const applyModelToStage = useCallback((nextModel: AvatarModel) => {
    setModel(nextModel);
    setActiveExpression('normal');
    setActiveMotion(null);
    setParams({ ...DEFAULT_RIG_PARAMS });
    setResetCameraTrigger((n) => n + 1);
    setActiveModelId(nextModel.id);
  }, []);

  async function handleExport(format: typeof EXPORT_FORMATS[number]) {
    exportMenu.current?.hidePopover();
    if (isExporting) return;
    setIsExporting(true);
    try {
      await format.run(model);
      showToast(`已导出「${model.name}」${format.label}`);
    } catch (error) {
      showToast(error instanceof Error ? error.message : '导出失败，请重试');
    } finally {
      setIsExporting(false);
    }
  }

  const handleExportHistoryRecord = useCallback(
    async (id: string) => {
      if (exportingRecordId) return;
      setExportingRecordId(id);
      try {
        const target = id === model.id ? model : await loadHistoryModel(id);
        if (!target) {
          showToast('未找到该历史角色的数据');
          return;
        }
        await exportRigBundleZip(target);
        showToast(`已导出「${target.name}」资产包 (.zip)`);
      } catch {
        showToast('导出历史角色失败，请重试');
      } finally {
        setExportingRecordId(null);
      }
    },
    [exportingRecordId, model, showToast]
  );

  const handleExportAllHistory = useCallback(async () => {
    if (isExportingAll) return;
    setIsExportingAll(true);
    try {
      const allModels = await loadAllHistoryModels();
      if (allModels.length === 0) {
        showToast('当前没有可导出的历史角色记录');
        return;
      }
      await exportHistoryBackupZip(allModels);
      showToast(`已打包导出全部 ${allModels.length} 个历史角色备份 (.zip)`);
    } catch (err: any) {
      showToast(err?.message || '批量导出失败，请重试');
    } finally {
      setIsExportingAll(false);
    }
  }, [isExportingAll, showToast]);

  const handleImportFile = useCallback(
    async (file: File) => {
      if (isImporting) return;
      setIsImporting(true);
      try {
        const existingRecords = await listHistoryMeta();
        const existingIds = new Set(existingRecords.map((r) => r.id));
        const result = await importRigFromFile(file);

        if (result.kind === 'single') {
          const imported = existingIds.has(result.model.id)
            ? {
                ...result.model,
                id: `imp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              }
            : result.model;

          await saveHistoryModel(imported, 'imported');
          await refreshHistoryLists();
          applyModelToStage(imported);
          setHistoryOpen(false);
          showToast(`已导入并保存「${imported.name}」（${imported.parts.length} 个部件）`);
          return;
        }

        const savedModels: AvatarModel[] = [];
        for (const item of result.models) {
          const toSave = existingIds.has(item.id)
            ? { ...item, id: `imp-${Date.now()}-${Math.random().toString(36).slice(2, 6)}` }
            : item;
          existingIds.add(toSave.id);
          await saveHistoryModel(toSave, 'imported');
          savedModels.push(toSave);
        }
        await refreshHistoryLists();
        if (savedModels.length > 0) {
          applyModelToStage(savedModels[0]);
          setHistoryOpen(false);
          showToast(
            `已批量导入 ${savedModels.length} 个历史角色，当前载入「${savedModels[0].name}」`
          );
        }
      } catch (err: any) {
        showToast(err?.message || '导入失败，请确认文件为 KomaRig .zip 资产包');
      } finally {
        setIsImporting(false);
      }
    },
    [applyModelToStage, isImporting, refreshHistoryLists, showToast]
  );

  const handleModelCreated = useCallback(
    async (newModel: AvatarModel) => {
      try {
        await saveHistoryModel(newModel, 'created');
        await refreshHistoryLists();
      } catch {
        // ignore storage quota failure while keeping model usable in memory
      }
    },
    [refreshHistoryLists]
  );

  const handleModelReady = useCallback(
    async (newModel: AvatarModel) => {
      let saved = false;
      try {
        await saveHistoryModel(newModel, 'created');
        await refreshHistoryLists();
        saved = true;
      } catch {
        // ignore storage quota failure while keeping model usable in memory
      }
      applyModelToStage(newModel);
      if (!saved) {
        setActiveModelId(null);
      }
      showToast(
        saved
          ? `已载入并自动保存「${newModel.name}」（${newModel.parts.length} 个 Live2D 部件）`
          : `已载入「${newModel.name}」（本地存储空间不足未能保存历史，建议立即导出备份）`
      );
    },
    [applyModelToStage, refreshHistoryLists, showToast]
  );

  const handleSelectHistoryRecord = useCallback(
    async (id: string) => {
      if (id === model.id) {
        setHistoryOpen(false);
        return;
      }
      setLoadingRecordId(id);
      try {
        const loaded = await loadHistoryModel(id);
        if (!loaded) {
          showToast('该历史记录数据已失效');
          await refreshHistoryLists();
          return;
        }
        applyModelToStage(loaded);
        setHistoryOpen(false);
        showToast(`已切换到「${loaded.name}」`);
      } catch {
        showToast('读取历史角色失败');
      } finally {
        setLoadingRecordId(null);
      }
    },
    [applyModelToStage, model.id, refreshHistoryLists, showToast]
  );

  const handleSelectPreset = useCallback(
    (presetId: string) => {
      const target = getBuiltinPresetById(presetId) || DEFAULT_PRESET_MODEL;
      applyModelToStage(target);
      setHistoryOpen(false);
      showToast(`已切换到内置示例「${target.name}」`);
    },
    [applyModelToStage, showToast]
  );

  const handleRenameHistoryRecord = useCallback(
    async (id: string, nextName: string) => {
      try {
        await renameHistoryModel(id, nextName);
        if (model.id === id) {
          setModel((m) => ({ ...m, name: nextName }));
        }
        await refreshHistoryLists();
        showToast(`已重命名为「${nextName}」`);
      } catch {
        showToast('重命名失败');
      }
    },
    [model.id, refreshHistoryLists, showToast]
  );

  const handleDeleteHistoryRecord = useCallback(
    async (id: string) => {
      try {
        await deleteHistoryModel(id);
        const remaining = await refreshHistoryLists();
        if (model.id === id) {
          if (remaining.length > 0) {
            const fallback = await loadHistoryModel(remaining[0].id);
            if (fallback) {
              applyModelToStage(fallback);
            } else {
              applyModelToStage(DEFAULT_PRESET_MODEL);
            }
          } else {
            applyModelToStage(DEFAULT_PRESET_MODEL);
          }
        }
        showToast('已删除该历史记录');
      } catch {
        showToast('删除历史记录失败');
      }
    },
    [applyModelToStage, model.id, refreshHistoryLists, showToast]
  );

  const handleClearAllHistory = useCallback(async () => {
    try {
      await clearAllHistory();
      await refreshHistoryLists();
      if (!isBuiltinPresetId(model.id)) {
        applyModelToStage(DEFAULT_PRESET_MODEL);
      }
      showToast('已清空所有自定义历史记录');
    } catch {
      showToast('清空历史失败');
    }
  }, [applyModelToStage, model.id, refreshHistoryLists, showToast]);

  const handleDraftSaved = useCallback(
    async (draft: { imageUrl: string; name: string; width: number; height: number }) => {
      await saveUploadDraft(draft);
      await refreshHistoryLists();
    },
    [refreshHistoryLists]
  );

  const handleUseUploadDraft = useCallback((draft: UploadDraftRecord) => {
    setHistoryOpen(false);
    setSelectedDraftForCreator(draft);
    setCreatorOpen(true);
  }, []);

  const handleDeleteUploadDraft = useCallback(
    async (id: string) => {
      await deleteUploadDraft(id);
      await refreshHistoryLists();
    },
    [refreshHistoryLists]
  );

  // Instant drag-and-drop or Ctrl+V paste on the main workspace to replace illustration or import .zip
  const handleQuickWorkspaceFile = useCallback(
    async (file: File, fallbackName?: string) => {
      const lower = file.name.toLowerCase();
      if (lower.endsWith('.zip') || lower.endsWith('.json') || lower.endsWith('.psd')) {
        await handleImportFile(file);
        return;
      }
      if (!file.type.startsWith('image/')) {
        showToast('请拖入 PNG / JPG / WebP 人物立绘，或商业分件 .psd / KomaRig .zip 资产包');
        return;
      }
      if (file.size > 15 * 1024 * 1024) {
        showToast('图片体积超过 15MB 上限，请压缩或裁剪后再上传');
        return;
      }

      const resolvedName =
        (file.name ? file.name.replace(/\.[^.]+$/, '') : '') || fallbackName || '剪贴板立绘';

      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(new Error('无法读取图片'));
        reader.readAsDataURL(file);
      }).catch(() => '');
      if (!dataUrl) {
        showToast('读取图片失败，请重试');
        return;
      }

      const dims = await new Promise<{ w: number; h: number }>((resolve) => {
        const img = new Image();
        img.onload = () => resolve({ w: img.naturalWidth || 864, h: img.naturalHeight || 1152 });
        img.onerror = () => resolve({ w: 864, h: 1152 });
        img.src = dataUrl;
      });

      const saved = await saveUploadDraft({
        imageUrl: dataUrl,
        name: resolvedName,
        width: dims.w,
        height: dims.h,
      });
      await refreshHistoryLists();

      setSelectedDraftForCreator(
        saved || {
          id: `temp-${Date.now()}`,
          name: resolvedName,
          imageUrl: dataUrl,
          thumbnailUrl: dataUrl,
          width: dims.w,
          height: dims.h,
          createdAt: Date.now(),
          sizeBytes: file.size,
        }
      );
      setHistoryOpen(false);
      setCreatorOpen(true);
    },
    [handleImportFile, refreshHistoryLists, showToast]
  );

  // Global Ctrl+V / Cmd+V paste anywhere on the main stage to immediately replace illustration
  useEffect(() => {
    if (creatorOpen || settingsOpen || historyOpen) return;
    const onPaste = (e: ClipboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return;
      }
      const items = e.clipboardData?.items;
      if (!items) return;
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) {
            e.preventDefault();
            handleQuickWorkspaceFile(file, '剪贴板立绘');
            return;
          }
        }
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [creatorOpen, settingsOpen, historyOpen, handleQuickWorkspaceFile]);

  const handleWorkspaceDragEnter = (e: React.DragEvent) => {
    if (creatorOpen || historyOpen) return;
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setIsStageDragOver(true);
  };

  const handleWorkspaceDragOver = (e: React.DragEvent) => {
    if (creatorOpen || historyOpen) return;
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
  };

  const handleWorkspaceDragLeave = (e: React.DragEvent) => {
    if (creatorOpen || historyOpen) return;
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsStageDragOver(false);
    }
  };

  const handleWorkspaceDrop = async (e: React.DragEvent) => {
    if (creatorOpen || historyOpen) return;
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setIsStageDragOver(false);
    const f = e.dataTransfer.files?.[0];
    if (f) {
      await handleQuickWorkspaceFile(f);
    }
  };

  const stageToggleButtons = [
    { key: 'autoIdle' as const, label: '演出', icon: Sparkles },
    { key: 'dragFollow' as const, label: '追踪', icon: MousePointer2 },
    { key: 'autoBlink' as const, label: '眨眼', icon: Eye },
    { key: 'autoBreath' as const, label: '呼吸', icon: Activity },
    { key: 'physicsEnabled' as const, label: '物理', icon: Wind },
    { key: 'showMesh' as const, label: '网格', icon: Grid3X3 },
    { key: 'editLandmarks' as const, label: '校准', icon: Crosshair },
  ];

  return (
    <div
      className="relative w-screen h-screen flex flex-col overflow-hidden bg-[#F4F1EA] text-[#1A1917]"
      onDragEnter={handleWorkspaceDragEnter}
      onDragOver={handleWorkspaceDragOver}
      onDragLeave={handleWorkspaceDragLeave}
      onDrop={handleWorkspaceDrop}
    >
      {/* GLOBAL WORKSPACE DRAG-AND-DROP OVERLAY */}
      {isStageDragOver && !creatorOpen && !historyOpen && (
        <div className="pointer-events-none fixed inset-4 z-50 rounded-2xl border-2 border-dashed border-[#254EDB] bg-[#EEF2FD]/90 backdrop-blur-sm flex flex-col items-center justify-center gap-2.5 text-center shadow-2xl">
          <div className="w-14 h-14 rounded-2xl bg-[#254EDB] text-white flex items-center justify-center shadow-md">
            <ImagePlus className="w-7 h-7" />
          </div>
          <p className="text-base font-bold text-[#1A1917]">
            松开即可更换立绘或导入资产包
          </p>
          <p className="text-xs text-[#4C4843]">
            拖入 PNG / JPG / WebP 自动进入拆件工坊 · 拖入商业 .psd / .zip 资产包直接载入画板
          </p>
        </div>
      )}
      {/* TOP FULL-WIDTH ATELIER COMMAND BAR */}
      <header className="shrink-0 bg-white border-b border-[#E4DFD5] px-3 py-2 sm:px-4 sm:min-h-[54px] flex flex-col sm:flex-row sm:flex-wrap sm:items-center justify-between gap-2 sm:gap-3 z-30">
        {/* Left: Brand Identity & GitHub Open-Source Link */}
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="flex items-center gap-2.5 shrink-0">
            <img
              src="/favicon.png"
              alt="PrismRig"
              className="w-8 h-8 rounded-lg shadow-xs object-cover bg-[#090B10]"
            />
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-[14px] font-bold tracking-tight text-[#1A1917] leading-none">
                  PrismRig
                </h1>
                <span className="rounded bg-[#254EDB]/10 border border-[#254EDB]/20 px-1.5 py-0.5 font-mono-num text-[9.5px] font-semibold text-[#254EDB]">
                  2.5D STUDIO
                </span>
              </div>
              <p className="text-[10.5px] text-[#7A746C] leading-none mt-1">
                From Flat Art to Living 2.5D
              </p>
            </div>
          </div>

          <div className="h-5 w-[1px] bg-[#E5E0D6] shrink-0 hidden sm:block" />

          <a
            href="https://github.com/baobao2333/PrismRig"
            target="_blank"
            rel="noopener noreferrer"
            title="前往 GitHub 查看 PrismRig 开源仓库"
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#E2DDD3] bg-[#FAF8F4] hover:border-[#1A1917]/35 hover:bg-white hover:text-[#1A1917] px-2.5 py-1.5 text-[11.5px] font-medium text-[#4C4843] transition shrink-0"
          >
            <svg
              viewBox="0 0 24 24"
              aria-hidden="true"
              className="w-3.5 h-3.5 fill-current shrink-0"
            >
              <path d="M12 0.5C5.37 0.5 0 5.87 0 12.5c0 5.3 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61-.546-1.387-1.333-1.756-1.333-1.756-1.089-.745.083-.729.083-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.295 24 17.8 24 12.5 24 5.87 18.627 0.5 12 0.5z" />
            </svg>
            <span className="hidden 2xl:inline">GitHub</span>
          </a>
        </div>

        {/* Center: Segmented Stage Controls & Backdrop Swatches */}
        <div className="hidden lg:flex lg:max-xl:order-last lg:max-xl:mx-auto items-center gap-1.5 2xl:gap-2.5 whitespace-nowrap">
          <div className="inline-flex items-center rounded-lg border border-[#E2DDD3] bg-[#F6F4EE] p-0.5">
            {stageToggleButtons.map((btn) => {
              const Icon = btn.icon;
              const active = settings[btn.key];
              const isWarmToggle = btn.key === 'editLandmarks' || btn.key === 'showMesh';
              return (
                <button
                  key={btn.key}
                  onClick={() => toggleSetting(btn.key)}
                  className={`inline-flex items-center gap-1 rounded-md px-1.5 2xl:px-2.5 py-1 text-[11.5px] font-medium transition cursor-pointer ${
                    active
                      ? isWarmToggle
                        ? 'bg-[#E85D2A] text-white shadow-xs'
                        : 'bg-[#1A1917] text-white shadow-xs'
                      : 'text-[#5D5851] hover:text-[#1A1917] hover:bg-white/70'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  {btn.label}
                </button>
              );
            })}
          </div>

          {/* Physical Backdrop Swatches */}
          <div
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#E2DDD3] bg-[#F6F4EE] px-2.5 py-1"
            title="切换画板背景"
          >
            <span className="text-[10.5px] text-[#7A746C] mr-0.5">画板</span>
            {STAGE_SWATCHES.map((sw) => {
              const selected = settings.background === sw.id;
              return (
                <button
                  key={sw.id}
                  title={sw.label}
                  onClick={() => setSettings((s) => ({ ...s, background: sw.id }))}
                  className={`w-4 h-4 rounded-full transition cursor-pointer ${
                    selected ? 'ring-2 ring-offset-1 ring-[#254EDB] scale-110' : 'hover:scale-105'
                  }`}
                  style={{
                    backgroundColor: sw.color,
                    border: `1px solid ${sw.ring}`,
                  }}
                />
              );
            })}
          </div>
        </div>

        {/* Right: Telemetry, History, Import/Export, Settings & Create CTA */}
        <div className="flex flex-wrap items-center justify-end gap-1.5 sm:shrink-0">
          <div className="hidden 2xl:flex items-center gap-1.5 rounded-md border border-[#E5E0D6] bg-[#FAF8F4] px-2 py-1 font-mono-num text-[11px] text-[#4C4843]">
            <span className="w-1.5 h-1.5 rounded-full bg-[#1F8A5B]" />
            {fps} FPS
          </div>

          <input
            ref={importInputRef}
            type="file"
            accept=".psd,.zip,.json,application/zip,application/json"
            className="hidden"
            onChange={async (e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (f) await handleImportFile(f);
            }}
          />

          <button
            onClick={() => setHistoryOpen(true)}
            title="查看本地历史记录（自动保存，刷新不丢失）"
            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11.5px] font-medium transition cursor-pointer ${
              historyOpen
                ? 'border-[#254EDB] bg-[#254EDB]/10 text-[#254EDB]'
                : 'border-[#E2DDD3] bg-white hover:border-[#254EDB]/40 hover:text-[#254EDB] text-[#2A2825]'
            }`}
          >
            <History className="w-3.5 h-3.5" />
            <span>历史</span>
            {historyRecords.length > 0 && (
              <span className="rounded bg-[#254EDB]/12 px-1.5 py-0.2 font-mono-num text-[10px] font-semibold text-[#254EDB]">
                {historyRecords.length}
              </span>
            )}
          </button>

          <button
            onClick={() => importInputRef.current?.click()}
            disabled={isImporting}
            title="导入商业分件 PSD (.psd)、KomaRig 资产包 (.zip) 或历史备份包"
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#E2DDD3] bg-white hover:border-[#254EDB]/40 hover:text-[#254EDB] px-2.5 py-1.5 text-[11.5px] font-medium text-[#2A2825] transition cursor-pointer disabled:opacity-50"
          >
            {isImporting ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Upload className="w-3.5 h-3.5" />
            )}
            导入
          </button>

          <button
            onClick={() => setQaOpen(true)}
            title="编译真实 .moc3 引擎并一键生成 12 节点 Body XYZ 压力图与胸腰接缝特写"
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#E2DDD3] bg-white hover:border-[#254EDB]/40 hover:text-[#254EDB] px-2.5 py-1.5 text-[11.5px] font-medium text-[#2A2825] transition cursor-pointer"
          >
            <ShieldCheck className="w-3.5 h-3.5 text-[#254EDB]" />
            质检出图
          </button>

          <button
            popoverTarget="export-formats"
            onClick={(event) => {
              const menu = exportMenu.current;
              if (!menu) return;
              const rect = event.currentTarget.getBoundingClientRect();
              menu.style.top = `${rect.bottom + 6}px`;
              menu.style.right = `${Math.max(8, Math.min(window.innerWidth - rect.right, window.innerWidth - 288))}px`;
            }}
            disabled={isExporting}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#254EDB]/30 bg-[#EEF2FD] hover:bg-[#E0E7FB] px-2.5 py-1.5 text-[11.5px] font-medium text-[#1D40BC] transition cursor-pointer disabled:opacity-50"
          >
            {isExporting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Download className="w-3.5 h-3.5" />}
            {isExporting ? '导出中' : '导出'}
            <ChevronDown className="w-3.5 h-3.5" />
          </button>
          <div
            ref={exportMenu}
            id="export-formats"
            popover="auto"
            className="fixed inset-auto m-0 w-[296px] max-w-[calc(100vw-16px)] rounded-xl border border-[#E2DDD3] bg-white p-1.5 shadow-lg"
          >
            {EXPORT_FORMATS.map((format) => (
              <button
                key={format.label}
                onClick={() => handleExport(format)}
                className="flex w-full items-center justify-between rounded-lg px-3 py-2.5 text-left text-xs font-medium text-[#2A2825] hover:bg-[#EEF2FD] hover:text-[#1D40BC] cursor-pointer"
              >
                {format.label}
                <span className="text-[11px] font-normal text-[#746F66]">{format.detail}</span>
              </button>
            ))}
          </div>

          <button
            onClick={openApiSettings}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11.5px] font-medium transition cursor-pointer ${
              hasImageGenReady && hasPostProcessKey
                ? 'border-[#1F8A5B]/30 bg-[#1F8A5B]/8 text-[#166A45] hover:bg-[#1F8A5B]/15'
                : 'border-[#E2DDD3] bg-white text-[#4C4843] hover:border-[#254EDB]/40 hover:text-[#254EDB]'
            }`}
          >
            <KeyRound className="w-3.5 h-3.5" />
            {apiStatus}
          </button>

          <button
            onClick={() => {
              setSelectedDraftForCreator(null);
              setCreatorOpen(true);
            }}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[#254EDB] hover:bg-[#1D40BC] px-3 py-1.5 text-[12px] font-semibold text-white shadow-xs transition cursor-pointer"
          >
            <ImagePlus className="w-3.5 h-3.5" />
            更换立绘
          </button>
        </div>
      </header>

      {/* MAIN 3-COLUMN WORKSPACE: Left Parts Rail | Center Drafting Stage + Bottom Dock | Right Parameter Inspector */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        {/* LEFT RAIL: Active Character Card + Parts Layers Stack (Cubism/Figma style) */}
        <PartsLayerRail
          model={model}
          historyRecords={historyRecords}
          loadingRecordId={loadingRecordId}
          highlightedPartId={highlightedPartId}
          hasApiKey={hasPostProcessKey}
          onTogglePartVisible={handleTogglePartVisible}
          onMovePartZ={handleMovePartZ}
          onUpdatePart={handleUpdatePart}
          onHighlightPart={setHighlightedPartId}
          onRegeneratePart={handleRegeneratePart}
          onOpenCreator={() => {
            setSelectedDraftForCreator(null);
            setCreatorOpen(true);
          }}
          onSelectHistoryRecord={handleSelectHistoryRecord}
          onSelectPreset={handleSelectPreset}
          onOpenHistory={() => setHistoryOpen(true)}
          onQuickImport={() => importInputRef.current?.click()}
        />

        {/* CENTER STAGE + BOTTOM FLOATING KINETIC DOCK */}
        <main className="relative flex-1 h-full min-w-0 overflow-hidden">
          <Live2DStage
            ref={stageRef}
            model={model}
            manualParams={params}
            settings={settings}
            activeMotion={activeMotion}
            isRecording={isRecording}
            highlightedPartId={highlightedPartId}
            resetCameraTrigger={resetCameraTrigger}
            onFpsUpdate={setFps}
            onEffectiveParamsSample={setLiveParams}
            onLandmarksChange={handleLandmarksChange}
            onMotionComplete={() => setActiveMotion(null)}
          />

          {/* Floating Live Recording Control Bar (pure UI overlay, never baked into exported video) */}
          {isRecording && (
            <div className="absolute top-12 left-1/2 -translate-x-1/2 z-30 pointer-events-auto">
              <div className="inline-flex items-center gap-2.5 rounded-full border border-[#DC2626]/35 bg-[#1A1917]/92 backdrop-blur-md px-3.5 py-1.5 text-xs text-white shadow-xl">
                <span className="inline-flex items-center gap-1.5 font-semibold text-[#FCA5A5]">
                  <span className="w-2 h-2 rounded-full bg-[#EF4444] animate-pulse" />
                  REC {String(Math.floor(recordElapsedSec / 60)).padStart(2, '0')}:
                  {String(recordElapsedSec % 60).padStart(2, '0')}
                </span>
                {recordMeta && (
                  <span className="text-[10.5px] font-mono-num text-white/65">
                    {recordMeta.width}×{recordMeta.height}
                  </span>
                )}
                <span className="text-[11px] text-white/80 hidden sm:inline">
                  自动轮播表情与动作中
                </span>
                <button
                  type="button"
                  onClick={handleToggleRecording}
                  className="inline-flex items-center gap-1 rounded-full bg-[#DC2626] hover:bg-[#B91C1C] px-2.5 py-0.5 text-[11px] font-semibold text-white transition cursor-pointer"
                >
                  <Square className="w-2.5 h-2.5 fill-current" />
                  结束并下载
                </button>
              </div>
            </div>
          )}

          {/* Subtle top-left interaction legend + live autonomous performance pill */}
          <div className="pointer-events-none absolute top-4 left-4 z-20 flex items-center gap-2 flex-wrap">
            <div
              className={`inline-flex items-center gap-2 rounded-md px-2.5 py-1 text-[10.5px] backdrop-blur-sm border ${
                settings.background === 'ink'
                  ? 'bg-black/40 border-white/10 text-zinc-300'
                  : 'bg-white/75 border-[#E2DDD3] text-[#66615B]'
              }`}
            >
              <span>左键拖拽: 视线跟随</span>
              <span className="opacity-40">·</span>
              <span>点击: 跳跃回弹</span>
              <span className="opacity-40">·</span>
              <span>滚轮缩放</span>
              <span className="opacity-40">·</span>
              <span>拖入/粘贴图片换立绘</span>
            </div>
            {settings.autoIdle && idleActLabel && (
              <div
                className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[10.5px] font-medium backdrop-blur-sm border transition-all ${
                  settings.background === 'ink'
                    ? 'bg-[#254EDB]/30 border-[#60A5FA]/30 text-blue-100'
                    : 'bg-[#EEF2FD]/90 border-[#254EDB]/25 text-[#254EDB]'
                }`}
              >
                <span className="w-1.5 h-1.5 rounded-full bg-[#254EDB] animate-pulse" />
                <span>自由演出 · {idleActLabel}</span>
              </div>
            )}
          </div>

          {/* BOTTOM FLOATING PERFORMANCE DOCK (Clean balanced 2-row compact dock) */}
          <div className="absolute bottom-3.5 left-1/2 -translate-x-1/2 z-20 max-w-[96%] pointer-events-auto">
            <div className="flex flex-col gap-1.5 rounded-xl border border-[#DFD9CE] bg-white/90 backdrop-blur-xl px-3 py-2 shadow-[0_8px_24px_rgba(26,25,23,0.09)]">
              {/* Row 1: Expressions + View Reset */}
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1 flex-nowrap">
                  <span className="text-[10px] font-semibold text-[#8C867D] w-7 shrink-0 whitespace-nowrap">
                    表情
                  </span>
                  {EXPRESSION_PRESETS.map((expr) => {
                    const active = activeExpression === expr.id;
                    return (
                      <button
                        key={expr.id}
                        onClick={() => handleExpressionClick(expr.id)}
                        className={`rounded-md px-2.5 py-0.5 text-[11px] font-medium whitespace-nowrap shrink-0 transition cursor-pointer ${
                          active
                            ? 'bg-[#254EDB] text-white shadow-xs'
                            : 'bg-[#F4F1EA] text-[#3B3834] hover:bg-[#E8E3D9]'
                        }`}
                      >
                        {expr.label}
                      </button>
                    );
                  })}
                </div>
                <div className="h-4 w-[1px] bg-[#E2DDD3] shrink-0" />
                <button
                  onClick={() => setResetCameraTrigger((n) => n + 1)}
                  title="重置画布视角"
                  className="inline-flex items-center gap-1 rounded-md border border-[#E2DDD3] bg-[#FAF8F4] hover:bg-[#EFECE4] px-2 py-0.5 text-[10.5px] font-medium text-[#4C4843] whitespace-nowrap transition cursor-pointer shrink-0"
                >
                  <RotateCcw className="w-3 h-3" />
                  复位
                </button>
              </div>

              {/* Row 2: Motions + Video Recorder + Phase-2 MoCap Ready */}
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-1 flex-nowrap">
                  <span className="text-[10px] font-semibold text-[#8C867D] w-7 shrink-0 whitespace-nowrap">
                    动作
                  </span>
                  {MOTION_PRESETS.map((m) => {
                    const active = activeMotion?.id === m.id;
                    return (
                      <button
                        key={m.id}
                        onClick={() => handleMotionClick(m.id)}
                        className={`rounded-md px-2.5 py-0.5 text-[11px] font-medium whitespace-nowrap shrink-0 transition cursor-pointer ${
                          active
                            ? 'bg-[#E85D2A] text-white shadow-xs'
                            : 'bg-white border border-[#E2DDD3] text-[#3B3834] hover:border-[#E85D2A]/50 hover:text-[#E85D2A]'
                        }`}
                      >
                        {m.label}
                      </button>
                    );
                  })}
                </div>
                <div className="h-4 w-[1px] bg-[#E2DDD3] shrink-0" />
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    onClick={handleToggleRecording}
                    title={
                      isRecording
                        ? '点击结束录制并自动下载视频'
                        : '点击开始录制角色紧凑画幅视频（自动循环演示动作与表情）'
                    }
                    className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-0.5 text-[10.5px] font-semibold whitespace-nowrap transition cursor-pointer shrink-0 ${
                      isRecording
                        ? 'border-[#DC2626] bg-[#DC2626] hover:bg-[#B91C1C] text-white shadow-xs'
                        : 'border-[#DC2626]/35 bg-[#FEF2F2] hover:bg-[#FEE2E2] text-[#B91C1C]'
                    }`}
                  >
                    {isRecording ? (
                      <>
                        <Square className="w-2.5 h-2.5 fill-current" />
                        结束 {String(Math.floor(recordElapsedSec / 60)).padStart(2, '0')}:
                        {String(recordElapsedSec % 60).padStart(2, '0')}
                      </>
                    ) : (
                      <>
                        <Circle className="w-2.5 h-2.5 fill-[#DC2626] text-[#DC2626]" />
                        录制视频
                      </>
                    )}
                  </button>
                  <button
                    onClick={() =>
                      showToast('二期摄像头动捕总线 window.__NANO_LIVE2D_BUS__ 已就绪，后续接入 MediaPipe 即可实时驱动！')
                    }
                    title="二期摄像头动捕总线已就绪"
                    className="inline-flex items-center gap-1 rounded-md border border-[#0D9488]/30 bg-[#0D9488]/8 hover:bg-[#0D9488]/15 px-2 py-0.5 text-[10.5px] font-medium text-[#0F766E] whitespace-nowrap transition cursor-pointer shrink-0"
                  >
                    <Video className="w-3 h-3" />
                    动捕
                  </button>
                </div>
              </div>
            </div>
          </div>

          {/* Floating Toast (capped width & 2-line clamp, click to dismiss) */}
          {toast && (
            <button
              type="button"
              onClick={() => setToast(null)}
              title="点击关闭提示"
              className="absolute top-14 left-1/2 -translate-x-1/2 z-40 max-w-[460px] rounded-xl border border-[#1A1917]/15 bg-[#1A1917]/95 px-4 py-2 text-left text-xs font-medium text-white shadow-xl flex items-start gap-2 cursor-pointer hover:bg-[#1A1917]"
            >
              <Sparkles className="w-3.5 h-3.5 text-[#FBBF24] shrink-0 mt-0.5" />
              <span className="line-clamp-2 break-words leading-relaxed">{toast}</span>
            </button>
          )}
        </main>

        {/* RIGHT RAIL: Tabbed Hardware Fader Rig Inspector */}
        <ParamSidebar
          params={params}
          liveParams={liveParams}
          toggles={modelToggles}
          headTuning={model.headTuning}
          onParamChange={handleParamChange}
          onToggleChange={handleToggleParamChange}
          onHeadTuningChange={handleHeadTuningChange}
          onResetParams={handleResetParams}
        />
      </div>

      {/* CREATOR & DECOMPOSER STUDIO MODAL */}
      <CreatorModal
        open={creatorOpen}
        hasImageGenReady={hasImageGenReady}
        hasPostProcessKey={hasPostProcessKey}
        disableEsc={settingsOpen}
        uploadDrafts={uploadDrafts}
        initialDraft={selectedDraftForCreator}
        onClose={() => {
          setCreatorOpen(false);
          setSelectedDraftForCreator(null);
        }}
        onOpenSettings={openApiSettings}
        onModelCreated={handleModelCreated}
        onModelReady={handleModelReady}
        onDraftSaved={handleDraftSaved}
        onImportBundleFile={handleImportFile}
      />

      {/* HISTORY & IMPORT/EXPORT DRAWER */}
      <HistoryDrawer
        open={historyOpen}
        records={historyRecords}
        uploadDrafts={uploadDrafts}
        activeModel={model}
        isImporting={isImporting}
        isExporting={isExporting}
        isExportingAll={isExportingAll}
        loadingRecordId={loadingRecordId}
        exportingRecordId={exportingRecordId}
        onClose={() => setHistoryOpen(false)}
        onSelectRecord={handleSelectHistoryRecord}
        onSelectPreset={handleSelectPreset}
        onRenameRecord={handleRenameHistoryRecord}
        onDeleteRecord={handleDeleteHistoryRecord}
        onClearAll={handleClearAllHistory}
        onExportCurrent={() => handleExport(RIG_BACKUP)}
        onExportRecord={handleExportHistoryRecord}
        onExportAll={handleExportAllHistory}
        onImportFile={handleImportFile}
        onUseUploadDraft={handleUseUploadDraft}
        onDeleteUploadDraft={handleDeleteUploadDraft}
        onOpenCreator={() => {
          setSelectedDraftForCreator(null);
          setCreatorOpen(true);
        }}
      />

      {/* API SETTINGS MODAL */}
      <ApiSettingsModal
        open={settingsOpen}
        hasServerKey={apiHealth?.hasServerKey ?? false}
        serverProvider={apiHealth?.provider}
        imageGenHealth={imageGenHealth}
        onClose={() => setSettingsOpen(false)}
        onKeySaved={refreshHealth}
      />

      {/* REAL-ENGINE 12-NODE BODY XYZ & SEAM QA MODAL */}
      <RigQaModal
        open={qaOpen}
        model={model}
        activeToggles={params.toggleValues}
        onClose={() => setQaOpen(false)}
      />
    </div>
  );
}
