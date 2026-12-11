import React, { useState } from 'react';
import { ChevronDown, ChevronUp, RotateCcw, Sliders, Wind, Smile, Sparkles } from 'lucide-react';
import type { HeadRigTuning, RigParams } from '../types/rig';

export interface ToggleControlItem {
  id: string;
  label: string;
  value: number;
}

interface ParamSidebarProps {
  params: RigParams;
  liveParams: RigParams;
  toggles?: ToggleControlItem[];
  headTuning?: HeadRigTuning;
  onParamChange: <K extends keyof RigParams>(key: K, value: RigParams[K]) => void;
  onToggleChange?: (paramId: string, value: number) => void;
  onHeadTuningChange?: (patch: Partial<HeadRigTuning> | null) => void;
  onResetParams: () => void;
}

type InspectorTab = 'face' | 'physics' | 'all';

interface FaderRowProps {
  label: string;
  paramCode: string;
  value: number;
  liveValue?: number;
  min: number;
  max: number;
  step: number;
  decimals?: number;
  warm?: boolean;
  onChange: (val: number) => void;
}

const FaderRow: React.FC<FaderRowProps> = ({
  label,
  paramCode,
  value,
  liveValue,
  min,
  max,
  step,
  decimals = 2,
  warm = false,
  onChange,
}) => {
  const displayVal = liveValue !== undefined ? liveValue : value;
  const pct = Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100));
  const hasCenterZero = min < 0 && max > 0;
  const zeroPct = hasCenterZero ? ((0 - min) / (max - min)) * 100 : 0;
  const fillColor = warm ? '#E85D2A' : '#254EDB';

  const trackBg = hasCenterZero
    ? `linear-gradient(to right, #E5E0D7 0%, #E5E0D7 ${Math.min(zeroPct, pct)}%, ${fillColor} ${Math.min(
        zeroPct,
        pct
      )}%, ${fillColor} ${Math.max(zeroPct, pct)}%, #E5E0D7 ${Math.max(zeroPct, pct)}%, #E5E0D7 100%)`
    : `linear-gradient(to right, ${fillColor} 0%, ${fillColor} ${pct}%, #E5E0D7 ${pct}%, #E5E0D7 100%)`;

  return (
    <div className="py-1.5">
      <div className="flex items-center justify-between mb-1">
        <div className="flex items-baseline gap-1.5 min-w-0">
          <span className="text-[12px] font-medium text-[#2A2825] truncate">{label}</span>
          <span className="text-[9.5px] font-mono-num text-[#9B958B] truncate">{paramCode}</span>
        </div>
        <span className="font-mono-num text-[11px] font-medium text-[#1A1917] bg-[#F2EFE8] border border-[#E4DFD5] rounded px-1.5 py-0.5 min-w-[46px] text-right">
          {displayVal.toFixed(decimals)}
        </span>
      </div>
      <div className="relative flex items-center">
        {hasCenterZero && (
          <div
            className="pointer-events-none absolute top-1/2 -translate-y-1/2 w-[1px] h-2.5 bg-[#B8B1A5]"
            style={{ left: `${zeroPct}%` }}
          />
        )}
        <input
          type="range"
          min={min}
          max={max}
          step={step}
          value={value}
          onChange={(e) => onChange(parseFloat(e.target.value))}
          className={`atelier-slider ${warm ? 'atelier-slider-warm' : ''}`}
          style={{ background: trackBg }}
        />
      </div>
    </div>
  );
};

