import type { ExpressionId, MotionId, RigParams, AvatarLandmarks, PartRole } from '../types/rig';

export const DEFAULT_RIG_PARAMS: RigParams = {
  angleX: 0,
  angleY: 0,
  angleZ: 0,
  eyeLOpen: 1,
  eyeROpen: 1,
  eyeSmile: 0,
  eyeBallX: 0,
  eyeBallY: 0,
  browY: 0,
  mouthOpenY: 0,
  cheekBlush: 0.18,
  bodyAngleX: 0,
  bodyAngleY: 0,
  bodyAngleZ: 0,
  breath: 0,
  physicsStrength: 1.0,
  bustPhysics: 0.35,
  hairPhysics: 0.65,
  wind: 0.35,
  toggleValues: {},
};

export interface ExpressionPreset {
  id: ExpressionId;
  label: string;
  sublabel: string;
  overrides: Partial<RigParams>;
}

export const EXPRESSION_PRESETS: ExpressionPreset[] = [
  {
    id: 'normal',
    label: '通常',
    sublabel: 'Normal',
    overrides: {
      eyeLOpen: 1.0,
      eyeROpen: 1.0,
      eyeSmile: 0.0,
      browY: 0.0,
      mouthOpenY: 0.0,
      cheekBlush: 0.18,
      angleZ: 0,
    },
  },
  {
    id: 'tsun',
    label: '傲娇',
    sublabel: 'Tsun',
    overrides: {
      eyeLOpen: 0.85,
      eyeROpen: 0.85,
      eyeSmile: 0.0,
      browY: -0.75,
      mouthOpenY: 0.0,
      cheekBlush: 0.55,
      angleX: -9,
      angleY: -4,
      angleZ: -5,
      eyeBallX: 0.45,
      eyeBallY: 0.1,
    },
  },
  {
    id: 'blush',
    label: '害羞',
    sublabel: 'Blush',
    overrides: {
      eyeLOpen: 0.78,
      eyeROpen: 0.78,
      eyeSmile: 0.45,
      browY: 0.35,
      mouthOpenY: 0.0,
      cheekBlush: 0.92,
      angleY: -8,
      angleZ: 6,
      eyeBallX: -0.3,
      eyeBallY: -0.25,
    },
  },
  {
    id: 'wink',
    label: '眨眼',
    sublabel: 'Wink',
    overrides: {
      eyeLOpen: 0.0,
      eyeROpen: 1.0,
      eyeSmile: 0.85,
      browY: 0.28,
      mouthOpenY: 0.48,
      cheekBlush: 0.42,
      angleZ: 8,
      angleX: 6,
    },
  },
  {
    id: 'surprised',
    label: '惊讶',
    sublabel: 'Surprised',
    overrides: {
      eyeLOpen: 1.0,
      eyeROpen: 1.0,
      eyeSmile: 0.0,
      browY: 0.95,
      mouthOpenY: 0.85,
      cheekBlush: 0.25,
      angleY: 7,
      angleZ: 0,
    },
  },
  {
    id: 'sleepy',
    label: '晚安',
    sublabel: 'Sleepy',
    overrides: {
      eyeLOpen: 0.0,
      eyeROpen: 0.0,
      eyeSmile: 0.0,
      browY: 0.22,
      mouthOpenY: 0.0,
      cheekBlush: 0.32,
      angleY: -9,
      angleZ: -7,
      eyeBallY: -0.2,
    },
  },
];

export interface MotionPreset {
  id: MotionId;
  label: string;
  sublabel: string;
  durationMs: number;
}

export const MOTION_PRESETS: MotionPreset[] = [
  { id: 'nod', label: '点头', sublabel: 'Nod', durationMs: 1350 },
  { id: 'tilt', label: '歪头', sublabel: 'Head Tilt', durationMs: 1800 },
  { id: 'talk', label: '说话', sublabel: 'Talk', durationMs: 2600 },
  { id: 'breeze', label: '微风', sublabel: 'Breeze', durationMs: 2800 },
  { id: 'bounce', label: '跳跃', sublabel: 'Bounce', durationMs: 1100 },
];

export const DEFAULT_LANDMARKS: AvatarLandmarks = {
  headPivot: { x: 0.5, y: 0.54 },
  headCenter: { x: 0.5, y: 0.37 },
  faceRadius: { rx: 0.145, ry: 0.155 },
  leftEye: { x: 0.425, y: 0.375, w: 0.088, h: 0.056 },
  rightEye: { x: 0.575, y: 0.375, w: 0.088, h: 0.056 },
  mouth: { x: 0.5, y: 0.468, w: 0.062, h: 0.038 },
  leftBrow: { x: 0.425, y: 0.328, w: 0.082 },
  rightBrow: { x: 0.575, y: 0.328, w: 0.082 },
  leftCheek: { x: 0.395, y: 0.425 },
  rightCheek: { x: 0.605, y: 0.425 },
  bustCenter: { x: 0.5, y: 0.69, w: 0.3, h: 0.2 },
  hairRootL: { x: 0.33, y: 0.19 },
  hairRootR: { x: 0.67, y: 0.19 },
  bangsRoot: { x: 0.5, y: 0.16 },
};

