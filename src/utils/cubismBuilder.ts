import JSZip from 'jszip';
import type { AvatarLandmarks, HeadRigTuning, PartRole } from '../types/rig';
import { buildGroupedPsd, type PsdGroupInput, type PsdLayerInput, type PsdNodeInput } from './psdBuilder';

export interface CubismPartSource {
  id: string;
  name: string;
  role: PartRole;
  zIndex: number;
  rgba: Uint8ClampedArray;
  opacity?: number;
  visible?: boolean;
  physicsWeight?: number;
  followHead?: number;
  pivot?: { x: number; y: number };
  /** Optional multi-angle head-turn view (`front` = 0°, `left` = -60° viewer-left, `right` = +60° viewer-right). */
  view?: 'front' | 'left' | 'right';
  /** Optional Cubism blend mode (`normal`, `additive` / 加算, `multiply` / 乘算正片叠底). */
  blendMode?: 'normal' | 'additive' | 'multiply';
  /** Optional Cubism expression/toggle parameter ID (0..1) that shows this part when active. */
  toggleParam?: string;
  /** Optional friendly display name for the toggle parameter / VTS expression. */
  toggleLabel?: string;
  /** Default value of toggleParam (0 = hidden by default, 1 = visible by default). */
  toggleDefault?: number;
  /** Optional toggle parameter IDs that fade this part out when active (e.g. normal mouth hidden by Cry/Smug). */
  hideOnToggleParams?: string[];
  /** Keep this body accessory/belt/brooch rigid (affine tangent lock) under extreme 3-axis Body XYZ. */
  rigid?: boolean;
}

export interface CubismPackageInput {
  name: string;
  width: number;
  height: number;
  landmarks?: AvatarLandmarks;
  parts: CubismPartSource[];
  /** Target yaw half-range in degrees (default 60 when side views are present, or 45/60 for enhanced 3D parallax). */
  maxYawDeg?: number;
  /** Generalized Head 9-Axis tuning parameters carried from Studio Console into VTS .moc3 & QA renders. */
  headTuning?: HeadRigTuning;
}

export interface CubismLayerMapping {
  sourceRole: PartRole;
  sourceName: string;
  cubismGroup: string;
  cubismLayerName: string;
  cubismTemplateTarget: string;
  hiddenByDefault: boolean;
}

interface RoleCubismSpec {
  group: string;
  subGroup?: string;
  layerName: string;
  templateTarget: string;
  /** Expression reference layers (eye_closed, mouth_open) stay hidden initially so Cubism opens cleanly in neutral pose. */
  referenceHidden?: boolean;
}

/**
 * Map KomaRig PartRoles to Live2D Cubism Editor standard anatomical L/R naming
 * (Viewer-Left = Character's Right `_R`; Viewer-Right = Character's Left `_L`).
 */
