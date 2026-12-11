export type PartRole =
  | 'back_hair'
  | 'animal_ear_l'
  | 'animal_ear_r'
  | 'skirt_back'
  | 'twin_tail_l'
  | 'twin_tail_r'
  | 'body_base'
  | 'leg_l'
  | 'leg_r'
  | 'neck'
  | 'arm_l'
  | 'arm_r'
  | 'arm_upper_l'
  | 'arm_forearm_l'
  | 'hand_l'
  | 'arm_upper_r'
  | 'arm_forearm_r'
  | 'hand_r'
  | 'outfit_inner'
  | 'outfit_outer'
  | 'body'
  | 'skirt_front'
  | 'head_base'
  | 'nose'
  | 'eye_sclera_l'
  | 'eye_sclera_r'
  | 'eye_iris_l'
  | 'eye_iris_r'
  | 'eye_l'
  | 'eye_r'
  | 'eye_l_pupil'
  | 'eye_r_pupil'
  | 'eye_highlight_inner_l'
  | 'eye_highlight_inner_r'
  | 'eye_highlight_outer_l'
  | 'eye_highlight_outer_r'
  | 'eye_lash_l'
  | 'eye_lash_r'
  | 'eye_closed'
  | 'eyebrows'
  | 'mouth_cavity'
  | 'mouth_teeth'
  | 'mouth_tongue'
  | 'mouth_lip_upper'
  | 'mouth_lip_lower'
  | 'mouth'
  | 'mouth_open'
  | 'hair_crown'
  | 'side_hair_l'
  | 'side_hair_r'
  | 'front_hair'
  | 'headpiece'
  | 'hairpin'
  | 'ahoge'
  | 'accessory'
  | 'custom';

export interface RigParams {
  // Head / Face Angle (Live2D ParamAngleX/Y/Z)
  angleX: number; // -30 .. 30
  angleY: number; // -30 .. 30
  angleZ: number; // -30 .. 30

  // Eyes & Face Expressions
  eyeLOpen: number; // 0 .. 1
  eyeROpen: number; // 0 .. 1
  eyeSmile: number; // 0 .. 1 (SOP 01: ParamEyeLSmile / ParamEyeRSmile happy crescent ⌒)
  eyeBallX: number; // -1 .. 1
  eyeBallY: number; // -1 .. 1
  browY: number; // -1 .. 1 (-1 angry/tsun, 0 normal, +1 surprised)
  mouthOpenY: number; // 0 .. 1
  cheekBlush: number; // 0 .. 1

  // Body & Physics Controls
  bodyAngleX: number; // -10 .. 10
  bodyAngleY: number; // -15 .. 10 (deep forward lean to -15)
  bodyAngleZ: number; // -10 .. 10
  breath: number; // 0 .. 1
  physicsStrength: number; // 0 .. 2
  bustPhysics: number; // 0 .. 1
  hairPhysics: number; // 0 .. 1
  wind: number; // 0 .. 2
  /** Active values (0..1) for model-specific VTS toggle/expression parameters (e.g. ParamToggleCloak). */
  toggleValues?: Record<string, number>;
}

export interface Point2D {
  x: number;
  y: number;
}

