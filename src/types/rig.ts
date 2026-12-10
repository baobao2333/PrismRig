export type PartRole =
  | 'back_hair'
  | 'skirt_back'
  | 'twin_tail_l'
  | 'twin_tail_r'
  | 'body'
  | 'skirt_front'
  | 'head_base'
  | 'eye_l'
  | 'eye_r'
  | 'eye_l_pupil'
  | 'eye_r_pupil'
  | 'eye_closed'
  | 'eyebrows'
  | 'mouth'
  | 'mouth_open'
  | 'front_hair'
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
  eyeBallX: number; // -1 .. 1
  eyeBallY: number; // -1 .. 1
  browY: number; // -1 .. 1 (-1 angry/tsun, 0 normal, +1 surprised)
  mouthOpenY: number; // 0 .. 1
  cheekBlush: number; // 0 .. 1

  // Body & Physics Controls
  bodyAngleX: number; // -10 .. 10
  bodyAngleZ: number; // -10 .. 10
  breath: number; // 0 .. 1
  physicsStrength: number; // 0 .. 2
  bustPhysics: number; // 0 .. 1
  hairPhysics: number; // 0 .. 1
  wind: number; // 0 .. 2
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