export const ParamSidebar: React.FC<ParamSidebarProps> = ({
  params,
  liveParams,
  toggles = [],
  headTuning,
  onParamChange,
  onToggleChange,
  onHeadTuningChange,
  onResetParams,
}) => {
  const [tab, setTab] = useState<InspectorTab>('all');
  const [tuningOpen, setTuningOpen] = useState(false);

  const showFace = tab === 'face' || tab === 'all';
  const showPhysics = tab === 'physics' || tab === 'all';

  return (
    <aside className="w-[306px] shrink-0 h-full bg-[#FAF8F4] border-l border-[#E4DFD5] flex flex-col z-20">
      {/* Header */}
      <div className="px-4 py-3 border-b border-[#E4DFD5] bg-white/80 flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Sliders className="w-3.5 h-3.5 text-[#254EDB]" />
          <span className="text-[13px] font-semibold tracking-tight text-[#1A1917]">
            骨骼参数检视器
          </span>
        </div>
        <button
          onClick={onResetParams}
          className="inline-flex items-center gap-1 rounded-md border border-[#DFD9CE] bg-white hover:border-[#254EDB]/50 hover:text-[#254EDB] px-2.5 py-1 text-[11px] font-medium text-[#4C4843] transition cursor-pointer"
        >
          <RotateCcw className="w-3 h-3" />
          归零
        </button>
      </div>

      {/* Clean Segmented Tabs */}
      <div className="px-3 pt-2.5 pb-2 border-b border-[#EAE5DC] bg-[#F5F2EB]">
        <div className="grid grid-cols-3 gap-1 rounded-lg bg-[#E9E4DA] p-0.5">
          {[
            { id: 'all' as InspectorTab, label: '全部' },
            { id: 'face' as InspectorTab, label: '头部表情' },
            { id: 'physics' as InspectorTab, label: '身体物理' },
          ].map((item) => {
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                onClick={() => setTab(item.id)}
                className={`rounded-md py-1 text-[11px] font-medium transition cursor-pointer ${
                  active
                    ? 'bg-white text-[#1A1917] shadow-xs font-semibold'
                    : 'text-[#6D675F] hover:text-[#1A1917]'
                }`}
              >
                {item.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Scrollable Parameter Cards */}
      <div className="flex-1 overflow-y-auto atelier-scroll p-3 space-y-3">
        {toggles.length > 0 && onToggleChange && (
          <section className="rounded-xl border border-[#DCE4FA] bg-white p-3.5 shadow-[0_1px_2px_rgba(26,25,23,0.03)]">
            <div className="flex items-center justify-between mb-2 pb-1.5 border-b border-[#F1EDE5]">
              <h3 className="text-[11px] font-semibold uppercase tracking-wider text-[#254EDB] flex items-center gap-1.5">
                <Sparkles className="w-3.5 h-3.5" />
                VTS 按键开关 · TOGGLES
              </h3>
              <span className="font-mono-num text-[10px] text-[#9E978D]">{toggles.length} 项</span>
            </div>
            <div className="grid grid-cols-2 gap-1.5">
              {toggles.map((tg) => {
                const active = tg.value > 0.5;
                return (
                  <button
                    key={tg.id}
                    type="button"
                    onClick={() => onToggleChange(tg.id, active ? 0 : 1)}
                    title={tg.id}
                    className={`rounded-lg border px-2.5 py-1.5 text-[11px] font-medium transition flex items-center justify-between gap-1 cursor-pointer ${
                      active
                        ? 'border-[#254EDB] bg-[#EEF2FD] text-[#254EDB] shadow-xs'
                        : 'border-[#E5E0D6] bg-[#FAF8F4] text-[#4C4843] hover:border-[#C9C2B6]'
                    }`}
                  >
                    <span className="truncate">{tg.label}</span>
                    <span
                      className={`w-2 h-2 rounded-full shrink-0 ${
                        active ? 'bg-[#254EDB]' : 'bg-[#D0C9BD]'
                      }`}
                    />
                  </button>
                );
              })}
            </div>
          </section>
        )}

        {showFace && (
          <>
            <section className="rounded-xl border border-[#E5E0D6] bg-white p-3.5 shadow-[0_1px_2px_rgba(26,25,23,0.03)]">
              <div className="flex items-center justify-between mb-2 pb-1.5 border-b border-[#F1EDE5]">
                <h3 className="text-[11px] font-semibold uppercase tracking-wider text-[#254EDB] flex items-center gap-1.5">
                  <span className="w-1.5 h-1.5 rounded-full bg-[#254EDB]" />
                  头部三轴 · HEAD ANGLE
                </h3>
                <span className="font-mono-num text-[10px] text-[#9E978D]">±30°</span>
              </div>
              <FaderRow
                label="左右转头"
                paramCode="AngleX"
                value={params.angleX}
                liveValue={liveParams.angleX}
                min={-30}
                max={30}
                step={0.1}
                decimals={1}
                onChange={(v) => onParamChange('angleX', v)}
              />
              <FaderRow
                label="抬头低头"
                paramCode="AngleY"
                value={params.angleY}
                liveValue={liveParams.angleY}
                min={-30}
                max={30}
                step={0.1}
                decimals={1}
                onChange={(v) => onParamChange('angleY', v)}
              />
              <FaderRow
                label="歪头倾斜"
                paramCode="AngleZ"
                value={params.angleZ}
                liveValue={liveParams.angleZ}
                min={-30}
                max={30}
                step={0.1}
                decimals={1}
                onChange={(v) => onParamChange('angleZ', v)}
              />

              {onHeadTuningChange && (
                <div className="mt-2 pt-2 border-t border-[#F1EDE5]">
                  <div className="flex items-center justify-between">
                    <button
                      type="button"
                      onClick={() => setTuningOpen((o) => !o)}
                      className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#254EDB] hover:text-[#1D3FB3] cursor-pointer"
                    >
                      {tuningOpen ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                      九轴泛化微调 (FaceOutlineXY)
                    </button>
                    {headTuning && Object.keys(headTuning).length > 0 && (
                      <button
                        type="button"
                        onClick={() => onHeadTuningChange(null)}
                        className="text-[10px] text-[#7D766C] hover:text-[#254EDB] cursor-pointer"
                      >
                        重置倍率
                      </button>
                    )}
                  </div>
                  {tuningOpen && (
                    <div className="mt-1.5 space-y-0.5 rounded-lg bg-[#FAF8F4] border border-[#EAE5DC] px-2.5 py-1.5">
                      <FaderRow
                        label="左右转头幅度"
                        paramCode="TurnGain"
                        value={headTuning?.faceTurnGain ?? 1.0}
                        min={0.65}
                        max={1.35}
                        step={0.02}
                        onChange={(v) => onHeadTuningChange({ faceTurnGain: v })}
                      />
                      <FaderRow
                        label="抬头提下巴"
                        paramCode="ChinLift"
                        value={headTuning?.chinLiftGain ?? 1.0}
                        min={0.55}
                        max={1.45}
                        step={0.02}
                        onChange={(v) => onHeadTuningChange({ chinLiftGain: v })}
                      />
                      <FaderRow
                        label="低头收下巴"
                        paramCode="ChinDrop"
                        value={headTuning?.chinDropGain ?? 1.0}
                        min={0.55}
                        max={1.45}
                        step={0.02}
                        onChange={(v) => onHeadTuningChange({ chinDropGain: v })}
                      />
                      <FaderRow
                        label="五官立体视差"
                        paramCode="Parallax"
                        value={headTuning?.featureParallaxGain ?? 1.0}
                        min={0.65}
                        max={1.35}
                        step={0.02}
                        onChange={(v) => onHeadTuningChange({ featureParallaxGain: v })}
                      />
                      <FaderRow
                        label="侧发退后角度"
                        paramCode="SideFlip°"
                        value={headTuning?.sideHairFlipDeg ?? 3}
                        min={1}
                        max={24}
                        step={1}
                        decimals={0}
                        onChange={(v) => onHeadTuningChange({ sideHairFlipDeg: v })}
                      />
                    </div>
                  )}
                </div>
              )}
            </section>

            <section className="rounded-xl border border-[#E5E0D6] bg-white p-3.5 shadow-[0_1px_2px_rgba(26,25,23,0.03)]">
              <div className="flex items-center justify-between mb-2 pb-1.5 border-b border-[#F1EDE5]">
                <h3 className="text-[11px] font-semibold uppercase tracking-wider text-[#0D9488] flex items-center gap-1.5">
                  <Smile className="w-3.5 h-3.5" />
                  眼部与表情 · EYES &amp; FACE
                </h3>
              </div>
              <FaderRow
                label="左眼开闭"
                paramCode="EyeL"
                value={params.eyeLOpen}
                liveValue={liveParams.eyeLOpen}
                min={0}
                max={1}
                step={0.01}
                onChange={(v) => onParamChange('eyeLOpen', v)}
              />
              <FaderRow
                label="右眼开闭"
                paramCode="EyeR"
                value={params.eyeROpen}
                liveValue={liveParams.eyeROpen}
                min={0}
                max={1}
                step={0.01}
                onChange={(v) => onParamChange('eyeROpen', v)}
              />
              <FaderRow
                label="笑眼弯弧 (⌒)"
                paramCode="EyeSmile"
                value={params.eyeSmile ?? 0}
                liveValue={liveParams.eyeSmile ?? 0}
                min={0}
                max={1}
                step={0.01}
                onChange={(v) => onParamChange('eyeSmile', v)}
              />
              <FaderRow
                label="视线左右"
                paramCode="EyeBallX"
                value={params.eyeBallX}
                liveValue={liveParams.eyeBallX}
                min={-1}
                max={1}
                step={0.01}
                onChange={(v) => onParamChange('eyeBallX', v)}
              />
              <FaderRow
                label="视线上下"
                paramCode="EyeBallY"
                value={params.eyeBallY}
                liveValue={liveParams.eyeBallY}
                min={-1}
                max={1}
                step={0.01}
                onChange={(v) => onParamChange('eyeBallY', v)}
              />
              <FaderRow
                label="眉毛情绪"
                paramCode="BrowY"
                value={params.browY}
                liveValue={liveParams.browY}
                min={-1}
                max={1}
                step={0.01}
                onChange={(v) => onParamChange('browY', v)}
              />
              <FaderRow
                label="嘴巴开合"
                paramCode="MouthY"
                value={params.mouthOpenY}
                liveValue={liveParams.mouthOpenY}
                min={0}
                max={1}
                step={0.01}
                onChange={(v) => onParamChange('mouthOpenY', v)}
              />
              <FaderRow
                label="脸颊红晕"
                paramCode="Cheek"
                value={params.cheekBlush}
                liveValue={liveParams.cheekBlush}
                min={0}
                max={1}
                step={0.01}
                warm
                onChange={(v) => onParamChange('cheekBlush', v)}
              />
            </section>
          </>
        )}

        {showPhysics && (
          <section className="rounded-xl border border-[#E5E0D6] bg-white p-3.5 shadow-[0_1px_2px_rgba(26,25,23,0.03)]">
            <div className="flex items-center justify-between mb-2 pb-1.5 border-b border-[#F1EDE5]">
              <h3 className="text-[11px] font-semibold uppercase tracking-wider text-[#E85D2A] flex items-center gap-1.5">
                <Wind className="w-3.5 h-3.5" />
                躯干与物理演算 · BODY &amp; PHYSICS
              </h3>
              <button
                type="button"
                title="一键切换到三轴极端压力姿态 (X=-10, Y=-15, Z=+10)"
                onClick={() => {
                  onParamChange('bodyAngleX', -10);
                  onParamChange('bodyAngleY', -15);
                  onParamChange('bodyAngleZ', 10);
                }}
                className="rounded border border-[#F3D2C3] bg-[#FFF6F2] hover:bg-[#FFEAE0] px-1.5 py-0.5 text-[9.5px] font-medium text-[#C2410C] transition cursor-pointer"
              >
                极值测试
              </button>
            </div>
            <FaderRow
              label="身体转身"
              paramCode="BodyX"
              value={params.bodyAngleX}
              liveValue={liveParams.bodyAngleX}
              min={-10}
              max={10}
              step={0.1}
              decimals={1}
              warm
              onChange={(v) => onParamChange('bodyAngleX', v)}
            />
            <FaderRow
              label="身体俯仰"
              paramCode="BodyY"
              value={params.bodyAngleY ?? 0}
              liveValue={liveParams.bodyAngleY ?? 0}
              min={-15}
              max={10}
              step={0.1}
              decimals={1}
              warm
              onChange={(v) => onParamChange('bodyAngleY', v)}
            />
            <FaderRow
              label="身体扭转"
              paramCode="BodyZ"
              value={params.bodyAngleZ}
              liveValue={liveParams.bodyAngleZ}
              min={-10}
              max={10}
              step={0.1}
              decimals={1}
              warm
              onChange={(v) => onParamChange('bodyAngleZ', v)}
            />
            <FaderRow
              label="呼吸幅度"
              paramCode="Breath"
              value={params.breath}
              liveValue={liveParams.breath}
              min={0}
              max={1}
              step={0.01}
              warm
              onChange={(v) => onParamChange('breath', v)}
            />
            <FaderRow
              label="总物理强度"
              paramCode="PhysGain"
              value={params.physicsStrength}
              min={0}
              max={2}
              step={0.05}
              warm
              onChange={(v) => onParamChange('physicsStrength', v)}
            />
            <FaderRow
              label="胸部弹性"
              paramCode="Bust"
              value={params.bustPhysics}
              min={0}
              max={1}
              step={0.05}
              warm
              onChange={(v) => onParamChange('bustPhysics', v)}
            />
            <FaderRow
              label="发丝/双马尾摆动"
              paramCode="HairPhys"
              value={params.hairPhysics}
              min={0}
              max={1}
              step={0.05}
              warm
              onChange={(v) => onParamChange('hairPhysics', v)}
            />
            <FaderRow
              label="环境风力"
              paramCode="Wind"
              value={params.wind}
              min={0}
              max={2}
              step={0.05}
              warm
              onChange={(v) => onParamChange('wind', v)}
            />
          </section>
        )}
      </div>
    </aside>
  );
};
