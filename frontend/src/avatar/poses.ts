import type { AvatarControls, Emotion, Gesture } from '../types';

export interface PoseChannels {
  gaze: [number, number];
  head: [number, number, number];
  torso: [number, number, number];
  left_arm: [number, number, number, number];
  right_arm: [number, number, number, number];
  left_wrist: number;
  right_wrist: number;
  hips: number;
  /** Skirt-hem lift in degrees: [side panels, front/back panels]. */
  skirt: [number, number];
  /** Whole-body offset in metres [x screen right, y up, z toward camera]. */
  body_pos: [number, number, number];
  /** Whole-body rotation in degrees around the hips [yaw, pitch, roll]. */
  body_rot: [number, number, number];
  /** Legs: [hip_forward, hip_spread, knee_bend, ankle] degrees. */
  left_leg: [number, number, number, number];
  right_leg: [number, number, number, number];
  /** Finger curl 0 (open) .. 1 (grip/fist). */
  left_grip: number;
  right_grip: number;
  /** Hand IK target in metres relative to the hip centre [x right, y up, z front]. */
  left_hand_pos: [number, number, number];
  right_hand_pos: [number, number, number];
  /** Hand IK weight 0 (FK arm angles) .. 1 (IK target). */
  left_hand_ik: number;
  right_hand_ik: number;
}

export interface PoseOverrides {
  leftArm: boolean;
  rightArm: boolean;
  leftWrist: boolean;
  rightWrist: boolean;
}

export const REST_POSE: PoseChannels = {
  gaze: [0, 0],
  head: [0, 0, 0],
  torso: [0, 0, 0],
  left_arm: [9, 5, 3, 16],
  right_arm: [9, 5, 3, 16],
  left_wrist: 0,
  right_wrist: 0,
  hips: 0,
  skirt: [0, 0],
  body_pos: [0, 0, 0],
  body_rot: [0, 0, 0],
  left_leg: [0, 0, 0, 0],
  right_leg: [0, 0, 0, 0],
  left_grip: 0,
  right_grip: 0,
  left_hand_pos: [0, 0, 0],
  right_hand_pos: [0, 0, 0],
  left_hand_ik: 0,
  right_hand_ik: 0,
};

export function clonePose(p: PoseChannels): PoseChannels {
  return {
    gaze: [p.gaze[0], p.gaze[1]],
    head: [p.head[0], p.head[1], p.head[2]],
    torso: [p.torso[0], p.torso[1], p.torso[2]],
    left_arm: [...p.left_arm] as [number, number, number, number],
    right_arm: [...p.right_arm] as [number, number, number, number],
    left_wrist: p.left_wrist,
    right_wrist: p.right_wrist,
    hips: p.hips,
    skirt: [p.skirt[0], p.skirt[1]],
    body_pos: [p.body_pos[0], p.body_pos[1], p.body_pos[2]],
    body_rot: [p.body_rot[0], p.body_rot[1], p.body_rot[2]],
    left_leg: [...p.left_leg] as [number, number, number, number],
    right_leg: [...p.right_leg] as [number, number, number, number],
    left_grip: p.left_grip,
    right_grip: p.right_grip,
    left_hand_pos: [p.left_hand_pos[0], p.left_hand_pos[1], p.left_hand_pos[2]],
    right_hand_pos: [p.right_hand_pos[0], p.right_hand_pos[1], p.right_hand_pos[2]],
    left_hand_ik: p.left_hand_ik,
    right_hand_ik: p.right_hand_ik,
  };
}

export const EMOTION_LABELS: Record<Emotion, string> = {
  neutral: '平静',
  happy: '开心',
  playful: '俏皮',
  shy: '害羞',
  surprised: '惊喜',
  sad: '低落',
  thinking: '思考',
  relaxed: '松弛',
};

export const EMOTION_EN: Record<Emotion, string> = {
  neutral: 'Neutral',
  happy: 'Happy',
  playful: 'Playful',
  shy: 'Shy',
  surprised: 'Surprised',
  sad: 'Down',
  thinking: 'Thinking',
  relaxed: 'Calm',
};