const CUBISM_ROLE_MAP: Partial<Record<PartRole, RoleCubismSpec>> = {
  back_hair: {
    group: 'Hair_Back',
    layerName: 'Hair_Back_Main',
    templateTarget: 'PartHairBack (后发/背饰)',
  },
  animal_ear_l: {
    group: 'Hair_Back',
    subGroup: 'Ears',
    layerName: 'AnimalEar_R',
    templateTarget: 'PartEarR (画面左兽耳/兔耳)',
  },
  animal_ear_r: {
    group: 'Hair_Back',
    subGroup: 'Ears',
    layerName: 'AnimalEar_L',
    templateTarget: 'PartEarL (画面右兽耳/兔耳)',
  },
  twin_tail_l: {
    group: 'Hair_Side',
    layerName: 'Hair_Side_R',
    templateTarget: 'PartHairSide (角色右侧双马尾/画面左侧)',
  },
  twin_tail_r: {
    group: 'Hair_Side',
    layerName: 'Hair_Side_L',
    templateTarget: 'PartHairSide (角色左侧双马尾/画面右侧)',
  },
  skirt_back: {
    group: 'Body',
    layerName: 'Skirt_Back',
    templateTarget: 'PartBody (后裙摆)',
  },
  body_base: {
    group: 'Body',
    layerName: 'Body_Base',
    templateTarget: 'PartBody (完整素体基座)',
  },
  neck: {
    group: 'Body',
    layerName: 'Neck_Plug',
    templateTarget: 'PartNeck (加长防裂脖颈插销)',
  },
  arm_l: {
    group: 'Body',
    subGroup: 'Arms',
    layerName: 'Arm_R',
    templateTarget: 'PartArmR (完整独立右臂/画面左)',
  },
  arm_r: {
    group: 'Body',
    subGroup: 'Arms',
    layerName: 'Arm_L',
    templateTarget: 'PartArmL (完整独立左臂/画面右)',
  },
  arm_upper_l: {
    group: 'Body',
    subGroup: 'Arm_R_Chain',
    layerName: 'Arm_Upper_R',
    templateTarget: 'PartArmRA (大臂刚体旋转变形器)',
  },
  arm_forearm_l: {
    group: 'Body',
    subGroup: 'Arm_R_Chain',
    layerName: 'Arm_Forearm_R',
    templateTarget: 'PartArmRB (小臂刚体旋转变形器)',
  },
  hand_l: {
    group: 'Body',
    subGroup: 'Arm_R_Chain',
    layerName: 'Hand_R',
    templateTarget: 'PartHandR (手掌刚体旋转变形器)',
  },
  arm_upper_r: {
    group: 'Body',
    subGroup: 'Arm_L_Chain',
    layerName: 'Arm_Upper_L',
    templateTarget: 'PartArmLA (大臂刚体旋转变形器)',
  },
  arm_forearm_r: {
    group: 'Body',
    subGroup: 'Arm_L_Chain',
    layerName: 'Arm_Forearm_L',
    templateTarget: 'PartArmLB (小臂刚体旋转变形器)',
  },
  hand_r: {
    group: 'Body',
    subGroup: 'Arm_L_Chain',
    layerName: 'Hand_L',
    templateTarget: 'PartHandL (手掌刚体旋转变形器)',
  },
  leg_l: {
    group: 'Body',
    subGroup: 'Legs',
    layerName: 'Leg_R',
    templateTarget: 'PartLegR (右腿刚体骨骼/画面左)',
  },
  leg_r: {
    group: 'Body',
    subGroup: 'Legs',
    layerName: 'Leg_L',
    templateTarget: 'PartLegL (左腿刚体骨骼/画面右)',
  },
  outfit_inner: {
    group: 'Body',
    subGroup: 'Outfit',
    layerName: 'Outfit_Inner',
    templateTarget: 'PartOutfitInner (完整内层打底衣)',
  },
  outfit_outer: {
    group: 'Body',
    subGroup: 'Outfit',
    layerName: 'Outfit_Outer',
    templateTarget: 'PartOutfitOuter (完整外层服装/飞袖)',
  },
  body: {
    group: 'Body',
    layerName: 'Body_Outfit',
    templateTarget: 'PartBody / PartNeck (身体/服装/颈柱)',
  },
  skirt_front: {
    group: 'Body',
    layerName: 'Skirt_Front',
    templateTarget: 'PartBody (前裙摆)',
  },
  head_base: {
    group: 'Face',
    layerName: 'Face_Skin',
    templateTarget: 'PartFace (脸部轮廓基底)',
  },
  nose: {
    group: 'Face',
    layerName: 'Nose_3D',
    templateTarget: 'PartNose (立体鼻影/鼻尖)',
  },
  eye_sclera_l: {
    group: 'Face',
    subGroup: 'Eye_R',
    layerName: 'Eye_R_Sclera',
    templateTarget: 'PartEyeScleraR (眼白裁剪腔体)',
  },
  eye_iris_l: {
    group: 'Face',
    subGroup: 'Eye_R',
    layerName: 'Eye_R_Iris',
    templateTarget: 'PartEyeIrisR (虹膜底)',
  },
  eye_l: {
    group: 'Face',
    subGroup: 'Eye_R',
    layerName: 'Eye_R_Open',
    templateTarget: 'PartEyeR (角色右眼/画面左眼)',
  },
  eye_l_pupil: {
    group: 'Face',
    subGroup: 'Eye_R',
    layerName: 'Eye_R_Pupil',
    templateTarget: 'PartEyeBallR (角色右瞳孔)',
  },
  eye_highlight_inner_l: {
    group: 'Face',
    subGroup: 'Eye_R',
    layerName: 'Eye_R_HL_Inner',
    templateTarget: 'PartEyeInnerHLR (内高光/眼白裁剪)',
  },
  eye_highlight_outer_l: {
    group: 'Face',
    subGroup: 'Eye_R',
    layerName: 'Eye_R_HL_Outer',
    templateTarget: 'PartEyeOuterHLR (悬浮外高光/不裁剪)',
  },
  eye_lash_l: {
    group: 'Face',
    subGroup: 'Eye_R',
    layerName: 'Eye_R_Lash',
    templateTarget: 'PartEyeLashR (独立睫毛)',
  },
  eye_sclera_r: {
    group: 'Face',
    subGroup: 'Eye_L',
    layerName: 'Eye_L_Sclera',
    templateTarget: 'PartEyeScleraL (眼白裁剪腔体)',
  },
  eye_iris_r: {
    group: 'Face',
    subGroup: 'Eye_L',
    layerName: 'Eye_L_Iris',
    templateTarget: 'PartEyeIrisL (虹膜底)',
  },
  eye_r: {
    group: 'Face',
    subGroup: 'Eye_L',
    layerName: 'Eye_L_Open',
    templateTarget: 'PartEyeL (角色左眼/画面右眼)',
  },
  eye_r_pupil: {
    group: 'Face',
    subGroup: 'Eye_L',
    layerName: 'Eye_L_Pupil',
    templateTarget: 'PartEyeBallL (角色左瞳孔)',
  },
  eye_highlight_inner_r: {
    group: 'Face',
    subGroup: 'Eye_L',
    layerName: 'Eye_L_HL_Inner',
    templateTarget: 'PartEyeInnerHLL (内高光/眼白裁剪)',
  },
  eye_highlight_outer_r: {
    group: 'Face',
    subGroup: 'Eye_L',
    layerName: 'Eye_L_HL_Outer',
    templateTarget: 'PartEyeOuterHLL (悬浮外高光/不裁剪)',
  },
  eye_lash_r: {
    group: 'Face',
    subGroup: 'Eye_L',
    layerName: 'Eye_L_Lash',
    templateTarget: 'PartEyeLashL (独立睫毛)',
  },
  eye_closed: {
    group: 'Face',
    layerName: 'Eye_Closed_Ref',
    templateTarget: '闭眼参考层 (可在 ParamEyeL/ROpen=0 关键帧参考或直接切换显隐)',
    referenceHidden: true,
  },
  mouth_cavity: {
    group: 'Face',
    subGroup: 'Mouth',
    layerName: 'Mouth_Cavity',
    templateTarget: 'PartMouthCavity (口腔腔体蒙版)',
  },
  mouth_teeth: {
    group: 'Face',
    subGroup: 'Mouth',
    layerName: 'Mouth_Teeth',
    templateTarget: 'PartMouthTeeth (牙齿，裁剪于口腔)',
  },
  mouth_tongue: {
    group: 'Face',
    subGroup: 'Mouth',
    layerName: 'Mouth_Tongue',
    templateTarget: 'PartMouthTongue (舌头，裁剪于口腔)',
  },
  mouth_lip_upper: {
    group: 'Face',
    subGroup: 'Mouth',
    layerName: 'Mouth_Lip_Upper',
    templateTarget: 'PartMouthLipUpper (上嘴唇)',
  },
  mouth_lip_lower: {
    group: 'Face',
    subGroup: 'Mouth',
    layerName: 'Mouth_Lip_Lower',
    templateTarget: 'PartMouthLipLower (下嘴唇)',
  },
  mouth: {
    group: 'Face',
    subGroup: 'Mouth',
    layerName: 'Mouth_Closed',
    templateTarget: 'PartMouth (闭嘴，ParamMouthOpenY=0)',
  },
  mouth_open: {
    group: 'Face',
    subGroup: 'Mouth',
    layerName: 'Mouth_Open_Ref',
    templateTarget: 'PartMouth (张嘴参考层，ParamMouthOpenY=1)',
    referenceHidden: true,
  },
  eyebrows: {
    group: 'Face',
    subGroup: 'Brow',
    layerName: 'Brows',
    templateTarget: 'PartBrow (双眉，ParamBrowLY/RY)',
  },
  hair_crown: {
    group: 'Hair_Front',
    layerName: 'Hair_Crown_Cap',
    templateTarget: 'PartHairCrown (后脑勺/头顶发包，低头锁死防拉伸)',
  },
  side_hair_l: {
    group: 'Hair_Front',
    subGroup: 'Side_Hair',
    layerName: 'Side_Hair_R',
    templateTarget: 'PartSideHairR (前两边/鬓角/垂发-画面左)',
  },
  side_hair_r: {
    group: 'Hair_Front',
    subGroup: 'Side_Hair',
    layerName: 'Side_Hair_L',
    templateTarget: 'PartSideHairL (前两边/鬓角/垂发-画面右)',
  },
  front_hair: {
    group: 'Hair_Front',
    layerName: 'Hair_Front_Bangs',
    templateTarget: 'PartHairFront (前中发/中刘海)',
  },
  headpiece: {
    group: 'Accessories',
    layerName: 'Headpiece_Bow',
    templateTarget: 'PartHeadpiece (刘海蝴蝶结/额饰独立物体)',
  },
  hairpin: {
    group: 'Accessories',
    layerName: 'Hairpin',
    templateTarget: 'PartHairpin (侧发夹独立物体)',
  },
  ahoge: {
    group: 'Accessories',
    layerName: 'Ahoge_Halo',
    templateTarget: 'PartAhoge (呆毛/头顶光环独立物体)',
  },
  accessory: {
    group: 'Hair_Front',
    layerName: 'Hair_Accessory',
    templateTarget: 'PartHairFront (头饰/发夹)',
  },
};

