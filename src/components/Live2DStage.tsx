import React, { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import type {
  AvatarLandmarks,
  AvatarModel,
  MocapFrame,
  MotionId,
  RigParams,
  ViewerSettings,
} from '../types/rig';
import { Live2DWebGLRenderer, type CameraTransform } from '../engine/live2dRenderer';
import {
  createInitialPhysicsState,
  evaluateMotion,
  stepPhysics,
  triggerBounceImpulse,
} from '../engine/physics';
import { evaluateOrganicIdle } from '../engine/idleChoreographer';
import { MOTION_PRESETS } from '../engine/presets';
import {
  StageVideoRecorder,
  type RecordingResult,
  type RecordingStartInfo,
} from '../utils/stageRecorder';

export interface Live2DStageHandle {
  startRecording: () => RecordingStartInfo;
  stopRecording: () => Promise<RecordingResult | null>;
}

interface Live2DStageProps {
  model: AvatarModel;
  manualParams: RigParams;
  settings: ViewerSettings;
  activeMotion: { id: MotionId; startedAt: number } | null;
  isRecording?: boolean;
  highlightedPartId: string | null;
  resetCameraTrigger: number;
  onFpsUpdate: (fps: number) => void;
  onEffectiveParamsSample?: (params: RigParams) => void;
  onLandmarksChange: (next: AvatarLandmarks) => void;
  onMotionComplete: () => void;
}

declare global {
  interface Window {
    __NANO_LIVE2D_BUS__?: {
      pushFrame: (frame: MocapFrame) => void;
      clearExternal: () => void;
      getLastParams: () => RigParams;
    };
  }
}

type LandmarkPinKey =
  | 'headPivot'
  | 'headCenter'
  | 'leftEye'
  | 'rightEye'
  | 'mouth'
  | 'hairRootL'
  | 'hairRootR'
  | 'bustCenter';

const LANDMARK_PINS: Array<{ key: LandmarkPinKey; label: string; color: string }> = [
  { key: 'headPivot', label: '颈部枢纽', color: '#e85d2a' },
  { key: 'headCenter', label: '头部中心', color: '#254edb' },
  { key: 'leftEye', label: '左眼', color: '#0d9488' },
  { key: 'rightEye', label: '右眼', color: '#0d9488' },
  { key: 'mouth', label: '嘴部', color: '#d97706' },
  { key: 'hairRootL', label: '左发根', color: '#4f46e5' },
  { key: 'hairRootR', label: '右发根', color: '#4f46e5' },
  { key: 'bustCenter', label: '胸部物理点', color: '#be123c' },
];

export const Live2DStage = forwardRef<Live2DStageHandle, Live2DStageProps>(function Live2DStage(
  {
    model,
    manualParams,
    settings,
    activeMotion,
    isRecording = false,
    highlightedPartId,
    resetCameraTrigger,
    onFpsUpdate,
    onEffectiveParamsSample,
    onLandmarksChange,
    onMotionComplete,
  },
  ref
) {
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const rendererRef = useRef<Live2DWebGLRenderer | null>(null);
  const [webglError, setWebglError] = useState<string | null>(null);
  const [camera, setCamera] = useState<CameraTransform>({ panX: 0, panY: 0.015, zoom: 1.0 });
  const cameraRef = useRef<CameraTransform>(camera);
  cameraRef.current = camera;

  // Live mutable refs for zero-overhead 60-165fps rAF loop
  const modelRef = useRef(model);
  modelRef.current = model;
  const manualParamsRef = useRef(manualParams);
  manualParamsRef.current = manualParams;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const activeMotionRef = useRef(activeMotion);
  activeMotionRef.current = activeMotion;
  const isRecordingRef = useRef(isRecording);
  isRecordingRef.current = isRecording;
  const highlightedPartRef = useRef(highlightedPartId);
  highlightedPartRef.current = highlightedPartId;

  const physicsRef = useRef(createInitialPhysicsState());
  const idleMicroWeightRef = useRef(1);
  const smoothParamsRef = useRef<RigParams>({ ...manualParams });
  const externalMocapRef = useRef<{ frame: MocapFrame; receivedAt: number } | null>(null);
  const recorderRef = useRef<StageVideoRecorder | null>(null);

  useImperativeHandle(
    ref,
    () => ({
      startRecording() {
        const canvas = canvasRef.current;
        const renderer = rendererRef.current;
        if (!canvas || !renderer) {
          throw new Error('WebGL 舞台尚未就绪，请稍后再试。');
        }
        if (recorderRef.current) {
          return recorderRef.current.getInfo();
        }
        // Synchronously render one fresh frame before initializing recorder so
        // preserveDrawingBuffer=false never yields a blank silhouette scan or blank frame 0.
        renderer.render(
          modelRef.current,
          smoothParamsRef.current,
          physicsRef.current,
          cameraRef.current,
          {
            showMesh: settingsRef.current.showMesh,
            highlightedPartId: null,
          }
        );
        const rec = new StageVideoRecorder(
          canvas,
          modelRef.current,
          cameraRef.current,
          settingsRef.current.background
        );
        recorderRef.current = rec;
        return rec.getInfo();
      },
      async stopRecording() {
        const rec = recorderRef.current;
        recorderRef.current = null;
        if (!rec) return null;
        return rec.stop();
      },
    }),
    []
  );

  // Pointer tracking state (auto-releases after ~1.8s of mouse stillness so idle playback resumes!)
  const pointerTargetRef = useRef({ active: false, nx: 0, ny: 0, lastMovedAt: 0 });
  const lastClientPosRef = useRef({ x: -9999, y: -9999 });
  const dragStateRef = useRef<{
    mode: 'none' | 'look' | 'pan';
    startX: number;
    startY: number;
    moved: boolean;
    origPanX: number;
    origPanY: number;
  }>({ mode: 'none', startX: 0, startY: 0, moved: false, origPanX: 0, origPanY: 0 });

  const [draggingPin, setDraggingPin] = useState<LandmarkPinKey | null>(null);

  // Reset camera when requested
  useEffect(() => {
    if (resetCameraTrigger > 0) {
      setCamera({ panX: 0, panY: 0.015, zoom: 1.0 });
    }
  }, [resetCameraTrigger]);

  // Trigger bounce impulse when bounce motion starts
  useEffect(() => {
    if (activeMotion?.id === 'bounce') {
      triggerBounceImpulse(physicsRef.current, 1.15);
    }
  }, [activeMotion]);

  // Register global Phase-2 Motion Capture Bus (for future webcam / MediaPipe FaceLandmarker)
  useEffect(() => {
    window.__NANO_LIVE2D_BUS__ = {
      pushFrame(frame: MocapFrame) {
        externalMocapRef.current = { frame, receivedAt: performance.now() };
      },
      clearExternal() {
        externalMocapRef.current = null;
      },
      getLastParams() {
        return { ...smoothParamsRef.current };
      },
    };
    return () => {
      delete window.__NANO_LIVE2D_BUS__;
    };
  }, []);

  // Initialize WebGL Renderer & main animation loop
  useEffect(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return;

    let renderer: Live2DWebGLRenderer;
    try {
      renderer = new Live2DWebGLRenderer(canvas);
      rendererRef.current = renderer;
      setWebglError(null);
    } catch (err: any) {
      setWebglError(err?.message || 'WebGL 初始化失败');
      return;
    }

    renderer.syncParts(modelRef.current.parts);

    let rafId = 0;
    let lastTime = performance.now();
    let fpsFrames = 0;
    let fpsLastReport = performance.now();
    let lastUiSync = 0;

    // Auto-blink state machine
    let nextBlinkAt = performance.now() + 2600;
    let blinkStartAt = -1;
    const blinkDuration = 220;

    const handleResize = () => {
      const rect = container.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      renderer.resize(rect.width, rect.height, dpr);
    };
    handleResize();
    const ro = new ResizeObserver(handleResize);
    ro.observe(container);

    const tick = (now: number) => {
      rafId = requestAnimationFrame(tick);
      const dt = Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000));
      lastTime = now;

      const s = settingsRef.current;
      const base = manualParamsRef.current;
      const target: RigParams = { ...base };

      // 1) Auto Breathing
      if (s.autoBreath) {
        const breathWave = 0.5 + 0.5 * Math.sin(now * 0.0021);
        target.breath = Math.min(1, Math.max(0, base.breath + breathWave * 0.65));
      }

      // 2) Cursor / Drag Follow (Circular Soft-Clamp; auto-yields after 1.8s of mouse stillness,
      // and ignores passive hover while recording so clicking "Stop Record" never jerks the gaze!)
      const isDraggingLook = dragStateRef.current.mode === 'look';
      const pointerFresh =
        pointerTargetRef.current.active &&
        (isDraggingLook || (!isRecordingRef.current && now - pointerTargetRef.current.lastMovedAt < 1800));
      const pointerTracking = Boolean(s.dragFollow && !s.editLandmarks && pointerFresh);
      if (pointerTracking) {
        const { nx, ny } = pointerTargetRef.current;
        const r = Math.hypot(nx, ny);
        const softScale = r > 1e-4 ? Math.tanh(r * 1.05) / r : 0;
        const mx = nx * softScale;
        const my = ny * softScale;
        target.angleX = Math.max(-30, Math.min(30, base.angleX + mx * 20));
        target.angleY = Math.max(-30, Math.min(30, base.angleY - my * 16));
        target.angleZ = Math.max(-30, Math.min(30, base.angleZ + mx * 6.5));
        target.eyeBallX = Math.max(-1, Math.min(1, base.eyeBallX + mx * 0.95));
        target.eyeBallY = Math.max(-1, Math.min(1, base.eyeBallY - my * 0.85));
        target.bodyAngleX = Math.max(-10, Math.min(10, base.bodyAngleX + mx * 7.5));
        target.bodyAngleY = Math.max(-15, Math.min(10, (base.bodyAngleY ?? 0) - my * (my > 0 ? 11.5 : 7.0)));
        target.bodyAngleZ = Math.max(-10, Math.min(10, base.bodyAngleZ + mx * 4.5));
      }

      // 2.5) Subtle continuous organic sway between dock combos so the character always feels alive
      const desiredMicro = (s.autoIdle || isRecordingRef.current) && !s.editLandmarks && !pointerTracking ? 1 : 0;
      const microRate = desiredMicro < idleMicroWeightRef.current ? 10 : 4;
      idleMicroWeightRef.current +=
        (desiredMicro - idleMicroWeightRef.current) * (1 - Math.exp(-microRate * dt));
      if (idleMicroWeightRef.current > 0.005) {
        const micro = evaluateOrganicIdle(now * 0.001);
        const mw = idleMicroWeightRef.current * (activeMotionRef.current ? 0.35 : 0.65);
        if (micro.angleX !== undefined) target.angleX = Math.max(-30, Math.min(30, target.angleX + micro.angleX * mw));
        if (micro.angleY !== undefined) target.angleY = Math.max(-30, Math.min(30, target.angleY + micro.angleY * mw));
        if (micro.angleZ !== undefined) target.angleZ = Math.max(-30, Math.min(30, target.angleZ + micro.angleZ * mw));
        if (micro.bodyAngleX !== undefined) target.bodyAngleX = Math.max(-10, Math.min(10, target.bodyAngleX + micro.bodyAngleX * mw));
        if (micro.bodyAngleZ !== undefined) target.bodyAngleZ = Math.max(-10, Math.min(10, target.bodyAngleZ + micro.bodyAngleZ * mw));
        if (micro.eyeBallX !== undefined) target.eyeBallX = Math.max(-1, Math.min(1, target.eyeBallX + micro.eyeBallX * mw));
        if (micro.eyeBallY !== undefined) target.eyeBallY = Math.max(-1, Math.min(1, target.eyeBallY + micro.eyeBallY * mw));
      }

      // 3) Procedural Motion Override
      const motion = activeMotionRef.current;
      if (motion) {
        const preset = MOTION_PRESETS.find((m) => m.id === motion.id);
        const dur = preset?.durationMs || 1500;
        const t = (now - motion.startedAt) / dur;
        if (t >= 1) {
          onMotionComplete();
        } else {
          const ov = evaluateMotion(motion.id, t);
          if (ov.angleX !== undefined) target.angleX = Math.max(-30, Math.min(30, target.angleX + ov.angleX));
          if (ov.angleY !== undefined) target.angleY = Math.max(-30, Math.min(30, target.angleY + ov.angleY));
          if (ov.angleZ !== undefined) target.angleZ = Math.max(-30, Math.min(30, target.angleZ + ov.angleZ));
          if (ov.bodyAngleX !== undefined) target.bodyAngleX = Math.max(-10, Math.min(10, target.bodyAngleX + ov.bodyAngleX));
          if (ov.bodyAngleZ !== undefined) target.bodyAngleZ = Math.max(-10, Math.min(10, target.bodyAngleZ + ov.bodyAngleZ));
          if (ov.eyeLOpen !== undefined) target.eyeLOpen = Math.max(0, Math.min(1, target.eyeLOpen * ov.eyeLOpen));
          if (ov.eyeROpen !== undefined) target.eyeROpen = Math.max(0, Math.min(1, target.eyeROpen * ov.eyeROpen));
          if (ov.mouthOpenY !== undefined) target.mouthOpenY = Math.max(target.mouthOpenY, ov.mouthOpenY);
          if (ov.browY !== undefined) target.browY = Math.max(-1, Math.min(1, target.browY + ov.browY));
          if (ov.eyeBallX !== undefined) target.eyeBallX = Math.max(-1, Math.min(1, target.eyeBallX + ov.eyeBallX));
          if (ov.eyeBallY !== undefined) target.eyeBallY = Math.max(-1, Math.min(1, target.eyeBallY + ov.eyeBallY));
          if (ov.cheekBlush !== undefined) target.cheekBlush = Math.max(0, Math.min(1, target.cheekBlush + ov.cheekBlush));
          if (ov.wind !== undefined) target.wind = Math.max(target.wind, ov.wind);
        }
      }

      // 4) Auto Blink (respects wink / sleepy base eye openness)
      if (s.autoBlink) {
        if (blinkStartAt < 0 && now >= nextBlinkAt) {
          blinkStartAt = now;
        }
        if (blinkStartAt >= 0) {
          const bt = (now - blinkStartAt) / blinkDuration;
          if (bt >= 1) {
            blinkStartAt = -1;
            const doubleBlink = Math.random() < 0.22;
            nextBlinkAt = now + (doubleBlink ? 240 : 2400 + Math.random() * 3200);
          } else {
            const closeAmt = Math.sin(bt * Math.PI);
            target.eyeLOpen *= 1 - closeAmt;
            target.eyeROpen *= 1 - closeAmt;
          }
        }
      }

      // 5) Future Phase-2 External MoCap Frame Override (if fresh within 250ms)
      if (externalMocapRef.current && now - externalMocapRef.current.receivedAt < 250) {
        Object.assign(target, externalMocapRef.current.frame.params);
      }

      // Smooth exponential damping for silky Live2D feel (eyes lead briskly, head & body follow gracefully)
      const lerpFast = 1 - Math.exp(-18 * dt);
      const lerpMed = 1 - Math.exp(-11 * dt);
      const lerpHead = 1 - Math.exp(-8.5 * dt);
      const sp = smoothParamsRef.current;

      sp.angleX += (target.angleX - sp.angleX) * lerpHead;
      sp.angleY += (target.angleY - sp.angleY) * lerpHead;
      sp.angleZ += (target.angleZ - sp.angleZ) * lerpHead;
      sp.eyeLOpen += (target.eyeLOpen - sp.eyeLOpen) * lerpFast;
      sp.eyeROpen += (target.eyeROpen - sp.eyeROpen) * lerpFast;
      sp.eyeBallX += (target.eyeBallX - sp.eyeBallX) * lerpFast;
      sp.eyeBallY += (target.eyeBallY - sp.eyeBallY) * lerpFast;
      sp.browY += (target.browY - sp.browY) * lerpMed;
      sp.mouthOpenY += (target.mouthOpenY - sp.mouthOpenY) * lerpFast;
      sp.cheekBlush += (target.cheekBlush - sp.cheekBlush) * lerpMed;
      sp.bodyAngleX += (target.bodyAngleX - sp.bodyAngleX) * lerpHead;
      sp.bodyAngleY = (sp.bodyAngleY ?? 0) + ((target.bodyAngleY ?? 0) - (sp.bodyAngleY ?? 0)) * lerpHead;
      sp.bodyAngleZ += (target.bodyAngleZ - sp.bodyAngleZ) * lerpHead;
      sp.breath += (target.breath - sp.breath) * lerpMed;
      sp.physicsStrength = target.physicsStrength;
      sp.bustPhysics = target.bustPhysics;
      sp.hairPhysics = target.hairPhysics;
      sp.wind += (target.wind - sp.wind) * lerpMed;
      const targetToggles = target.toggleValues ?? {};
      const nextToggles: Record<string, number> = { ...(sp.toggleValues ?? {}) };
      for (const key of new Set([...Object.keys(nextToggles), ...Object.keys(targetToggles)])) {
        const cur = nextToggles[key] ?? 0;
        const dst = targetToggles[key] ?? 0;
        nextToggles[key] = Math.abs(dst - cur) < 0.005 ? dst : cur + (dst - cur) * lerpFast;
      }
      sp.toggleValues = nextToggles;

      // Advance spring-damper pendulum physics
      stepPhysics(physicsRef.current, sp, dt, s.physicsEnabled);

      // Render WebGL Live2D ArtMeshes
      renderer.render(modelRef.current, sp, physicsRef.current, cameraRef.current, {
        showMesh: s.showMesh,
        highlightedPartId: recorderRef.current ? null : highlightedPartRef.current,
      });

      // Synchronously composite fresh WebGL backbuffer onto tight-framed portrait recording canvas
      if (recorderRef.current) {
        recorderRef.current.captureFrame(canvas, now);
      }

      // Report live FPS
      fpsFrames++;
      if (now - fpsLastReport >= 450) {
        const fps = Math.round((fpsFrames * 1000) / (now - fpsLastReport));
        onFpsUpdate(fps);
        fpsFrames = 0;
        fpsLastReport = now;
      }

      // Throttled live readout callback (15Hz)
      if (onEffectiveParamsSample && now - lastUiSync > 66) {
        lastUiSync = now;
        onEffectiveParamsSample({ ...sp });
      }
    };

    rafId = requestAnimationFrame(tick);

    return () => {
      cancelAnimationFrame(rafId);
      ro.disconnect();
      if (recorderRef.current) {
        void recorderRef.current.stop();
        recorderRef.current = null;
      }
      renderer.dispose();
      rendererRef.current = null;
    };
  }, []);

  // Sync textures whenever parts change
  useEffect(() => {
    rendererRef.current?.syncParts(model.parts);
  }, [model.parts]);

  // Coordinate conversions for interactive Landmark Calibration overlay
  const normToStagePercent = (nx: number, ny: number): { left: string; top: string } => {
    const el = containerRef.current;
    if (!el) return { left: `${nx * 100}%`, top: `${ny * 100}%` };
    const rect = el.getBoundingClientRect();
    const mw = model.width || 864;
    const mh = model.height || 1152;
    const scale = Math.min(rect.width / mw, rect.height / mh) * 0.92 * camera.zoom;
    const px = (nx - 0.5) * mw * scale + rect.width * 0.5 + camera.panX * rect.width;
    const py = (ny - 0.5) * mh * scale + rect.height * 0.5 + camera.panY * rect.height;
    return {
      left: `${(px / Math.max(1, rect.width)) * 100}%`,
      top: `${(py / Math.max(1, rect.height)) * 100}%`,
    };
  };

  const clientToNorm = (clientX: number, clientY: number): { x: number; y: number } => {
    const el = containerRef.current;
    if (!el) return { x: 0.5, y: 0.5 };
    const rect = el.getBoundingClientRect();
    const px = clientX - rect.left;
    const py = clientY - rect.top;
    const mw = model.width || 864;
    const mh = model.height || 1152;
    const scale = Math.min(rect.width / mw, rect.height / mh) * 0.92 * camera.zoom;
    const nx = (px - rect.width * 0.5 - camera.panX * rect.width) / (mw * scale) + 0.5;
    const ny = (py - rect.height * 0.5 - camera.panY * rect.height) / (mh * scale) + 0.5;
    return {
      x: Math.max(0.03, Math.min(0.97, nx)),
      y: Math.max(0.03, Math.min(0.97, ny)),
    };
  };

  const updatePointerLook = (clientX: number, clientY: number, forceActivate = false) => {
    const el = containerRef.current;
    if (!el) return;
    const dist = Math.hypot(clientX - lastClientPosRef.current.x, clientY - lastClientPosRef.current.y);
    if (!forceActivate && dist < 2.5) return;
    lastClientPosRef.current = { x: clientX, y: clientY };
    const rect = el.getBoundingClientRect();
    const nx = ((clientX - rect.left) / rect.width) * 2 - 1;
    const ny = ((clientY - rect.top) / rect.height) * 2 - 1;
    pointerTargetRef.current = {
      active: true,
      nx: Math.max(-1.8, Math.min(1.8, nx * 1.2)),
      ny: Math.max(-1.8, Math.min(1.8, ny * 1.2)),
      lastMovedAt: performance.now(),
    };
  };

  const handlePointerDown = (e: React.PointerEvent) => {
    if (draggingPin) return;
    if (e.button === 2) {
      dragStateRef.current = {
        mode: 'pan',
        startX: e.clientX,
        startY: e.clientY,
        moved: false,
        origPanX: camera.panX,
        origPanY: camera.panY,
      };
      (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    } else if (e.button === 0) {
      dragStateRef.current = {
        mode: 'look',
        startX: e.clientX,
        startY: e.clientY,
        moved: false,
        origPanX: camera.panX,
        origPanY: camera.panY,
      };
      updatePointerLook(e.clientX, e.clientY, true);
    }
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    if (draggingPin && settings.editLandmarks) {
      const pt = clientToNorm(e.clientX, e.clientY);
      const next: AvatarLandmarks = { ...model.landmarks };
      if (draggingPin === 'leftEye') {
        next.leftEye = { ...next.leftEye, x: pt.x, y: pt.y };
        next.leftBrow = { ...next.leftBrow, x: pt.x, y: Math.max(0.05, pt.y - 0.055) };
        next.leftCheek = { x: pt.x - 0.01, y: Math.min(0.95, pt.y + 0.048) };
      } else if (draggingPin === 'rightEye') {
        next.rightEye = { ...next.rightEye, x: pt.x, y: pt.y };
        next.rightBrow = { ...next.rightBrow, x: pt.x, y: Math.max(0.05, pt.y - 0.055) };
        next.rightCheek = { x: pt.x + 0.01, y: Math.min(0.95, pt.y + 0.048) };
      } else if (draggingPin === 'mouth') {
        next.mouth = { ...next.mouth, x: pt.x, y: pt.y };
      } else if (draggingPin === 'bustCenter') {
        next.bustCenter = { ...next.bustCenter, x: pt.x, y: pt.y };
      } else {
        next[draggingPin] = { x: pt.x, y: pt.y };
      }
      onLandmarksChange(next);
      return;
    }

    const ds = dragStateRef.current;
    if (ds.mode === 'pan') {
      const el = containerRef.current;
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const dx = (e.clientX - ds.startX) / rect.width;
      const dy = (e.clientY - ds.startY) / rect.height;
      ds.moved = true;
      setCamera((c) => ({ ...c, panX: ds.origPanX + dx, panY: ds.origPanY + dy }));
      return;
    }

    if (ds.mode === 'look') {
      if (Math.hypot(e.clientX - ds.startX, e.clientY - ds.startY) > 6) {
        ds.moved = true;
      }
      updatePointerLook(e.clientX, e.clientY, true);
    } else if (settings.dragFollow && !settings.editLandmarks) {
      updatePointerLook(e.clientX, e.clientY, true);
    }
  };

  const handlePointerUp = (e: React.PointerEvent) => {
    if (draggingPin) {
      setDraggingPin(null);
      return;
    }
    const ds = dragStateRef.current;
    if (ds.mode === 'look' && !ds.moved && !settings.editLandmarks) {
      // Cute click-to-bounce ("ぴょん")
      triggerBounceImpulse(physicsRef.current, 1.0);
    }
    dragStateRef.current.mode = 'none';
    if ((e.currentTarget as HTMLElement).hasPointerCapture?.(e.pointerId)) {
      (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
    }
  };

  const handlePointerLeave = () => {
    if (dragStateRef.current.mode === 'none') {
      pointerTargetRef.current = { active: false, nx: 0, ny: 0, lastMovedAt: 0 };
    }
  };

  const handleWheel = (e: React.WheelEvent) => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.08 : 0.92;
    setCamera((c) => ({
      ...c,
      zoom: Math.max(0.45, Math.min(2.6, Number((c.zoom * factor).toFixed(3)))),
    }));
  };

  const bgClass =
    settings.background === 'chroma'
      ? 'bg-stage-chroma'
      : settings.background === 'grid'
      ? 'bg-stage-grid'
      : settings.background === 'ink'
      ? 'bg-stage-ink'
      : 'bg-stage-paper';

  const isDarkStage = settings.background === 'ink';
  const cropColor = isDarkStage ? 'border-white/20' : 'border-[#1a1917]/15';

  const getPinCoord = (key: LandmarkPinKey) => {
    const lm = model.landmarks;
    if (key === 'leftEye') return { x: lm.leftEye.x, y: lm.leftEye.y };
    if (key === 'rightEye') return { x: lm.rightEye.x, y: lm.rightEye.y };
    if (key === 'mouth') return { x: lm.mouth.x, y: lm.mouth.y };
    if (key === 'bustCenter') return { x: lm.bustCenter.x, y: lm.bustCenter.y };
    return lm[key];
  };

  return (
    <div
      ref={containerRef}
      className={`relative w-full h-full overflow-hidden select-none transition-colors duration-300 ${bgClass}`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerLeave={handlePointerLeave}
      onWheel={handleWheel}
      onContextMenu={(e) => e.preventDefault()}
    >
      {/* Subtle architectural drafting crop marks (hidden on chroma key) */}
      {settings.background !== 'chroma' && (
        <div className="pointer-events-none absolute inset-6 z-0">
          <div className={`absolute top-0 left-0 w-4 h-4 border-t-2 border-l-2 ${cropColor}`} />
          <div className={`absolute top-0 right-0 w-4 h-4 border-t-2 border-r-2 ${cropColor}`} />
          <div className={`absolute bottom-14 left-0 w-4 h-4 border-b-2 border-l-2 ${cropColor}`} />
          <div className={`absolute bottom-14 right-0 w-4 h-4 border-b-2 border-r-2 ${cropColor}`} />
          <div
            className={`absolute top-0.5 right-6 font-mono-num text-[10px] tracking-widest uppercase ${
              isDarkStage ? 'text-white/30' : 'text-[#1a1917]/30'
            }`}
          >
            ARTBOARD · {model.width}×{model.height} · ZOOM {Math.round(camera.zoom * 100)}%
          </div>
        </div>
      )}

      <canvas ref={canvasRef} className="relative z-10 w-full h-full block cursor-grab active:cursor-grabbing" />

      {webglError && (
        <div className="absolute inset-0 z-30 flex items-center justify-center bg-[#f4f1ea]/85 backdrop-blur-sm p-6">
          <div className="max-w-md rounded-2xl border border-[#e85d2a]/35 bg-white p-5 text-center shadow-lg">
            <p className="text-[#e85d2a] font-semibold mb-1">WebGL 渲染器初始化失败</p>
            <p className="text-xs text-[#66615b]">{webglError}</p>
          </div>
        </div>
      )}

      {/* Interactive Landmark Calibration Pins */}
      {settings.editLandmarks && (
        <div className="absolute inset-0 pointer-events-none z-30">
          <div className="absolute top-5 left-1/2 -translate-x-1/2 rounded-lg border border-[#254edb]/30 bg-white/95 px-4 py-1.5 text-xs font-medium text-[#1e3a8a] backdrop-blur-md shadow-md">
            锚点校准模式：拖拽控制点对齐双眼、嘴部、颈部枢纽与发根位置
          </div>
          {LANDMARK_PINS.map((pin) => {
            const pt = getPinCoord(pin.key);
            const pos = normToStagePercent(pt.x, pt.y);
            const isActive = draggingPin === pin.key;
            return (
              <div
                key={pin.key}
                style={{ left: pos.left, top: pos.top }}
                onPointerDown={(e) => {
                  e.stopPropagation();
                  setDraggingPin(pin.key);
                }}
                className="pointer-events-auto absolute -translate-x-1/2 -translate-y-1/2 group cursor-move"
              >
                <div
                  className={`w-4 h-4 rounded-full border-2 border-white shadow-md transition-transform ${
                    isActive ? 'scale-135' : 'group-hover:scale-125'
                  }`}
                  style={{ backgroundColor: pin.color }}
                />
                <span className="absolute left-1/2 top-5 -translate-x-1/2 whitespace-nowrap rounded bg-[#1a1917]/90 px-1.5 py-0.5 text-[10px] font-medium text-white shadow">
                  {pin.label}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
});