export interface RectNorm {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface AvatarLandmarks {
  headPivot: Point2D; // Neck / head rotation center
  headCenter: Point2D; // Center of face
  faceRadius: { rx: number; ry: number };
  leftEye: RectNorm; // Viewer's left eye (character's right)
  rightEye: RectNorm; // Viewer's right eye (character's left)
  mouth: RectNorm;
  leftBrow: { x: number; y: number; w: number };
  rightBrow: { x: number; y: number; w: number };
  leftCheek: Point2D;
  rightCheek: Point2D;
  bustCenter: RectNorm;
  hairRootL: Point2D;
  hairRootR: Point2D;
  bangsRoot: Point2D;
}

export interface RigPart {
  id: string;
  name: string;
  role: PartRole;
  imageUrl: string;
  zIndex: number;
  visible: boolean;
  opacity: number;
  depth: number; // -1 (far back) .. +1 (foreground) for 2.5D head parallax
  pivot: Point2D; // Normalized 0..1 anchor point
  bounds: RectNorm; // Non-empty region in normalized 0..1 coords
  meshCols: number;
  meshRows: number;
  physicsWeight: number; // 0..1 sway factor
  followHead: number; // 0 = body space, 1 = full head space
  source: 'nano-banana-3' | 'local-smart' | 'preset';
  promptHint?: string;
  alignmentWarning?: string;
  /** Optional Cubism blend mode (`normal`, `additive` / 加算, `multiply` / 乘算). */
  blendMode?: 'normal' | 'additive' | 'multiply';
  /** Keep torso accessory/belt/brooch rigid (affine tangent lock) under extreme 3-axis Body XYZ. */
  rigid?: boolean;
  /** Optional VTS toggle/expression parameter ID (0..1) that controls this part's visibility. */
  toggleParam?: string;
  /** Friendly display label for the VTS toggle parameter / .exp3.json expression. */
  toggleLabel?: string;
  /** Default state of toggleParam (0 = off by default, 1 = on by default). */
  toggleDefault?: number;
  /** Toggle parameter IDs that fade this part out when active (mutual exclusion). */
  hideOnToggleParams?: string[];
}

export interface HeadRigTuning {
  /** Multiplier for horizontal face outline & midline turn amplitude (default 1.0, range 0.6..1.4). */
  faceTurnGain?: number;
  /** Multiplier for upward chin lift & jaw flattening on Look-Up AngleY > 0 (default 1.0, range 0.5..1.5). */
  chinLiftGain?: number;
  /** Multiplier for downward chin drop over neck on Look-Down AngleY < 0 (default 1.0, range 0.5..1.5). */
  chinDropGain?: number;
  /** Multiplier for 3D facial feature parallax relative to FaceOutlineXY (default 1.0, range 0.6..1.4). */
  featureParallaxGain?: number;
  /** Yaw angle threshold (degrees) where far-side hair retreats behind face contour (default 3°, range 1..25). */
  sideHairFlipDeg?: number;
}

export interface AvatarModel {
  id: string;
  name: string;
  sourceImageUrl: string;
  width: number;
  height: number;
  parts: RigPart[];
  landmarks: AvatarLandmarks;
  createdWith: 'nano-banana-3' | 'local-smart' | 'preset';
  createdAt: number;
  modelNote?: string;
  /** Per-model generalized Head 9-Axis tuning multipliers synced across WebGL stage, QA sheets & VTS .moc3 export. */
  headTuning?: HeadRigTuning;
}

export type ExpressionId = 'normal' | 'tsun' | 'blush' | 'wink' | 'surprised' | 'sleepy';
export type MotionId = 'nod' | 'tilt' | 'talk' | 'breeze' | 'bounce';
export type StageBackground = 'paper' | 'grid' | 'chroma' | 'ink';

export interface ViewerSettings {
  autoIdle: boolean;
  dragFollow: boolean;
  autoBlink: boolean;
  autoBreath: boolean;
  physicsEnabled: boolean;
  showMesh: boolean;
  editLandmarks: boolean;
  background: StageBackground;
}

export interface PhysicsState {
  hairL: { angle: number; vel: number };
  hairR: { angle: number; vel: number };
  bangs: { angle: number; vel: number };
  backHair: { angle: number; vel: number };
  skirtFront: { angle: number; vel: number };
  skirtBack: { angle: number; vel: number };
  accessory: { angle: number; vel: number };
  bust: { offsetY: number; velY: number; offsetX: number; velX: number };
  bounce: { offsetY: number; velY: number };
  prevAngleX: number;
  prevAngleY: number;
  prevAngleZ: number;
  prevBodyX: number;
  windPhase: number;
}

export interface DecomposeProgressEvent {
  step: number;
  totalSteps: number;
  stage: string;
  message: string;
  part?: RigPart;
  landmarks?: AvatarLandmarks;
  error?: string;
  done?: boolean;
}

/**
 * Future Phase-2 Webcam & Motion Capture input bus.
 * Designed so MediaPipe FaceLandmarker / Kalidokit can stream normalized
 * Live2D parameters directly into the same rig solver without refactoring.
 */
export interface MocapFrame {
  timestamp: number;
  source: 'webcam' | 'vmc' | 'custom';
  params: Partial<RigParams>;
}

export type HistorySourceType = 'created' | 'imported' | 'preset';

export interface HistoryRecordMeta {
  id: string;
  name: string;
  thumbnailUrl: string;
  width: number;
  height: number;
  partCount: number;
  createdWith: AvatarModel['createdWith'];
  createdAt: number;
  updatedAt: number;
  modelNote?: string;
  sizeBytes: number;
  sourceType: HistorySourceType;
}

export interface UploadDraftRecord {
  id: string;
  name: string;
  imageUrl: string;
  thumbnailUrl: string;
  width: number;
  height: number;
  createdAt: number;
  sizeBytes: number;
}