const GROUP_ORDER = ['Hair_Back', 'Hair_Side', 'Body', 'Face', 'Hair_Front', 'Extras'] as const;

export function sanitizeCubismModelId(name: string): string {
  const ascii = name
    .normalize('NFKD')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return ascii || 'KomaRig_Avatar';
}

export function buildCubismGroupedPsd(input: CubismPackageInput): {
  psdBytes: Uint8Array;
  mappings: CubismLayerMapping[];
} {
  const sorted = [...input.parts].sort((a, b) => a.zIndex - b.zIndex);
  const usedNames = new Set<string>();
  const uniqueName = (base: string): string => {
    let candidate = base;
    let n = 2;
    while (usedNames.has(candidate)) {
      candidate = `${base}_${n++}`;
    }
    usedNames.add(candidate);
    return candidate;
  };

  const groupBuckets = new Map<string, PsdNodeInput[]>();
  const subGroupBuckets = new Map<string, Map<string, PsdLayerInput[]>>();
  const mappings: CubismLayerMapping[] = [];

  for (const part of sorted) {
    const spec = CUBISM_ROLE_MAP[part.role];
    const group = spec?.group ?? 'Extras';
    const subGroup = spec?.subGroup;
    const layerName = uniqueName(spec?.layerName ?? `Extra_${part.role}`);
    const hiddenByDefault = Boolean(spec?.referenceHidden || part.visible === false);

    const layerInput: PsdLayerInput = {
      name: layerName,
      rgba: part.rgba,
      opacity: part.opacity ?? 1,
      hidden: hiddenByDefault,
    };

    if (!groupBuckets.has(group)) groupBuckets.set(group, []);

    if (subGroup) {
      if (!subGroupBuckets.has(group)) subGroupBuckets.set(group, new Map());
      const subMap = subGroupBuckets.get(group)!;
      if (!subMap.has(subGroup)) {
        const subChildren: PsdLayerInput[] = [];
        subMap.set(subGroup, subChildren);
        groupBuckets.get(group)!.push({
          name: subGroup,
          opened: true,
          children: subChildren,
        });
      }
      subMap.get(subGroup)!.push(layerInput);
    } else {
      groupBuckets.get(group)!.push(layerInput);
    }

    mappings.push({
      sourceRole: part.role,
      sourceName: part.name,
      cubismGroup: subGroup ? `${group}/${subGroup}` : group,
      cubismLayerName: layerName,
      cubismTemplateTarget: spec?.templateTarget ?? `PartExtras (${part.name})`,
      hiddenByDefault,
    });
  }

  const nodes: PsdGroupInput[] = [];
  for (const groupName of GROUP_ORDER) {
    const children = groupBuckets.get(groupName);
    if (children && children.length > 0) {
      nodes.push({
        name: groupName,
        opened: true,
        children,
      });
    }
  }

  const psdBytes = buildGroupedPsd({
    width: input.width,
    height: input.height,
    nodes,
  });

  return { psdBytes, mappings };
}

