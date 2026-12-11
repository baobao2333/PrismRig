<div align="center">

<img src="./docs/branding/prismrig-hero.png" alt="PrismRig — From Flat Art to Living 2.5D" width="960" />

<br />

<img src="./docs/branding/prismrig-icon.png" alt="PrismRig Icon" width="76" />

# PrismRig

**From Flat Art to Living 2.5D**  
**从任意一张静态 2D 角色插画出发，折射拆层、像素级修复、导出 Krita / Cubism 分层 PSD，并自动编译为 Live2D Cubism 工程文件（`.cmo3`）与 VTube Studio 可运行模型（`.moc3`）**

[![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=white)](https://react.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5%2F7-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Vite](https://img.shields.io/badge/Vite-8-646CFF?logo=vite&logoColor=white)](https://vite.dev/)
[![VTube Studio](https://img.shields.io/badge/VTube_Studio-.moc3_v3.00-FF6B9D)](https://denchisoft.com/)
[![PSD Export](https://img.shields.io/badge/PSD-Krita_%26_Cubism-4F46E5)](https://krita.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-22C55E.svg)](./LICENSE)

</div>

---

## 为什么做 PrismRig？

就像白光穿过三棱镜折射出层次分明的光谱一样，**PrismRig** 希望打通从 **任意画风的静态 2D 角色原画**（厚涂、平涂、水彩、立绘、甚至像素画）到 **可编辑分层资产与立体可动 2.5D 模型** 的开源自动化工作流：

1. **AI 原画生成与高精度多层拆解**：将单张透明/非透明立绘自动拆解为 1:1 像素对齐的完整无空洞 RGBA 部件（含头部特写 ROI 精细五官与闭眼/张嘴差分）。
2. **CV 像素修复与自动立体子件拓展**：自动去除 AI 拆层发丝白边（defringe），并从原图像素无色差拆出独立兽耳、头顶光环、人耳、肤色一致的 3/4 鼻影、前发投射内阴影以及发片/耳壁厚度层。
3. **零原生 SDK 依赖的纯 TypeScript `.moc3` & `.cmo3` 双编译器**：在浏览器端或 Node CLI 中既可直接输出拖入 **VTube Studio** 即用的 `.moc3` 运行包，也可直接导出可在 **Live2D Cubism Editor** 中二次精修变形器树、网格与九轴关键帧的 **`.cmo3` 原生工程文件**。
4. **开放的二次创作出口**：同步支持导出 **Live2D Cubism `.cmo3` 工程文件**、**Krita / Photoshop 兼容多图层 PSD**（便于画师重绘笔刷与精修）以及 **Cubism 分组编辑素材包**，彻底不做封闭黑盒。

---

## 核心流水线与特性

```text
任意 2D 角色图 / AI 生图 (codex-imagegen)
        │
        ▼
  AI 语义拆层 & 遮挡补全 (Gemini Nano Banana 3 · 1:1 Head ROI)
        │
        ├──► Krita / Photoshop 多图层 PSD（画师精修 / 笔刷研究）
        ├──► Cubism 分组编辑包（分层 PSD + physics3.json）
        │
        ▼
  CV 边缘修复 (repair.ts: 去白边) + 自动立体子件拆分 (subparts.ts: 厚度/内阴影/独立耳)
        │
        ▼
  纯 TS 立体绑定与 .moc3 编译器 (tps.ts + rig.ts + moc3.ts)
  ├─ 24 点外轮廓 Thin-Plate Spline (TPS) 脸型变形（消除球面畸变）
  ├─ 独立纯 2D 仿射五官变形器（WarpEyeL / WarpEyeR / WarpMouth，眼睛零拉歪）
  ├─ 下巴枢轴微歪头联动 + LockDepth 发丝根梢连续场 + 克制后发摆幅
  ├─ 剪切蒙版 (Clipping Mask) + 动态关键帧 DrawOrder（远侧双马尾/兽耳自动压后）
  └─ 默认 ±45°（支持 ±60° 扩展）密集关键帧连续平滑转头，零色差、零切换跳变
        │
        ▼
  ├─► VTube Studio 运行包 (.moc3 + 纹理集 + model3/cdi3/physics3.json)
  └─► Live2D Cubism 原生工程文件 (.cmo3: 完整变形器树 + 中文部件 + 九轴关键帧)
```

### 现阶段已实现能力

* **双引擎 AI 创作与拆层工坊**
  * **生图与抠图前处理（`codex-imagegen`）**：支持本机 Codex CLI（免额外 API Key，Windows 原生 `codex.exe` 自动发现）或 OpenAI/中转 HTTP 透明图接口。
  * **精细拆层与单件重绘（`Gemini Nano Banana 3`）**：独立隔离 `v1beta` Interactions 透明 PNG 通道，自动拆分全身结构 + 1:1 头部五官 + 闭眼/张嘴差分，并内置免 API Key 的本地轮廓快速拆件模式与示例模型。
* **实时 2.5D 交互舞台与锚点校准**
  * 实时三轴头转、眼球跟踪、自动眨眼、呼吸与弹簧阻尼头发物理；支持画布上直接拖拽校准五官/发根/颈部锚点与悬停高亮网格。
  * IndexedDB 本地角色历史持久化，支持单角色 `.zip` 与批量历史备份导入/导出。
* **立体 Live2D 自动绑定与多目标导出**
  * **Live2D Cubism 原生工程文件（`.cmo3`）**：完整保留九轴/FK 变形器层级树、中文部件命名、参数九宫格关键帧、剪切蒙版与正片叠底（乘算）混合模式，可在 Cubism Editor 中直接打开继续调优。
  * **VTube Studio 运行包**：浏览器一键导出或 CLI 转换，解压后直接放入 `VTube Studio_Data/StreamingAssets/Live2DModels/` 并点击 Auto-Setup 即可追踪。
  * **Krita / Photoshop 兼容 PSD**：自动统一混合分辨率图层、保留中文图层名与合成预览。
  * **Cubism 编辑素材包**：带标准分组层级 PSD 与 `physics3.json` 物理模板。

---

## 快速开始

### 环境要求

* **Node.js `>= 24`**（内置 `node --test`）
* **npm `>= 10`**

### 1. 克隆与安装

```bash
git clone https://github.com/baobao2333/PrismRig.git
cd PrismRig
npm install
```

### 2. 配置环境变量（可选，免 Key 也可运行示例与本地导出）

```bash
cp .env.example .env
```

* **生图前处理**：默认 `IMAGEGEN_MODE=codex-cli`（主机执行 `codex login` 即可），或切为 `http` 配置 `IMAGEGEN_BASE_URL` / `IMAGEGEN_API_KEY` / `IMAGEGEN_MODEL`。
* **AI 拆层后处理**：设置 `API_PROVIDER`（`google` 或 `relay`）及对应的 `GEMINI_API_KEY` 或 `RELAY_API_KEY`。
* 也可直接在网页右上角 **「API 设置」** 弹窗中按渠道分别配置并测试连通性。

### 3. 启动与构建

```bash
# 开发模式（前端 Vite :5173 + 后端 Express :3001）
npm run dev

# 类型检查与单元测试（当前 45 项全覆盖）
npm run typecheck
npm test

# 生产构建与启动
npm run build
npm start
```

### 4. CLI 命令行转换工具

支持将已有的分层资产包（`.zip` / `rig.model.json` / 解压目录）直接批量转为 VTS 运行包、Cubism 编辑包或 Krita PSD：

```bash
# 直接导出可在 Live2D Cubism Editor 中打开精修的原生 .cmo3 工程文件
npm run layers-to-cmo3 -- avatar_parts.zip Avatar.cmo3 Avatar

# 直接编译为 VTube Studio 运行包（默认 ±45° 立体连续绑定，可选 --max-yaw 60 / --extract）
npm run layers-to-vts -- avatar_parts.zip Avatar_VTS.zip Avatar --max-yaw 45 --extract ./out/Avatar

# 导出 Cubism 分组编辑素材包
npm run layers-to-cubism -- avatar_parts.zip Avatar_editor.zip Avatar

# 导出 Krita / Photoshop 兼容多图层 PSD
npm run layers-to-psd -- avatar_parts.zip Avatar.psd
```

### 5. Cloudflare Workers 边缘部署

项目保留了 `worker/index.ts` 与 `wrangler.jsonc` 适配层（Workers 环境下采用 HTTP BYOK 模式）：

```bash
npx wrangler login
npm run deploy:cf
```

---

## 仓库结构

```text
PrismRig/
├── docs/branding/               # PrismRig 品牌图标与 README 题图
├── docs/screenshots/            # 工作台界面截图
├── public/                      # 静态资源、favicon 与内置示例模型
├── server/                      # Node.js Express 后端（codex-imagegen CLI/HTTP + Nano Banana 3）
├── worker/                      # Cloudflare Workers 边缘 API 入口
├── scripts/
│   ├── layers-to-cubism.ts      # CLI：分层资产 → VTS 运行包 (.moc3) / Cubism 编辑包
│   └── layers-to-psd.ts         # CLI：分层资产 → Krita/Photoshop PSD
├── src/
│   ├── components/              # 舞台、图层栏、参数面板、AI 创作弹窗与历史抽屉
│   ├── engine/                  # 实时 2.5D 渲染、物理、本地拆件与表情预设
│   ├── services/                # 前端 API 客户端与 IndexedDB 历史持久化
│   └── utils/
│       ├── psdExporter.ts       # Krita/Photoshop 兼容多图层 PSD 写入器
│       ├── cubismBuilder.ts     # Cubism 分组 PSD 与 physics3.json 生成器
│       └── vts/                 # 核心纯 TS Live2D .moc3 编译管线
│           ├── repair.ts        # AI 拆层 CV 修复（发丝边缘去白边等）
│           ├── subparts.ts      # 自动立体子件拆分（独立耳/光环/鼻影/投影/厚度层）
│           ├── tps.ts           # 外轮廓追踪、2D 薄板样条 (TPS) 与 LockDepth 发丝深度
│           ├── atlas.ts         # 自适应多页纹理图集排布
│           ├── rig.ts           # 立体绑定器（TPS 脸型、仿射五官、动态 DrawOrder 等）
│           ├── moc3.ts          # 零依赖 Cubism 3.00 .moc3 二进制编码器
│           ├── cmo3.ts          # 零依赖 Live2D Cubism Editor .cmo3 (CAFF + main.xml) 工程生成器
│           └── package.ts       # VTube Studio 完整运行包组装器
└── tests/                       # 自动化单测（CLI/HTTP 通道、PSD、TPS/修复/.moc3 回读校验）
```

---

## 路线图 & 欢迎共建（Roadmap）

PrismRig 正处在快速迭代期，非常欢迎对 **Live2D 绑定、图形学、CV 图像处理、AI 工作流或前端交互** 感兴趣的朋友一起共建：

- [ ] **对标商业级人类建模师惯例**：分析真实商业 `.moc3` 模型的变形器层级树、关键帧位移曲线、五官/发片拆分颗粒度与物理参数，持续校准自动绑定手感。
- [ ] **AI 九宫格光头几何监督拟合**：利用生图模型生成 3×3 光头转头参考图，仅提取关键点与头骨剪影自动反求每个角色专属的连续转头参数（零色差、千人千面）。
- [ ] **沿轮廓贴合的自适应三角网格拓扑**：从规则矩形网格升级为沿发丝与五官边界环绕的自适应三角剖分网格。
- [ ] **更丰富的 AI 拆层 CV 修复管线**：补齐眼白/腮红/颈影/后发去重影与细节补洞，进一步降低人工修图成本。
- [ ] **多段摆锤物理 & 表情联动**：支持长发/兽耳多段惯性摆锤以及情绪（开心/生气/惊讶）联动耳朵与脸颊微表情。

提 Issue、发 PR 或在 Discussions 聊想法都非常欢迎！

---

## Thanks & Attribution（致谢与引用说明）

PrismRig 站在了开源社区几位极优秀先驱者的肩膀上。在此明确说明本项目与以下核心参考项目之间的代码渊源、算法借鉴关系及开源协议边界：

1. **[`haskaomni/koma-rig`](https://github.com/haskaomni/koma-rig)**（MIT License）—— **上游代码基础（Direct Codebase Foundation）**
   * PrismRig 直接基于 `koma-rig` 的 MIT 开源代码库演进而来，继承并扩展了其双引擎 AI 生成/拆件 Web 工作台架构、实时 2.5D 舞台与物理引擎、IndexedDB 历史管理、Cloudflare Workers 适配层以及纯 TypeScript Cubism 3.00 `.moc3` 二进制写入器基础。
   * 原作者 `haskaomni` 的版权声明与 MIT 许可条款已完整保留于 [`./LICENSE`](./LICENSE)。

2. **[`tsunehimatoi/psd2live`](https://github.com/tsunehimatoi/psd2live)**（GPL-3.0 / MIT）—— **自动绑定算法与架构启发（Clean-Room Algorithmic Inspiration）**
   * PrismRig 的立体转头数学架构深受 `psd2live` 公开设计思想的启发，包括：**基于脸部外轮廓环与 Thin-Plate Spline（薄板样条）的平滑脸型转头**、**独立纯 2D 仿射变换的五官绑定**、**下巴枢轴微歪头联动**、**基于发丝纵向深度 `LockDepth` 的连续发片运动场**，以及**后发克制反向摆幅（防止暴露未绘制背面）**。
   * **协议与实现边界声明**：PrismRig **未复制 `psd2live` 的任何 Kotlin / Rust 源代码或二进制拟合权重文件**；[`src/utils/vts/tps.ts`](./src/utils/vts/tps.ts) 与 [`src/utils/vts/rig.ts`](./src/utils/vts/rig.ts) 中的相关数学算法均为基于通用计算几何原理的纯 TypeScript 独立净室实现。

3. **[`hyperlogue/catchlight`](https://github.com/hyperlogue/catchlight)**（MIT / Apache-2.0）—— **AI 拆层修复管线与路线图启发（Clean-Room Pipeline & Roadmap Inspiration）**
   * PrismRig 的 AI 拆层像素修复思路（如 [`src/utils/vts/repair.ts`](./src/utils/vts/repair.ts) 中的发丝半透明边缘去白边 / unmatting）以及后续路线图中「使用 AI 多角度光头转头图仅作关键点/剪影几何监督、而不做贴图交叉淡化」的演进方向，均深受 `catchlight` 架构设计的启发。
   * **协议与实现边界声明**：PrismRig **未复制 `catchlight` 的任何 Rust 源代码或预训练模型权重**，所有修复与绑定模块均为独立 TypeScript 实现。

4. **[`Eatgrapes/moc2cmo`](https://github.com/Eatgrapes/moc2cmo)**（MIT License）与 **[`wader/fq`](https://github.com/wader/fq)**（MIT License）—— **`.cmo3` / `CAFF` 工程容器格式参考（Format Specification Reference）**
   * [`src/utils/vts/cmo3.ts`](./src/utils/vts/cmo3.ts) 中的 `CAFF` 二进制归档头（BEB128 字符串编码、XOR 混淆、ZIP `contents` 压缩流）及 Cubism `main.xml` 对象序列化结构参考了 `moc2cmo` 与 `fq`（`format/caff`）对容器规范的开源研究文档，并基于 PrismRig 的 `RuntimeRig` 变形器树与中文部件元数据由纯 TypeScript 从零独立实现。

---

## 开源协议与免责声明

* 本项目基于 **[MIT License](./LICENSE)** 开源。
* *Live2D* 与 *Cubism* 为 Live2D Inc. 的注册商标；*VTube Studio* 为 DenchiSoft 的产品。PrismRig 是一个完全独立的社区开源项目，与 Live2D Inc. 或 DenchiSoft 无隶属关系。