export const GESTURE_LABELS: Record<Gesture, string> = {
  wave: '挥手',
  open_palms: '摊手',
  hand_on_heart: '抚心',
  thinking_chin: '托腮',
  shy_hair: '撩发',
  skirt_lift: '提裙',
  point_self: '指自己',
  blush: '捧脸',
  thumbs_up: '点赞',
  peace: '比耶',
  relaxed: '自然',
  listening: '倾听',
  none: '自然',
};

export interface GestureSpec {
  label: string;
  en: string;
  base: Partial<PoseChannels>;
  loopDuration: number;
  holdDuration: number;
  loop?: (t: number, pose: PoseChannels, overridden: PoseOverrides) => void;
}

const TAU = Math.PI * 2;

export const GESTURES: Record<Gesture, GestureSpec> = {
  wave: {
    label: '挥手',
    en: 'Wave',
    base: { right_arm: [122, 22, 26, 58], right_wrist: 0, head: [3, 2, 5] },
    loopDuration: 2.6,
    holdDuration: 0.6,
    loop: (t, p, o) => {
      const s = Math.sin(t * TAU * 2.05);
      const c = Math.cos(t * TAU * 2.05);
      if (!o.rightArm) {
        p.right_arm[0] += 8 * s;
        p.right_arm[2] += 6 * c;
      }
      if (!o.rightWrist) p.right_wrist += 24 * Math.sin(t * TAU * 2.05 + 0.5);
    },
  },
  open_palms: {
    label: '摊手',
    en: 'Open palms',
    base: {
      left_arm: [46, 46, 15, 58],
      right_arm: [46, 46, 15, 58],
      left_wrist: -8,
      right_wrist: 8,
      head: [0, -1, 2],
    },
    loopDuration: 2.4,
    holdDuration: 1.4,
    loop: (t, p, o) => {
      const s = Math.sin(t * TAU * 1.15);
      if (!o.leftArm) {
        p.left_arm[0] += 3.2 * s;
        p.left_arm[1] += 2.6 * s;
      }
      if (!o.rightArm) {
        p.right_arm[0] += 3.2 * s;
        p.right_arm[1] += 2.6 * s;
      }
    },
  },
  hand_on_heart: {
    label: '抚心',
    en: 'Hand on heart',
    base: { right_arm: [32, 40, -34, 98], right_wrist: 8, head: [0, 4, -6], torso: [0, 3, -2] },
    loopDuration: 1.2,
    holdDuration: 4.2,
    loop: (t, p, o) => {
      const s = Math.sin(t * TAU * 0.55);
      if (!o.rightArm) p.right_arm[3] += 3.5 * s;
    },
  },
  thinking_chin: {
    label: '托腮',
    en: 'Thinking',
    base: {
      right_arm: [40, 44, -26, 128],
      right_wrist: -8,
      left_arm: [20, 26, -14, 72],
      head: [-4, 6, 8],
      gaze: [0.18, 0.32],
    },
    loopDuration: 1.6,
    holdDuration: 3.8,
    loop: (t, p, o) => {
      const s = Math.sin(t * TAU * 0.6);
      if (!o.rightArm) p.right_arm[3] += 2.5 * s;
      p.head[1] += 3 * s;
    },
  },
  shy_hair: {
    label: '撩发',
    en: 'Shy hair',
    base: {
      left_arm: [84, 22, 12, 122],
      left_wrist: -6,
      right_arm: [10, 12, -14, 38],
      head: [4, -3, -9],
      gaze: [-0.18, -0.2],
      torso: [0, 1, -3],
    },
    loopDuration: 1.8,
    holdDuration: 3.0,
    loop: (t, p, o) => {
      const s = Math.sin(t * TAU * 0.9);
      if (!o.leftArm) {
        p.left_arm[0] += 2.4 * s;
        p.left_arm[3] += 3 * s;
      }
    },
  },
  skirt_lift: {
    label: '提裙',
    en: 'Skirt lift',
    base: {
      left_arm: [10, 22, 10, 34],
      right_arm: [10, 22, 10, 34],
      left_wrist: -8,
      right_wrist: 8,
      head: [0, -3, -7],
      torso: [0, 3, 0],
      gaze: [-0.08, -0.12],
      skirt: [28, 10],
    },
    loopDuration: 2.4,
    holdDuration: 2.6,
    loop: (t, p, o) => {
      const wave = Math.sin(t * TAU * 0.75);
      const lift = 0.9 + 0.1 * wave;
      p.skirt[0] *= lift;
      p.skirt[1] *= lift;
      if (!o.leftArm) {
        p.left_arm[0] += 2.2 * wave;
        p.left_arm[3] += 3.5 * wave;
      }
      if (!o.rightArm) {
        p.right_arm[0] += 2.2 * wave;
        p.right_arm[3] += 3.5 * wave;
      }
      p.head[2] += 1.8 * wave;
    },
  },
  point_self: {
    label: '指自己',
    en: 'Point to self',
    base: { right_arm: [22, 36, -34, 102], right_wrist: 8, head: [0, 0, 4] },
    loopDuration: 1.0,
    holdDuration: 2.8,
    loop: (t, p, o) => {
      const s = Math.sin(t * TAU * 0.9);
      if (!o.rightArm) p.right_arm[3] += 4 * s;
    },
  },
  blush: {
    label: '捧脸',
    en: 'Blush',
    base: {
      left_arm: [50, 34, -26, 112],
      right_arm: [50, 34, -26, 112],
      left_wrist: -10,
      right_wrist: 10,
      head: [2, 5, -8],
      gaze: [-0.1, -0.25],
    },
    loopDuration: 1.2,
    holdDuration: 2.4,
    loop: (t, p, o) => {
      const s = Math.sin(t * TAU * 0.8);
      p.head[2] += 2.5 * s;
      if (!o.leftArm) p.left_arm[3] += 2 * s;
      if (!o.rightArm) p.right_arm[3] += 2 * s;
    },
  },
  thumbs_up: {
    label: '点赞',
    en: 'Thumbs up',
    base: { right_arm: [44, 28, 18, 104], right_wrist: 14, head: [0, 0, 3] },
    loopDuration: 1.0,
    holdDuration: 2.4,
    loop: (t, p, o) => {
      const s = Math.sin(t * TAU * 1.2);
      if (!o.rightArm) p.right_arm[3] += 4 * s;
    },
  },
  peace: {
    label: '比耶',
    en: 'Peace',
    base: { right_arm: [116, 20, 36, 72], right_wrist: -8, head: [0, 1, 7] },
    loopDuration: 1.2,
    holdDuration: 2.4,
    loop: (t, p, o) => {
      const s = Math.sin(t * TAU * 0.9);
      if (!o.rightArm) p.right_arm[0] += 4 * s;
    },
  },
  relaxed: {
    label: '自然',
    en: 'Natural',
    base: {},
    loopDuration: 0,
    holdDuration: 0,
  },
  listening: {
    label: '倾听',
    en: 'Listening',
    base: { head: [0, 3, -5], torso: [0, 2, 0] },
    loopDuration: 0,
    holdDuration: 6.5,
  },
  none: {
    label: '自然',
    en: 'None',
    base: {},
    loopDuration: 0,
    holdDuration: 0,
  },
};