/**
 * Generate a standard Live2D Cubism SDK 3/4/5 `physics3.json` (Version 3) preset
 * with 3 pendulum groups (Front Hair, Side/Twin-Tails, Back Hair) directly importable
 * into Cubism Editor (Modeling -> Physics Settings -> Import).
 */
export function buildCubismPhysics3Json(parts: Array<{ role: PartRole; physicsWeight?: number }>) {
  const weightOf = (role: PartRole, fallback: number) => {
    const found = parts.find((p) => p.role === role);
    return typeof found?.physicsWeight === 'number' && Number.isFinite(found.physicsWeight)
      ? Math.max(0.2, Math.min(1.2, found.physicsWeight))
      : fallback;
  };

  const frontScale = Number((12 + weightOf('front_hair', 0.45) * 14).toFixed(1));
  const sideScale = Number((16 + Math.max(weightOf('twin_tail_l', 0.85), weightOf('twin_tail_r', 0.85)) * 18).toFixed(1));
  const backScale = Number((14 + weightOf('back_hair', 0.65) * 16).toFixed(1));

  const makeSetting = (
    id: string,
    outputParam: string,
    outputScale: number,
    mobility: number,
    delay: number,
    length2: number
  ) => ({
    Id: id,
    Input: [
      {
        Source: { Target: 'Parameter', Id: 'ParamAngleX' },
        Weight: 60,
        Type: 'X',
        Reflect: false,
      },
      {
        Source: { Target: 'Parameter', Id: 'ParamAngleZ' },
        Weight: 60,
        Type: 'Angle',
        Reflect: false,
      },
      {
        Source: { Target: 'Parameter', Id: 'ParamBodyAngleX' },
        Weight: 40,
        Type: 'X',
        Reflect: false,
      },
    ],
    Output: [
      {
        Destination: { Target: 'Parameter', Id: outputParam },
        VertexIndex: 1,
        Scale: outputScale,
        Weight: 100,
        Type: 'Angle',
        Reflect: false,
      },
    ],
    Vertices: [
      {
        Position: { X: 0, Y: 0 },
        Mobility: 1.0,
        Delay: 1.0,
        Acceleration: 1.0,
        Radius: 0,
      },
      {
        Position: { X: 0, Y: length2 },
        Mobility: mobility,
        Delay: delay,
        Acceleration: 1.35,
        Radius: length2,
      },
    ],
    Normalization: {
      Position: { Minimum: -10, Default: 0, Maximum: 10 },
      Angle: { Minimum: -10, Default: 0, Maximum: 10 },
    },
  });

  const settings = [
    makeSetting('PhysicsSetting1', 'ParamHairFront', frontScale, 0.92, 0.85, 8),
    makeSetting('PhysicsSetting2', 'ParamHairSide', sideScale, 0.95, 0.92, 14),
    makeSetting('PhysicsSetting3', 'ParamHairBack', backScale, 0.93, 0.9, 12),
  ];

  return {
    Version: 3,
    Meta: {
      PhysicsSettingCount: settings.length,
      TotalInputCount: settings.reduce((acc, s) => acc + s.Input.length, 0),
      TotalOutputCount: settings.reduce((acc, s) => acc + s.Output.length, 0),
      VertexCount: settings.reduce((acc, s) => acc + s.Vertices.length, 0),
      Fps: 60,
      EffectiveForces: {
        Gravity: { X: 0, Y: -1 },
        Wind: { X: 0, Y: 0 },
      },
      PhysicsDictionary: [
        { Id: 'PhysicsSetting1', Name: 'HairFront (前刘海物理)' },
        { Id: 'PhysicsSetting2', Name: 'HairSide (双马尾/侧发物理)' },
        { Id: 'PhysicsSetting3', Name: 'HairBack (后发/兽耳物理)' },
      ],
    },
    PhysicsSettings: settings,
  };
}