export const PART_ROLE_META: Record<
  PartRole,
  { label: string; color: string; defaultZ: number; defaultDepth: number; defaultFollowHead: number; defaultPhysics: number }
> = {
  back_hair: { label: '后发', color: '#8b5cf6', defaultZ: 10, defaultDepth: -0.68, defaultFollowHead: 0.85, defaultPhysics: 0.65 },
  animal_ear_l: { label: '左兽耳/兔耳', color: '#a78bfa', defaultZ: 12, defaultDepth: -0.35, defaultFollowHead: 1.0, defaultPhysics: 0.45 },
  animal_ear_r: { label: '右兽耳/兔耳', color: '#a78bfa', defaultZ: 13, defaultDepth: -0.35, defaultFollowHead: 1.0, defaultPhysics: 0.45 },
  skirt_back: { label: '后裙摆/飘带', color: '#6366f1', defaultZ: 14, defaultDepth: -0.35, defaultFollowHead: 0.0, defaultPhysics: 0.95 },
  twin_tail_l: { label: '左双马尾/侧发', color: '#a855f7', defaultZ: 15, defaultDepth: -0.48, defaultFollowHead: 0.9, defaultPhysics: 1.0 },
  twin_tail_r: { label: '右双马尾/侧发', color: '#a855f7', defaultZ: 16, defaultDepth: -0.48, defaultFollowHead: 0.9, defaultPhysics: 1.0 },
  body_base: { label: '素体躯干(胸腰胯)', color: '#f472b6', defaultZ: 20, defaultDepth: -0.18, defaultFollowHead: 0.0, defaultPhysics: 0.0 },
  leg_l: { label: '左腿骨骼(刚体)', color: '#fb7185', defaultZ: 19, defaultDepth: -0.2, defaultFollowHead: 0.0, defaultPhysics: 0.0 },
  leg_r: { label: '右腿骨骼(刚体)', color: '#fb7185', defaultZ: 19, defaultDepth: -0.2, defaultFollowHead: 0.0, defaultPhysics: 0.0 },
  neck: { label: '加长脖颈(补缝)', color: '#fbbf24', defaultZ: 22, defaultDepth: -0.12, defaultFollowHead: 0.0, defaultPhysics: 0.0 },
  arm_l: { label: '左臂(双骨联动)', color: '#f472b6', defaultZ: 24, defaultDepth: -0.1, defaultFollowHead: 0.0, defaultPhysics: 0.0 },
  arm_r: { label: '右臂(双骨联动)', color: '#f472b6', defaultZ: 25, defaultDepth: -0.1, defaultFollowHead: 0.0, defaultPhysics: 0.0 },
  arm_upper_l: { label: '左大臂骨骼(刚体)', color: '#f43f5e', defaultZ: 20, defaultDepth: -0.11, defaultFollowHead: 0.0, defaultPhysics: 0.0 },
  arm_forearm_l: { label: '左小臂骨骼(刚体)', color: '#e11d48', defaultZ: 21, defaultDepth: -0.09, defaultFollowHead: 0.0, defaultPhysics: 0.0 },
  hand_l: { label: '左手骨骼(刚体)', color: '#be123c', defaultZ: 21, defaultDepth: -0.08, defaultFollowHead: 0.0, defaultPhysics: 0.0 },
  arm_upper_r: { label: '右大臂骨骼(刚体)', color: '#f43f5e', defaultZ: 20, defaultDepth: -0.11, defaultFollowHead: 0.0, defaultPhysics: 0.0 },
  arm_forearm_r: { label: '右小臂骨骼(刚体)', color: '#e11d48', defaultZ: 21, defaultDepth: -0.09, defaultFollowHead: 0.0, defaultPhysics: 0.0 },
  hand_r: { label: '右手骨骼(刚体)', color: '#be123c', defaultZ: 21, defaultDepth: -0.08, defaultFollowHead: 0.0, defaultPhysics: 0.0 },
  body: { label: '身体/服装', color: '#ec4899', defaultZ: 25, defaultDepth: -0.15, defaultFollowHead: 0.08, defaultPhysics: 0.35 },
  outfit_inner: { label: '内层服装', color: '#db2777', defaultZ: 27, defaultDepth: -0.06, defaultFollowHead: 0.06, defaultPhysics: 0.35 },
  outfit_outer: { label: '外层服装/飞袖', color: '#be185d', defaultZ: 30, defaultDepth: -0.02, defaultFollowHead: 0.08, defaultPhysics: 0.5 },
  skirt_front: { label: '前裙摆/腰饰', color: '#254edb', defaultZ: 30, defaultDepth: 0.12, defaultFollowHead: 0.0, defaultPhysics: 0.85 },
  head_base: { label: '脸部基底', color: '#f59e0b', defaultZ: 40, defaultDepth: 0.02, defaultFollowHead: 1.0, defaultPhysics: 0.0 },
  nose: { label: '立体鼻影', color: '#d97706', defaultZ: 46, defaultDepth: 0.35, defaultFollowHead: 1.0, defaultPhysics: 0.0 },
  eye_sclera_l: { label: '左眼白(蒙版)', color: '#bae6fd', defaultZ: 48, defaultDepth: 0.32, defaultFollowHead: 1.0, defaultPhysics: 0.0 },
  eye_sclera_r: { label: '右眼白(蒙版)', color: '#bae6fd', defaultZ: 48, defaultDepth: 0.32, defaultFollowHead: 1.0, defaultPhysics: 0.0 },
  eye_iris_l: { label: '左眼虹膜', color: '#38bdf8', defaultZ: 49, defaultDepth: 0.34, defaultFollowHead: 1.0, defaultPhysics: 0.15 },
  eye_iris_r: { label: '右眼虹膜', color: '#38bdf8', defaultZ: 49, defaultDepth: 0.34, defaultFollowHead: 1.0, defaultPhysics: 0.15 },
  eye_l: { label: '左眼', color: '#38bdf8', defaultZ: 50, defaultDepth: 0.34, defaultFollowHead: 1.0, defaultPhysics: 0.0 },
  eye_r: { label: '右眼', color: '#38bdf8', defaultZ: 51, defaultDepth: 0.34, defaultFollowHead: 1.0, defaultPhysics: 0.0 },
  eye_l_pupil: { label: '左瞳孔', color: '#0ea5e9', defaultZ: 52, defaultDepth: 0.42, defaultFollowHead: 1.0, defaultPhysics: 0.25 },
  eye_r_pupil: { label: '右瞳孔', color: '#0ea5e9', defaultZ: 53, defaultDepth: 0.42, defaultFollowHead: 1.0, defaultPhysics: 0.25 },
  eye_highlight_inner_l: { label: '左眼内高光', color: '#7dd3fc', defaultZ: 51, defaultDepth: 0.38, defaultFollowHead: 1.0, defaultPhysics: 0.35 },
  eye_highlight_inner_r: { label: '右眼内高光', color: '#7dd3fc', defaultZ: 51, defaultDepth: 0.38, defaultFollowHead: 1.0, defaultPhysics: 0.35 },
  eye_lash_l: { label: '左眼睫毛', color: '#0284c7', defaultZ: 52, defaultDepth: 0.4, defaultFollowHead: 1.0, defaultPhysics: 0.0 },
  eye_lash_r: { label: '右眼睫毛', color: '#0284c7', defaultZ: 52, defaultDepth: 0.4, defaultFollowHead: 1.0, defaultPhysics: 0.0 },
  eye_highlight_outer_l: { label: '左眼外高光(悬浮)', color: '#e0f2fe', defaultZ: 53, defaultDepth: 0.44, defaultFollowHead: 1.0, defaultPhysics: 0.45 },
  eye_highlight_outer_r: { label: '右眼外高光(悬浮)', color: '#e0f2fe', defaultZ: 53, defaultDepth: 0.44, defaultFollowHead: 1.0, defaultPhysics: 0.45 },
  eye_closed: { label: '闭眼图层', color: '#60a5fa', defaultZ: 54, defaultDepth: 0.36, defaultFollowHead: 1.0, defaultPhysics: 0.0 },
  mouth_cavity: { label: '口腔腔体(蒙版)', color: '#be123c', defaultZ: 55, defaultDepth: 0.33, defaultFollowHead: 1.0, defaultPhysics: 0.0 },
  mouth_tongue: { label: '舌头', color: '#fb7185', defaultZ: 56, defaultDepth: 0.35, defaultFollowHead: 1.0, defaultPhysics: 0.0 },
  mouth_teeth: { label: '牙齿', color: '#fda4af', defaultZ: 57, defaultDepth: 0.36, defaultFollowHead: 1.0, defaultPhysics: 0.0 },
  mouth_lip_upper: { label: '上嘴唇', color: '#e11d48', defaultZ: 57, defaultDepth: 0.37, defaultFollowHead: 1.0, defaultPhysics: 0.0 },
  mouth_lip_lower: { label: '下嘴唇', color: '#e11d48', defaultZ: 57, defaultDepth: 0.37, defaultFollowHead: 1.0, defaultPhysics: 0.0 },
  mouth: { label: '嘴巴', color: '#f43f5e', defaultZ: 56, defaultDepth: 0.36, defaultFollowHead: 1.0, defaultPhysics: 0.0 },
  mouth_open: { label: '张嘴图层', color: '#fb7185', defaultZ: 57, defaultDepth: 0.36, defaultFollowHead: 1.0, defaultPhysics: 0.0 },
  eyebrows: { label: '眉毛', color: '#fb923c', defaultZ: 58, defaultDepth: 0.38, defaultFollowHead: 1.0, defaultPhysics: 0.0 },
  hair_crown: { label: '后脑勺/头顶发包', color: '#a855f7', defaultZ: 36, defaultDepth: -0.14, defaultFollowHead: 1.0, defaultPhysics: 0.0 },
  side_hair_l: { label: '左侧发/鬓角', color: '#c084fc', defaultZ: 67, defaultDepth: 0.44, defaultFollowHead: 1.0, defaultPhysics: 0.65 },
  side_hair_r: { label: '右侧发/鬓角', color: '#c084fc', defaultZ: 68, defaultDepth: 0.44, defaultFollowHead: 1.0, defaultPhysics: 0.65 },
  front_hair: { label: '前中发/中刘海', color: '#c084fc', defaultZ: 70, defaultDepth: 0.56, defaultFollowHead: 1.0, defaultPhysics: 0.45 },
  headpiece: { label: '刘海蝴蝶结/额饰', color: '#f472b6', defaultZ: 73, defaultDepth: 0.64, defaultFollowHead: 1.0, defaultPhysics: 0.15 },
  hairpin: { label: '发夹/侧饰', color: '#f9a8d4', defaultZ: 74, defaultDepth: 0.62, defaultFollowHead: 1.0, defaultPhysics: 0.25 },
  ahoge: { label: '呆毛/头顶光环', color: '#e879f9', defaultZ: 75, defaultDepth: 0.52, defaultFollowHead: 1.0, defaultPhysics: 0.6 },
  accessory: { label: '头饰/蝴蝶结', color: '#f472b6', defaultZ: 80, defaultDepth: 0.65, defaultFollowHead: 1.0, defaultPhysics: 0.5 },
  custom: { label: '自定义部件', color: '#94a3b8', defaultZ: 60, defaultDepth: 0.1, defaultFollowHead: 0.6, defaultPhysics: 0.25 },
};

