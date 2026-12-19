import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { TransformControls } from 'three/examples/jsm/controls/TransformControls.js';
import { VRMLoaderPlugin, VRMUtils, type VRM } from '@pixiv/three-vrm';
import {
  ClothSimulation,
  type ClothPartInfo,
  type ClothProbe,
  type ClothTearEvent,
} from './clothSim';
import type { ClothProfile } from '../types';
import type {
  AvatarControls,
  AvatarMotion,
  Emotion,
  Gesture,
  HandTrackingFrame,
  PropAnimation,
  PropInstance,
  Vec3,
} from '../types';
import {
  GESTURES,
  REST_POSE,
  applyGestureLoop,
  clonePose,
  resolvePose,
  type PoseChannels,
} from './poses';
import { VirtualHands, type HandSlot } from './hands';

export type Presence = 'idle' | 'listening' | 'thinking' | 'speaking';

export type InteractionSource = HandSlot | 'mouse';

export interface AvatarEngineCallbacks {
  onLoadStart?: () => void;
  onProgress?: (ratio: number) => void;
  onReady?: (info: { height: number; expressions: string[] }) => void;
  onError?: (message: string) => void;
  /** Fired when a virtual hand appears or the mouse starts pressing on the model. */
  onTouchStart?: (mode: 'hands' | 'mouse') => void;
  /** Fired when the active full-body motion starts/stops (for the stop button). */
  onMotionChange?: (state: { active: boolean; loop: boolean; label: string | null }) => void;
  /** Fired when the cloth layer initializes (fresh model: every part intact). */
  onClothState?: (parts: ClothPartInfo[]) => void;
  /** Fired when a pinched cloth part is torn off (with its new integrity). */
  onClothTear?: (events: ClothTearEvent[]) => void;
  /** Fired when a stage prop is selected/deselected by clicking on the stage. */
  onPropSelect?: (propId: string | null) => void;
  /** Fired when a manual prop transform (drag / gizmo / reset) is committed. */
  onPropTransformCommit?: (
    propId: string,
    transform: { position: Vec3; rotation: Vec3; scale: number },
  ) => void;
}

export type PropTransformMode = 'translate' | 'rotate' | 'scale';

type BoneName =
  | 'hips'
  | 'spine'
  | 'chest'
  | 'upperChest'
  | 'neck'
  | 'head'
  | 'leftShoulder'
  | 'rightShoulder'
  | 'leftUpperArm'
  | 'rightUpperArm'
  | 'leftLowerArm'
  | 'rightLowerArm'
  | 'leftHand'
  | 'rightHand'
  | 'leftUpperLeg'
  | 'rightUpperLeg'
  | 'leftLowerLeg'
  | 'rightLowerLeg'
  | 'leftFoot'
  | 'rightFoot'
  | 'leftThumbMetacarpal'
  | 'leftThumbProximal'
  | 'leftThumbDistal'
  | 'leftIndexProximal'
  | 'leftIndexIntermediate'
  | 'leftIndexDistal'
  | 'leftMiddleProximal'
  | 'leftMiddleIntermediate'
  | 'leftMiddleDistal'
  | 'leftRingProximal'
  | 'leftRingIntermediate'
  | 'leftRingDistal'
  | 'leftLittleProximal'
  | 'leftLittleIntermediate'
  | 'leftLittleDistal'
  | 'rightThumbMetacarpal'
  | 'rightThumbProximal'
  | 'rightThumbDistal'
  | 'rightIndexProximal'
  | 'rightIndexIntermediate'
  | 'rightIndexDistal'
  | 'rightMiddleProximal'
  | 'rightMiddleIntermediate'
  | 'rightMiddleDistal'
  | 'rightRingProximal'
  | 'rightRingIntermediate'
  | 'rightRingDistal'
  | 'rightLittleProximal'
  | 'rightLittleIntermediate'
  | 'rightLittleDistal';

const BONE_KEYS: BoneName[] = [
  'hips',
  'spine',
  'chest',
  'upperChest',
  'neck',
  'head',
  'leftShoulder',
  'rightShoulder',
  'leftUpperArm',
  'rightUpperArm',
  'leftLowerArm',
  'rightLowerArm',
  'leftHand',
  'rightHand',
  'leftUpperLeg',
  'rightUpperLeg',
  'leftLowerLeg',
  'rightLowerLeg',
  'leftFoot',
  'rightFoot',
  'leftThumbMetacarpal',
  'leftThumbProximal',
  'leftThumbDistal',
  'leftIndexProximal',
  'leftIndexIntermediate',
  'leftIndexDistal',
  'leftMiddleProximal',
  'leftMiddleIntermediate',
  'leftMiddleDistal',
  'leftRingProximal',
  'leftRingIntermediate',
  'leftRingDistal',
  'leftLittleProximal',
  'leftLittleIntermediate',
  'leftLittleDistal',
  'rightThumbMetacarpal',
  'rightThumbProximal',
  'rightThumbDistal',
  'rightIndexProximal',
  'rightIndexIntermediate',
  'rightIndexDistal',
  'rightMiddleProximal',
  'rightMiddleIntermediate',
  'rightMiddleDistal',
  'rightRingProximal',
  'rightRingIntermediate',
  'rightRingDistal',
  'rightLittleProximal',
  'rightLittleIntermediate',
  'rightLittleDistal',
];

const DEG = Math.PI / 180;

// Camera face-follow -> pose mapping. follow x/y is in [-1, 1] (screen right
// / up); the head turns partway and a small torso twist joins in.
const FOLLOW_HEAD_YAW_DEG = 18;
const FOLLOW_HEAD_PITCH_DEG = 8;
const FOLLOW_TORSO_TWIST_DEG = 5;
// Gaze target displacement from the camera lens per unit of gaze. Kept
// generous so the eyes lead the head and visibly aim at the tracked face.
const FOLLOW_EYE_TARGET_X = 2.2;
const FOLLOW_EYE_TARGET_Y = 1.6;
// Orbit elevation limits (degrees, relative to the default front-view camera).
// The bottom limit goes almost straight under the character's feet.
export const ORBIT_PITCH_MIN = -87;
export const ORBIT_PITCH_MAX = 82;
const MAX_ORBIT_ELEVATION = Math.PI * 0.49;

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

const _CLOTH_NAME_RE = /cloth|wear|top|bottom|dress|skirt|shirt|blouse|uniform|vest|jacket|coat|sweater|hoodie|apron|pants|shorts|sleeve|collar|upper_body|lower_body|裙|衣/i;
const _NOT_CLOTH_NAME_RE = /outline|skin|face|eye|brow|lash|hair|teeth|tongue|mouth|shadow/i;

function isClothLikeMaterial(mat: THREE.Material, meshName = ''): boolean {
  const name = `${mat.name || ''} ${meshName}`;
  if (_NOT_CLOTH_NAME_RE.test(name)) return false;
  return _CLOTH_NAME_RE.test(name);
}