/**
 * Generate a VTube Studio `.vtube.json` parameter mapping template matching standard
 * Live2D Cubism parameter IDs (ParamAngleX/Y/Z, ParamEyeLOpen/ROpen, ParamEyeBallX/Y,
 * ParamMouthOpenY, ParamBodyAngleX/Z, ParamBreath).
 */
export function buildVTubeStudioTemplateJson(modelId: string, displayName: string) {
  const param = (name: string, input: string, outputLive2D: string, inMin: number, inMax: number, outMin: number, outMax: number, smoothing = 15) => ({
    Name: name,
    Folder: '',
    Input: input,
    InputRangeLower: inMin,
    InputRangeUpper: inMax,
    OutputRangeLower: outMin,
    OutputRangeUpper: outMax,
    ClampInput: false,
    ClampOutput: false,
    UseBlinking: false,
    UseBreathing: false,
    OutputLive2D: outputLive2D,
    Smoothing: smoothing,
    Minimized: false,
  });

  return {
    Version: 1,
    Name: displayName,
    ModelID: modelId,
    FileReferences: {
      Icon: '',
      Model: `${modelId}.model3.json`,
      IdleAnimation: '',
      IdleAnimationWhenTrackingLost: '',
    },
    ModelSaveMetadata: {
      LastSavedVTubeStudioVersion: '1.29.0',
      LastSavedPlatform: 'Windows',
      LastSavedDateUTC: new Date().toISOString(),
    },
    SavedModelPosition: {
      Position: { x: 0, y: 0 },
      Rotation: 0,
      Size: -15,
    },
    ModelPositionMovement: {
      Use: true,
      X: 6,
      Y: 8,
      Z: 11,
      SmoothingX: 10,
      SmoothingY: 10,
      SmoothingZ: 10,
    },
    PhysicsSettings: {
      Use: true,
      UseLegacyPhysics: false,
      Live2DPhysicsFPS: 3,
      PhysicsStrength: 50,
      WindStrength: 15,
    },
    GeneralSettings: {
      TimeUntilTrackingLostIdleAnimation: 0,
      WorkshopSharingForbidden: true,
      EnableExpressionSaving: false,
    },
    ParameterSettings: [
      param('Face Left/Right Rotation', 'FaceAngleX', 'ParamAngleX', -30, 30, -30, 30, 12),
      param('Face Up/Down Rotation', 'FaceAngleY', 'ParamAngleY', -30, 30, -30, 30, 12),
      param('Face Lean Rotation', 'FaceAngleZ', 'ParamAngleZ', -30, 30, -30, 30, 12),
      param('Eye Open Left', 'EyeOpenLeft', 'ParamEyeLOpen', 0, 1, 0, 1, 8),
      param('Eye Open Right', 'EyeOpenRight', 'ParamEyeROpen', 0, 1, 0, 1, 8),
      param('Eye X', 'EyeRightX', 'ParamEyeBallX', -1, 1, -1, 1, 10),
      param('Eye Y', 'EyeRightY', 'ParamEyeBallY', -1, 1, -1, 1, 10),
      param('Brow Height Left', 'Brows', 'ParamBrowLY', 0, 1, -1, 1, 15),
      param('Brow Height Right', 'Brows', 'ParamBrowRY', 0, 1, -1, 1, 15),
      param('Mouth Open', 'MouthOpen', 'ParamMouthOpenY', 0, 1, 0, 1, 6),
      param('Mouth Smile', 'MouthSmile', 'ParamMouthForm', 0, 1, -1, 1, 15),
      param('Body Rotation X', 'FaceAngleX', 'ParamBodyAngleX', -30, 30, -10, 10, 20),
      param('Body Rotation Y', 'FaceAngleY', 'ParamBodyAngleY', -30, 30, -15, 10, 20),
      param('Body Rotation Z', 'FaceAngleZ', 'ParamBodyAngleZ', -30, 30, -10, 10, 20),
      param('Auto Breath', 'Breathe', 'ParamBreath', 0, 1, 0, 1, 0),
    ],
    Hotkeys: [],
  };
}