export interface ResolvedPose {
  pose: PoseChannels;
  gesture: Gesture;
  spec: GestureSpec;
  overrides: PoseOverrides;
  emotion: Emotion;
  intensity: number;
}

function applyChannels(target: PoseChannels, src: Partial<PoseChannels>): void {
  if (src.gaze) target.gaze = [src.gaze[0], src.gaze[1]];
  if (src.head) target.head = [src.head[0], src.head[1], src.head[2]];
  if (src.torso) target.torso = [src.torso[0], src.torso[1], src.torso[2]];
  if (src.left_arm) target.left_arm = [...src.left_arm] as [number, number, number, number];
  if (src.right_arm) target.right_arm = [...src.right_arm] as [number, number, number, number];
  if (src.left_wrist !== undefined) target.left_wrist = src.left_wrist;
  if (src.right_wrist !== undefined) target.right_wrist = src.right_wrist;
  if (src.hips !== undefined) target.hips = src.hips;
  if (src.skirt) target.skirt = [src.skirt[0], src.skirt[1]];
  if (src.body_pos) target.body_pos = [src.body_pos[0], src.body_pos[1], src.body_pos[2]];
  if (src.body_rot) target.body_rot = [src.body_rot[0], src.body_rot[1], src.body_rot[2]];
  if (src.left_leg) target.left_leg = [...src.left_leg] as [number, number, number, number];
  if (src.right_leg) target.right_leg = [...src.right_leg] as [number, number, number, number];
  if (src.left_grip !== undefined) target.left_grip = src.left_grip;
  if (src.right_grip !== undefined) target.right_grip = src.right_grip;
  if (src.left_hand_pos) target.left_hand_pos = [src.left_hand_pos[0], src.left_hand_pos[1], src.left_hand_pos[2]];
  if (src.right_hand_pos) target.right_hand_pos = [src.right_hand_pos[0], src.right_hand_pos[1], src.right_hand_pos[2]];
  if (src.left_hand_ik !== undefined) target.left_hand_ik = src.left_hand_ik;
  if (src.right_hand_ik !== undefined) target.right_hand_ik = src.right_hand_ik;
}