function smoothstep(e0: number, e1: number, x: number): number {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

function makeCircleTexture(size = 64, inner = 'rgba(255,255,255,1)', outer = 'rgba(255,255,255,0)'): THREE.Texture {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const ctx = c.getContext('2d') as CanvasRenderingContext2D;
  const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  g.addColorStop(0, inner);
  g.addColorStop(0.35, 'rgba(255,255,255,0.55)');
  g.addColorStop(1, outer);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function makeAuraTexture(): THREE.Texture {
  const size = 512;
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const ctx = c.getContext('2d') as CanvasRenderingContext2D;
  const g = ctx.createRadialGradient(size * 0.5, size * 0.46, 10, size * 0.5, size * 0.5, size * 0.5);
  g.addColorStop(0, 'rgba(255, 190, 214, 0.42)');
  g.addColorStop(0.28, 'rgba(214, 140, 255, 0.2)');
  g.addColorStop(0.6, 'rgba(120, 96, 255, 0.07)');
  g.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function clampPose(p: PoseChannels): PoseChannels {
  return {
    gaze: [clamp(p.gaze[0], -1, 1), clamp(p.gaze[1], -1, 1)],
    head: [clamp(p.head[0], -42, 42), clamp(p.head[1], -30, 30), clamp(p.head[2], -32, 32)],
    torso: [clamp(p.torso[0], -24, 24), clamp(p.torso[1], -18, 18), clamp(p.torso[2], -18, 18)],
    left_arm: [
      clamp(p.left_arm[0], 0, 140),
      clamp(p.left_arm[1], -38, 96),
      clamp(p.left_arm[2], -45, 70),
      clamp(p.left_arm[3], 0, 145),
    ],
    right_arm: [
      clamp(p.right_arm[0], 0, 140),
      clamp(p.right_arm[1], -38, 96),
      clamp(p.right_arm[2], -45, 70),
      clamp(p.right_arm[3], 0, 145),
    ],
    left_wrist: clamp(p.left_wrist, -75, 75),
    right_wrist: clamp(p.right_wrist, -75, 75),
    hips: clamp(p.hips, -22, 22),
    skirt: [clamp(p.skirt[0], 0, 42), clamp(p.skirt[1], 0, 22)],
    body_pos: [clamp(p.body_pos[0], -1.5, 1.5), clamp(p.body_pos[1], -1.1, 1.0), clamp(p.body_pos[2], -1.0, 1.0)],
    body_rot: [clamp(p.body_rot[0], -360, 360), clamp(p.body_rot[1], -100, 100), clamp(p.body_rot[2], -100, 100)],
    left_leg: [
      clamp(p.left_leg[0], -35, 125),
      clamp(p.left_leg[1], -15, 65),
      clamp(p.left_leg[2], 0, 145),
      clamp(p.left_leg[3], -45, 45),
    ],
    right_leg: [
      clamp(p.right_leg[0], -35, 125),
      clamp(p.right_leg[1], -15, 65),
      clamp(p.right_leg[2], 0, 145),
      clamp(p.right_leg[3], -45, 45),
    ],
    left_grip: clamp(p.left_grip, 0, 1),
    right_grip: clamp(p.right_grip, 0, 1),
    left_hand_pos: [
      clamp(p.left_hand_pos[0], -0.75, 0.75),
      clamp(p.left_hand_pos[1], -0.6, 0.9),
      clamp(p.left_hand_pos[2], -0.25, 0.8),
    ],
    right_hand_pos: [
      clamp(p.right_hand_pos[0], -0.75, 0.75),
      clamp(p.right_hand_pos[1], -0.6, 0.9),
      clamp(p.right_hand_pos[2], -0.25, 0.8),
    ],
    left_hand_ik: clamp(p.left_hand_ik, 0, 1),
    right_hand_ik: clamp(p.right_hand_ik, 0, 1),
  };
}

// ---------------------------------------------------------------------------
// Full-body motion player helpers
// ---------------------------------------------------------------------------
type MotionChannel =
  | 'gaze'
  | 'head'
  | 'torso'
  | 'left_arm'
  | 'right_arm'
  | 'left_wrist'
  | 'right_wrist'
  | 'left_grip'
  | 'right_grip'
  | 'left_hand_pos'
  | 'right_hand_pos'
  | 'left_hand_ik'
  | 'right_hand_ik'
  | 'hips'
  | 'body_pos'
  | 'body_rot'
  | 'left_leg'
  | 'right_leg';

const MOTION_CHANNELS: MotionChannel[] = [
  'body_pos',
  'body_rot',
  'left_leg',
  'right_leg',
  'left_arm',
  'right_arm',
  'left_wrist',
  'right_wrist',
  'left_grip',
  'right_grip',
  'left_hand_pos',
  'right_hand_pos',
  'left_hand_ik',
  'right_hand_ik',
  'head',
  'torso',
  'gaze',
  'hips',
];

const MOTION_DIMS: Record<MotionChannel, number> = {
  gaze: 2,
  head: 3,
  torso: 3,
  left_arm: 4,
  right_arm: 4,
  left_wrist: 1,
  right_wrist: 1,
  left_grip: 1,
  right_grip: 1,
  left_hand_pos: 3,
  right_hand_pos: 3,
  left_hand_ik: 1,
  right_hand_ik: 1,
  hips: 1,
  body_pos: 3,
  body_rot: 3,
  left_leg: 4,
  right_leg: 4,
};

const MOTION_RANGES: Record<MotionChannel, [number, number][]> = {
  gaze: [[-1, 1], [-1, 1]],
  head: [[-42, 42], [-30, 30], [-32, 32]],
  torso: [[-24, 24], [-18, 18], [-18, 18]],
  left_arm: [[0, 140], [-38, 96], [-45, 70], [0, 145]],
  right_arm: [[0, 140], [-38, 96], [-45, 70], [0, 145]],
  left_wrist: [[-75, 75]],
  right_wrist: [[-75, 75]],
  left_grip: [[0, 1]],
  right_grip: [[0, 1]],
  left_hand_pos: [[-0.75, 0.75], [-0.6, 0.9], [-0.25, 0.8]],
  right_hand_pos: [[-0.75, 0.75], [-0.6, 0.9], [-0.25, 0.8]],
  left_hand_ik: [[0, 1]],
  right_hand_ik: [[0, 1]],
  hips: [[-22, 22]],
  body_pos: [[-1.5, 1.5], [-1.1, 1.0], [-1.0, 1.0]],
  body_rot: [[-360, 360], [-100, 100], [-100, 100]],
  left_leg: [[-35, 125], [-15, 65], [0, 145], [-45, 45]],
  right_leg: [[-35, 125], [-15, 65], [0, 145], [-45, 45]],
};

interface ChannelTrack {
  t: number;
  v: number[];
}

interface MotionPlayback {
  spec: AvatarMotion;
  startTime: number;
  tracks: Partial<Record<MotionChannel, ChannelTrack[]>>;
  touched: MotionChannel[];
  startPose: PoseChannels;
}

function getChannelVec(pose: PoseChannels, key: MotionChannel): number[] {
  const dims = MOTION_DIMS[key];
  if (dims === 1) return [pose[key] as number];
  return [...(pose[key] as number[])];
}

function normalizeChannelVec(key: MotionChannel, raw: unknown): number[] | null {
  if (raw === null || raw === undefined) return null;
  const dims = MOTION_DIMS[key];
  const ranges = MOTION_RANGES[key];
  if (dims === 1) {
    const val = Array.isArray(raw) ? raw[0] : raw;
    const n = Number(val);
    if (!Number.isFinite(n)) return null;
    return [clamp(n, ranges[0][0], ranges[0][1])];
  }
  if (!Array.isArray(raw)) return null;
  const out: number[] = [];
  for (let i = 0; i < dims; i++) {
    const n = Number(raw[i] ?? 0);
    if (!Number.isFinite(n)) return null;
    out.push(clamp(n, ranges[i][0], ranges[i][1]));
  }
  return out;
}

function setChannelVec(pose: PoseChannels, key: MotionChannel, v: number[]): void {
  const dims = MOTION_DIMS[key];
  const target = pose as unknown as Record<string, unknown>;
  if (dims === 1) target[key] = v[0];
  else target[key] = v.slice(0, dims);
}

function setPartialChannel(pose: Partial<PoseChannels>, key: MotionChannel, v: number[]): void {
  const dims = MOTION_DIMS[key];
  const target = pose as unknown as Record<string, unknown>;
  if (dims === 1) target[key] = v[0];
  else target[key] = v.slice(0, dims);
}

function sampleChannelTrack(track: ChannelTrack[], t: number): number[] {
  if (!track.length) return [];
  if (t <= track[0].t) return track[0].v;
  const last = track[track.length - 1];
  if (t >= last.t) return last.v;
  let a = track[0];
  let b = last;
  for (let i = 0; i < track.length - 1; i++) {
    if (t >= track[i].t && t <= track[i + 1].t) {
      a = track[i];
      b = track[i + 1];
      break;
    }
  }
  const span = b.t - a.t;
  let u = span > 1e-6 ? (t - a.t) / span : 1;
  // Single-segment moves get a soft ease-in/out; multi-keyframe sequences stay
  // linear so chained poses keep flowing instead of pausing at every key.
  if (track.length === 2) u = u * u * (3 - 2 * u);
  const out: number[] = [];
  for (let i = 0; i < a.v.length; i++) out.push(a.v[i] + (b.v[i] - a.v[i]) * u);
  return out;
}

function nearestAngleDeg(value: number, reference: number): number {
  let diff = ((value - reference + 180) % 360 + 360) % 360 - 180;
  return reference + diff;
}

function emotionExpressionTargets(emotion: Emotion, intensity: number): Record<string, number> {
  const k = clamp(intensity, 0, 1);
  switch (emotion) {
    case 'happy':
      return { happy: 0.58 + 0.3 * k, relaxed: 0.14 };
    case 'playful':
      return { relaxed: 0.42 + 0.3 * k, happy: 0.1 * k };
    case 'shy':
      return { relaxed: 0.34, happy: 0.12, sad: 0.05 };
    case 'surprised':
      return { surprised: 0.55 + 0.35 * k, happy: 0.12 };
    case 'sad':
      return { sad: 0.35 + 0.4 * k };
    case 'thinking':
      return { relaxed: 0.12 };
    case 'relaxed':
      return { relaxed: 0.28 + 0.28 * k, happy: 0.08 * k };
    default:
      return {};
  }
}

const EXPRESSION_CANDIDATES: Record<string, string[]> = {
  happy: ['happy', 'joy'],
  relaxed: ['relaxed', 'fun', 'joy'],
  sad: ['sad', 'sorrow'],
  angry: ['angry'],
  surprised: ['surprised', 'Surprised', 'fun', 'relaxed'],
  blink: ['blink'],
  aa: ['aa', 'a'],
  ih: ['ih', 'i'],
  ou: ['ou', 'u'],
  ee: ['ee', 'e'],
  oh: ['oh', 'o'],
};

const EXPRESSION_KEYS = ['happy', 'relaxed', 'sad', 'angry', 'surprised'] as const;

type SkirtPanel = 'Front' | 'Side' | 'Back';

interface SkirtBone {
  side: 'L' | 'R';
  panel: SkirtPanel;
  bone: THREE.Object3D;
}

interface SpringPushState {
  bone: THREE.Object3D;
  /** 0 = hair / other spring chain (anchor at head), 1 = tail (anchor at hips) */
  group: 'hair' | 'tail';
  angle: number;
  vel: number;
  axis: THREE.Vector3;
  targetAngle: number;
  targetAxis: THREE.Vector3;
  pos: THREE.Vector3;
  touched: boolean;
}

interface InteractionProbe {
  key: InteractionSource;
  source: 'hand' | 'mouse';
  /** Palm / pointer contact point. */
  palm: THREE.Vector3;
  /** Palm + fingertips (hands) or just the pointer point (mouse). */
  points: THREE.Vector3[];
  /** Velocity of the palm (m/s), smoothed. */
  vel: THREE.Vector3;
  strength: number;
}

function raySphereT(origin: THREE.Vector3, dir: THREE.Vector3, center: THREE.Vector3, radius: number): number | null {
  const ox = origin.x - center.x;
  const oy = origin.y - center.y;
  const oz = origin.z - center.z;
  const b = ox * dir.x + oy * dir.y + oz * dir.z;
  const c = ox * ox + oy * oy + oz * oz - radius * radius;
  const disc = b * b - c;
  if (disc < 0) return null;
  const s = Math.sqrt(disc);
  const t1 = -b - s;
  const t2 = -b + s;
  if (t2 < 0) return null;
  return t1 > 0 ? t1 : t2;
}

// ---------------------------------------------------------------------------
// Stage props + keyframe animation helpers
// ---------------------------------------------------------------------------
const PROP_TARGET_SIZE = 0.6;
const PROP_COLORS = ['#f3c2d1', '#d3b8ff', '#ffd9ae', '#aee6d6', '#c6d2ff', '#ffb4a8'];
const PROP_DEFAULT_BOX = new THREE.Box3(
  new THREE.Vector3(-PROP_TARGET_SIZE / 2, 0, -PROP_TARGET_SIZE / 2),
  new THREE.Vector3(PROP_TARGET_SIZE / 2, PROP_TARGET_SIZE, PROP_TARGET_SIZE / 2),
);

interface PropVecTrackPoint {
  t: number;
  v: number[];
}

interface PropTracks {
  position: PropVecTrackPoint[] | null;
  rotation: PropVecTrackPoint[] | null;
  scale: PropVecTrackPoint[] | null;
}

interface PropNode {
  id: string;
  propId: string;
  url: string;
  ext: string;
  root: THREE.Group;
  basePos: THREE.Vector3;
  /** Degrees [x, y, z]. */
  baseRot: THREE.Vector3;
  baseScale: number;
  visible: boolean;
  playingId: string | null;
  playToken: number;
  playStart: number;
  anim: PropAnimation | null;
  animFingerprint: string;
  tracks: PropTracks | null;
  templateBox: THREE.Box3;
  loaded: boolean;
  loadToken: number;
}

interface PropTemplate {
  template: THREE.Group;
  box: THREE.Box3;
}

interface PropBodyDragState {
  node: PropNode;
  pointerId: number;
  startX: number;
  startY: number;
  active: boolean;
  plane: THREE.Plane;
  offset: THREE.Vector3;
}

function propColorFor(url: string): string {
  let h = 0;
  for (let i = 0; i < url.length; i += 1) h = (h * 31 + url.charCodeAt(i)) | 0;
  return PROP_COLORS[Math.abs(h) % PROP_COLORS.length];
}

function preparePropTracks(anim: PropAnimation): PropTracks | null {
  const pos: PropVecTrackPoint[] = [];
  const rot: PropVecTrackPoint[] = [];
  const scl: PropVecTrackPoint[] = [];
  const kfs = (anim.keyframes || [])
    .filter((k) => k && typeof k === 'object')
    .slice()
    .sort((a, b) => (Number(a.t) || 0) - (Number(b.t) || 0));
  for (const kf of kfs) {
    const t = clamp(Number(kf.t) || 0, 0, 1);
    if (Array.isArray(kf.position) && kf.position.length === 3) {
      pos.push({ t, v: [Number(kf.position[0]) || 0, Number(kf.position[1]) || 0, Number(kf.position[2]) || 0] });
    }
    if (Array.isArray(kf.rotation) && kf.rotation.length === 3) {
      rot.push({ t, v: [Number(kf.rotation[0]) || 0, Number(kf.rotation[1]) || 0, Number(kf.rotation[2]) || 0] });
    }
    if (typeof kf.scale === 'number' && Number.isFinite(kf.scale)) {
      scl.push({ t, v: [kf.scale] });
    }
  }
  if (!pos.length && !rot.length && !scl.length) return null;
  return {
    position: pos.length ? pos : null,
    rotation: rot.length ? rot : null,
    scale: scl.length ? scl : null,
  };
}

function samplePropTrack(points: PropVecTrackPoint[], t: number, base: number[], out: number[]): void {
  const n = Math.max(1, Math.min(3, base.length));
  if (!points.length) {
    for (let i = 0; i < n; i += 1) out[i] = base[i];
    return;
  }
  let prevT = 0;
  let prevV = base;
  if (t <= points[0].t) {
    const span = points[0].t;
    const k = span > 1e-6 ? smoothstep(0, 1, clamp(t / span, 0, 1)) : 1;
    for (let i = 0; i < n; i += 1) out[i] = prevV[i] + (points[0].v[i] - prevV[i]) * k;
    return;
  }
  for (let idx = 0; idx < points.length; idx += 1) {
    const p = points[idx];
    if (t <= p.t) {
      const span = p.t - prevT;
      const k = span > 1e-6 ? smoothstep(0, 1, clamp((t - prevT) / span, 0, 1)) : 1;
      for (let i = 0; i < n; i += 1) out[i] = prevV[i] + (p.v[i] - prevV[i]) * k;
      return;
    }
    prevT = p.t;
    prevV = p.v;
  }
  const last = points[points.length - 1].v;
  for (let i = 0; i < n; i += 1) out[i] = last[i];
}

export class AvatarEngine {
  private container: HTMLElement;
  private callbacks: AvatarEngineCallbacks;
  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private clock = new THREE.Clock();
  private raf: number | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private destroyed = false;
  private loadToken = 0;

  private modelRoot = new THREE.Group();
  private modelInner: THREE.Group | null = null;
  private propRoot = new THREE.Group();
  private propNodes = new Map<string, PropNode>();
  private propTemplateCache = new Map<string, Promise<PropTemplate>>();
  private propTemplates = new Map<string, PropTemplate>();
  private propSamplePos = [0, 0, 0];
  private propSampleRot = [0, 0, 0];
  private propSampleScale = [1];
  private propControls: TransformControls | null = null;
  private propHighlight: THREE.LineSegments | null = null;
  private selectedPropId: string | null = null;
  private propTransformMode: PropTransformMode = 'translate';
  private propTransformDragging = false;
  private propScaleDragStart = 1;
  private propBodyDrag: PropBodyDragState | null = null;
  private propControlsEuler = new THREE.Euler();
  private vrm: VRM | null = null;
  private ready = false;
  private bones: Partial<Record<BoneName, THREE.Object3D>> = {};
  private rawBones: Partial<Record<BoneName, THREE.Object3D>> = {};
  private skirtBones: SkirtBone[] = [];
  private hipsBasePos = new THREE.Vector3();
  private exprAlias: Record<string, string> = {};
  private exprAvailable: string[] = [];
  private exprCurrent: Record<string, number> = { happy: 0, relaxed: 0, sad: 0, angry: 0, surprised: 0 };
  private modelHeight = 1.64;
  // Auto-generated smooth inner torso shell that fills hollow garments when
  // modelers omitted the body underneath the clothes. It is one continuous
  // lofted mesh clamped inside the actual garment cross-sections.
  private bodyFill: THREE.Mesh | null = null;
  private bodyFillMaterial: THREE.MeshBasicMaterial | null = null;
  private bodyFillGeometry: THREE.BufferGeometry | null = null;
  private bodyFillSkinTint: THREE.Color | null = null;
  private bodyFillRings: {
    a: BoneName;
    b: BoneName;
    frac: number;
    rx: number;
    zCenter: number;
    zRadius: number;
  }[] = [];
  private bodyFillCols = 22;
  private bodyFillProfile: ClothProfile | null = null;

  private aura: THREE.Mesh;
  private auraTexture: THREE.Texture;
  private particles: THREE.Points;
  private particleSpeeds: Float32Array;
  private particleSeeds: Float32Array;
  private lookTarget = new THREE.Object3D();

  private controls: AvatarControls | undefined;
  private currentPose: PoseChannels = clonePose(REST_POSE);
  private gestureName: Gesture = 'relaxed';
  private gestureStart = 0;
  private gestureTurnId = -1;
  private gestureReleased = false;
  private emotion: Emotion = 'neutral';
  private emotionIntensity = 0.75;
  private lastMoodAt = 0;
  private presence: Presence = 'idle';
  private levelProvider: () => number = () => 0;
  private gazeFollowProvider: () => [number, number] = () => [0, 0];
  private handsProvider: () => HandTrackingFrame | null = () => null;
  private virtualHands: VirtualHands;
  private handLook = { yaw: 0, pitch: 0, weight: 0 };

  // --- physical push layer (spring-damped offsets caused by hands / mouse) ---
  private pushHead = { x: [0, 0, 0], v: [0, 0, 0] };
  private pushTorso = { x: [0, 0, 0], v: [0, 0, 0] };
  private pushArmL = { x: [0, 0, 0, 0], v: [0, 0, 0, 0] };
  private pushArmR = { x: [0, 0, 0, 0], v: [0, 0, 0, 0] };
  private skirtPush: { angle: number; vel: number; target: number }[] = [];
  private springPushStates: SpringPushState[] = [];
  private probePrev = new Map<InteractionSource, THREE.Vector3>();
  private headPushTarget = [0, 0, 0];
  private torsoPushTarget = [0, 0, 0];
  private armLPushTarget = [0, 0, 0, 0];
  private armRPushTarget = [0, 0, 0, 0];

  private stageActiveUntil = 0;
  private stageMode: 'hands' | 'mouse' | null = null;
  private prevProbeActive = false;
  private mouseHitPoint = new THREE.Vector3();
  private mouseHandPlace = new THREE.Vector3();
  private clothSim: ClothSimulation | null = null;
  private pendingClothProfile: ClothProfile | null = null;
  private clothInitDelay = 0;
  private lastProbes: ClothProbe[] = [];
  // Mouse pinch: pressing the button on cloth grabs it; moving the cursor
  // drags the pinched fabric along a camera-facing plane until release.
  private mouseGrabActive = false;
  /** Set after a tear so the same button hold cannot grab another patch. */
  private mouseGrabBlocked = false;
  private mouseGrabPlane = new THREE.Vector3();
  private mouseGrabNormal = new THREE.Vector3();
  private mouseGrabTarget = new THREE.Vector3();
  private mouseProbeHitT = Infinity;

  // --- mouse fallback probe ---
  private pointerInside = false;
  private pointerDown = false;
  /** Unclamped pointer NDC (-1..1 inside the stage, beyond while dragged out). */
  private pointerExact = { x: 0, y: 0 };
  /** Pointer id currently captured by the stage container during a drag. */
  private pointerId: number | null = null;
  // View zoom (mouse wheel / trackpad pinch / two-finger touch pinch).
  private zoomTarget = 1;
  private zoomCurrent = 1;
  private touchPointers = new Map<number, { x: number; y: number }>();
  private pinchDist = 0;
  private mouthLevel = 0;
  private blinkTimer = 2.4;
  private blinkElapsed = -1;
  private blinkDouble = false;

  private time = 0;
  private pointer = { x: 0, y: 0 };
  private pointerSmoothed = { x: 0, y: 0 };
  private cameraFit = { dist: 2.8, targetY: 1.22, baseY: 1.29 };
  // User-controlled orbit around the character (radians). yaw is unbounded
  // (can spin a full circle to see her back); pitch is clamped so the camera
  // stays comfortably above/below the model.
  private orbit = { yaw: 0, pitch: 0 };
  private orbitTarget = { yaw: 0, pitch: 0 };
  private baseCam = new THREE.Vector3(0, 0.07, 2.8);
  // Persistent full-body baseline (updated by held motions / explicit static
  // body controls) plus the currently playing keyframe motion.
  private heldPose: PoseChannels = clonePose(REST_POSE);
  private motion: MotionPlayback | null = null;
  private bodyPivot = new THREE.Vector3(0, 0.92, 0);
  private hipRestLocal = new THREE.Vector3(0, 0.932, 0.02);
  private handFrames: Partial<
    Record<'left' | 'right', { finger: THREE.Vector3; palm: THREE.Vector3; curl: THREE.Vector3 }>
  > = {};
  private frameCenter = new THREE.Vector3(0, 1.22, 0);
  private frameDistScale = 1;
  private tmpEB = new THREE.Euler();
  private tmpQB = new THREE.Quaternion();
  private tmpVB = new THREE.Vector3();
  private keyLight!: THREE.DirectionalLight;
  private rimLight!: THREE.DirectionalLight;
  private fillLight!: THREE.DirectionalLight;
  private lightBase = {
    key: new THREE.Vector3(1.4, 2.6, 2.6),
    rim: new THREE.Vector3(-2.0, 2.2, -1.8),
    fill: new THREE.Vector3(2.4, 1.4, 1.2),
  };
  // +1 for VRM0 normalized rigs (faces -Z, left arm along -X after rotateVRM0);
  // -1 for VRM1 rigs (faces +Z, left arm along +X). Detected from the rig rest
  // layout so VRM1 models (e.g. deepseek-chan.vrm) pose correctly too.
  private rigFlip = 1;
  private tmpQ1 = new THREE.Quaternion();
  private tmpQ2 = new THREE.Quaternion();
  private tmpQ3 = new THREE.Quaternion();
  private tmpV1 = new THREE.Vector3();
  private tmpV2 = new THREE.Vector3();
  private tmpE = new THREE.Euler();

  constructor(container: HTMLElement, callbacks: AvatarEngineCallbacks = {}) {
    this.container = container;
    this.callbacks = callbacks;

    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: true,
      powerPreference: 'high-performance',
      premultipliedAlpha: true,
      preserveDrawingBuffer: true,
    });
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.0;
    const canvas = this.renderer.domElement;
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.style.display = 'block';
    canvas.setAttribute('aria-hidden', 'true');
    container.appendChild(canvas);

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(28, 1, 0.1, 30);
    this.camera.position.set(0, this.cameraFit.baseY, this.cameraFit.dist);
    this.camera.lookAt(0, this.cameraFit.targetY, 0);

    // Lighting: soft key, rosy rim from behind, cool lavender fill.
    // Total light energy is kept around ~2.7 (hemi 0.55 + key 1.05 + rim 0.85
    // + fill 0.30). Earlier values summed to ~6.35, which blew out pale VRM
    // MToon skin and white clothes under ACES tone mapping.
    const hemi = new THREE.HemisphereLight(0xfff1f6, 0x3a2948, 0.55);
    this.scene.add(hemi);
    this.keyLight = new THREE.DirectionalLight(0xfff5ee, 1.05);
    this.keyLight.position.copy(this.lightBase.key);
    this.scene.add(this.keyLight);
    this.rimLight = new THREE.DirectionalLight(0xff9cbd, 0.85);
    this.rimLight.position.copy(this.lightBase.rim);
    this.scene.add(this.rimLight);
    this.fillLight = new THREE.DirectionalLight(0xc0b0ff, 0.3);
    this.fillLight.position.copy(this.lightBase.fill);
    this.scene.add(this.fillLight);

    // Soft aura behind the character (a 3D glow that adds depth over CSS).
    this.auraTexture = makeAuraTexture();
    const auraMat = new THREE.MeshBasicMaterial({
      map: this.auraTexture,
      transparent: true,
      opacity: 0.62,
      depthWrite: false,
      depthTest: false,
      blending: THREE.AdditiveBlending,
      toneMapped: false,
    });
    this.aura = new THREE.Mesh(new THREE.PlaneGeometry(4.6, 4.6), auraMat);
    this.aura.position.set(0, 1.28, -1.8);
    this.aura.renderOrder = -10;
    this.scene.add(this.aura);

    // Floating dust motes for a calm, alive studio.
    const count = 64;
    const positions = new Float32Array(count * 3);
    this.particleSpeeds = new Float32Array(count);
    this.particleSeeds = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      positions[i * 3] = (Math.random() - 0.5) * 3.6;
      positions[i * 3 + 1] = 0.35 + Math.random() * 2.1;
      positions[i * 3 + 2] = -0.7 + Math.random() * 1.4;
      this.particleSpeeds[i] = 0.015 + Math.random() * 0.035;
      this.particleSeeds[i] = Math.random() * Math.PI * 2;
    }
    const pGeo = new THREE.BufferGeometry();
    pGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    const pMat = new THREE.PointsMaterial({
      map: makeCircleTexture(),
      color: 0xffd3e0,
      size: 0.026,
      transparent: true,
      opacity: 0.62,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      toneMapped: false,
      sizeAttenuation: true,
    });
    this.particles = new THREE.Points(pGeo, pMat);
    this.particles.frustumCulled = false;
    this.scene.add(this.particles);


    this.scene.add(this.lookTarget);
    this.modelRoot.position.set(0, 0, 0);
    this.scene.add(this.modelRoot);
    this.propRoot.name = 'stage-props';
    this.scene.add(this.propRoot);

    // Virtual touch hands + soft touch particles sit in the same scene, so
    // they depth-sort against the avatar naturally.
    this.virtualHands = new VirtualHands(this.scene);

    // Stage prop transform gizmo (click a prop to select, then drag handles).
    this.propControls = new TransformControls(this.camera, this.renderer.domElement);
    this.propControls.setSize(0.72);
    this.propControls.setSpace('world');
    this.propControls.enabled = false;
    const gizmoHelper = this.propControls.getHelper();
    gizmoHelper.visible = false;
    this.scene.add(gizmoHelper);
    this.propControls.addEventListener('dragging-changed', (event) => {
      const dragging = Boolean((event as unknown as { value?: unknown }).value);
      this.onPropControlDragging(dragging);
    });
    this.propControls.addEventListener('objectChange', () => {
      this.onPropControlObjectChange();
    });

    this.onPointerMove = this.onPointerMove.bind(this);
    this.onPointerLeave = this.onPointerLeave.bind(this);
    this.onPointerDown = this.onPointerDown.bind(this);
    this.onPointerUp = this.onPointerUp.bind(this);
    this.onWheel = this.onWheel.bind(this);
    this.onDoubleClick = this.onDoubleClick.bind(this);
    this.animate = this.animate.bind(this);
    container.addEventListener('pointermove', this.onPointerMove, { passive: true });
    container.addEventListener('pointerleave', this.onPointerLeave, { passive: true });
    container.addEventListener('pointerdown', this.onPointerDown, { passive: true });
    container.addEventListener('pointerup', this.onPointerUp, { passive: true });
    container.addEventListener('pointercancel', this.onPointerUp, { passive: true });
    container.addEventListener('wheel', this.onWheel, { passive: false });
    container.addEventListener('dblclick', this.onDoubleClick);

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);
    this.resize();
    this.raf = requestAnimationFrame(this.animate);
  }

  private onPointerMove(e: PointerEvent): void {
    if (e.pointerType === 'touch') {
      // Two-finger pinch zoom.
      if (this.touchPointers.has(e.pointerId)) {
        this.touchPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (this.touchPointers.size >= 2) {
          const pts = Array.from(this.touchPointers.values());
          const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
          if (this.pinchDist > 0 && dist > 0) this.zoomBy(dist / this.pinchDist);
          this.pinchDist = dist;
        }
      }
      return;
    }
    const rect = this.container.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
    const y = ((e.clientY - rect.top) / rect.height) * 2 - 1;
    this.pointerExact.x = x;
    this.pointerExact.y = -y;
    this.pointer.x = clamp(x, -1, 1);
    this.pointer.y = clamp(-y, -1, 1);
    this.pointerInside = true;
    if (this.propBodyDrag) {
      this.updatePropBodyDrag(e);
      return;
    }
  }

  private onPointerLeave(): void {
    // While a mouse button drag is captured the pointer keeps reporting moves
    // and the release outside the stage — don't cancel the interaction here.
    if ((this.pointerDown || this.propBodyDrag) && this.pointerId !== null) return;
    this.pointer.x = 0;
    this.pointer.y = 0;
    this.pointerExact.x = 0;
    this.pointerExact.y = 0;
    this.pointerInside = false;
    this.pointerDown = false;
    this.touchPointers.clear();
    this.pinchDist = 0;
  }

  private onPointerDown(e: PointerEvent): void {
    if (e.pointerType === 'touch') {
      this.touchPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      this.pinchDist = 0;
      if (this.touchPointers.size >= 2) this.pointerDown = false;
      return;
    }
    if (e.button !== undefined && e.button !== 0) return;
    this.onPointerMove(e);
    // Let the 3D transform gizmo handle its own pointer drags.
    if (this.propControls && (this.propControls.axis !== null || this.propControls.dragging)) {
      return;
    }
    const hitNode = this.pickPropAtPointer();
    if (hitNode) {
      if (this.selectedPropId !== hitNode.id) this.selectProp(hitNode.id);
      this.propBodyDrag = {
        node: hitNode,
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        active: false,
        plane: new THREE.Plane(),
        offset: new THREE.Vector3(),
      };
      try {
        this.container.setPointerCapture(e.pointerId);
        this.pointerId = e.pointerId;
      } catch {
        /* pointer capture is best-effort */
      }
      return;
    }
    if (this.selectedPropId) this.selectProp(null);
    this.pointerDown = true;
    try {
      this.container.setPointerCapture(e.pointerId);
      this.pointerId = e.pointerId;
    } catch {
      /* pointer capture is best-effort */
    }
  }

  private onPointerUp(e?: PointerEvent): void {
    if (e && e.pointerType === 'touch') {
      this.touchPointers.delete(e.pointerId);
      this.pinchDist = 0;
      return;
    }
    const propDrag = this.propBodyDrag;
    if (propDrag) {
      this.propBodyDrag = null;
      if (propDrag.active) {
        this.commitNodeTransform(propDrag.node);
      }
      if (this.pointerId !== null) {
        try {
          if (this.container.hasPointerCapture(this.pointerId)) {
            this.container.releasePointerCapture(this.pointerId);
          }
        } catch {
          /* ignore */
        }
        this.pointerId = null;
      }
      return;
    }
    this.pointerDown = false;
    this.mouseGrabBlocked = false;
    if (this.pointerId !== null) {
      try {
        if (this.container.hasPointerCapture(this.pointerId)) {
          this.container.releasePointerCapture(this.pointerId);
        }
      } catch {
        /* ignore */
      }
      this.pointerId = null;
    }
  }

  private onWheel(e: WheelEvent): void {
    // Mouse wheel / two-finger trackpad scroll zoom; trackpad pinch arrives as
    // wheel events with ctrlKey=true. Prevent page scroll / browser zoom.
    e.preventDefault();
    let dy = e.deltaY;
    if (e.deltaMode === 1) dy *= 16;
    else if (e.deltaMode === 2) dy *= 400;
    dy = clamp(dy, -400, 400);
    const k = e.ctrlKey ? 0.012 : 0.0016;
    this.zoomBy(Math.exp(-dy * k));
  }

  private onDoubleClick(e: MouseEvent): void {
    e.preventDefault();
    this.zoomTarget = 1;
  }

  /** Multiply the target view zoom (1 = default framing); clamped to 0.85–2.0. */
  private zoomBy(factor: number): void {
    if (!Number.isFinite(factor) || factor <= 0) return;
    this.zoomTarget = clamp(this.zoomTarget * factor, 0.85, 2.0);
  }

  /** Current smoothed zoom factor (for tests / UI hooks). */
  getZoom(): number {
    return this.zoomCurrent;
  }

  private resize(): void {
    const w = Math.max(1, this.container.clientWidth);
    const h = Math.max(1, this.container.clientHeight);
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    const fitHeight = 1.44;
    const fitWidth = 1.2;
    const halfFov = (this.camera.fov * DEG) / 2;
    const distH = fitHeight / (2 * Math.tan(halfFov));
    const distW = fitWidth / (2 * Math.tan(halfFov) * Math.max(0.35, this.camera.aspect));
    const dist = clamp(Math.max(distH, distW), 2.3, 4.6);
    this.cameraFit.dist = dist;
    this.camera.updateProjectionMatrix();
  }

  setLevelProvider(fn: () => number): void {
    this.levelProvider = fn;
  }

  /** Camera gaze-follow offset in [-1, 1], added on top of the ctrl gaze. */
  setGazeFollowProvider(fn: () => [number, number]): void {
    this.gazeFollowProvider = fn;
  }

  /** Camera hand-tracking frame provider (MediaPipe landmarks), polled each frame. */
  setHandsProvider(fn: () => HandTrackingFrame | null): void {
    this.handsProvider = fn;
  }

  setPresence(p: Presence): void {
    if (p !== this.presence && (p === 'thinking' || p === 'speaking')) {
      this.lastMoodAt = this.time;
    }
    this.presence = p;
  }

  /** Orbit the viewing camera around the character (degrees). */
  setOrbit(yawDeg: number, pitchDeg: number): void {
    const yawRad = yawDeg * DEG;
    let targetYaw = yawRad;
    // Take the shortest angular path to the equivalent yaw so rewinding a full
    // turn (e.g. 350° -> 0°) does not spin backwards.
    while (targetYaw - this.orbitTarget.yaw > Math.PI) targetYaw -= Math.PI * 2;
    while (targetYaw - this.orbitTarget.yaw < -Math.PI) targetYaw += Math.PI * 2;
    this.orbitTarget.yaw = targetYaw;
    this.orbitTarget.pitch = clamp(pitchDeg, ORBIT_PITCH_MIN, ORBIT_PITCH_MAX) * DEG;
  }

  resetOrbit(): void {
    this.setOrbit(0, 0);
  }

  /** Show/hide the soft 3D aura plane behind the character. */
  setAuraVisible(visible: boolean): void {
    this.aura.visible = visible;
  }

  /** Set a fixed camera zoom factor (0.85×–2.0×) for previews. */
  setZoom(zoom: number): void {
    this.zoomTarget = clamp(zoom, 0.85, 2.0);
  }

  /** True while at least one prop instance is placed on the stage. */
  hasProps(): boolean {
    return this.propNodes.size > 0;
  }

  /** Synchronise the stage props + animation sequences with backend state. */
  setProps(instances: PropInstance[] | null | undefined, animations: PropAnimation[] | null | undefined): void {
    if (this.destroyed) return;
    const animMap = new Map<string, PropAnimation>();
    for (const a of animations || []) {
      if (a && typeof a.id === 'string') animMap.set(a.id, a);
    }
    const keep = new Set<string>();
    for (const inst of instances || []) {
      if (!inst || typeof inst.id !== 'string' || !inst.url) continue;
      keep.add(inst.id);
      let node = this.propNodes.get(inst.id);
      if (node && (node.url !== inst.url || node.propId !== inst.prop_id)) {
        this.disposePropNode(node);
        this.propNodes.delete(inst.id);
        node = undefined;
      }
      if (!node) {
        const root = new THREE.Group();
        root.visible = false;
        this.propRoot.add(root);
        node = {
          id: inst.id,
          propId: inst.prop_id,
          url: inst.url,
          ext: (inst.ext || '').toLowerCase(),
          root,
          basePos: new THREE.Vector3(),
          baseRot: new THREE.Vector3(),
          baseScale: 1,
          visible: true,
          playingId: null,
          playToken: 0,
          playStart: 0,
          anim: null,
          animFingerprint: '',
          tracks: null,
          templateBox: PROP_DEFAULT_BOX.clone(),
          loaded: false,
          loadToken: 0,
        };
        this.propNodes.set(inst.id, node);
        const created = node;
        const token = ++created.loadToken;
        const nodeId = inst.id;
        void this.getPropTemplate(inst.url, inst.ext || '')
          .then((tpl) => {
            const cur = this.propNodes.get(nodeId);
            if (this.destroyed || cur !== created || created.loadToken !== token) return;
            const clone = tpl.template.clone(true);
            created.root.add(clone);
            created.templateBox.copy(tpl.box);
            created.loaded = true;
            if (this.selectedPropId === nodeId) this.refreshPropHighlight(created);
          })
          .catch((err) => {
            console.warn('[miru] prop model load failed:', inst.url, err);
          });
      }
      const pos = Array.isArray(inst.position) ? inst.position : [0, 0, 0.2];
      const rot = Array.isArray(inst.rotation) ? inst.rotation : [0, 0, 0];
      node.visible = inst.visible !== false;
      node.basePos.set(
        Number.isFinite(Number(pos[0])) ? Number(pos[0]) : 0,
        Number.isFinite(Number(pos[1])) ? Number(pos[1]) : 0,
        Number.isFinite(Number(pos[2])) ? Number(pos[2]) : 0.2,
      );
      node.baseRot.set(
        Number.isFinite(Number(rot[0])) ? Number(rot[0]) : 0,
        Number.isFinite(Number(rot[1])) ? Number(rot[1]) : 0,
        Number.isFinite(Number(rot[2])) ? Number(rot[2]) : 0,
      );
      const sc = Number(inst.scale);
      node.baseScale = Number.isFinite(sc) ? clamp(sc, 0.05, 8) : 1;

      const playingId = typeof inst.playing === 'string' && inst.playing ? inst.playing : null;
      const anim = playingId ? animMap.get(playingId) || null : null;
      const token = typeof inst.play_token === 'number' && Number.isFinite(inst.play_token) ? inst.play_token : 0;
      if (!playingId || !anim) {
        if (node.playingId !== null) {
          node.playingId = null;
          node.playToken = 0;
          node.anim = null;
          node.animFingerprint = '';
          node.tracks = null;
        }
      } else {
        const fingerprint = `${anim.id}|${anim.name}|${anim.duration}|${anim.loop ? 1 : 0}|${JSON.stringify(anim.keyframes || [])}`;
        const changed =
          node.playingId !== playingId ||
          node.playToken !== token ||
          node.animFingerprint !== fingerprint;
        if (changed) {
          node.playingId = playingId;
          node.playToken = token;
          node.playStart = this.time;
          node.anim = anim;
          node.animFingerprint = fingerprint;
          node.tracks = preparePropTracks(anim);
        }
      }
    }
    for (const [id, node] of Array.from(this.propNodes.entries())) {
      if (keep.has(id)) continue;
      this.disposePropNode(node);
      this.propNodes.delete(id);
    }
    if (this.selectedPropId) {
      const selected = this.propNodes.get(this.selectedPropId);
      if (!selected) {
        this.selectProp(null);
      } else if (this.propControls && this.propControls.object !== selected.root) {
        // The selected node was recreated; re-attach the gizmo to the new root.
        this.propControls.detach();
        this.propControls.attach(selected.root);
        this.propControls.enabled = true;
        this.propControls.setMode(this.propTransformMode);
        this.propControls.getHelper().visible = true;
        this.refreshPropHighlight(selected);
      }
    }
  }

  /** Currently selected stage prop id (or null). */
  getSelectedProp(): string | null {
    return this.selectedPropId;
  }

  /** Switch the transform gizmo mode used for manual prop editing. */
  setPropMode(mode: PropTransformMode): void {
    this.propTransformMode = mode;
    if (this.propControls) {
      this.propControls.setMode(mode);
      this.propControls.getHelper().visible = Boolean(this.selectedPropId);
    }
  }

  /** Select (attach the gizmo to) a prop, or pass null to deselect. */
  selectProp(id: string | null): void {
    const next = id && this.propNodes.has(id) ? id : null;
    if (next === this.selectedPropId) return;
    this.selectedPropId = next;
    this.propBodyDrag = null;
    this.clearPropHighlight();
    if (this.propControls) {
      if (next) {
        const node = this.propNodes.get(next);
        if (node) {
          this.propControls.attach(node.root);
          this.propControls.enabled = true;
          this.propControls.setMode(this.propTransformMode);
          this.propControls.getHelper().visible = true;
          this.refreshPropHighlight(node);
        }
      } else {
        this.propControls.detach();
        this.propControls.enabled = false;
        this.propControls.getHelper().visible = false;
      }
    }
    this.callbacks.onPropSelect?.(next);
  }

  /** Reset the selected prop's rotation to 0 and scale back to 1 (position kept). */
  resetSelectedProp(): void {
    const node = this.selectedNode();
    if (!node) return;
    this.stopNodeAnimationForEdit(node);
    node.baseRot.set(0, 0, 0);
    node.baseScale = 1;
    node.root.rotation.set(0, 0, 0);
    node.root.scale.setScalar(1);
    this.commitNodeTransform(node);
  }

  private selectedNode(): PropNode | null {
    return this.selectedPropId ? this.propNodes.get(this.selectedPropId) || null : null;
  }

  private clearPropHighlight(): void {
    if (!this.propHighlight) return;
    if (this.propHighlight.parent) this.propHighlight.parent.remove(this.propHighlight);
    this.propHighlight.geometry.dispose();
    (this.propHighlight.material as THREE.Material).dispose();
    this.propHighlight = null;
  }

  private refreshPropHighlight(node: PropNode): void {
    this.clearPropHighlight();
    const box = node.templateBox;
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const geo = new THREE.EdgesGeometry(
      new THREE.BoxGeometry(
        Math.max(0.02, size.x),
        Math.max(0.02, size.y),
        Math.max(0.02, size.z),
      ),
    );
    const mat = new THREE.LineBasicMaterial({
      color: 0xffc2d9,
      transparent: true,
      opacity: 0.85,
      depthTest: false,
    });
    const lines = new THREE.LineSegments(geo, mat);
    lines.position.copy(center);
    lines.renderOrder = 12;
    node.root.add(lines);
    this.propHighlight = lines;
  }

  /** Ray-pick the nearest stage prop under the pointer using its normalised box. */
  private pickPropAtPointer(): PropNode | null {
    if (!this.propNodes.size) return null;
    const origin = new THREE.Vector3();
    const dir = new THREE.Vector3();
    this.pointerRay(origin, dir);
    let best: PropNode | null = null;
    let bestT = Infinity;
    const inv = new THREE.Matrix4();
    const localOrigin = new THREE.Vector3();
    const localDir = new THREE.Vector3();
    const localHit = new THREE.Vector3();
    const localRay = new THREE.Ray();
    const hitWorld = new THREE.Vector3();
    for (const node of this.propNodes.values()) {
      if (!node.loaded || !node.visible) continue;
      node.root.updateMatrixWorld(true);
      inv.copy(node.root.matrixWorld).invert();
      localOrigin.copy(origin).applyMatrix4(inv);
      localDir.copy(dir).transformDirection(inv);
      localRay.set(localOrigin, localDir);
      if (!localRay.intersectBox(node.templateBox, localHit)) continue;
      hitWorld.copy(localHit).applyMatrix4(node.root.matrixWorld);
      const t = hitWorld.sub(origin).dot(dir);
      if (t > 0 && t < bestT) {
        bestT = t;
        best = node;
      }
    }
    return best;
  }

  private onPropControlDragging(dragging: boolean): void {
    this.propTransformDragging = dragging;
    const node = this.selectedNode();
    if (!node) return;
    if (dragging) {
      this.stopNodeAnimationForEdit(node);
      this.propScaleDragStart = node.baseScale;
    } else {
      this.commitNodeTransform(node);
    }
  }

  private onPropControlObjectChange(): void {
    const node = this.selectedNode();
    if (!node) return;
    if (this.propTransformMode === 'scale') {
      const s = node.root.scale;
      let picked = s.x;
      if (Math.abs(s.y - this.propScaleDragStart) > Math.abs(picked - this.propScaleDragStart)) picked = s.y;
      if (Math.abs(s.z - this.propScaleDragStart) > Math.abs(picked - this.propScaleDragStart)) picked = s.z;
      const uniform = clamp(Number.isFinite(picked) ? picked : this.propScaleDragStart, 0.05, 8);
      node.baseScale = uniform;
      node.root.scale.setScalar(uniform);
    } else if (this.propTransformMode === 'translate') {
      node.basePos.set(
        clamp(node.root.position.x, -2, 2),
        clamp(node.root.position.y, -0.5, 2.5),
        clamp(node.root.position.z, -1.5, 1.5),
      );
      node.root.position.copy(node.basePos);
    } else {
      this.propControlsEuler.setFromQuaternion(node.root.quaternion, 'XYZ');
      node.baseRot.set(
        clamp(this.propControlsEuler.x / DEG, -720, 720),
        clamp(this.propControlsEuler.y / DEG, -720, 720),
        clamp(this.propControlsEuler.z / DEG, -720, 720),
      );
    }
  }

  /** Free-drag selected prop body over a horizontal plane (friendly default move). */
  private updatePropBodyDrag(e: PointerEvent): void {
    const drag = this.propBodyDrag;
    if (!drag) return;
    if (!drag.active) {
      if (this.propTransformMode !== 'translate') return;
      if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) < 4) return;
      drag.active = true;
      const node = drag.node;
      this.stopNodeAnimationForEdit(node);
      drag.plane.set(new THREE.Vector3(0, 1, 0), -node.basePos.y);
      const origin = new THREE.Vector3();
      const dir = new THREE.Vector3();
      this.pointerRay(origin, dir);
      const hit = new THREE.Vector3();
      if (new THREE.Ray(origin, dir).intersectPlane(drag.plane, hit)) {
        drag.offset.copy(node.basePos).sub(hit);
      } else {
        drag.offset.set(0, 0, 0);
      }
    }
    const node = drag.node;
    const origin = new THREE.Vector3();
    const dir = new THREE.Vector3();
    this.pointerRay(origin, dir);
    const hit = new THREE.Vector3();
    if (new THREE.Ray(origin, dir).intersectPlane(drag.plane, hit)) {
      node.basePos.set(
        clamp(hit.x + drag.offset.x, -2, 2),
        node.basePos.y,
        clamp(hit.z + drag.offset.z, -1.5, 1.5),
      );
      node.root.position.copy(node.basePos);
    }
  }

  /** Absorb the current visual pose and stop any animation before manual editing. */
  private stopNodeAnimationForEdit(node: PropNode): void {
    if (!node.playingId && !node.anim) return;
    node.basePos.copy(node.root.position);
    this.propControlsEuler.setFromQuaternion(node.root.quaternion, 'XYZ');
    node.baseRot.set(
      this.propControlsEuler.x / DEG,
      this.propControlsEuler.y / DEG,
      this.propControlsEuler.z / DEG,
    );
    node.baseScale = clamp(node.root.scale.x, 0.05, 8);
    node.playingId = null;
    node.playToken = 0;
    node.anim = null;
    node.animFingerprint = '';
    node.tracks = null;
    node.root.position.copy(node.basePos);
    node.root.rotation.set(node.baseRot.x * DEG, node.baseRot.y * DEG, node.baseRot.z * DEG);
    node.root.scale.setScalar(node.baseScale);
  }

  private commitNodeTransform(node: PropNode): void {
    this.callbacks.onPropTransformCommit?.(node.id, {
      position: [node.basePos.x, node.basePos.y, node.basePos.z],
      rotation: [node.baseRot.x, node.baseRot.y, node.baseRot.z],
      scale: node.baseScale,
    });
  }

  private disposePropNode(node: PropNode): void {
    if (this.propHighlight && this.propHighlight.parent === node.root) {
      this.clearPropHighlight();
    }
    node.loadToken += 1;
    if (node.root.parent === this.propRoot) this.propRoot.remove(node.root);
    node.root.clear();
  }

  private getPropTemplate(url: string, ext: string): Promise<PropTemplate> {
    const cached = this.propTemplateCache.get(url);
    if (cached) return cached;
    const promise = (async (): Promise<PropTemplate> => {
      const lower = (ext || '').toLowerCase();
      const defaultColor = new THREE.Color(propColorFor(url));
      let raw: THREE.Object3D;
      if (lower === 'stl') {
        const geo = await new STLLoader().loadAsync(url);
        if (!geo.getAttribute('normal')) geo.computeVertexNormals();
        geo.computeBoundingBox();
        geo.computeBoundingSphere();
        const mat = new THREE.MeshStandardMaterial({ color: defaultColor, roughness: 0.46, metalness: 0.2 });
        raw = new THREE.Mesh(geo, mat);
      } else if (lower === 'obj') {
        const group = await new OBJLoader().loadAsync(url);
        group.traverse((obj) => {
          const mesh = obj as THREE.Mesh;
          if (mesh.isMesh && !mesh.material) {
            mesh.material = new THREE.MeshStandardMaterial({ color: defaultColor, roughness: 0.5, metalness: 0.15 });
          }
        });
        raw = group;
      } else {
        const gltf = await new GLTFLoader().loadAsync(url);
        raw = gltf.scene || (gltf.scenes && gltf.scenes[0]);
        if (!raw) throw new Error('empty glTF scene');
      }
      raw.updateMatrixWorld(true);
      const box = new THREE.Box3().setFromObject(raw);
      if (box.isEmpty()) throw new Error('model has no geometry');
      const size = box.getSize(new THREE.Vector3());
      const maxDim = Math.max(size.x, size.y, size.z);
      if (!Number.isFinite(maxDim) || maxDim <= 1e-6) throw new Error('model has invalid size');
      const center = box.getCenter(new THREE.Vector3());
      raw.position.x -= center.x;
      raw.position.y -= box.min.y;
      raw.position.z -= center.z;
      const holder = new THREE.Group();
      holder.add(raw);
      const s = PROP_TARGET_SIZE / maxDim;
      holder.scale.setScalar(s);
      const template = new THREE.Group();
      template.add(holder);
      const normalizedBox = new THREE.Box3(
        new THREE.Vector3((-size.x * s) / 2, 0, (-size.z * s) / 2),
        new THREE.Vector3((size.x * s) / 2, size.y * s, (size.z * s) / 2),
      );
      const result: PropTemplate = { template, box: normalizedBox };
      this.propTemplates.set(url, result);
      return result;
    })();
    this.propTemplateCache.set(url, promise);
    promise.catch(() => {
      this.propTemplateCache.delete(url);
    });
    return promise;
  }

  /** Evaluate prop base transforms + active animation sequences for this frame. */
  private updateProps(): void {
    if (!this.propNodes.size) return;
    for (const node of this.propNodes.values()) {
      let px = node.basePos.x;
      let py = node.basePos.y;
      let pz = node.basePos.z;
      let rx = node.baseRot.x;
      let ry = node.baseRot.y;
      let rz = node.baseRot.z;
      let sc = node.baseScale;
      if (node.playingId && node.anim && node.tracks) {
        const dur = Math.max(0.2, Number(node.anim.duration) || 2);
        const elapsed = Math.max(0, this.time - node.playStart);
        const t = node.anim.loop ? (elapsed % dur) / dur : Math.min(1, elapsed / dur);
        const tr = node.tracks;
        if (tr.position) {
          samplePropTrack(
            tr.position,
            t,
            [node.basePos.x, node.basePos.y, node.basePos.z],
            this.propSamplePos,
          );
          px = this.propSamplePos[0];
          py = this.propSamplePos[1];
          pz = this.propSamplePos[2];
        }
        if (tr.rotation) {
          samplePropTrack(
            tr.rotation,
            t,
            [node.baseRot.x, node.baseRot.y, node.baseRot.z],
            this.propSampleRot,
          );
          rx = this.propSampleRot[0];
          ry = this.propSampleRot[1];
          rz = this.propSampleRot[2];
        }
        if (tr.scale) {
          samplePropTrack(tr.scale, t, [node.baseScale], this.propSampleScale);
          sc = this.propSampleScale[0];
        }
      }
      node.root.position.set(px, py, pz);
      node.root.rotation.set(rx * DEG, ry * DEG, rz * DEG);
      node.root.scale.setScalar(clamp(sc, 0.01, 20));
      node.root.visible = node.visible && node.loaded;
    }
  }

  /** Stop/delete the active looping or dynamic motion (returns to held pose). */
  stopMotion(): void {
    if (!this.motion) return;
    this.motion = null;
    this.notifyMotionChange();
  }

  private notifyMotionChange(): void {
    this.callbacks.onMotionChange?.({
      active: !!this.motion,
      loop: !!(this.motion?.spec.loop || this.motion?.spec.pingpong),
      label: this.motion?.spec.label ?? null,
    });
  }

  /** Start (or replace) a full-body keyframe motion. */
  playMotion(motion: AvatarMotion | null): void {
    if (motion && motion.stop) {
      this.stopMotion();
      return;
    }
    if (!motion || !Array.isArray(motion.keyframes) || motion.keyframes.length === 0) return;
    const rawKfs = motion.keyframes.filter((k) => k && typeof k === 'object');
    if (!rawKfs.length) return;
    const duration = clamp(Number(motion.duration) || 2, 0.2, 20);
    const startPose = clonePose(this.currentPose);
    const touched: MotionChannel[] = [];
    const tracks: Partial<Record<MotionChannel, ChannelTrack[]>> = {};
    for (const key of MOTION_CHANNELS) {
      const explicit: ChannelTrack[] = [];
      rawKfs.forEach((kf, idx) => {
        const raw = (kf as unknown as Record<string, unknown>)[key];
        if (raw === undefined || raw === null) return;
        const vec = normalizeChannelVec(key, raw);
        if (!vec) return;
        const tRaw = (kf as { t?: number }).t;
        const t = Number.isFinite(Number(tRaw))
          ? clamp(Number(tRaw), 0, 1)
          : rawKfs.length > 1
            ? idx / (rawKfs.length - 1)
            : 1;
        explicit.push({ t, v: vec });
      });
      if (!explicit.length) continue;
      explicit.sort((a, b) => a.t - b.t);
      touched.push(key);
      const startVec = getChannelVec(startPose, key);
      if (explicit[0].t > 0.0005) explicit.unshift({ t: 0, v: startVec });
      const end = explicit[explicit.length - 1];
      if (end.t < 0.9995) explicit.push({ t: 1, v: [...end.v] });
      tracks[key] = explicit;
    }
    if (!touched.length) return;
    // Re-capture start angles aligned with numeric continuity: tracks use the
    // exact values from the keyframes, so a 0→360 spin really spins.
    this.motion = {
      spec: {
        ...motion,
        duration,
        loop: !!motion.loop || !!motion.pingpong,
        pingpong: !!motion.pingpong,
        hold: motion.hold !== false,
      },
      startTime: this.time,
      tracks,
      touched,
      startPose,
    };
    this.notifyMotionChange();
  }

  /** Evaluate/advance the active motion; commits the final pose on hold. */
  private advanceMotion(): Partial<PoseChannels> | null {
    const m = this.motion;
    if (!m) return null;
    const duration = Math.max(0.2, m.spec.duration);
    const elapsed = Math.max(0, this.time - m.startTime);
    const pingpong = !!m.spec.pingpong;
    const loop = !!m.spec.loop || pingpong;
    if (!loop && elapsed >= duration) {
      if (m.spec.hold) {
        for (const key of m.touched) {
          const track = m.tracks[key];
          if (!track) continue;
          const finalVec = sampleChannelTrack(track, 1);
          setChannelVec(this.heldPose, key, finalVec);
          setChannelVec(this.currentPose, key, finalVec);
        }
      } else {
        // After e.g. a 360° spin, avoid unwinding backwards when the target
        // returns to the held baseline.
        for (let i = 0; i < 3; i++) {
          this.currentPose.body_rot[i] = nearestAngleDeg(
            this.currentPose.body_rot[i],
            this.heldPose.body_rot[i],
          );
        }
      }
      this.motion = null;
      this.notifyMotionChange();
      return null;
    }
    let t: number;
    if (loop) {
      const u = (elapsed % duration) / duration;
      // Ping-pong: 0 → 1 → 0 (the keyframes only describe the one-way half).
      t = pingpong ? 1 - Math.abs(2 * u - 1) : u;
    } else {
      t = clamp(elapsed / duration, 0, 1);
    }
    const out: Partial<PoseChannels> = {};
    for (const key of m.touched) {
      const track = m.tracks[key];
      if (!track) continue;
      setPartialChannel(out, key, sampleChannelTrack(track, t));
    }
    return out;
  }

  setControls(controls: AvatarControls | undefined, turnId: number): void {
    if (controls === undefined) {
      // New conversation / fresh session: return to the natural standing pose.
      this.heldPose = clonePose(REST_POSE);
      if (this.motion) {
        this.motion = null;
        this.notifyMotionChange();
      }
    } else {
      let bodyChanged = false;
      if (controls.body_pos) {
        this.heldPose.body_pos = [controls.body_pos[0], controls.body_pos[1], controls.body_pos[2]];
        bodyChanged = true;
      }
      if (controls.body_rot) {
        this.heldPose.body_rot = [controls.body_rot[0], controls.body_rot[1], controls.body_rot[2]];
        bodyChanged = true;
      }
      if (controls.left_leg) {
        this.heldPose.left_leg = [...controls.left_leg] as [number, number, number, number];
        bodyChanged = true;
      }
      if (controls.right_leg) {
        this.heldPose.right_leg = [...controls.right_leg] as [number, number, number, number];
        bodyChanged = true;
      }
      // A static full-body control cancels any looping/active motion so the new
      // pose is visible (the same turn's motion event, if any, follows after).
      if (bodyChanged && this.motion) {
        this.motion = null;
        this.notifyMotionChange();
      }
    }
    this.controls = controls;
    this.lastMoodAt = this.time;
    const resolved = resolvePose(controls);
    this.emotion = resolved.emotion;
    this.emotionIntensity = resolved.intensity;
    const g = resolved.gesture;
    const spec = GESTURES[g];
    const timed = spec.loopDuration + spec.holdDuration > 0 && g !== 'relaxed' && g !== 'none';
    if (timed) {
      if (this.gestureName !== g || this.gestureTurnId !== turnId || this.gestureReleased) {
        this.gestureStart = this.time;
      }
      this.gestureReleased = false;
    } else {
      this.gestureStart = this.time;
      this.gestureReleased = false;
    }
    this.gestureName = g;
    this.gestureTurnId = turnId;
  }

  /** Update the avatar's emotion without changing its pose (used by previews). */
  setEmotion(emotion: Emotion, intensity = 0.75): void {
    this.emotion = emotion;
    this.emotionIntensity = intensity;
    this.lastMoodAt = this.time;
  }

  getExpressions(): string[] {
    return this.exprAvailable;
  }

  async loadCharacter(url: string, profileUrl?: string): Promise<void> {
    const token = ++this.loadToken;
    this.callbacks.onLoadStart?.();
    this.ready = false;
    this.disposeModel();

    const loader = new GLTFLoader();
    loader.register((parser) => new VRMLoaderPlugin(parser));

    try {
      const gltf = await new Promise<{ scene: THREE.Group; userData: Record<string, unknown> }>(
        (resolve, reject) => {
          loader.load(
            url,
            (g) => resolve(g as unknown as { scene: THREE.Group; userData: Record<string, unknown> }),
            (ev) => {
              if (token !== this.loadToken) return;
              const ratio = ev.total > 0 ? ev.loaded / ev.total : 0;
              this.callbacks.onProgress?.(clamp(ratio, 0, 1));
            },
            (err) => reject(err),
          );
        },
      );
      if (token !== this.loadToken || this.destroyed) {
        VRMUtils.deepDispose(gltf.scene);
        return;
      }
      const vrm = gltf.userData.vrm as VRM | undefined;
      if (!vrm) throw new Error('模型文件不是有效的 VRM');

      VRMUtils.removeUnnecessaryVertices(gltf.scene);
      VRMUtils.removeUnnecessaryJoints(gltf.scene);
      VRMUtils.rotateVRM0(vrm);
      gltf.scene.traverse((obj) => {
        obj.frustumCulled = false;
        const mesh = obj as THREE.Mesh;
        if (mesh.isMesh) {
          const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
          for (const mat of mats) {
            if (!mat) continue;
            // Slightly tighten outline to avoid halos against the dark backdrop.
            const m = mat as THREE.Material & { isMToonMaterial?: boolean; outlineWidthMode?: string };
            if (m.isMToonMaterial) {
              // Automatic hollow-garment compensation: render clothing base
              // materials double-sided when the model left them single-sided.
              if (
                !mat.transparent &&
                mat.side === THREE.FrontSide &&
                !/outline/i.test(mat.name || '') &&
                isClothLikeMaterial(mat, obj.name)
              ) {
                mat.side = THREE.DoubleSide;
              }
              mat.needsUpdate = true;
            }
          }
        }
      });

      // Normalize visual height so every character shares the same framing.
      gltf.scene.updateMatrixWorld(true);
      const box = new THREE.Box3().setFromObject(gltf.scene);
      const size = box.getSize(new THREE.Vector3());
      const center = box.getCenter(new THREE.Vector3());
      const height = Math.max(0.6, size.y);
      const scale = clamp(1.64 / height, 0.8, 1.5);
      const inner = new THREE.Group();
      inner.add(gltf.scene);
      inner.scale.setScalar(scale);
      inner.position.set(-center.x * scale, -box.min.y * scale, -center.z * scale * 0.5);
      this.modelHeight = height * scale;
      this.modelRoot.add(inner);
      this.modelInner = inner;
      this.vrm = vrm;

      // Humanoid (normalized bones give a canonical T-pose frame across VRM0/1).
      this.bones = {};
      this.rawBones = {};
      for (const name of BONE_KEYS) {
        try {
          const node = vrm.humanoid.getNormalizedBoneNode(name as never);
          if (node) this.bones[name] = node;
        } catch {
          /* optional bone */
        }
        // Raw bone world positions follow the posed model; used as touch zones.
        try {
          const raw = vrm.humanoid.getRawBoneNode(name as never);
          if (raw) this.rawBones[name] = raw;
        } catch {
          /* optional bone */
        }
      }
      this.rigFlip =
        this.bones.leftLowerArm && this.bones.leftLowerArm.position.x > 0.01 ? -1 : 1;
      if (this.bones.hips) {
        this.hipsBasePos.copy(this.bones.hips.position);
      } else {
        this.hipsBasePos.set(0, 0, 0);
      }
      // Per-hand local frames from the actual hand/finger rest layout (works
      // for VRM0 and VRM1): finger direction, palm normal, and the curl axis.
      this.handFrames = {};
      for (const side of ['left', 'right'] as const) {
        const mid = this.bones[`${side}MiddleProximal` as BoneName];
        const idx = this.bones[`${side}IndexProximal` as BoneName];
        const little = this.bones[`${side}LittleProximal` as BoneName];
        if (!mid || !idx || !little) continue;
        const finger = mid.position.clone();
        if (finger.lengthSq() < 1e-8) continue;
        finger.normalize();
        const across = idx.position.clone().sub(little.position);
        const palm = new THREE.Vector3().crossVectors(finger, across);
        if (palm.lengthSq() < 1e-8) continue;
        palm.normalize();
        finger.addScaledVector(palm, -finger.dot(palm)).normalize();
        const curl = new THREE.Vector3().crossVectors(finger, palm).normalize();
        this.handFrames[side] = { finger, palm, curl };
      }
      // Skirt hem spring-bone panels (6 per model: L/R × Front/Side/Back).
      // The joint names differ per avatar (Shino uses J_Sec_L_SkirtFront as the
      // root joint, the others use J_Sec_L_SkirtFront1 with ...2 as a chained
      // joint), so match the simulated joints in the spring-bone manager and
      // keep only the root of each panel chain to avoid rotating it twice.
      const jointBones = new Set<THREE.Object3D>();
      for (const j of vrm.springBoneManager?.joints ?? []) jointBones.add(j.bone);
      const candidates: SkirtBone[] = [];
      // DeepSeek-chan (VRM1 maid dress): 8 radial skirt panels DS_skirt_1..8_01.
      const dsPanels: Record<number, { side: 'L' | 'R'; panel: SkirtPanel }> = {
        1: { side: 'L', panel: 'Side' },
        5: { side: 'R', panel: 'Side' },
        6: { side: 'R', panel: 'Front' },
        7: { side: 'L', panel: 'Front' },
        8: { side: 'L', panel: 'Front' },
        2: { side: 'R', panel: 'Back' },
        3: { side: 'L', panel: 'Back' },
        4: { side: 'R', panel: 'Back' },
      };
      vrm.scene.traverse((obj) => {
        const m = /^J_Sec_([LR])_Skirt(Front|Side|Back)\d*$/.exec(obj.name);
        if (m) {
          if (jointBones.size > 0 && !jointBones.has(obj)) return;
          candidates.push({ side: m[1] as 'L' | 'R', panel: m[2] as SkirtPanel, bone: obj });
          return;
        }
        const ds = /^DS_skirt_(\d+)_01$/.exec(obj.name);
        if (ds) {
          const spec = dsPanels[Number(ds[1])];
          if (!spec) return;
          if (jointBones.size > 0 && !jointBones.has(obj)) return;
          candidates.push({ ...spec, bone: obj });
        }
      });
      const matched = new Set(candidates.map((c) => c.bone));
      this.skirtBones = candidates.filter((c) => {
        for (let p = c.bone.parent; p; p = p.parent) {
          if (matched.has(p)) return false;
        }
        return true;
      });

      // Non-skirt spring joints (hair, tail, accessories) become pushable.
      const skirtSet = new Set<THREE.Object3D>();
      for (const s of this.skirtBones) {
        s.bone.traverse((o) => skirtSet.add(o));
      }
      this.springPushStates = [];
      for (const j of vrm.springBoneManager?.joints ?? []) {
        const b = j.bone;
        if (skirtSet.has(b)) continue;
        const group: 'hair' | 'tail' = /tail|尾|shippo/i.test(b.name) ? 'tail' : 'hair';
        this.springPushStates.push({
          bone: b,
          group,
          angle: 0,
          vel: 0,
          axis: new THREE.Vector3(1, 0, 0),
          targetAngle: 0,
          targetAxis: new THREE.Vector3(1, 0, 0),
          pos: new THREE.Vector3(),
          touched: false,
        });
      }
      this.skirtPush = this.skirtBones.map(() => ({ angle: 0, vel: 0, target: 0 }));
      this.resetInteractionState();

      // Expressions.
      this.exprAlias = {};
      this.exprAvailable = [];
      const mgr = vrm.expressionManager;
      if (mgr) {
        const avail = new Set(mgr.expressions.map((e) => e.expressionName));
        this.exprAvailable = Array.from(avail);
        for (const [canonical, candidates] of Object.entries(EXPRESSION_CANDIDATES)) {
          const found = candidates.find((c) => avail.has(c));
          if (found) this.exprAlias[canonical] = found;
        }
        mgr.resetValues();
      }
      for (const k of EXPRESSION_KEYS) this.exprCurrent[k] = 0;
      this.mouthLevel = 0;

      // LookAt.
      if (vrm.lookAt) {
        vrm.lookAt.target = this.lookTarget;
        vrm.lookAt.autoUpdate = true;
        // VRoid's VRM 0.x range maps are very conservative (~8–12° yaw and
        // ~10° pitch at full 90° input), which makes gaze changes almost
        // invisible. Widen the eye output to a natural range so <ctrl> gaze
        // and camera face-follow actually read on the eyes.
        const applier = vrm.lookAt.applier as unknown as Partial<
          Record<
            | 'rangeMapHorizontalInner'
            | 'rangeMapHorizontalOuter'
            | 'rangeMapVerticalUp'
            | 'rangeMapVerticalDown',
            { outputScale: number }
          >
        >;
        for (const key of [
          'rangeMapHorizontalInner',
          'rangeMapHorizontalOuter',
          'rangeMapVerticalUp',
          'rangeMapVerticalDown',
        ] as const) {
          const map = applier[key];
          if (map) map.outputScale = Math.min(28, Math.max(map.outputScale * 2.2, 16));
        }
      }

      // Reset animation state for the new model.
      this.orbit = { yaw: 0, pitch: 0 };
      this.orbitTarget = { yaw: 0, pitch: 0 };
      this.baseCam.set(0, this.cameraFit.baseY - this.cameraFit.targetY, this.cameraFit.dist);
      this.heldPose = clonePose(REST_POSE);
      this.motion = null;
      this.modelRoot.position.set(0, 0, 0);
      this.modelRoot.quaternion.identity();
      this.frameCenter.set(0, this.cameraFit.targetY, 0);
      this.frameDistScale = 1;
      const restHip = this.rawBoneWorld('hips');
      this.bodyPivot.set(0, restHip ? clamp(restHip.y, 0.7, 1.12) : 0.92, 0);
      const normHip = this.bones.hips?.getWorldPosition(new THREE.Vector3());
      if (normHip) this.hipRestLocal.copy(normHip);
      this.controls = undefined;
      this.currentPose = clonePose(REST_POSE);
      this.gestureName = 'relaxed';
      this.gestureTurnId = -1;
      this.gestureReleased = false;
      this.emotion = 'neutral';
      this.lastMoodAt = this.time;
      this.blinkTimer = 1.8;
      this.blinkElapsed = -1;
      this.handLook = { yaw: 0, pitch: 0, weight: 0 };
      this.resetInteractionState();
      this.virtualHands.reset();
      this.notifyMotionChange();

      // Ensure every raw mesh uses the pose we set this frame.
      vrm.scene.updateMatrixWorld(true);
      this.ready = true;
      // Automatic compensation for VRMs whose inner torso was never modeled.
      this.buildBodyFill(vrm, this.bodyFillProfile);
      this.callbacks.onReady?.({ height: this.modelHeight, expressions: this.exprAvailable });

      // Cloth profile (generated at import time, or shipped for built-ins):
      // fetched after the avatar is visible so it never delays loading. The
      // simulation itself is initialized a few rendered frames later (in the
      // animate loop, once the pose and spring bones have settled) so the rest
      // configuration matches the actual posed skeleton.
      if (profileUrl) {
        void fetch(profileUrl)
          .then((resp) => (resp.ok ? resp.json() : null))
          .then((profile: ClothProfile | null) => {
            if (token !== this.loadToken || this.destroyed || !this.vrm || !this.ready) return;
            if (!profile || profile.version !== 1 || !Array.isArray(profile.parts)) return;
            this.pendingClothProfile = profile;
            this.clothInitDelay = 8;
            this.bodyFillProfile = profile;
            this.applyProfileClothDoubleSide(profile);
            this.buildBodyFill(this.vrm, profile);
          })
          .catch(() => {
            /* no profile: keep the spring-bone fallback */
          });
      }
    } catch (e) {
      if (token !== this.loadToken || this.destroyed) return;
      const msg = e instanceof Error ? e.message : String(e);
      this.ready = false;
      this.callbacks.onError?.(msg);
    }
  }

  private applyProfileClothDoubleSide(profile: ClothProfile): void {
    if (!this.vrm || !profile || !Array.isArray(profile.parts)) return;
    const meshes: THREE.Mesh[] = [];
    this.vrm.scene.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) meshes.push(obj as THREE.Mesh);
    });
    const seen = new Set<THREE.Material>();
    for (const part of profile.parts) {
      if (!part || !part.cloth) continue;
      const idx = typeof part.mesh_index === 'number' ? part.mesh_index : -1;
      const mesh = idx >= 0 && idx < meshes.length ? meshes[idx] : undefined;
      if (!mesh) continue;
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const mat of mats) {
        if (!mat || seen.has(mat)) continue;
        seen.add(mat);
        if (
          !mat.transparent &&
          mat.side === THREE.FrontSide &&
          !/outline/i.test(mat.name || '')
        ) {
          mat.side = THREE.DoubleSide;
          mat.needsUpdate = true;
        }
      }
    }
  }

  private pickSkinColor(vrm: VRM): THREE.Color {
    const fallback = new THREE.Color(0xe8c2ad);
    const candidates: { img: CanvasImageSource; score: number }[] = [];
    vrm.scene.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const rawMat of mats) {
        const mat = rawMat as unknown as {
          name?: string;
          map?: { image?: CanvasImageSource & { width?: number; height?: number } };
          uniforms?: { map?: { value?: { image?: CanvasImageSource & { width?: number; height?: number } } } };
        };
        if (!mat || /outline/i.test(mat.name || '')) continue;
        const label = `${mat.name || ''} ${mesh.name || ''}`;
        if (!/skin|body|face/i.test(label)) continue;
        const img = mat.map?.image ?? mat.uniforms?.map?.value?.image;
        if (!img || !(img.width || img.height)) continue;
        candidates.push({ img, score: /body/i.test(label) ? 3 : /skin/i.test(label) ? 2 : 1 });
      }
    });
    candidates.sort((a, b) => b.score - a.score);
    for (const cand of candidates) {
      try {
        const cv = document.createElement('canvas');
        cv.width = cv.height = 16;
        const ctx = cv.getContext('2d', { willReadFrequently: true });
        if (!ctx) continue;
        ctx.drawImage(cand.img, 0, 0, 16, 16);
        const data = ctx.getImageData(0, 0, 16, 16).data;
        let r = 0;
        let g = 0;
        let b = 0;
        let n = 0;
        for (let i = 0; i < data.length; i += 4) {
          if (data[i + 3] < 128) continue;
          const rr = data[i];
          const gg = data[i + 1];
          const bb = data[i + 2];
          // Keep warm skin-like pixels only (reject blue/purple hair/dress
          // texels, near-white cloth and dark outlines).
          if (rr < 105 || gg < 65 || bb < 50) continue;
          if (rr < gg - 8 || gg < bb - 16) continue;
          if (rr - bb < 10) continue;
          r += rr;
          g += gg;
          b += bb;
          n++;
        }
        if (n > 6) {
          const col = new THREE.Color();
          col.setRGB(r / n / 255, g / n / 255, b / n / 255, THREE.SRGBColorSpace);
          if (col.r > 0.28 && col.r >= col.b) return col;
        }
      } catch {
        /* ignore sampling failure */
      }
    }
    return fallback;
  }

  /**
   * Sample the actual rendered skin tone (with this scene's MToon materials,
   * lighting and ACES output) from the model's body-skin meshes. This is what
   * makes the inner torso color match the visible arms/neck instead of just
   * averaging a texture atlas.
   */
  private sampleRenderedSkinColor(vrm: VRM): THREE.Color | null {
    try {
      const meshes: THREE.Mesh[] = [];
      vrm.scene.traverse((obj) => {
        if ((obj as THREE.Mesh).isMesh) meshes.push(obj as THREE.Mesh);
      });
      const matsOf = (m: THREE.Mesh): THREE.Material[] =>
        Array.isArray(m.material) ? m.material : [m.material];
      const isSkin = (mat: THREE.Material) =>
        !!mat && !/outline/i.test(mat.name || '') && /skin/i.test(mat.name || '');
      let candidates = meshes.filter((m) => matsOf(m).some(isSkin));
      const bodyOnly = candidates.filter((m) =>
        matsOf(m).some((mat) => /body/i.test(`${mat.name || ''} ${m.name || ''}`)),
      );
      if (bodyOnly.length) candidates = bodyOnly;
      if (!candidates.length) return null;

      // Hide every mesh/point except the skin meshes (and keep their parents).
      const saved = new Map<THREE.Object3D, boolean>();
      this.scene.traverse((o) => {
        if (o === this.scene) return;
        if ((o as THREE.Mesh).isMesh || (o as THREE.Points).isPoints) {
          if (!candidates.includes(o as THREE.Mesh)) {
            saved.set(o, o.visible);
            o.visible = false;
          }
        }
      });
      for (const m of candidates) {
        saved.set(m, true);
        m.visible = true;
        let parent = m.parent;
        while (parent && parent !== this.scene) {
          if (parent.visible === false) {
            saved.set(parent, false);
            parent.visible = true;
          }
          parent = parent.parent;
        }
      }
      const prevColor = this.renderer.getClearColor(new THREE.Color());
      const prevAlpha = this.renderer.getClearAlpha();
      this.renderer.setClearColor(0x000000, 0);
      this.renderer.render(this.scene, this.camera);
      const cv = document.createElement('canvas');
      cv.width = 64;
      cv.height = 64;
      const ctx = cv.getContext('2d', { willReadFrequently: true });
      let tint: THREE.Color | null = null;
      if (ctx) {
        ctx.drawImage(this.renderer.domElement, 0, 0, 64, 64);
        const data = ctx.getImageData(0, 0, 64, 64).data;
        let r = 0;
        let g = 0;
        let b = 0;
        let n = 0;
        for (let i = 0; i < data.length; i += 4) {
          if (data[i + 3] < 200) continue;
          const rr = data[i];
          const gg = data[i + 1];
          const bb = data[i + 2];
          if (0.299 * rr + 0.587 * gg + 0.114 * bb < 70) continue;
          r += rr;
          g += gg;
          b += bb;
          n++;
        }
        if (n > 20) {
          tint = new THREE.Color();
          tint.setRGB(r / n / 255, g / n / 255, b / n / 255, THREE.SRGBColorSpace);
        }
      }
      for (const [o, v] of saved) o.visible = v;
      this.renderer.setClearColor(prevColor, prevAlpha);
      this.renderer.render(this.scene, this.camera);
      return tint;
    } catch {
      return null;
    }
  }

  private disposeBodyFill(): void {
    if (this.bodyFill) {
      this.scene.remove(this.bodyFill);
      this.bodyFill = null;
    }
    if (this.bodyFillGeometry) {
      this.bodyFillGeometry.dispose();
      this.bodyFillGeometry = null;
    }
    if (this.bodyFillMaterial) {
      this.bodyFillMaterial.dispose();
      this.bodyFillMaterial = null;
    }
    this.bodyFillRings = [];
  }

  /**
   * Build a smooth lofted inner torso from the model's actual spine chain,
   * automatically clamped inside the garment cross-sections so it fills
   * missing body geometry without ever poking through the clothes.
   */
  private buildBodyFill(vrm: VRM, profile?: ClothProfile | null): void {
    this.disposeBodyFill();
    const chain = (['hips', 'spine', 'chest', 'upperChest', 'neck'] as BoneName[]).filter(
      (name) => !!(this.rawBones[name] ?? this.bones[name]),
    );
    if (chain.length < 2) return;
    const s = this.modelHeight / 1.64;
    vrm.scene.updateMatrixWorld(true);
    const chainRest = chain.map((name) => {
      const bone = this.rawBones[name] ?? this.bones[name];
      return { name, pos: bone ? bone.getWorldPosition(new THREE.Vector3()) : new THREE.Vector3() };
    });
    const hipPos = chainRest[0].pos;
    const neckPos = chainRest[chainRest.length - 1].pos;
    const torsoLen = Math.max(0.16, neckPos.y - hipPos.y);

    // ---- Measure the garments around the torso (radial clearance) ----
    const meshes: THREE.Mesh[] = [];
    vrm.scene.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) meshes.push(obj as THREE.Mesh);
    });
    const garmentMeshes = new Set<THREE.Mesh>();
    if (profile && Array.isArray(profile.parts)) {
      for (const part of profile.parts) {
        if (!part || !part.cloth) continue;
        const idx = typeof part.mesh_index === 'number' ? part.mesh_index : -1;
        if (idx >= 0 && idx < meshes.length) garmentMeshes.add(meshes[idx]);
      }
    }
    if (!garmentMeshes.size) {
      for (const mesh of meshes) {
        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        if (
          mats.some(
            (mat) => mat && !/outline/i.test(mat.name || '') && isClothLikeMaterial(mat, mesh.name),
          )
        ) {
          garmentMeshes.add(mesh);
        }
      }
    }
    const lineZAtY = (y: number): number => {
      if (y <= chainRest[0].pos.y) return chainRest[0].pos.z;
      for (let i = 0; i < chainRest.length - 1; i++) {
        const a = chainRest[i].pos;
        const b = chainRest[i + 1].pos;
        if (y <= b.y && b.y > a.y + 1e-5) {
          const f = clamp((y - a.y) / (b.y - a.y), 0, 1);
          return a.z + (b.z - a.z) * f;
        }
      }
      return chainRest[chainRest.length - 1].pos.z;
    };

    const BINS = 36;
    const binHas = new Uint8Array(BINS);
    const binX = new Float32Array(BINS);
    const binFront = new Float32Array(BINS);
    const binBack = new Float32Array(BINS);
    const tmp = new THREE.Vector3();
    const maxTorsoX = 0.24 * s;
    for (const mesh of garmentMeshes) {
      const posAttr = mesh.geometry?.attributes?.position as THREE.BufferAttribute | undefined;
      if (!posAttr || posAttr.count === 0) continue;
      const skinned = typeof (mesh as THREE.SkinnedMesh).getVertexPosition === 'function';
      const step = Math.max(1, Math.floor(posAttr.count / 1800));
      for (let j = 0; j < posAttr.count; j += step) {
        if (skinned) (mesh as THREE.SkinnedMesh).getVertexPosition(j, tmp);
        else tmp.fromBufferAttribute(posAttr, j);
        tmp.applyMatrix4(mesh.matrixWorld);
        if (tmp.y < hipPos.y - 0.015 || tmp.y > neckPos.y + 0.02) continue;
        if (Math.abs(tmp.x) > maxTorsoX) continue;
        const slot = clamp(Math.floor(((tmp.y - hipPos.y) / torsoLen) * BINS), 0, BINS - 1);
        const zRel = tmp.z - lineZAtY(tmp.y);
        if (!binHas[slot]) {
          binHas[slot] = 1;
          binX[slot] = Math.abs(tmp.x);
          binFront[slot] = zRel;
          binBack[slot] = zRel;
        } else {
          if (Math.abs(tmp.x) > binX[slot]) binX[slot] = Math.abs(tmp.x);
          if (zRel > binFront[slot]) binFront[slot] = zRel;
          if (zRel < binBack[slot]) binBack[slot] = zRel;
        }
      }
    }

    const margin = 0.024 * s;
    const limX = new Array<number>(BINS).fill(Infinity);
    const limFront = new Array<number>(BINS).fill(Infinity);
    const limBack = new Array<number>(BINS).fill(Infinity);
    for (let b = 0; b < BINS; b++) {
      if (!binHas[b]) continue;
      limX[b] = Math.max(0.015, binX[b] - margin);
      limFront[b] = Math.max(0.015, binFront[b] - margin);
      limBack[b] = Math.max(0.015, -binBack[b] - margin);
    }
    // Fill empty bins from their nearest measured neighbours.
    for (let b = 0; b < BINS; b++) {
      if (limX[b] !== Infinity) continue;
      let left = b - 1;
      while (left >= 0 && limX[left] === Infinity) left--;
      let right = b + 1;
      while (right < BINS && limX[right] === Infinity) right++;
      if (left >= 0 && right < BINS) {
        const t = (b - left) / (right - left);
        limX[b] = limX[left] + (limX[right] - limX[left]) * t;
        limFront[b] = limFront[left] + (limFront[right] - limFront[left]) * t;
        limBack[b] = limBack[left] + (limBack[right] - limBack[left]) * t;
      } else if (left >= 0) {
        limX[b] = limX[left];
        limFront[b] = limFront[left];
        limBack[b] = limBack[left];
      } else if (right < BINS) {
        limX[b] = limX[right];
        limFront[b] = limFront[right];
        limBack[b] = limBack[right];
      }
    }

    // ---- Smooth anatomical template (metres at 1.64m height) ----
    const controls: [number, number, number, number][] = [
      [0.0, 0.114, 0.08, 0.072],
      [0.14, 0.103, 0.078, 0.07],
      [0.32, 0.088, 0.07, 0.062],
      [0.46, 0.095, 0.082, 0.064],
      [0.59, 0.106, 0.094, 0.07],
      [0.7, 0.112, 0.088, 0.07],
      [0.8, 0.115, 0.078, 0.068],
      [0.89, 0.1, 0.068, 0.063],
      [0.96, 0.064, 0.054, 0.052],
      [1.0, 0.046, 0.046, 0.046],
    ];
    const template = (t: number): [number, number, number] => {
      const tt = clamp(t, 0, 1);
      for (let i = 0; i < controls.length - 1; i++) {
        const a = controls[i];
        const b = controls[i + 1];
        if (tt <= b[0]) {
          const u = smoothstep(a[0], b[0], tt);
          return [
            (a[1] + (b[1] - a[1]) * u) * s,
            (a[2] + (b[2] - a[2]) * u) * s,
            (a[3] + (b[3] - a[3]) * u) * s,
          ];
        }
      }
      const last = controls[controls.length - 1];
      return [last[1] * s, last[2] * s, last[3] * s];
    };
    const limitAt = (arr: number[], t: number): number => {
      const slot = clamp(t, 0, 1) * (BINS - 1);
      const i = Math.floor(slot);
      const f = slot - i;
      if (arr[i] === Infinity) return Infinity;
      if (i >= BINS - 1 || arr[i + 1] === Infinity) return arr[i];
      return arr[i] + (arr[i + 1] - arr[i]) * f;
    };

    const RINGS = 30;
    const cols = this.bodyFillCols;
    const templateVals: [number, number, number][] = [];
    const scaleX: number[] = [];
    const scaleF: number[] = [];
    const scaleB: number[] = [];
    for (let i = 0; i < RINGS; i++) {
      const t = i / (RINGS - 1);
      const [tRx, tFront, tBack] = template(t);
      templateVals.push([tRx, tFront, tBack]);
      const lx = limitAt(limX, t);
      const lf = limitAt(limFront, t);
      const lb = limitAt(limBack, t);
      scaleX.push(Number.isFinite(lx) ? clamp((lx * 0.9) / tRx, 0.42, 1) : 1);
      scaleF.push(Number.isFinite(lf) ? clamp((lf * 0.86) / tFront, 0.4, 1) : 1);
      scaleB.push(Number.isFinite(lb) ? clamp((lb * 0.86) / tBack, 0.4, 1) : 1);
    }
    // Smooth the clearance scale curves along the torso so bin edges never
    // show up as horizontal ridges on the inner body surface.
    const smoothScales = (arr: number[]): number[] => {
      let cur = arr.slice();
      for (let pass = 0; pass < 3; pass++) {
        const next = cur.slice();
        for (let i = 0; i < cur.length; i++) {
          const a = cur[Math.max(0, i - 2)];
          const b = cur[Math.max(0, i - 1)];
          const c = cur[i];
          const d = cur[Math.min(cur.length - 1, i + 1)];
          const e = cur[Math.min(cur.length - 1, i + 2)];
          next[i] = (a + 2 * b + 3 * c + 2 * d + e) / 9;
        }
        cur = next;
      }
      return cur;
    };
    const smX = smoothScales(scaleX);
    const smF = smoothScales(scaleF);
    const smB = smoothScales(scaleB);

    const rings = [];
    for (let i = 0; i < RINGS; i++) {
      const t = i / (RINGS - 1);
      const y = hipPos.y + t * torsoLen;
      // anchor this ring between the two nearest spine bones
      let a = chainRest[0].name;
      let b = chainRest[1].name;
      let frac = 0;
      for (let k = 0; k < chainRest.length - 1; k++) {
        const p0 = chainRest[k].pos;
        const p1 = chainRest[k + 1].pos;
        if (y <= p1.y || k === chainRest.length - 2) {
          a = chainRest[k].name;
          b = chainRest[k + 1].name;
          frac = clamp((y - p0.y) / Math.max(1e-4, p1.y - p0.y), 0, 1);
          break;
        }
      }
      const [tRx, tFront, tBack] = templateVals[i];
      const rx = Math.max(0.022 * s, tRx * smX[i]);
      const zF = Math.max(0.02 * s, tFront * smF[i]);
      const zB = Math.max(0.02 * s, tBack * smB[i]);
      rings.push({
        a,
        b,
        frac,
        rx,
        zCenter: (zF - zB) / 2,
        zRadius: (zF + zB) / 2,
      });
    }
    this.bodyFillRings = rings;

    // ---- Build topology (rings × cols + 2 cap vertices) ----
    const vertCount = RINGS * cols + 2;
    const positions = new Float32Array(vertCount * 3);
    const colors = new Float32Array(vertCount * 3).fill(1);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    const indices: number[] = [];
    for (let i = 0; i < RINGS - 1; i++) {
      for (let j = 0; j < cols; j++) {
        const j2 = (j + 1) % cols;
        const a = i * cols + j;
        const b = i * cols + j2;
        const c = (i + 1) * cols + j;
        const d = (i + 1) * cols + j2;
        indices.push(a, c, b, b, c, d);
      }
    }
    const bottomCenter = RINGS * cols;
    const topCenter = bottomCenter + 1;
    for (let j = 0; j < cols; j++) {
      const j2 = (j + 1) % cols;
      indices.push(bottomCenter, j, j2);
      const topBase = (RINGS - 1) * cols;
      indices.push(topCenter, topBase + j2, topBase + j);
    }
    geo.setIndex(indices);
    geo.computeVertexNormals();

    if (!this.bodyFillSkinTint) {
      this.bodyFillSkinTint = this.sampleRenderedSkinColor(vrm) ?? this.pickSkinColor(vrm);
    }
    const mat = new THREE.MeshBasicMaterial({
      color: this.bodyFillSkinTint.clone(),
      vertexColors: true,
      toneMapped: false,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'AutoInnerBodyFill';
    mesh.frustumCulled = false;
    mesh.visible = false;
    this.scene.add(mesh);
    this.bodyFill = mesh;
    this.bodyFillMaterial = mat;
    this.bodyFillGeometry = geo;
    this.updateBodyFill();
  }

  private updateBodyFill(): void {
    const mesh = this.bodyFill;
    const rings = this.bodyFillRings;
    if (!mesh || !this.bodyFillGeometry || !rings.length) return;
    if (!this.ready) {
      mesh.visible = false;
      return;
    }
    const centers: (THREE.Vector3 | null)[] = [];
    for (const ring of rings) {
      const pa = this.rawBoneWorld(ring.a);
      const pb = this.rawBoneWorld(ring.b);
      centers.push(pa && pb ? pa.lerp(pb, ring.frac) : null);
    }
    if (centers.some((c) => !c)) {
      mesh.visible = false;
      return;
    }
    const cols = this.bodyFillCols;
    const posAttr = this.bodyFillGeometry.getAttribute('position') as THREE.BufferAttribute;
    const arr = posAttr.array as Float32Array;
    const bodyQ = this.modelRoot.getWorldQuaternion(new THREE.Quaternion());
    const bodyX = new THREE.Vector3(1, 0, 0).applyQuaternion(bodyQ);
    const bodyUp = new THREE.Vector3(0, 1, 0).applyQuaternion(bodyQ);
    const prevCenter = new THREE.Vector3();
    const nextCenter = new THREE.Vector3();
    const up = new THREE.Vector3();
    const xAxis = new THREE.Vector3();
    const zAxis = new THREE.Vector3();
    const center = new THREE.Vector3();
    const tmp = new THREE.Vector3();
    const write = (index: number, v: THREE.Vector3) => {
      arr[index * 3] = v.x;
      arr[index * 3 + 1] = v.y;
      arr[index * 3 + 2] = v.z;
    };
    for (let i = 0; i < rings.length; i++) {
      const ring = rings[i];
      const c0 = centers[i] as THREE.Vector3;
      const prev = (centers[Math.max(0, i - 1)] as THREE.Vector3) ?? c0;
      const next = (centers[Math.min(rings.length - 1, i + 1)] as THREE.Vector3) ?? c0;
      prevCenter.copy(c0);
      nextCenter.copy(next);
      up.copy(nextCenter).sub(prev).normalize();
      if (up.lengthSq() < 1e-6) up.copy(bodyUp);
      xAxis.copy(bodyX).addScaledVector(up, -bodyX.dot(up));
      if (xAxis.lengthSq() < 1e-6) xAxis.set(1, 0, 0).addScaledVector(up, -up.x);
      xAxis.normalize();
      zAxis.crossVectors(xAxis, up).normalize();
      center.copy(c0).addScaledVector(zAxis, ring.zCenter);
      for (let j = 0; j < cols; j++) {
        const theta = (j / cols) * Math.PI * 2;
        tmp.copy(center)
          .addScaledVector(xAxis, Math.cos(theta) * ring.rx)
          .addScaledVector(zAxis, Math.sin(theta) * ring.zRadius);
        write(i * cols + j, tmp);
      }
      if (i === 0) {
        write(rings.length * cols, center);
      }
      if (i === rings.length - 1) {
        write(rings.length * cols + 1, center);
      }
    }
    posAttr.needsUpdate = true;
    this.bodyFillGeometry.computeVertexNormals();
    const normAttr = this.bodyFillGeometry.getAttribute('normal') as THREE.BufferAttribute | undefined;
    const colAttr = this.bodyFillGeometry.getAttribute('color') as THREE.BufferAttribute | undefined;
    if (normAttr && colAttr) {
      const nl = normAttr.array as Float32Array;
      const ca = colAttr.array as Float32Array;
      const midCenter = (centers[Math.floor(centers.length / 2)] as THREE.Vector3) ?? new THREE.Vector3();
      const lightDir = this.keyLight.position.clone().sub(midCenter).normalize();
      for (let i = 0; i < posAttr.count; i++) {
        const nx = nl[i * 3];
        const ny = nl[i * 3 + 1];
        const nz = nl[i * 3 + 2];
        const ndl = nx * lightDir.x + ny * lightDir.y + nz * lightDir.z;
        const shade = 0.9 + 0.1 * clamp(ndl * 0.5 + 0.5, 0, 1) + 0.02 * clamp(ny, 0, 1);
        ca[i * 3] = shade;
        ca[i * 3 + 1] = shade;
        ca[i * 3 + 2] = shade;
      }
      colAttr.needsUpdate = true;
    }
    mesh.visible = true;
  }

  private disposeModel(): void {
    this.disposeBodyFill();
    this.bodyFillProfile = null;
    this.bodyFillSkinTint = null;
    if (this.clothSim) {
      try {
        this.clothSim.dispose();
      } catch {
        /* ignore */
      }
      this.clothSim = null;
    }
    this.lastProbes = [];
    this.pendingClothProfile = null;
    this.clothInitDelay = 0;
    if (this.vrm) {
      try {
        this.scene.remove(this.vrm.scene);
      } catch {
        /* ignore */
      }
      try {
        VRMUtils.deepDispose(this.vrm.scene);
      } catch {
        /* ignore */
      }
      this.vrm = null;
    }
    if (this.modelInner) {
      this.modelRoot.remove(this.modelInner);
      this.modelInner = null;
    }
    this.bones = {};
    this.rawBones = {};
    this.skirtBones = [];
  }

  private computeTargetPose(dt: number): PoseChannels {
    const motionOverlay = this.advanceMotion();
    const resolved = resolvePose(this.controls, this.heldPose);
    const spec = resolved.spec;
    const timed = spec.loopDuration + spec.holdDuration > 0 && resolved.gesture !== 'relaxed' && resolved.gesture !== 'none';
    let pose: PoseChannels = clonePose(resolved.pose);
    let released = false;
    if (timed) {
      const elapsed = this.time - this.gestureStart;
      if (elapsed > spec.loopDuration + spec.holdDuration) {
        released = true;
        this.gestureReleased = true;
      } else if (elapsed < spec.loopDuration && spec.loop) {
        pose = applyGestureLoop(resolved, elapsed);
      }
    }
    if (released) {
      // Returning from a timed gesture must preserve full-body baseline (lying,
      // sitting, ...) rather than snapping back to a standing rest pose.
      const baseControls = this.controls ? { ...this.controls, gesture: 'none' as Gesture } : undefined;
      pose = resolvePose(baseControls, this.heldPose).pose;
    }
    if (motionOverlay) {
      for (const key of Object.keys(motionOverlay) as MotionChannel[]) {
        const value = (motionOverlay as Record<string, unknown>)[key];
        const vec = Array.isArray(value) ? (value as number[]) : [Number(value)];
        setChannelVec(pose, key, vec);
      }
    }

    const t = this.time;
    // Presence-based micro posture.
    if (this.presence === 'thinking' && !released) {
      pose.gaze[0] += -0.18;
      pose.gaze[1] += 0.24;
      pose.head[2] += 4.5;
      pose.head[0] += 3;
    } else if (this.presence === 'listening') {
      pose.head[2] += -3.5;
      pose.head[1] += -1.5;
      pose.torso[1] += 2.0;
    } else if (this.presence === 'speaking') {
      pose.torso[1] += 1.4;
      pose.head[0] += -1.2;
    }

    // Camera gaze-follow: eyes aim at the tracked face anchor on top of ctrl,
    // and the head (plus a little torso twist) turns toward it so following
    // reads clearly as "she is looking at me".
    const follow = this.gazeFollowProvider();
    pose.gaze[0] += follow[0];
    pose.gaze[1] += follow[1];
    pose.head[0] += follow[0] * FOLLOW_HEAD_YAW_DEG;
    pose.head[1] += follow[1] * FOLLOW_HEAD_PITCH_DEG;
    pose.torso[0] += follow[0] * FOLLOW_TORSO_TWIST_DEG;

    // Idle life: breathing sway, natural head drift, tiny weight shifts.
    pose.head[1] += Math.sin(t * 0.61) * 1.2 + Math.sin(t * 0.27 + 1.3) * 0.9;
    pose.head[2] += Math.sin(t * 0.43 + 0.6) * 1.3;
    pose.head[0] += Math.sin(t * 0.52 + 2.1) * 0.8;
    pose.torso[0] += Math.sin(t * 0.31) * 1.1;
    pose.torso[1] += Math.sin(t * 0.47 + 0.4) * 0.8;
    pose.hips += Math.sin(t * 0.4) * 1.4;
    pose.left_arm[0] += Math.sin(t * 0.55) * 0.6;
    pose.right_arm[0] += Math.sin(t * 0.55 + 0.7) * 0.6;

    // Virtual hands: eyes/head follow the nearest hand; touching overlays an
    // extra pose reaction on top of everything else.
    this.applyHandLook(pose, dt);
    this.applyPushPose(pose);

    return clampPose(pose);
  }

  /** Turn eyes/head/torso toward the nearest tracked hand. */
  private applyHandLook(pose: PoseChannels, dt: number): void {
    const hands = this.virtualHands.getActiveHands();
    let tx = 0;
    let ty = 0;
    let targetWeight = 0;
    if (hands.length > 0) {
      let best = hands[0];
      let bestD = Infinity;
      for (const h of hands) {
        const d = Math.abs(h.palm.x) + Math.abs(h.palm.y - 1.44) * 0.5;
        if (d < bestD) {
          bestD = d;
          best = h;
        }
      }
      const dx = best.palm.x;
      const dy = best.palm.y - 1.44;
      const dz = Math.max(0.18, best.palm.z);
      const yawDeg = clamp((Math.atan2(dx, dz) * 180) / Math.PI, -40, 40);
      const pitchDeg = clamp((Math.atan2(dy, Math.hypot(dx, dz)) * 180) / Math.PI, -28, 28);
      tx = clamp(yawDeg / 26, -1, 1);
      ty = clamp(pitchDeg / 20, -1, 1);
      targetWeight = 0.9;
    }
    const k = 1 - Math.exp(-dt * 8);
    this.handLook.yaw += (tx - this.handLook.yaw) * k;
    this.handLook.pitch += (ty - this.handLook.pitch) * k;
    this.handLook.weight += (targetWeight - this.handLook.weight) * (1 - Math.exp(-dt * 5));
    const w = this.handLook.weight;
    if (w <= 0.001) return;
    pose.gaze[0] += this.handLook.yaw * 0.58 * w;
    pose.gaze[1] += this.handLook.pitch * 0.58 * w;
    pose.head[0] += this.handLook.yaw * 22 * w;
    pose.head[1] += this.handLook.pitch * 14 * w;
    pose.torso[0] += this.handLook.yaw * 4 * w;
  }

  private lerpPose(cur: PoseChannels, tgt: PoseChannels, dt: number): void {
    const rates: Record<keyof PoseChannels, number> = {
      gaze: 9,
      head: 7.5,
      torso: 5.0,
      left_arm: 5.6,
      right_arm: 5.6,
      left_wrist: 7.5,
      right_wrist: 7.5,
      hips: 4.5,
      skirt: 4.2,
      body_pos: 4.4,
      body_rot: 5.2,
      left_leg: 5.2,
      right_leg: 5.2,
      left_grip: 10,
      right_grip: 10,
      left_hand_pos: 7.5,
      right_hand_pos: 7.5,
      left_hand_ik: 8,
      right_hand_ik: 8,
    };
    const a = (rate: number) => 1 - Math.exp(-dt * rate);
    for (let i = 0; i < 2; i++) cur.gaze[i] += (tgt.gaze[i] - cur.gaze[i]) * a(rates.gaze);
    for (let i = 0; i < 3; i++) {
      cur.head[i] += (tgt.head[i] - cur.head[i]) * a(rates.head);
      cur.torso[i] += (tgt.torso[i] - cur.torso[i]) * a(rates.torso);
      cur.body_pos[i] += (tgt.body_pos[i] - cur.body_pos[i]) * a(rates.body_pos);
      cur.body_rot[i] += (tgt.body_rot[i] - cur.body_rot[i]) * a(rates.body_rot);
    }
    for (let i = 0; i < 4; i++) {
      cur.left_arm[i] += (tgt.left_arm[i] - cur.left_arm[i]) * a(rates.left_arm);
      cur.right_arm[i] += (tgt.right_arm[i] - cur.right_arm[i]) * a(rates.right_arm);
      cur.left_leg[i] += (tgt.left_leg[i] - cur.left_leg[i]) * a(rates.left_leg);
      cur.right_leg[i] += (tgt.right_leg[i] - cur.right_leg[i]) * a(rates.right_leg);
    }
    cur.left_wrist += (tgt.left_wrist - cur.left_wrist) * a(rates.left_wrist);
    cur.right_wrist += (tgt.right_wrist - cur.right_wrist) * a(rates.right_wrist);
    cur.hips += (tgt.hips - cur.hips) * a(rates.hips);
    for (let i = 0; i < 2; i++) cur.skirt[i] += (tgt.skirt[i] - cur.skirt[i]) * a(rates.skirt);
    cur.left_grip += (tgt.left_grip - cur.left_grip) * a(rates.left_grip);
    cur.right_grip += (tgt.right_grip - cur.right_grip) * a(rates.right_grip);
    for (const side of ['left', 'right'] as const) {
      const ikKey = side === 'left' ? 'left_hand_ik' : 'right_hand_ik';
      const posKey = side === 'left' ? 'left_hand_pos' : 'right_hand_pos';
      const prevW = cur[ikKey];
      const tgtW = tgt[ikKey];
      const nextW = prevW + (tgtW - prevW) * a(rates[ikKey]);
      cur[ikKey] = nextW;
      if (prevW < 0.02 && tgtW > 0.02) {
        // IK just turned on: point at the new target immediately and let the
        // IK weight fade in so the arm doesn't lerp through an odd path.
        cur[posKey] = [tgt[posKey][0], tgt[posKey][1], tgt[posKey][2]];
      } else if (prevW >= 0.02 && tgtW > 0.02) {
        for (let i = 0; i < 3; i++) {
          cur[posKey][i] += (tgt[posKey][i] - cur[posKey][i]) * a(rates[posKey]);
        }
      } else if (prevW > 0.02 && tgtW <= 0.02) {
        // Fading IK out to FK: keep the last target while the weight decays.
      } else {
        cur[posKey][0] = tgt[posKey][0];
        cur[posKey][1] = tgt[posKey][1];
        cur[posKey][2] = tgt[posKey][2];
      }
    }
  }

  private applyArm(side: 'left' | 'right', arm: [number, number, number, number], wrist: number): void {
    const s = side === 'left' ? 1 : -1;
    const K = this.rigFlip;
    const [raise, forward, spread, elbow] = arm;
    const upper = this.bones[side === 'left' ? 'leftUpperArm' : 'rightUpperArm'];
    const lower = this.bones[side === 'left' ? 'leftLowerArm' : 'rightLowerArm'];
    const hand = this.bones[side === 'left' ? 'leftHand' : 'rightHand'];
    const shoulder = this.bones[side === 'left' ? 'leftShoulder' : 'rightShoulder'];
    if (!upper) return;

    const elevation = clamp(raise + spread * 0.55, -20, 160) * DEG;
    const azimuth = clamp(forward, -45, 100) * DEG;

    // Normalized-rig space: VRM0 models are rotated 180 degrees around Y on
    // vrm.scene, so their rig faces -Z with the left arm along -X. VRM1 models
    // are not rotated and face +Z with the left arm along +X (K = -1). Build
    // everything in the VRM0-like frame then mirror X/Z by K when needed.
    const restX = K * -s;
    const cosA = Math.cos(azimuth);
    const rest = new THREE.Vector3(restX, 0, 0);
    // Upper-arm direction: elevation within the side plane, blended toward front.
    const target = new THREE.Vector3(
      restX * Math.sin(elevation) * cosA,
      -Math.cos(elevation) * cosA,
      K * -Math.sin(azimuth),
    ).normalize();
    const qUpper = new THREE.Quaternion().setFromUnitVectors(rest, target);
    upper.quaternion.copy(qUpper);

    if (shoulder) {
      const lift = clamp((elevation / DEG - 72) * 0.16, 0, 9) * DEG;
      shoulder.quaternion.setFromEuler(this.tmpE.set(0, 0, -K * s * lift, 'XYZ'));
    }

    if (lower) {
      const bend = clamp(elbow, 0, 145) * DEG;
      if (bend < 0.01) {
        lower.quaternion.identity();
      } else {
        // The forearm folds toward a natural "up + forward + slightly inward" goal.
        const goal = new THREE.Vector3(K * s * 0.32, 0.78, K * -0.5);
        const bendDir = goal.addScaledVector(target, -goal.dot(target));
        if (bendDir.lengthSq() < 1e-5) bendDir.set(restX, 0, 0);
        bendDir.normalize();
        const fore = target
          .clone()
          .multiplyScalar(Math.cos(bend))
          .addScaledVector(bendDir, Math.sin(bend))
          .normalize();
        // Express the forearm direction in the upper arm's local frame, then
        // rotate the lower arm's rest direction onto it.
        const foreLocal = fore.applyQuaternion(qUpper.clone().invert()).normalize();
        lower.quaternion.setFromUnitVectors(rest, foreLocal);
      }
    }
    if (hand) {
      const w = clamp(wrist, -75, 75) * DEG;
      hand.quaternion.setFromEuler(this.tmpE.set(K * w * 0.3, 0, -K * s * w * 0.7, 'XYZ'));
    }
  }

  private applyLeg(side: 'left' | 'right', leg: [number, number, number, number]): void {
    const K = this.rigFlip;
    const [hipForward, hipSpread, kneeBend, ankle] = leg;
    const upper = this.bones[side === 'left' ? 'leftUpperLeg' : 'rightUpperLeg'];
    const lower = this.bones[side === 'left' ? 'leftLowerLeg' : 'rightLowerLeg'];
    const foot = this.bones[side === 'left' ? 'leftFoot' : 'rightFoot'];
    const rest = new THREE.Vector3(0, -1, 0);
    if (upper) {
      const f = clamp(hipForward, -35, 125) * DEG;
      const sp = clamp(hipSpread, -15, 65) * DEG;
      const sideSign = side === 'left' ? -1 : 1;
      const cf = Math.cos(f);
      const sf = Math.sin(f);
      const cs = Math.cos(sp);
      const ss = Math.sin(sp);
      // Canonical space: forward is -Z, left is -X; mirror X/Z by K as arms do.
      const target = new THREE.Vector3(
        K * sideSign * ss,
        -cf * cs,
        -K * sf * cs,
      ).normalize();
      upper.quaternion.setFromUnitVectors(rest, target);
    }
    if (lower) {
      const b = clamp(kneeBend, 0, 145) * DEG;
      if (b < 0.001) {
        lower.quaternion.identity();
      } else {
        const localTarget = new THREE.Vector3(0, -Math.cos(b), K * Math.sin(b)).normalize();
        lower.quaternion.setFromUnitVectors(rest, localTarget);
      }
    }
    if (foot) {
      foot.quaternion.identity();
      const a = clamp(ankle, -45, 45) * DEG;
      if (Math.abs(a) > 0.001) {
        foot.quaternion.setFromEuler(new THREE.Euler(K * a, 0, 0, 'XYZ'));
      }
    }
  }

  /** Apply the whole-body offset + rotation around the hip pivot. */
  private applyBodyTransform(pose: PoseChannels): void {
    const [yaw, pitch, roll] = pose.body_rot;
    this.tmpQB.setFromEuler(this.tmpEB.set(pitch * DEG, yaw * DEG, roll * DEG, 'YXZ'));
    const p = this.bodyPivot;
    this.tmpVB.copy(p).applyQuaternion(this.tmpQB);
    this.modelRoot.quaternion.copy(this.tmpQB);
    this.modelRoot.position.set(
      p.x - this.tmpVB.x + pose.body_pos[0],
      p.y - this.tmpVB.y + pose.body_pos[1],
      p.z - this.tmpVB.z + pose.body_pos[2],
    );
  }

  /** Finger curl (0 open .. 1 fist) around the local curl axis. */
  private applyFingers(side: 'left' | 'right', grip: number): void {
    const g = clamp(grip, 0, 1);
    if (g < 0.001) return;
    // Curl around the palm-facing axis derived from the model's actual hand
    // rest layout (VRM0/VRM1 hand local frames are mirrored, so a fixed local
    // Z rotation would bend one model's fingers backwards).
    const axis = this.handFrames[side]?.curl ?? new THREE.Vector3(0, 0, this.rigFlip);
    const setCurl = (name: BoneName, degrees: number) => {
      const b = this.bones[name];
      if (!b) return;
      b.quaternion.setFromAxisAngle(axis, degrees * g * DEG);
    };
    const fingers = ['Index', 'Middle', 'Ring', 'Little'];
    const segs = ['Proximal', 'Intermediate', 'Distal'];
    const curl = [75, 95, 55];
    for (const f of fingers) {
      for (let i = 0; i < 3; i++) {
        setCurl(`${side}${f}${segs[i]}` as BoneName, curl[i]);
      }
    }
    setCurl(`${side}ThumbMetacarpal` as BoneName, 18);
    setCurl(`${side}ThumbProximal` as BoneName, 42);
    setCurl(`${side}ThumbDistal` as BoneName, 48);
  }

  /**
   * Two-bone arm IK for a hand target (metres relative to the hip centre:
   * x screen right / character left, y up, z forward). Blends with the FK arm
   * pose by ``weight`` so turning IK on/off is smooth.
   */
  private applyArmIK(
    side: 'left' | 'right',
    targetLocal: [number, number, number],
    weight: number,
    pose: PoseChannels,
  ): void {
    const w = clamp(weight, 0, 1);
    const upper = this.bones[side === 'left' ? 'leftUpperArm' : 'rightUpperArm'];
    const lower = this.bones[side === 'left' ? 'leftLowerArm' : 'rightLowerArm'];
    const hand = this.bones[side === 'left' ? 'leftHand' : 'rightHand'];
    if (!upper || !lower || !hand) return;
    const fkUpper = upper.quaternion.clone();
    const fkLower = lower.quaternion.clone();

    this.modelRoot.updateWorldMatrix(true, false);
    const target = new THREE.Vector3(this.hipRestLocal.x + targetLocal[0], this.hipRestLocal.y + targetLocal[1], this.hipRestLocal.z + targetLocal[2]);
    this.modelRoot.localToWorld(target);

    upper.updateWorldMatrix(true, false);
    const shoulder = upper.getWorldPosition(new THREE.Vector3());
    const qParent = upper.parent ? upper.parent.getWorldQuaternion(new THREE.Quaternion()) : new THREE.Quaternion();
    const ws = upper.getWorldScale(new THREE.Vector3()).x || 1;
    const l1 = lower.position.length() * ws;
    const l2 = hand.position.length() * ws;
    const dir = target.clone().sub(shoulder);
    let dist = dir.length();
    if (dist < 1e-4) {
      dir.set(0, 0, 1);
      dist = 0.05;
    } else {
      dir.multiplyScalar(1 / dist);
    }
    dist = clamp(dist, Math.abs(l1 - l2) + 0.01, l1 + l2 - 0.005);
    const reachEnd = shoulder.clone().addScaledVector(dir, dist);
    const a = (l1 * l1 - l2 * l2 + dist * dist) / (2 * dist);
    const h = Math.sqrt(Math.max(0, l1 * l1 - a * a));
    const base = shoulder.clone().addScaledVector(dir, a);

    const bodyQ = this.modelRoot.getWorldQuaternion(new THREE.Quaternion());
    const pole = new THREE.Vector3(side === 'left' ? 0.55 : -0.55, -0.75, -0.35).applyQuaternion(bodyQ);
    const perp = pole.addScaledVector(dir, -pole.dot(dir));
    if (perp.lengthSq() < 1e-6) {
      perp.set(0, -1, 0).addScaledVector(dir, dir.y).negate();
    }
    perp.normalize();
    const elbow = base.addScaledVector(perp, h);

    const restUpper = lower.position.clone().normalize();
    const dirUpper = elbow.clone().sub(shoulder).normalize();
    const localUpper = dirUpper.clone().applyQuaternion(qParent.clone().invert()).normalize();
    const qUpper = new THREE.Quaternion().setFromUnitVectors(restUpper, localUpper);
    const qUpperWorld = qParent.clone().multiply(qUpper);

    const restLower = hand.position.clone().normalize();
    const dirFore = reachEnd.clone().sub(elbow);
    if (dirFore.lengthSq() < 1e-8) dirFore.copy(dir);
    dirFore.normalize();
    const localLower = dirFore.clone().applyQuaternion(qUpperWorld.clone().invert()).normalize();
    const qLower = new THREE.Quaternion().setFromUnitVectors(restLower, localLower);

    // Explicit hand orientation: palms facing up/forward with fingers toward
    // the other hand when both hands hold something together; otherwise keep
    // the hand aligned with the forearm and palm turned up/forward. This makes
    // left/right hands symmetric across VRM0/VRM1 models and avoids the
    // arbitrary forearm-twist roll of minimal-arc quaternions.
    const frame = this.handFrames[side];
    if (frame) {
      const otherPos = side === 'left' ? pose.right_hand_pos : pose.left_hand_pos;
      const otherIk = side === 'left' ? pose.right_hand_ik : pose.left_hand_ik;
      const dx = otherPos[0] - targetLocal[0];
      const dy = otherPos[1] - targetLocal[1];
      const dz = otherPos[2] - targetLocal[2];
      // Only use the symmetric cupped ("palms up, fingers toward each other")
      // orientation when both hands are actively brought close together in
      // front of the body to hold/cup something. A single hand (or hands far
      // apart) keeps a natural relaxed orientation: fingers along the forearm
      // and palm facing inward/down — never flipped palm-up at the side.
      const handsTogether =
        otherIk > 0.25 &&
        Math.hypot(dx, dy) < 0.26 &&
        Math.abs(dy) < 0.3 &&
        targetLocal[2] > 0.02 &&
        otherPos[2] > 0.02;
      const fw = new THREE.Vector3();
      const pw = new THREE.Vector3();
      if (handsTogether) {
        const inwardChar = new THREE.Vector3(dx * 0.5, dy * 0.25, dz * 0.25);
        if (inwardChar.lengthSq() < 1e-6) inwardChar.set(side === 'left' ? -1 : 1, 0, 0);
        inwardChar.normalize();
        const palmChar = new THREE.Vector3(0, 0.9, 0.42);
        const fingerChar = new THREE.Vector3(inwardChar.x, 0.28, 0.24);
        fingerChar.addScaledVector(palmChar, -fingerChar.dot(palmChar));
        if (fingerChar.lengthSq() < 1e-5) fingerChar.copy(inwardChar);
        fingerChar.normalize();
        const palmOut = palmChar.clone().addScaledVector(fingerChar, -palmChar.dot(fingerChar));
        if (palmOut.lengthSq() < 1e-5) palmOut.copy(palmChar);
        palmOut.normalize();
        fw.copy(fingerChar).applyQuaternion(bodyQ).normalize();
        pw.copy(palmOut).applyQuaternion(bodyQ).normalize();
      } else {
        fw.copy(dirFore).normalize();
        // Relaxed/working hand: palm faces inward toward the body centre and
        // downward (projected perpendicular to the forearm direction).
        const inwardX = side === 'left' ? -1 : 1;
        const palmChar = new THREE.Vector3(inwardX, -0.85, 0).applyQuaternion(bodyQ);
        pw.copy(palmChar).addScaledVector(fw, -palmChar.dot(fw));
        if (pw.lengthSq() < 1e-5) {
          pw.set(0, -1, 0).applyQuaternion(bodyQ);
          pw.addScaledVector(fw, -pw.dot(fw));
        }
        pw.normalize();
      }
      fw.normalize();
      pw.addScaledVector(fw, -pw.dot(fw));
      if (pw.lengthSq() < 1e-5) {
        pw.set(0, 1, 0);
        pw.addScaledVector(fw, -pw.y);
      }
      pw.normalize();
      const fl = frame.finger.clone().normalize();
      const pl = frame.palm.clone().addScaledVector(fl, -frame.palm.dot(fl)).normalize();
      const zl = new THREE.Vector3().crossVectors(fl, pl).normalize();
      const zw = new THREE.Vector3().crossVectors(fw, pw).normalize();
      const ql = new THREE.Quaternion().setFromRotationMatrix(
        new THREE.Matrix4().makeBasis(fl, pl, zl),
      );
      const qw = new THREE.Quaternion().setFromRotationMatrix(
        new THREE.Matrix4().makeBasis(fw, pw, zw),
      );
      const qHandWorld = qw.multiply(ql.invert());
      const qLowerWorld = qParent.clone().multiply(qUpper).multiply(qLower);
      const qHandLocal = qLowerWorld.invert().multiply(qHandWorld);
      hand.quaternion.slerp(qHandLocal, w);
    }
    upper.quaternion.copy(fkUpper).slerp(qUpper, w);
    lower.quaternion.copy(fkLower).slerp(qLower, w);
  }

  private applyPose(pose: PoseChannels, t: number): void {
    // Reset controlled bones to their normalized rest state (identity).
    for (const key of BONE_KEYS) {
      const b = this.bones[key];
      if (b) b.quaternion.identity();
    }
    const K = this.rigFlip;
    const hips = this.bones.hips;
    if (hips) {
      hips.position.copy(this.hipsBasePos);
      // VRM0 local +X points to screen-left; VRM1 local +X points to screen-right.
      hips.position.x = this.hipsBasePos.x - K * pose.hips * 0.0022;
      this.tmpE.set(0, 0, K * pose.hips * 0.004, 'XYZ');
      hips.quaternion.setFromEuler(this.tmpE);
    }

    // Torso: distribute twist / lean / side over spine, chest, upper chest.
    // Local signs: forward lean = -X, screen-right side lean = +Z.
    const [twist, lean, side] = pose.torso;
    const breath = Math.sin(t * 1.45) * 0.013;
    const spine = this.bones.spine;
    const chest = this.bones.chest;
    const upperChest = this.bones.upperChest;
    if (spine) {
      spine.quaternion.setFromEuler(
        this.tmpE.set(K * -lean * 0.4 * DEG, twist * 0.4 * DEG, K * side * 0.4 * DEG, 'YXZ'),
      );
    }
    if (chest) {
      chest.quaternion.setFromEuler(
        this.tmpE.set(
          K * (-lean * 0.35 + breath * 0.4) * DEG,
          twist * 0.35 * DEG,
          K * side * 0.35 * DEG,
          'YXZ',
        ),
      );
    }
    if (upperChest) {
      upperChest.quaternion.setFromEuler(
        this.tmpE.set(
          K * (-lean * 0.25 + breath * 0.6) * DEG,
          twist * 0.25 * DEG,
          K * side * 0.25 * DEG,
          'YXZ',
        ),
      );
    }

    // Head & neck. Local signs: look up = +X, screen-right yaw = +Y, tilt right = +Z.
    const [yaw, pitch, roll] = pose.head;
    const neck = this.bones.neck;
    const head = this.bones.head;
    if (neck) {
      neck.quaternion.setFromEuler(
        this.tmpE.set(K * pitch * 0.4 * DEG, yaw * 0.4 * DEG, K * roll * 0.4 * DEG, 'YXZ'),
      );
    }
    if (head) {
      head.quaternion.setFromEuler(
        this.tmpE.set(K * pitch * 0.6 * DEG, yaw * 0.6 * DEG, K * roll * 0.6 * DEG, 'YXZ'),
      );
    }

    // Whole-body transform first so world-space arm IK sees the body pose.
    this.applyBodyTransform(pose);
    // Arms: FK pose, then optional IK target override (blended by ik weight).
    this.applyArm('left', pose.left_arm, pose.left_wrist);
    this.applyArm('right', pose.right_arm, pose.right_wrist);
    if (pose.left_hand_ik > 0.001) {
      this.applyArmIK('left', pose.left_hand_pos, pose.left_hand_ik, pose);
    }
    if (pose.right_hand_ik > 0.001) {
      this.applyArmIK('right', pose.right_hand_pos, pose.right_hand_ik, pose);
    }
    // Fingers (grip / fist).
    this.applyFingers('left', pose.left_grip);
    this.applyFingers('right', pose.right_grip);
    // Legs.
    this.applyLeg('left', pose.left_leg);
    this.applyLeg('right', pose.right_leg);
  }

  /**
   * Lift the skirt hem panels. Runs after `vrm.update(dt)` (which overwrites
   * the spring-bone rotations with physics each frame) and adds a world-axis
   * rotation on top of the simulated joint, so the whole panel chain swings
   * outward/upward while the spring sim keeps running undisturbed underneath.
   * Model is rotated to face +Z (world): +X is the character's left.
   */
  private applySkirtLift(): void {
    const [side, front] = this.currentPose.skirt;
    if (!this.skirtBones.length) return;
    for (let i = 0; i < this.skirtBones.length; i++) {
      const { side: s, panel, bone } = this.skirtBones[i];
      const push = this.skirtPush[i]?.angle ?? 0; // degrees, pushed outward
      const lift = panel === 'Side' ? side : front;
      if (lift < 0.05 && Math.abs(push) < 0.05) continue;
      const parent = bone.parent;
      if (parent) {
        parent.updateWorldMatrix(true, false);
        parent.getWorldQuaternion(this.tmpQ1);
      } else {
        this.tmpQ1.identity();
      }
      // world axis + signed angle: side panels swing outward, front/back
      // panels flare forward/back slightly together with the side lift.
      let axisX = 0;
      let axisZ = 0;
      let angle = 0;
      const out = s === 'L' ? 1 : -1;
      if (panel === 'Side') {
        axisZ = 1;
        angle = (out * side + out * push) * DEG;
      } else if (panel === 'Front') {
        axisX = 1;
        angle = -(front + push) * DEG;
      } else {
        axisX = 1;
        angle = (front * 0.6 + push * 0.7) * DEG;
      }
      this.tmpV1.set(axisX, 0, axisZ);
      // q_local' = Qparent⁻¹ · q_world · Qparent · q_local
      this.tmpQ3.setFromAxisAngle(this.tmpV1, angle).multiply(this.tmpQ1);
      this.tmpQ2.copy(this.tmpQ1).invert();
      this.tmpQ3.premultiply(this.tmpQ2);
      bone.quaternion.premultiply(this.tmpQ3);
      bone.updateMatrix();
    }
  }

  /** Apply spring-damped push rotations to hair / tail / accessory spring joints. */
  private applySpringPush(): void {
    for (const st of this.springPushStates) {
      if (Math.abs(st.angle) < 0.001) continue;
      const parent = st.bone.parent;
      if (parent) {
        parent.updateWorldMatrix(true, false);
        parent.getWorldQuaternion(this.tmpQ1);
      } else {
        this.tmpQ1.identity();
      }
      this.tmpV1.copy(st.axis);
      if (this.tmpV1.lengthSq() < 1e-8) continue;
      this.tmpV1.normalize();
      this.tmpQ3.setFromAxisAngle(this.tmpV1, st.angle).multiply(this.tmpQ1);
      this.tmpQ2.copy(this.tmpQ1).invert();
      this.tmpQ3.premultiply(this.tmpQ2);
      st.bone.quaternion.premultiply(this.tmpQ3);
      st.bone.updateMatrix();
    }
  }

  private applyExpressions(dt: number): void {
    const mgr = this.vrm?.expressionManager;
    if (!mgr) return;

    // Emotion weights (smoothed). After a quiet spell, stronger expressions
    // settle into a calm smile so a closed-eye "happy" face never freezes.
    const targets = emotionExpressionTargets(this.emotion, this.emotionIntensity);
    const decay = smoothstep(5.5, 9.5, this.time - this.lastMoodAt);
    const a = 1 - Math.exp(-dt * 6.5);
    for (const k of EXPRESSION_KEYS) {
      let target = targets[k] ?? 0;
      if (decay > 0) {
        const calm = k === 'relaxed' ? 0.26 : 0;
        target = target * (1 - decay) + calm * decay;
      }
      this.exprCurrent[k] += (target - this.exprCurrent[k]) * a;
    }

    // Periodic blink (occasionally a soft double blink).
    let blink = 0;
    if (this.blinkElapsed >= 0) {
      this.blinkElapsed += dt;
      const dur = 0.17;
      const p = this.blinkElapsed / dur;
      if (p >= 1) {
        if (this.blinkDouble) {
          this.blinkDouble = false;
          this.blinkElapsed = 0;
        } else {
          this.blinkElapsed = -1;
          this.blinkTimer = 2.2 + Math.random() * 3.6;
        }
      } else {
        blink = p < 0.35 ? smoothstep(0, 0.35, p) : 1 - smoothstep(0.35, 1, p);
      }
    } else {
      this.blinkTimer -= dt;
      if (this.blinkTimer <= 0) {
        this.blinkElapsed = 0;
        this.blinkDouble = Math.random() < 0.16;
      }
    }

    // Lip sync from the playback analyser.
    const rawLevel = clamp(this.levelProvider(), 0, 1);
    this.mouthLevel += (rawLevel - this.mouthLevel) * (1 - Math.exp(-dt * 18));
    let aa = clamp(this.mouthLevel * 1.15, 0, 0.92);
    const oh = clamp(this.mouthLevel * 0.2 * (0.5 + 0.5 * Math.sin(this.time * 9.3)), 0, 0.25);
    if (this.presence === 'speaking' && rawLevel < 0.03) {
      aa = Math.max(aa, 0.045 * (0.5 + 0.5 * Math.sin(this.time * 13.7) * Math.sin(this.time * 7.9)));
    }

    // Aggregate canonical weights onto actually available expressions.
    const weights: Record<string, number> = {};
    for (const k of EXPRESSION_KEYS) {
      const name = this.exprAlias[k];
      if (name) weights[name] = (weights[name] || 0) + this.exprCurrent[k];
    }
    if (this.exprAlias.blink) weights[this.exprAlias.blink] = (weights[this.exprAlias.blink] || 0) + blink;
    if (this.exprAlias.aa) weights[this.exprAlias.aa] = (weights[this.exprAlias.aa] || 0) + aa;
    if (this.exprAlias.oh) weights[this.exprAlias.oh] = (weights[this.exprAlias.oh] || 0) + oh;

    mgr.resetValues();
    for (const [name, w] of Object.entries(weights)) {
      try {
        mgr.setValue(name, clamp(w, 0, 1));
      } catch {
        /* ignore unknown expression */
      }
    }
  }

  /** World position of a raw posed bone (touch anchors). */
  private rawBoneWorld(name: BoneName): THREE.Vector3 | null {
    const b = this.rawBones[name] ?? this.bones[name];
    if (!b) return null;
    return b.getWorldPosition(new THREE.Vector3());
  }

  private resetInteractionState(): void {
    this.lastProbes = [];
    this.mouseGrabActive = false;
    this.mouseGrabBlocked = false;
    this.mouseProbeHitT = Infinity;
    this.clothSim?.endGrab();
    for (const st of [this.pushHead, this.pushTorso, this.pushArmL, this.pushArmR]) {
      st.x.fill(0);
      st.v.fill(0);
    }
    this.headPushTarget = [0, 0, 0];
    this.torsoPushTarget = [0, 0, 0];
    this.armLPushTarget = [0, 0, 0, 0];
    this.armRPushTarget = [0, 0, 0, 0];
    for (const s of this.skirtPush) {
      s.angle = 0;
      s.vel = 0;
      s.target = 0;
    }
    for (const s of this.springPushStates) {
      s.angle = 0;
      s.vel = 0;
      s.targetAngle = 0;
      s.touched = false;
    }
    this.probePrev.clear();
    this.stageActiveUntil = 0;
    this.stageMode = null;
    this.prevProbeActive = false;
    this.pointerDown = false;
  }

  /** Add spring-damped push offsets on top of the ctrl / touch pose. */
  private applyPushPose(pose: PoseChannels): void {
    const h = this.pushHead.x;
    if (Math.abs(h[0]) + Math.abs(h[1]) + Math.abs(h[2]) > 0.002) {
      pose.head[0] += h[0];
      pose.head[1] += h[1];
      pose.head[2] += h[2];
    }
    const t = this.pushTorso.x;
    if (Math.abs(t[0]) + Math.abs(t[1]) + Math.abs(t[2]) > 0.002) {
      pose.torso[0] += t[0];
      pose.torso[1] += t[1];
      pose.torso[2] += t[2];
    }
    for (let i = 0; i < 4; i++) {
      pose.left_arm[i] += this.pushArmL.x[i];
      pose.right_arm[i] += this.pushArmR.x[i];
    }
  }

  private updateProbeVelocity(probe: InteractionProbe, dt: number): void {
    const prev = this.probePrev.get(probe.key);
    if (!prev) {
      this.probePrev.set(probe.key, probe.palm.clone());
      probe.vel.set(0, 0, 0);
      return;
    }
    this.tmpV1.copy(probe.palm).sub(prev).multiplyScalar(1 / Math.max(0.001, dt));
    const sp = this.tmpV1.length();
    if (sp > 2.5) this.tmpV1.multiplyScalar(2.5 / sp);
    probe.vel.lerp(this.tmpV1, 0.45);
    prev.copy(probe.palm);
  }

  /**
   * Mouse fallback: cast a ray through the pointer and build a synthetic touch
   * probe where it hits a touch zone or a pushable body part.
   */
  /**
   * Mouse fallback (only while the left button is held): cast a ray through
   * the pointer and build a synthetic push probe where it hits a pushable body
   * part (head, torso, arms, skirt panels or hair/tail spring joints).
   */
  /** Camera ray through the current pointer position (normalized direction). */
  private pointerRay(outOrigin: THREE.Vector3, outDir: THREE.Vector3): void {
    const camera = this.camera;
    const tanY = Math.tan((camera.fov * Math.PI) / 360);
    const tanX = tanY * camera.aspect;
    outDir
      .set(this.pointerExact.x * tanX, this.pointerExact.y * tanY, -1)
      .applyQuaternion(camera.quaternion)
      .normalize();
    outOrigin.copy(camera.position);
  }

  private buildMouseProbe(): InteractionProbe | null {
    this.mouseProbeHitT = Infinity;
    if (!this.pointerInside || !this.pointerDown) return null;
    const origin = this.tmpV2;
    const dir = new THREE.Vector3();
    this.pointerRay(origin, dir);
    const s = this.modelHeight / 1.64;

    let minSolidT = Infinity;
    let minSpringT = Infinity;
    const testSolid = (center: THREE.Vector3, radius: number) => {
      const t = raySphereT(origin, dir, center, radius);
      if (t !== null && t < minSolidT) minSolidT = t;
    };
    const head = this.rawBoneWorld('head');
    const chest = this.rawBoneWorld('chest');
    const hips = this.rawBoneWorld('hips');
    if (head) testSolid(head.clone().add(new THREE.Vector3(0, 0.09 * s, 0.02 * s)), 0.14 * s);
    if (chest) testSolid(chest, 0.14 * s);
    if (hips) testSolid(hips.clone().add(new THREE.Vector3(0, 0.02 * s, 0.02 * s)), 0.17 * s);
    for (const side of ['left', 'right'] as const) {
      const sh = this.rawBoneWorld(side === 'left' ? 'leftUpperArm' : 'rightUpperArm');
      const el = this.rawBoneWorld(side === 'left' ? 'leftLowerArm' : 'rightLowerArm');
      const hd = this.rawBoneWorld(side === 'left' ? 'leftHand' : 'rightHand');
      if (sh) testSolid(sh, 0.09 * s);
      if (sh && el) testSolid(sh.clone().lerp(el, 0.5), 0.08 * s);
      if (el) testSolid(el, 0.08 * s);
      if (el && hd) testSolid(el.clone().lerp(hd, 0.5), 0.075 * s);
      if (hd) testSolid(hd, 0.08 * s);
    }
    for (const sb of this.skirtBones) {
      const p0 = sb.bone.getWorldPosition(new THREE.Vector3());
      testSolid(p0, 0.08 * s);
      testSolid(p0.clone().add(new THREE.Vector3(0, -0.1 * s, 0)), 0.09 * s);
    }
    for (const st of this.springPushStates) {
      const p = st.bone.getWorldPosition(this.tmpV1);
      const t = raySphereT(origin, dir, p, 0.075 * s);
      if (t !== null && t < minSpringT) minSpringT = t;
    }
    if (!Number.isFinite(minSolidT) && !Number.isFinite(minSpringT)) return null;
    const hitT = Number.isFinite(minSolidT) ? minSolidT : minSpringT;
    this.mouseProbeHitT = hitT;
    this.mouseHitPoint.copy(origin).addScaledVector(dir, Math.max(0, hitT));
    const point = Number.isFinite(minSolidT)
      ? origin.clone().addScaledVector(dir, Math.max(0, minSolidT + 0.055))
      : origin.clone().addScaledVector(dir, Math.max(0, minSpringT + 0.035));
    return {
      key: 'mouse',
      source: 'mouse',
      palm: point,
      points: [point],
      vel: new THREE.Vector3(),
      strength: 1.15,
    };
  }

  private integratePushVec(state: { x: number[]; v: number[] }, target: number[], dt: number, k: number, c: number): void {
    for (let i = 0; i < state.x.length; i++) {
      const acc = (target[i] - state.x[i]) * k - state.v[i] * c;
      state.v[i] += acc * dt;
      state.x[i] = clamp(state.x[i] + state.v[i] * dt, -75, 75);
    }
  }

  /**
   * Physical push layer: hands / mouse press into the head, torso, arms, skirt
   * and hair-tail spring joints, producing spring-damped motion so body parts
   * really move away and swing back instead of only playing a canned reaction.
   */
  private updatePushPhysics(dt: number, probes: InteractionProbe[]): void {
    const s = this.modelHeight / 1.64;
    this.headPushTarget = [0, 0, 0];
    this.torsoPushTarget = [0, 0, 0];
    this.armLPushTarget = [0, 0, 0, 0];
    this.armRPushTarget = [0, 0, 0, 0];

    const head = this.rawBoneWorld('head') ?? new THREE.Vector3(0, 1.42 * s, 0);
    const chest = this.rawBoneWorld('chest') ?? new THREE.Vector3(0, 1.15 * s, 0);
    const hips = this.rawBoneWorld('hips') ?? new THREE.Vector3(0, 0.95 * s, 0);
    const spineMid = hips.clone().lerp(chest, 0.5);

    for (const st of this.skirtPush) st.target = 0;
    for (const st of this.springPushStates) {
      st.touched = false;
      st.targetAngle = 0;
      st.bone.getWorldPosition(st.pos);
    }

    const headCenter = head.clone().add(new THREE.Vector3(0, 0.09 * s, 0.02 * s));
    const headR = 0.13 * s;
    const headDir = new THREE.Vector3();
    let headStr = 0;

    const chestCenter = chest.clone().add(new THREE.Vector3(0, 0.02 * s, 0.01 * s));
    const chestR = 0.14 * s;
    const spineR = 0.13 * s;
    const torsoDir = new THREE.Vector3();
    let torsoStr = 0;

    const armData = (['left', 'right'] as const).map((side) => {
      const sh = this.rawBoneWorld(side === 'left' ? 'leftUpperArm' : 'rightUpperArm');
      const el = this.rawBoneWorld(side === 'left' ? 'leftLowerArm' : 'rightLowerArm');
      const hd = this.rawBoneWorld(side === 'left' ? 'leftHand' : 'rightHand');
      const center = (sh ?? hd ?? chest).clone();
      return {
        side,
        sh,
        el,
        hd,
        center,
        sideSign: center.x >= 0 ? 1 : -1,
        dir: new THREE.Vector3(),
        str: 0,
      };
    });
    // Collision spheres are shifted slightly toward the camera and padded so
    // the virtual hand (which touches on a plane ~0.14m in front) overlaps
    // arms even when the limb itself hangs a few centimetres behind it.
    const armSamples: { arm: number; center: THREE.Vector3; radius: number }[] = [];
    armData.forEach((a, idx) => {
      const add = (c: THREE.Vector3, radius: number) => {
        armSamples.push({ arm: idx, center: new THREE.Vector3(c.x, c.y, c.z + 0.045 * s), radius });
      };
      if (a.sh) add(a.sh, 0.115 * s);
      if (a.sh && a.el) add(a.sh.clone().lerp(a.el, 0.5), 0.115 * s);
      if (a.el) add(a.el, 0.115 * s);
      if (a.el && a.hd) add(a.el.clone().lerp(a.hd, 0.5), 0.11 * s);
      if (a.hd) add(a.hd, 0.115 * s);
    });

    const vA = new THREE.Vector3();
    const vB = new THREE.Vector3();
    const vC = new THREE.Vector3();
    const vD = new THREE.Vector3();

    for (const probe of probes) {
      for (const pt of probe.points) {
        // Head.
        {
          const d = pt.distanceTo(headCenter);
          if (d < headR) {
            const st = ((headR - d) / headR) * probe.strength;
            if (st > headStr) {
              headStr = st;
              headDir.copy(headCenter).sub(pt);
              headDir.y *= 0.8;
              if (headDir.lengthSq() < 1e-8) headDir.set(0, -1, 0);
              headDir.normalize().addScaledVector(probe.vel, 0.07);
              if (headDir.lengthSq() < 1e-8) headDir.set(0, -1, 0);
              headDir.normalize();
            }
          }
        }
        // Torso (two spheres: chest + midriff).
        for (const pair of [
          [chestCenter, chestR],
          [spineMid, spineR],
        ] as [THREE.Vector3, number][]) {
          const d = pt.distanceTo(pair[0]);
          if (d < pair[1]) {
            const st = ((pair[1] - d) / pair[1]) * probe.strength;
            if (st > torsoStr) {
              torsoStr = st;
              torsoDir.copy(pair[0]).sub(pt);
              if (torsoDir.lengthSq() < 1e-8) torsoDir.set(0, 0, -1);
              torsoDir.normalize().addScaledVector(probe.vel, 0.06);
              torsoDir.normalize();
            }
          }
        }
        // Arms (sample spheres along each arm).
        for (const sample of armSamples) {
          const d = pt.distanceTo(sample.center);
          if (d < sample.radius) {
            const st = ((sample.radius - d) / sample.radius) * probe.strength;
            const a = armData[sample.arm];
            if (st > a.str) {
              a.str = st;
              a.dir.copy(sample.center).sub(pt);
              if (a.dir.lengthSq() < 1e-8) a.dir.set(0, 1, 0);
              a.dir.normalize().addScaledVector(probe.vel, 0.06);
              a.dir.normalize();
            }
          }
        }
        // Skirt panels (short vertical segment below each panel root).
        for (let si = 0; si < this.skirtBones.length; si++) {
          const bone = this.skirtBones[si].bone;
          bone.getWorldPosition(vA);
          vA.z += 0.03 * s;
          vB.set(vA.x, clamp(pt.y, vA.y - 0.18 * s, vA.y), vA.z);
          const d = vB.distanceTo(pt);
          const r = 0.13 * s;
          if (d < r) {
            const st = ((r - d) / r) * probe.strength;
            const awayX = vB.x - pt.x;
            const awayZ = vB.z - pt.z;
            const outX = vA.x - hips.x;
            const outZ = vA.z - hips.z;
            const outLen = Math.hypot(outX, outZ) || 1;
            const awayLen = Math.hypot(awayX, awayZ);
            const dot = awayLen > 1e-4 ? (awayX * outX + awayZ * outZ) / (awayLen * outLen) : 0;
            const target = clamp(st * (0.4 + 0.6 * Math.max(0, dot)) * 75, 0, 65);
            if (target > this.skirtPush[si].target) this.skirtPush[si].target = target;
          }
        }
        // Hair / tail spring joints.
        for (const st of this.springPushStates) {
          const hitR = 0.085 * s;
          const d = pt.distanceTo(st.pos);
          if (d >= hitR) continue;
          const strength = ((hitR - d) / hitR) * probe.strength;
          if (strength < 0.02) continue;
          const anchor = st.group === 'tail' ? hips : head;
          vC.copy(st.pos).sub(anchor);
          if (vC.lengthSq() < 1e-6) vC.set(0, -1, 0);
          vD.copy(st.pos).sub(pt);
          if (vD.lengthSq() < 1e-8) vD.set(0, -1, 0);
          vD.normalize().addScaledVector(probe.vel, 0.1);
          vD.normalize();
          const axis = vA.crossVectors(vC, vD);
          if (axis.lengthSq() < 1e-8) continue;
          axis.normalize();
          const angle = strength * 0.75;
          if (angle > st.targetAngle) {
            st.targetAngle = angle;
            st.targetAxis.copy(axis);
            st.touched = true;
          }
        }
      }
    }

    // Push vectors -> pose channel targets.
    if (headStr > 0) {
      this.headPushTarget = [
        clamp(headDir.x * headStr * 40, -38, 38),
        clamp(headDir.y * headStr * 30 - headDir.z * headStr * 18, -28, 28),
        clamp(headDir.x * headStr * 34, -32, 32),
      ];
    }
    if (torsoStr > 0) {
      this.torsoPushTarget = [
        clamp(torsoDir.x * torsoStr * 14, -14, 14),
        clamp(torsoDir.z * torsoStr * 26, -18, 18),
        clamp(torsoDir.x * torsoStr * 22, -18, 18),
      ];
    }
    for (let ai = 0; ai < 2; ai++) {
      const a = armData[ai];
      const tgt = a.side === 'left' ? this.armLPushTarget : this.armRPushTarget;
      if (a.str > 0) {
        tgt[0] = clamp(a.dir.y * a.str * 140, -50, 65);
        tgt[1] = clamp(a.dir.z * a.str * 80, -45, 45);
        tgt[2] = clamp(a.dir.x * a.sideSign * a.str * 130, -40, 48);
        tgt[3] = clamp(a.str * 45, 0, 50);
      }
    }

    // Spring-damped integration.
    this.integratePushVec(this.pushHead, this.headPushTarget, dt, 120, 14);
    this.integratePushVec(this.pushTorso, this.torsoPushTarget, dt, 110, 14);
    this.integratePushVec(this.pushArmL, this.armLPushTarget, dt, 120, 14);
    this.integratePushVec(this.pushArmR, this.armRPushTarget, dt, 120, 14);
    for (const sk of this.skirtPush) {
      const acc = (sk.target - sk.angle) * 150 - sk.vel * 14;
      sk.vel += acc * dt;
      sk.angle = clamp(sk.angle + sk.vel * dt, -12, 65);
    }
    for (const st of this.springPushStates) {
      const acc = (st.targetAngle - st.angle) * 150 - st.vel * 13;
      st.vel += acc * dt;
      st.angle = clamp(st.angle + st.vel * dt, -0.7, 0.7);
      if (st.touched) st.axis.lerp(st.targetAxis, 0.45).normalize();
    }
  }

  /**
   * Build interaction probes (virtual hands, or a mouse press), drive the push
   * physics and track when the 3D stage should be captured for vision. There
   * are no programmed touch-zone reactions anymore — the model itself reads
   * where the hands are touching from the captured stage image.
   */
  private updateInteraction(dt: number): void {
    const activeHands = this.virtualHands.getActiveHands();
    const probes: InteractionProbe[] = [];

    if (activeHands.length > 0) {
      for (const hand of activeHands) {
        const probe: InteractionProbe = {
          key: hand.slot,
          source: 'hand',
          palm: hand.palm,
          points: [hand.palm, ...hand.fingertips],
          vel: new THREE.Vector3(),
          strength: 1,
        };
        this.updateProbeVelocity(probe, dt);
        probes.push(probe);
      }
      if (this.mouseGrabActive) {
        this.mouseGrabActive = false;
        this.clothSim?.endGrab();
      }
    } else {
      const mouse = this.buildMouseProbe();
      if (mouse) {
        this.updateProbeVelocity(mouse, dt);
        probes.push(mouse);
      } else {
        this.probePrev.delete('mouse');
      }

      // Mouse pinch: holding the left button on cloth grabs that patch and
      // drags it with the cursor (camera-facing plane through the grab point);
      // releasing lets the cloth fall back. Non-cloth clicks keep the old push.
      const cloth = this.clothSim && this.clothSim.active ? this.clothSim : null;
      if (!this.pointerDown) this.mouseGrabBlocked = false;
      if (cloth && this.pointerInside && this.pointerDown) {
        if (!this.mouseGrabActive && !this.mouseGrabBlocked) {
          const origin = this.tmpV2;
          const dir = this.tmpV1;
          this.pointerRay(origin, dir);
          const maxT = Number.isFinite(this.mouseProbeHitT) ? this.mouseProbeHitT + 0.16 : Infinity;
          let grabbed = cloth.beginGrabRay(origin, dir, maxT);
          if (grabbed) {
            cloth.getGrabCenter(this.mouseGrabPlane);
            this.camera.getWorldDirection(this.mouseGrabNormal);
          } else if (mouse) {
            grabbed = cloth.beginGrab(mouse.palm, 0.15);
            if (grabbed) {
              cloth.getGrabCenter(this.mouseGrabPlane);
              this.camera.getWorldDirection(this.mouseGrabNormal);
            }
          }
          if (grabbed) {
            this.mouseGrabActive = true;
            this.mouseGrabTarget.copy(this.mouseGrabPlane);
          }
        } else if (cloth.grabbing) {
          const origin = this.tmpV2;
          const dir = this.tmpV1;
          this.pointerRay(origin, dir);
          const denom = dir.dot(this.mouseGrabNormal);
          if (Math.abs(denom) > 1e-4) {
            const n = this.mouseGrabNormal;
            const t =
              ((this.mouseGrabPlane.x - origin.x) * n.x +
                (this.mouseGrabPlane.y - origin.y) * n.y +
                (this.mouseGrabPlane.z - origin.z) * n.z) /
              denom;
            if (t > 0.05) {
              this.mouseGrabTarget.copy(origin).addScaledVector(dir, t);
              cloth.moveGrab(this.mouseGrabTarget);
              if (cloth.grabbing) {
                cloth.getGrabCenter(this.mouseGrabTarget);
              } else {
                // The fabric just tore off: stop holding, wait for release.
                this.mouseGrabActive = false;
                this.mouseGrabBlocked = true;
              }
            }
          }
        }
      } else if (this.mouseGrabActive) {
        this.mouseGrabActive = false;
        this.clothSim?.endGrab();
      }
    }
    for (const key of Array.from(this.probePrev.keys())) {
      if (!probes.some((p) => p.key === key)) this.probePrev.delete(key);
    }

    // While pinching cloth the mouse probe is consumed by the grab; otherwise
    // it keeps driving the original spring-bone push physics.
    const effectiveProbes =
      this.mouseGrabActive || this.mouseGrabBlocked ? probes.filter((p) => p.key !== 'mouse') : probes;
    this.updatePushPhysics(dt, effectiveProbes);
    this.lastProbes = effectiveProbes;

    // Stage snapshot activity: a virtual hand is in frame or the mouse button
    // is pressing on the model (with a short linger so a quick tap still makes
    // it into the next frame / message).
    const mouseProbe = probes.find((p) => p.key === 'mouse');
    const probeActive = activeHands.length > 0 || !!mouseProbe || this.mouseGrabActive;
    if (probeActive) {
      this.stageActiveUntil = this.time + 0.6;
      this.stageMode = activeHands.length > 0 ? 'hands' : 'mouse';
    } else if (this.time >= this.stageActiveUntil) {
      this.stageMode = null;
    }
    // Fire after the stage-active state is set so an immediate snapshot taken
    // from the callback (touch-triggered reply) already sees the stage active.
    if (probeActive && !this.prevProbeActive) {
      this.callbacks.onTouchStart?.(activeHands.length > 0 ? 'hands' : 'mouse');
    }
    this.prevProbeActive = probeActive;
    if (this.mouseGrabActive) {
      // The mouse hand follows the pinched cloth target while dragging.
      this.mouseHandPlace.copy(this.mouseGrabTarget);
      this.mouseHandPlace.z += 0.035;
      this.mouseHandPlace.y -= 0.015;
      this.virtualHands.setMouseHand(this.mouseHandPlace);
    } else if (mouseProbe && !this.mouseGrabBlocked) {
      // Show a 3D palm pressing at the clicked spot (slightly in front of the
      // surface and shifted down so the fingers/palm cover the contact area).
      this.mouseHandPlace.copy(this.mouseHitPoint);
      this.mouseHandPlace.z += 0.035;
      this.mouseHandPlace.y -= 0.015;
      this.virtualHands.setMouseHand(this.mouseHandPlace);
    } else {
      this.virtualHands.setMouseHand(null);
    }
  }

  /** True while the 3D stage (avatar + virtual hands / mouse touch / props) should be captured for vision. */
  isStageActive(): boolean {
    return this.ready && !this.destroyed && (this.time < this.stageActiveUntil || this.hasProps());
  }

  /** How the user is interacting with the stage while active: virtual hands or mouse. */
  getStageMode(): 'hands' | 'mouse' | null {
    return this.ready && !this.destroyed && this.time < this.stageActiveUntil ? this.stageMode : null;
  }

  /**
   * Snapshot of the 3D stage (avatar + virtual hands + touch effects) on a
   * dark stage-like backdrop, used as the third "model & hands" vision frame.
   */
  private renderStageSnapshot(height = 640): HTMLCanvasElement | null {
    if (!this.ready || this.destroyed) return null;
    const src = this.renderer.domElement;
    if (!src || src.width <= 0 || src.height <= 0) return null;
    // Use the most recent animation frame straight from the drawing buffer
    // (preserveDrawingBuffer) — no extra GPU render just for snapshots.
    // Keep the stage canvas's own aspect ratio (max edge = `height`) instead of
    // forcing a 4:5 frame: a forced frame letterboxes the stage with wide black
    // bars on the left/right when the snapshot is shown or sent to the model.
    const maxEdge = Math.max(240, Math.min(640, Math.round(height)));
    const srcAspect = src.width / src.height;
    let outW: number;
    let outH: number;
    if (srcAspect >= 1) {
      outW = maxEdge;
      outH = Math.max(1, Math.round(maxEdge / srcAspect));
    } else {
      outH = maxEdge;
      outW = Math.max(1, Math.round(maxEdge * srcAspect));
    }
    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    const g = ctx.createRadialGradient(outW * 0.5, outH * 0.42, 8, outW * 0.5, outH * 0.5, outH * 0.72);
    g.addColorStop(0, '#3a2348');
    g.addColorStop(0.55, '#20142c');
    g.addColorStop(1, '#120c1a');
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, outW, outH);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(src, 0, 0, outW, outH);
    // Burn an explicit identity caption into the snapshot so vision models never
    // mistake the avatar in this panel for the user.
    try {
      const fontPx = Math.max(11, Math.round(outW * 0.034));
      const text = this.hasProps()
        ? '画面中的3D角色是你自己（不是用户） · 舞台上的物体是道具'
        : '画面中的3D角色是你自己（不是用户）';
      ctx.font = `600 ${fontPx}px "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif`;
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'left';
      const tw = ctx.measureText(text).width;
      const padX = Math.max(8, Math.round(fontPx * 0.6));
      const padY = Math.max(4, Math.round(fontPx * 0.36));
      const boxH = fontPx + padY * 2;
      const bx = 10;
      const by = outH - boxH - 10;
      ctx.fillStyle = 'rgba(18, 11, 26, 0.72)';
      ctx.beginPath();
      if (typeof ctx.roundRect === 'function') {
        ctx.roundRect(bx, by, tw + padX * 2, boxH, boxH / 2);
      } else {
        ctx.rect(bx, by, tw + padX * 2, boxH);
      }
      ctx.fill();
      ctx.fillStyle = '#ffe6f0';
      ctx.fillText(text, bx + padX, by + boxH / 2 + 1);
    } catch {
      /* caption is best-effort */
    }
    return canvas;
  }

  captureStageCanvas(): HTMLCanvasElement | null {
    return this.renderStageSnapshot(640);
  }

  captureStageDataUrl(maxEdge = 640, quality = 0.86): string | null {
    const canvas = this.renderStageSnapshot(maxEdge);
    if (!canvas) return null;
    try {
      return canvas.toDataURL('image/jpeg', quality);
    } catch {
      return null;
    }
  }

  /** Non-blocking variant for the 2 fps ambient capture loop (JPEG encode off-thread). */
  captureStageDataUrlAsync(maxEdge = 400, quality = 0.78): Promise<string | null> {
    const canvas = this.renderStageSnapshot(maxEdge);
    if (!canvas) return Promise.resolve(null);
    return new Promise((resolve) => {
      canvas.toBlob(
        (blob) => {
          if (!blob) {
            resolve(null);
            return;
          }
          const reader = new FileReader();
          reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null);
          reader.onerror = () => resolve(null);
          reader.readAsDataURL(blob);
        },
        'image/jpeg',
        quality,
      );
    });
  }

  /** Desired camera look-center/distance for full-body actions (lying, sitting…). */
  private fullBodyFrameTarget(): { center: THREE.Vector3; scale: number; active: boolean } {
    const fit = this.cameraFit;
    if (this.propTransformDragging || (this.propBodyDrag && this.propBodyDrag.active)) {
      // Hold the camera steady while the user drags a prop so the pointer
      // stays locked to the object; framing resumes smoothly after release.
      return { center: this.frameCenter.clone(), scale: this.frameDistScale, active: true };
    }
    const pose = this.currentPose;
    const [yaw, pitch, roll] = pose.body_rot;
    const pos = pose.body_pos;
    const active =
      this.ready &&
      !!this.vrm &&
      (Math.abs(pitch) > 5 ||
        Math.abs(roll) > 5 ||
        Math.abs(pos[0]) > 0.04 ||
        Math.abs(pos[1]) > 0.05 ||
        Math.abs(pos[2]) > 0.04 ||
        Math.abs(pose.left_leg[0]) > 14 ||
        Math.abs(pose.right_leg[0]) > 14 ||
        pose.left_leg[2] > 14 ||
        pose.right_leg[2] > 14 ||
        Math.abs(pose.left_leg[1]) > 10 ||
        Math.abs(pose.right_leg[1]) > 10 ||
        Math.abs(pose.left_leg[3]) > 12 ||
        Math.abs(pose.right_leg[3]) > 12);
    void yaw;
    const visibleProps: PropNode[] = [];
    for (const node of this.propNodes.values()) {
      if (node.loaded && node.visible) visibleProps.push(node);
    }
    const hasProps = visibleProps.length > 0;
    if (!active && !hasProps) {
      return { center: new THREE.Vector3(0, fit.targetY, 0), scale: 1, active: false };
    }
    const min = new THREE.Vector3(Infinity, Infinity, Infinity);
    const max = new THREE.Vector3(-Infinity, -Infinity, -Infinity);
    let count = 0;
    if (active) {
      const names: BoneName[] = [
        'head',
        'hips',
        'chest',
        'leftHand',
        'rightHand',
        'leftFoot',
        'rightFoot',
        'leftLowerLeg',
        'rightLowerLeg',
        'leftUpperArm',
        'rightUpperArm',
      ];
      for (const name of names) {
        const raw = this.rawBones[name] ?? this.bones[name];
        if (!raw) continue;
        const p = raw.getWorldPosition(new THREE.Vector3());
        if (!Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) continue;
        min.min(p);
        max.max(p);
        count++;
      }
    } else {
      // Default avatar framing box (chest-up view): props are unioned with it.
      const aspect = this.camera.aspect || 1;
      const halfH = 0.72;
      const halfW = Math.max(0.55, halfH * aspect);
      min.min(new THREE.Vector3(-halfW, fit.targetY - halfH, -0.45));
      max.max(new THREE.Vector3(halfW, fit.targetY + halfH, 0.45));
      count++;
    }
    if (hasProps) {
      const corner = new THREE.Vector3();
      const quat = new THREE.Quaternion();
      const mat = new THREE.Matrix4();
      for (const node of visibleProps) {
        const box = node.templateBox;
        quat.setFromEuler(node.root.rotation);
        mat.compose(node.root.position, quat, node.root.scale);
        for (const cx of [box.min.x, box.max.x]) {
          for (const cy of [box.min.y, box.max.y]) {
            for (const cz of [box.min.z, box.max.z]) {
              corner.set(cx, cy, cz).applyMatrix4(mat);
              if (!Number.isFinite(corner.x) || !Number.isFinite(corner.y) || !Number.isFinite(corner.z)) continue;
              min.min(corner);
              max.max(corner);
            }
          }
        }
        count++;
      }
    }
    if (!count) return { center: new THREE.Vector3(0, fit.targetY, 0), scale: 1, active: false };
    const pad = hasProps ? 0.16 : 0.2;
    const halfW = (max.x - min.x) / 2 + pad;
    const halfH = (max.y - min.y) / 2 + pad;
    const halfD = (max.z - min.z) / 2 + pad * 0.5;
    const center = min.clone().add(max).multiplyScalar(0.5);
    if (active) center.y -= 0.05;
    const aspect = this.camera.aspect || 1;
    const tanHalf = Math.tan((this.camera.fov * Math.PI) / 360);
    const distV = halfH / tanHalf;
    const distH = halfW / Math.max(0.2, tanHalf * aspect);
    const required = (Math.max(distV, distH) + halfD * 0.6 + 0.12) * 1.12;
    return {
      center,
      scale: clamp(required / fit.dist, 1.0, hasProps ? 4.2 : 2.8),
      active: true,
    };
  }

  private animate(): void {
    if (this.destroyed) return;
    this.raf = requestAnimationFrame(this.animate);
    const dt = Math.min(0.05, this.clock.getDelta());
    this.time += dt;
    const t = this.time;
    this.updateProps();

    // Pointer parallax + breathing camera.
    const pk = 1 - Math.exp(-dt * 3.4);
    this.pointerSmoothed.x += (this.pointer.x - this.pointerSmoothed.x) * pk;
    this.pointerSmoothed.y += (this.pointer.y - this.pointerSmoothed.y) * pk;
    // Smoothly follow the user-controlled orbit (gizmo drag).
    const ok = 1 - Math.exp(-dt * 7.5);
    this.orbit.yaw += (this.orbitTarget.yaw - this.orbit.yaw) * ok;
    this.orbit.pitch += (this.orbitTarget.pitch - this.orbit.pitch) * ok;
    const yaw = this.orbit.yaw;
    const cosY = Math.cos(yaw);
    const sinY = Math.sin(yaw);

    // Wheel / pinch zoom: move the camera closer and raise the focus slightly
    // so a zoomed-in view keeps the face in frame.
    this.zoomCurrent += (this.zoomTarget - this.zoomCurrent) * (1 - Math.exp(-dt * 11));
    const zoom = this.zoomCurrent;
    const zoomShift = (zoom - 1) * 0.14;
    const fit = this.cameraFit;
    // Auto-frame full-body actions (lying/sitting/crouching/jumping…): keep
    // the whole posed body in view, then smoothly return to the default framing.
    const framing = this.fullBodyFrameTarget();
    const fk = 1 - Math.exp(-dt * (framing.active ? 3.4 : 2.3));
    this.frameCenter.lerp(framing.center, fk);
    this.frameDistScale += (framing.scale - this.frameDistScale) * fk;
    const focusX = this.frameCenter.x;
    const focusY = this.frameCenter.y + zoomShift;
    const focusZ = this.frameCenter.z;
    const dolly = this.presence === 'speaking' ? -0.05 : this.presence === 'listening' ? -0.02 : 0;
    const sway = this.pointerSmoothed.x * 0.2 + Math.sin(t * 0.23) * 0.015;
    const baseYOffset = (fit.baseY - fit.targetY) + this.pointerSmoothed.y * 0.07 + Math.sin(t * 0.37) * 0.006;
    const baseZOffset = (fit.dist * this.frameDistScale) / zoom + dolly + Math.sin(t * 0.19) * 0.02;
    // Smooth the front-view camera with the original rates (as an offset from
    // the current framing center), then orbit that offset around the character
    // so turning follows a true circle without cutting through the model.
    this.baseCam.x += (sway - this.baseCam.x) * (1 - Math.exp(-dt * 4));
    this.baseCam.y += (baseYOffset - this.baseCam.y) * (1 - Math.exp(-dt * 4));
    this.baseCam.z += (baseZOffset - this.baseCam.z) * (1 - Math.exp(-dt * 2.5));
    const dx = this.baseCam.x;
    const dy = this.baseCam.y;
    const dz = this.baseCam.z;
    const radius = Math.max(0.5, Math.hypot(dx, dy, dz));
    const baseAz = Math.atan2(dx, dz);
    const baseEl = Math.asin(clamp(dy / radius, -1, 1));
    const az = baseAz + this.orbit.yaw;
    const el = clamp(baseEl + this.orbit.pitch, -MAX_ORBIT_ELEVATION, MAX_ORBIT_ELEVATION);
    const sinEl = Math.sin(el);
    const cosEl = Math.cos(el);
    const sinAz = Math.sin(az);
    const cosAz = Math.cos(az);
    const horiz = radius * cosEl;
    this.camera.position.set(
      focusX + horiz * sinAz,
      focusY + radius * sinEl,
      focusZ + horiz * cosAz,
    );
    // Roll the camera's up vector with the orbit sphere instead of keeping it
    // pinned to world +Y. Identical to default lookAt at normal angles, but it
    // stays well-defined near the poles so looking straight up from under the
    // feet or down from above never degenerates, flips, or jumps.
    this.camera.up.set(-sinAz * sinEl, cosEl, -cosAz * sinEl);
    this.camera.lookAt(focusX, focusY + this.pointerSmoothed.y * 0.02, focusZ);

    // Studio lights orbit with the camera so every viewing angle stays well lit.
    const rotLight = (light: THREE.DirectionalLight, base: THREE.Vector3) => {
      light.position.set(base.x * cosY + base.z * sinY, base.y, -base.x * sinY + base.z * cosY);
    };
    rotLight(this.keyLight, this.lightBase.key);
    rotLight(this.rimLight, this.lightBase.rim);
    rotLight(this.fillLight, this.lightBase.fill);

    // Aura stays behind the character relative to the current viewing direction.
    const auraMat = this.aura.material as THREE.MeshBasicMaterial;
    auraMat.opacity = 0.54 + Math.sin(t * 0.6) * 0.06 + (this.presence === 'speaking' ? 0.06 : 0);
    const drift = this.pointerSmoothed.x * 0.2 * 0.35;
    const auraY = clamp(1.28 + (this.frameCenter.y - fit.targetY), 0.2, 1.65);
    this.aura.position.set(-sinY * 1.8 + cosY * drift, auraY, -cosY * 1.8 - sinY * drift);
    this.aura.rotation.y = yaw;

    // Particles.
    const posAttr = this.particles.geometry.getAttribute('position') as THREE.BufferAttribute;
    const arr = posAttr.array as Float32Array;
    for (let i = 0; i < this.particleSpeeds.length; i++) {
      arr[i * 3 + 1] += this.particleSpeeds[i] * dt;
      arr[i * 3] += Math.sin(t * 0.35 + this.particleSeeds[i]) * 0.02 * dt;
      if (arr[i * 3 + 1] > 2.5) {
        arr[i * 3 + 1] = 0.3;
        arr[i * 3] = (Math.random() - 0.5) * 3.6;
      }
    }
    posAttr.needsUpdate = true;

    // Virtual hands from camera tracking (hidden while no character is ready).
    // The touch plane adapts to the model's front so the palm meets the face.
    const handFrame = this.ready && this.vrm ? this.handsProvider() : null;
    const rawHead = handFrame ? this.rawBoneWorld('head') : null;
    const touchZ = (rawHead ? rawHead.z : 0.01) + 0.13;
    this.virtualHands.update(dt, handFrame, this.camera, performance.now(), touchZ, touchZ + 0.54);

    if (this.ready && this.vrm) {
      const target = this.computeTargetPose(dt);
      this.lerpPose(this.currentPose, target, dt);
      this.applyPose(this.currentPose, t);

      // Eyes follow the gaze channel around the camera lens: [0, 0] looks
      // straight into the lens (viewer's eyes); offsets shift the target.
      const cam = this.camera.position;
      this.lookTarget.position.set(
        cam.x + this.currentPose.gaze[0] * FOLLOW_EYE_TARGET_X,
        cam.y + this.currentPose.gaze[1] * FOLLOW_EYE_TARGET_Y,
        Math.max(1.6, cam.z - 0.55),
      );
      this.applyExpressions(dt);
      this.vrm.update(dt);
      this.updateBodyFill();
      this.updateInteraction(dt);
      this.applySkirtLift();
      this.applySpringPush();
      if (this.pendingClothProfile) {
        if (this.clothInitDelay > 0) {
          this.clothInitDelay--;
        } else {
          const profile = this.pendingClothProfile;
          this.pendingClothProfile = null;
          try {
            this.vrm.scene.updateMatrixWorld(true);
            this.clothSim?.dispose();
            const sim = new ClothSimulation(this.vrm, profile, this.modelHeight, (events) => {
              this.callbacks.onClothTear?.(events);
            });
            this.clothSim = sim;
            this.callbacks.onClothState?.(sim.getClothIntegrity());
          } catch (err) {
            console.warn('[miru] cloth simulation init failed:', err);
            this.clothSim = null;
          }
        }
      }
      if (this.clothSim && this.clothSim.active) {
        // Final bone pose (including skirt lift / spring pushes) drives the cloth.
        this.vrm.scene.updateMatrixWorld(true);
        this.clothSim.update(dt, this.lastProbes);
      }
    }

    this.renderer.render(this.scene, this.camera);
  }

  /** Debug/status info for the runtime cloth layer (null when unavailable). */
  getClothInfo(): { active: boolean; particles: number; parts: number; maxOffset: number } | null {
    if (!this.clothSim) return null;
    const s = this.clothSim.stats();
    return { active: this.clothSim.active, ...s };
  }

  dispose(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    if (this.raf !== null) cancelAnimationFrame(this.raf);
    this.raf = null;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    if (this.pointerId !== null) {
      try {
        if (this.container.hasPointerCapture(this.pointerId)) {
          this.container.releasePointerCapture(this.pointerId);
        }
      } catch {
        /* ignore */
      }
      this.pointerId = null;
    }
    this.container.removeEventListener('pointermove', this.onPointerMove);
    this.container.removeEventListener('pointerleave', this.onPointerLeave);
    this.container.removeEventListener('pointerdown', this.onPointerDown);
    this.container.removeEventListener('pointerup', this.onPointerUp);
    this.container.removeEventListener('pointercancel', this.onPointerUp);
    this.container.removeEventListener('wheel', this.onWheel);
    this.container.removeEventListener('dblclick', this.onDoubleClick);
    this.disposeModel();
    this.auraTexture.dispose();
    this.aura.geometry.dispose();
    (this.aura.material as THREE.Material).dispose();
    this.particles.geometry.dispose();
    const pMat = this.particles.material as THREE.PointsMaterial;
    pMat.map?.dispose();
    pMat.dispose();
    this.virtualHands.dispose();
    this.clearPropHighlight();
    if (this.propControls) {
      try {
        this.scene.remove(this.propControls.getHelper());
      } catch {
        /* ignore */
      }
      this.propControls.detach();
      this.propControls.dispose();
      this.propControls = null;
    }
    for (const node of this.propNodes.values()) this.disposePropNode(node);
    this.propNodes.clear();
    this.propTemplateCache.clear();
    for (const tpl of this.propTemplates.values()) {
      tpl.template.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        if (!mesh.isMesh) return;
        mesh.geometry?.dispose();
        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (const m of mats) {
          if (m && typeof m.dispose === 'function') m.dispose();
        }
      });
    }
    this.propTemplates.clear();
    this.renderer.dispose();
    if (this.renderer.domElement.parentElement === this.container) {
      this.container.removeChild(this.renderer.domElement);
    }
  }
}