export function buildCubismReadmeText(
  displayName: string,
  modelId: string,
  mappings: CubismLayerMapping[]
): string {
  const rows = mappings.map(
    (m) =>
      `  - [${m.cubismGroup}] ${m.cubismLayerName}${m.hiddenByDefault ? ' (默认隐藏参考层)' : ''}  ← ${m.sourceName} -> ${m.cubismTemplateTarget}`
  );
  return [
    `KomaRig → Live2D Cubism Editor → VTube Studio 工作流指南`,
    `========================================================`,
    `角色名称：${displayName}`,
    `推荐模型 ID：${modelId}`,
    `部件数量：${mappings.length} 层`,
    ``,
    `在 KomaRig 选择「导出 → VTube Studio 运行包」可直接生成自动绑定的 .moc3 和纹理。`,
    `本包提供分组 PSD、物理预设和参数映射参考，适合在 Cubism Editor 中手动精修绑定。`,
    ``,
    `五步导入 VTube Studio：`,
    `  1. 打开 Live2D Cubism Editor，将 ${modelId}_cubism.psd 拖入窗口`,
    `     → 选择「创建新模型」。`,
    `  2. 全选所有图形网格（Ctrl+A）→ 点击工具栏「自动生成网格」→ 选「标准」或「重度」。`,
    `  3. 菜单栏「文件 → 应用模板（Apply Template）」→ 选择内置「标准立绘/少女模板」`,
    `     按下方图层映射把对应部件绑定到头部/双眼/嘴/头发/身体变形器（约 2~5 分钟）。`,
    `     ※ 注意：闭眼参考层 (Eye_Closed_Ref) 与张嘴参考层 (Mouth_Open_Ref) 默认隐藏，`,
    `       可在 ParamEyeLOpen=0 / ParamMouthOpenY=1 关键帧处控制不透明度切换或参考对位。`,
    `  4. 菜单栏「建模 → 打开物理/场景混合设置」→ 导入 ${modelId}.physics3.json 即可`,
    `     一键获得前发、双马尾与后发三组摇晃物理。`,
    `  5. 菜单栏「文件 → 导出供嵌入式使用 → 导出 moc3 文件」：`,
    `     - 勾选「导出物理运算设置文件 (physics3.json)」`,
    `     - 导出文件名填写 ${modelId}`,
    `     - 将导出的模型文件和纹理目录一起放入以下文件夹`,
    `       VTube Studio_Data/StreamingAssets/Live2DModels/${modelId}/`,
    `     首次加载时选择自动设置，再按需调整面捕映射。`,
    ``,
    `PSD 图层分组与 Cubism 映射清单（按自底向上 zIndex 排序，L/R 采用 Cubism 角色解剖视角）：`,
    ...rows,
    ``,
  ].join('\n');
}

export function buildCubismEditorPackage(input: CubismPackageInput, name = input.name) {
  const modelId = sanitizeCubismModelId(name);
  const { psdBytes, mappings } = buildCubismGroupedPsd(input);
  const zip = new JSZip();
  zip.file(`${modelId}_cubism.psd`, psdBytes);
  zip.file(`${modelId}.physics3.json`, JSON.stringify(buildCubismPhysics3Json(input.parts), null, 2));
  zip.file(`${modelId}.vtube.json`, JSON.stringify(buildVTubeStudioTemplateJson(modelId, input.name), null, 2));
  zip.file('cubism_rig_guide.json', JSON.stringify({
    schema: 'komarig-cubism/v1',
    modelId,
    displayName: input.name,
    width: input.width,
    height: input.height,
    landmarks: input.landmarks,
    layers: mappings,
  }, null, 2));
  zip.file('README_Cubism_VTS.txt', buildCubismReadmeText(input.name, modelId, mappings));
  return { zip, modelId, layerCount: mappings.length };
}