export function resolvePose(
  controls: AvatarControls | undefined,
  base: PoseChannels = REST_POSE,
): ResolvedPose {
  const c = controls || {};
  const gesture: Gesture = c.gesture && c.gesture in GESTURES ? c.gesture : 'relaxed';
  const spec = GESTURES[gesture];
  const pose = clonePose(base);
  applyChannels(pose, spec.base);
  applyChannels(pose, {
    gaze: c.gaze,
    head: c.head,
    torso: c.torso,
    left_arm: c.left_arm,
    right_arm: c.right_arm,
    left_wrist: c.left_wrist,
    right_wrist: c.right_wrist,
    hips: c.hips,
    body_pos: c.body_pos,
    body_rot: c.body_rot,
    left_leg: c.left_leg,
    right_leg: c.right_leg,
    left_grip: c.left_grip,
    right_grip: c.right_grip,
    left_hand_pos: c.left_hand_pos,
    right_hand_pos: c.right_hand_pos,
    left_hand_ik: c.left_hand_ik,
    right_hand_ik: c.right_hand_ik,
  });
  // An explicit hand target implies IK; an explicit arm-angle override or
  // gesture arm pose releases held hand IK unless a hand target was supplied.
  for (const side of ['left', 'right'] as const) {
    const pos = side === 'left' ? c.left_hand_pos : c.right_hand_pos;
    const ik = side === 'left' ? c.left_hand_ik : c.right_hand_ik;
    const arm = side === 'left' ? c.left_arm : c.right_arm;
    const gestureArm = side === 'left' ? spec.base.left_arm : spec.base.right_arm;
    const ikKey = side === 'left' ? 'left_hand_ik' : 'right_hand_ik';
    if (pos !== undefined) {
      pose[ikKey] = ik !== undefined ? ik : 1;
    } else if (ik === undefined && (arm !== undefined || gestureArm !== undefined)) {
      pose[ikKey] = 0;
    }
  }
  return {
    pose,
    gesture,
    spec,
    overrides: {
      leftArm: c.left_arm !== undefined,
      rightArm: c.right_arm !== undefined,
      leftWrist: c.left_wrist !== undefined,
      rightWrist: c.right_wrist !== undefined,
    },
    emotion: (c.emotion && c.emotion in EMOTION_LABELS ? c.emotion : 'neutral') as Emotion,
    intensity: c.intensity ?? 0.75,
  };
}

/** Apply the gesture's oscillation overlay to a resolved pose. */
export function applyGestureLoop(resolved: ResolvedPose, t: number): PoseChannels {
  const pose = clonePose(resolved.pose);
  if (resolved.spec.loop) resolved.spec.loop(t, pose, resolved.overrides);
  return pose;
}

export function isTimedGesture(gesture: Gesture): boolean {
  const spec = GESTURES[gesture];
  return spec.loopDuration + spec.holdDuration > 0 && gesture !== 'relaxed' && gesture !== 'none';
}

export function gestureTotalDuration(gesture: Gesture): number {
  const spec = GESTURES[gesture];
  return spec.loopDuration + spec.holdDuration;
}