export const CHARACTER_PROMPT_PRESETS = [
  {
    title: '哥特双马尾少女',
    tag: 'Live2D 经典',
    prompt:
      '哥特萝莉风二次元美少女VTuber半身立绘，炭黑色光泽双马尾配黑色丝带蝴蝶结，柔顺齐刘海，绯红色闪亮大眼睛，右眼下方有可爱泪痣，身穿藕粉色荷叶边蕾丝衬衫配黑色爱心领结和颈环，正面平视镜头，对称构图，自然闭嘴中性表情，手臂自然垂放身体两侧不遮挡服装，高清日系赛璐璐插画，线条干净利落',
  },
  {
    title: '赛博机能银发少女',
    tag: '科幻风',
    prompt:
      '赛博朋克二次元VTuber半身立绘，银白色渐变青色长发配发光全息发卡，青蓝色机械感美瞳大眼，身穿黑粉撞色机能风露肩外套配LED荧光项圈，正面平视镜头，标准对称构图，自然微笑，手臂自然垂放，精致厚涂日系立绘风格',
  },
  {
    title: '樱花和风狐耳巫女',
    tag: '古风和风',
    prompt:
      '和风二次元狐耳少女VTuber半身立绘，浅粉色长直发配毛茸茸白粉渐变更狐狸耳朵与金色铃铛红丝带发饰，琥珀金色温柔大眼睛，身穿改良红白巫女服配金色流苏蝴蝶结，正面平视镜头，对称构图，温柔中性表情，高清日系Live2D立绘质感',
  },
  {
    title: '星辰学院魔法少年',
    tag: '少年风',
    prompt:
      '日系二次元奇幻学院风美少年VTuber半身立绘，深蓝星空色微卷短发配金色星芒耳坠，翡翠绿色清澈眼睛，身穿深蓝金边学院风披风与白色立领衬衣配蓝宝石领针，正面平视镜头，标准Live2D对称半身构图，清爽中性表情，高清赛璐璐画风',
  },
];
