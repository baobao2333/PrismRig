import React, { useEffect, useState } from 'react';
import { X, Download, CheckCircle2, AlertTriangle, Loader2, ShieldCheck } from 'lucide-react';
import type { AvatarModel } from '../types/rig';
import { loadCubismInputFromModel } from '../utils/exporter';
import { generateRigQaAudit, type AuditImage, type RigQaStats } from '../utils/vts/auditSheet';

interface RigQaModalProps {
  open: boolean;
  model: AvatarModel;
  activeToggles?: Record<string, number>;
  onClose: () => void;
}

function auditImageToDataUrl(img: AuditImage): string {
  const canvas = document.createElement('canvas');
  canvas.width = img.width;
  canvas.height = img.height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';
  ctx.putImageData(new ImageData(new Uint8ClampedArray(img.rgba), img.width, img.height), 0, 0);
  return canvas.toDataURL('image/png');
}

function downloadDataUrl(url: string, filename: string) {
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export const RigQaModal: React.FC<RigQaModalProps> = ({
  open,
  model,
  activeToggles = {},
  onClose,
}) => {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  type QaTabId = 'eyesMouth' | 'bald9' | 'full9' | 'diagExpr' | 'seam' | 'grid12';
  const [tab, setTab] = useState<QaTabId>('full9');
  const [urls, setUrls] = useState<{
    eyesMouth: string;
    bald9: string;
    full9: string;
    diagExpr: string;
    seamZoom: string;
    grid12: string;
  } | null>(null);
  const [stats, setStats] = useState<RigQaStats | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setUrls(null);
    setStats(null);

    // Yield one frame so the modal spinner renders immediately before heavy CPU rasterization
    const timer = window.setTimeout(async () => {
      try {
        const cubismInput = await loadCubismInputFromModel(model);
        if (cancelled) return;
        const report = generateRigQaAudit(cubismInput, activeToggles);
        if (cancelled) return;
        setUrls({
          eyesMouth: auditImageToDataUrl(report.eyesMouthZoom),
          bald9: auditImageToDataUrl(report.bald9Axis),
          full9: auditImageToDataUrl(report.full9Axis),
          diagExpr: auditImageToDataUrl(report.diagExpr),
          seamZoom: auditImageToDataUrl(report.seamZoom),
          grid12: auditImageToDataUrl(report.grid12),
        });
        setStats(report.stats);
      } catch (err: any) {
        if (!cancelled) setError(err?.message || '生成质检拼图失败');
      } finally {
        if (!cancelled) setLoading(false);
      }
    }, 40);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [open, model, activeToggles]);

  if (!open) return null;

  const safeName = model.name.replace(/[^a-zA-Z0-9\u4e00-\u9fa5_-]+/g, '_') || 'prismrig';
  const tabMeta: Record<QaTabId, { label: string; file: string }> = {
    eyesMouth: { label: '01-02 眼口笑眼特写', file: `${safeName}_step01_02_eyes_mouth.png` },
    bald9: { label: '03-04 光头九轴 3×3', file: `${safeName}_step03_04_bald_9axis.png` },
    full9: { label: '05-07 完整九轴 3×3', file: `${safeName}_step05_07_full_9axis.png` },
    diagExpr: { label: '07 斜向+表情联调', file: `${safeName}_step07_diag_expr.png` },
    seam: { label: '胸腰四肢特写', file: `${safeName}_body_seam_zoom.png` },
    grid12: { label: '身体 XYZ 12节点', file: `${safeName}_body_xyz_12nodes.png` },
  };
  const currentUrl =
    urls &&
    (tab === 'eyesMouth'
      ? urls.eyesMouth
      : tab === 'bald9'
        ? urls.bald9
        : tab === 'full9'
          ? urls.full9
          : tab === 'diagExpr'
            ? urls.diagExpr
            : tab === 'seam'
              ? urls.seamZoom
              : urls.grid12);
  const currentFile = tabMeta[tab].file;

  return (
    <div className="fixed inset-0 z-50 bg-[#1A1917]/55 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="w-full max-w-5xl max-h-[90vh] rounded-2xl border border-[#DFD9CE] bg-[#FAF8F4] shadow-2xl flex flex-col overflow-hidden">
        <div className="px-5 py-3.5 border-b border-[#E4DFD5] bg-white flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <ShieldCheck className="w-5 h-5 text-[#254EDB] shrink-0" />
            <div className="min-w-0">
              <h2 className="text-[14px] font-bold text-[#1A1917] truncate">
                Live2D 实机引擎质检 · {model.name}
              </h2>
              <p className="text-[11px] text-[#7A746C]">
                直接编译真实 `.moc3` RuntimeRig，按建模师七步 SOP 逐级验收眼口笑眼特写、光头九轴、完整九轴、斜向联调与全身刚体骨
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-[#6D675F] hover:text-[#1A1917] hover:bg-[#F2EFE8] transition cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Telemetry strip */}
        {stats && (
          <div className="px-5 py-2.5 border-b border-[#EAE5DC] bg-[#F5F2EB] flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-semibold ${
                  stats.flippedTriangles === 0
                    ? 'bg-[#DCFCE7] text-[#15803D]'
                    : 'bg-[#FEE2E2] text-[#B91C1C]'
                }`}
              >
                {stats.flippedTriangles === 0 ? (
                  <CheckCircle2 className="w-3.5 h-3.5" />
                ) : (
                  <AlertTriangle className="w-3.5 h-3.5" />
                )}
                {stats.combosChecked} 组极端组合 · {stats.flippedTriangles} 翻转
              </span>
              <span
                className={`rounded-full px-2.5 py-0.5 font-mono-num ${
                  stats.maxLegHorizDriftPx <= 1 && stats.maxShoulderSlipPx <= 4 && stats.maxLimbStrainPct < 0.5
                    ? 'bg-[#DCFCE7] text-[#15803D] font-semibold'
                    : 'bg-[#FEF3C7] text-[#B45309] font-semibold'
                }`}
              >
                四肢骨应变 {stats.maxLimbStrainPct}% · 下肢偏移 {stats.maxLegHorizDriftPx}px · 肩滑移 {stats.maxShoulderSlipPx}px
              </span>
              <span className="rounded-full bg-white border border-[#E2DDD3] px-2.5 py-0.5 font-mono-num text-[#3B3834]">
                BodyY: [{stats.bodyYKeys.join(', ')}]
              </span>
              <span className="rounded-full bg-white border border-[#E2DDD3] px-2.5 py-0.5 text-[#3B3834]">
                {stats.layerCount} 图层 · 眼球三层Warp {stats.eyeSubWarpCount} · 四肢刚体骨 {stats.limbBoneCount}
              </span>
              {stats.hasEyeSmileParams && (
                <span className="rounded-full bg-[#DCFCE7] text-[#15803D] px-2.5 py-0.5 font-semibold">
                  笑眼 ⌒ &amp; 零压缩遮罩已启用
                </span>
              )}
              {stats.toggleParams.length > 0 && (
                <span className="rounded-full bg-[#EEF2FD] text-[#254EDB] px-2.5 py-0.5 font-medium">
                  {stats.toggleParams.length} 组 VTS 按键开关
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {(['eyesMouth', 'bald9', 'full9', 'diagExpr', 'seam', 'grid12'] as QaTabId[]).map((id) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => setTab(id)}
                  className={`rounded-md px-2.5 py-1 text-[11px] font-medium transition cursor-pointer ${
                    tab === id
                      ? 'bg-[#254EDB] text-white shadow-xs'
                      : 'bg-white border border-[#DDD7CB] text-[#4C4843] hover:border-[#254EDB]/50'
                  }`}
                >
                  {tabMeta[id].label}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* Viewport */}
        <div className="flex-1 overflow-auto p-5 flex items-center justify-center min-h-[380px]">
          {loading && (
            <div className="flex flex-col items-center gap-3 text-[#5C5750]">
              <Loader2 className="w-7 h-7 animate-spin text-[#254EDB]" />
              <div className="text-[13px] font-medium">正在编译 RuntimeRig 并执行 144 组极端压力测试…</div>
            </div>
          )}
          {error && (
            <div className="rounded-xl border border-[#FECACA] bg-[#FEF2F2] px-4 py-3 text-[12.5px] text-[#B91C1C]">
              {error}
            </div>
          )}
          {!loading && currentUrl && (
            <img
              src={currentUrl}
              alt="Rig QA Sheet"
              className="max-w-full rounded-xl border border-[#DDD7CB] shadow-sm bg-white"
            />
          )}
        </div>

        <div className="px-5 py-3 border-t border-[#E4DFD5] bg-white flex items-center justify-between">
          <span className="text-[11px] text-[#7A746C]">
            提示：画面直接由导出用的 Cubism 网格算法渲染，所见即 VTube Studio 实机几何。
          </span>
          <div className="flex items-center gap-2">
            {currentUrl && (
              <button
                type="button"
                onClick={() => downloadDataUrl(currentUrl, currentFile)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#254EDB] hover:bg-[#1E40AF] text-white px-3.5 py-1.5 text-[12px] font-medium transition cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                下载当前质检图 PNG
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-[#DDD7CB] bg-white hover:bg-[#F5F2EB] px-3.5 py-1.5 text-[12px] font-medium text-[#3B3834] transition cursor-pointer"
            >
              关闭
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
