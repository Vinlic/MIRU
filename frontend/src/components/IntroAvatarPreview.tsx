import { useEffect, useRef, useState } from 'react';
import type { AvatarControls, AvatarMotion, Emotion, Gesture } from '../types';
import { AvatarEngine } from '../avatar/AvatarEngine';
import { gestureTotalDuration } from '../avatar/poses';

interface IntroAvatarPreviewProps {
  modelUrl: string;
  profileUrl?: string;
  characterName: string;
  latin: string;
}

interface GestureAction {
  kind: 'gesture';
  label: string;
  gesture: Gesture;
  emotion: Emotion;
  intensity: number;
}

interface MotionAction {
  kind: 'motion';
  label: string;
  emotion: Emotion;
  intensity: number;
  motion: AvatarMotion;
}

type IntroAction = GestureAction | MotionAction;

// Upper-body motions that keep the landing preview camera steady (no body_pos /
// legs), mirroring the backend motion presets used by the 3D stage.
const STRETCH_MOTION: AvatarMotion = {
  label: '伸懒腰',
  duration: 2.4,
  hold: false,
  keyframes: [
    {
      t: 0,
      left_arm: [9, 5, 3, 16],
      right_arm: [9, 5, 3, 16],
      torso: [0, 0, 0],
      head: [0, 0, 0],
      left_wrist: 0,
      right_wrist: 0,
    },
    {
      t: 0.35,
      left_arm: [132, 10, 18, 18],
      right_arm: [132, 10, 18, 18],
      left_wrist: -10,
      right_wrist: 10,
      torso: [0, -8, 0],
      head: [0, 14, 0],
    },
    {
      t: 0.72,
      left_arm: [122, 12, 22, 28],
      right_arm: [122, 12, 22, 28],
      torso: [0, -4, 4],
      head: [0, 8, 4],
    },
    {
      t: 1,
      left_arm: [9, 5, 3, 16],
      right_arm: [9, 5, 3, 16],
      torso: [0, 0, 0],
      head: [0, 0, 0],
      left_wrist: 0,
      right_wrist: 0,
    },
  ],
};

const SPIN_MOTION: AvatarMotion = {
  label: '转个圈',
  duration: 1.6,
  hold: false,
  keyframes: [
    { t: 0, body_rot: [0, 0, 0], left_arm: [14, 10, 8, 20], right_arm: [14, 10, 8, 20] },
    { t: 0.5, body_rot: [180, 0, 0], left_arm: [45, 10, 20, 30], right_arm: [45, 10, 20, 30] },
    { t: 1, body_rot: [360, 0, 0], left_arm: [14, 10, 8, 20], right_arm: [14, 10, 8, 20] },
  ],
};

const SWAY_MOTION: AvatarMotion = {
  label: '轻轻摇摆',
  duration: 3.6,
  hold: false,
  keyframes: [
    {
      t: 0,
      torso: [-8, 0, 5],
      head: [8, 0, 6],
      left_arm: [90, 15, 20, 32],
      right_arm: [34, 20, 15, 58],
      hips: -4,
    },
    {
      t: 0.25,
      torso: [0, 3, 0],
      head: [0, 5, -3],
      left_arm: [108, 15, 25, 22],
      right_arm: [100, 15, 25, 26],
      hips: 0,
    },
    {
      t: 0.5,
      torso: [8, 0, -5],
      head: [-8, 0, -6],
      left_arm: [34, 20, 15, 58],
      right_arm: [90, 15, 20, 32],
      hips: 4,
    },
    {
      t: 0.75,
      torso: [0, 3, 0],
      head: [0, 5, 3],
      left_arm: [100, 15, 25, 26],
      right_arm: [108, 15, 25, 22],
      hips: 0,
    },
    {
      t: 1,
      torso: [-8, 0, 5],
      head: [8, 0, 6],
      left_arm: [90, 15, 20, 32],
      right_arm: [34, 20, 15, 58],
      hips: -4,
    },
  ],
};

const INTRO_ACTIONS: IntroAction[] = [
  { kind: 'gesture', label: '挥手打招呼', gesture: 'wave', emotion: 'happy', intensity: 0.85 },
  { kind: 'gesture', label: '比个耶', gesture: 'peace', emotion: 'playful', intensity: 0.9 },
  { kind: 'gesture', label: '害羞撩发', gesture: 'shy_hair', emotion: 'shy', intensity: 0.82 },
  { kind: 'gesture', label: '托腮思考', gesture: 'thinking_chin', emotion: 'thinking', intensity: 0.78 },
  { kind: 'gesture', label: '抚心', gesture: 'hand_on_heart', emotion: 'happy', intensity: 0.75 },
  { kind: 'gesture', label: '摊手', gesture: 'open_palms', emotion: 'playful', intensity: 0.75 },
  { kind: 'gesture', label: '捧脸害羞', gesture: 'blush', emotion: 'shy', intensity: 0.85 },
  { kind: 'gesture', label: '提裙礼', gesture: 'skirt_lift', emotion: 'shy', intensity: 0.78 },
  { kind: 'gesture', label: '指指自己', gesture: 'point_self', emotion: 'playful', intensity: 0.8 },
  { kind: 'gesture', label: '点赞', gesture: 'thumbs_up', emotion: 'happy', intensity: 0.85 },
  { kind: 'motion', label: '伸个懒腰', emotion: 'relaxed', intensity: 0.65, motion: STRETCH_MOTION },
  { kind: 'motion', label: '转个圈', emotion: 'happy', intensity: 0.82, motion: SPIN_MOTION },
  { kind: 'motion', label: '轻轻摇摆', emotion: 'playful', intensity: 0.8, motion: SWAY_MOTION },
];

function pickAction(lastIndex: number): { action: IntroAction; index: number } {
  let index = Math.floor(Math.random() * INTRO_ACTIONS.length);
  if (INTRO_ACTIONS.length > 1 && index === lastIndex) {
    index = (index + 1 + Math.floor(Math.random() * (INTRO_ACTIONS.length - 1))) % INTRO_ACTIONS.length;
  }
  return { action: INTRO_ACTIONS[index], index };
}

/**
 * Landing-page 3D preview: shows the current character's VRM model with a
 * random rotation of gestures and short body motions. Uses the same
 * AvatarEngine as the stage so VRM 0.x/1.0, lighting, cloth profile and hollow
 * garment compensation all match what the user sees after entering.
 */
export function IntroAvatarPreview({
  modelUrl,
  profileUrl,
  characterName,
  latin,
}: IntroAvatarPreviewProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const engineRef = useRef<AvatarEngine | null>(null);
  const [engineReady, setEngineReady] = useState(false);
  const [ready, setReady] = useState(false);
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const engine = new AvatarEngine(el, {
      onLoadStart: () => {
        setReady(false);
        setError(null);
        setProgress(0);
      },
      onProgress: (ratio) =>
        setProgress((prev) => Math.max(prev, Math.max(0, Math.min(1, ratio)))),
      onReady: () => {
        setReady(true);
        setError(null);
        setProgress(1);
      },
      onError: (message) => {
        setReady(false);
        setError(message || '角色模型载入失败');
      },
    });
    engineRef.current = engine;
    engine.setLevelProvider(() => 0);
    engine.setGazeFollowProvider(() => [0, 0]);
    engine.setHandsProvider(() => null);
    engine.setPresence('idle');
    // The landing preview sits directly on the page gradient (no stage panel),
    // so hide the additive aura plane to avoid a visible rectangular glow.
    engine.setAuraVisible(false);
    engine.setZoom(1.16);
    setEngineReady(true);
    return () => {
      if (engineRef.current === engine) engineRef.current = null;
      engine.dispose();
    };
  }, []);

  useEffect(() => {
    const engine = engineRef.current;
    if (!engine || !engineReady || !modelUrl) return;
    setReady(false);
    setError(null);
    setProgress(0);
    void engine.loadCharacter(modelUrl, profileUrl).catch((e) => {
      setError(e instanceof Error ? e.message : String(e));
    });
  }, [engineReady, modelUrl, profileUrl]);

  useEffect(() => {
    const engine = engineRef.current;
    if (!engine || !ready) return;
    let stopped = false;
    let timer: number | undefined;
    let lastIndex = -1;
    let turnId = 0;

    const later = (fn: () => void, ms: number) => {
      timer = window.setTimeout(fn, ms);
    };

    const step = () => {
      if (stopped) return;
      const { action, index } = pickAction(lastIndex);
      lastIndex = index;
      let durationMs: number;
      if (action.kind === 'motion') {
        engine.setControls(
          { emotion: action.emotion, intensity: action.intensity, gesture: 'relaxed' },
          ++turnId,
        );
        engine.playMotion(action.motion);
        durationMs = action.motion.duration * 1000;
      } else {
        const controls: AvatarControls = {
          emotion: action.emotion,
          intensity: action.intensity,
          gesture: action.gesture,
        };
        engine.setControls(controls, ++turnId);
        durationMs = gestureTotalDuration(action.gesture) * 1000;
      }
      later(
        () => {
          if (stopped) return;
          engine.stopMotion();
          engine.setControls(
            { emotion: 'neutral', intensity: 0.45, gesture: 'relaxed' },
            ++turnId,
          );
            later(step, 900 + Math.random() * 1400);
        },
        Math.max(1200, durationMs) + 220,
      );
    };

    later(step, 520);
    return () => {
      stopped = true;
      if (timer !== undefined) window.clearTimeout(timer);
      if (engineRef.current === engine) engine.stopMotion();
    };
  }, [ready, modelUrl]);

  return (
    <div className="intro__avatar" aria-label={`${characterName} 3D 模型预览`}>
      <div className="intro__avatar-canvas" ref={containerRef} />
      {!ready && !error && (
        <div className="intro__avatar-loading" role="status" aria-live="polite">
          <i />
          <span>
            {progress > 0.02
              ? `正在唤醒 ${characterName} ${Math.round(progress * 100)}%`
              : `正在唤醒 ${characterName}…`}
          </span>
        </div>
      )}
      {error && (
        <div className="intro__avatar-fallback" title={error}>
          <span>{latin.slice(0, 1) || 'M'}</span>
        </div>
      )}
    </div>
  );
}
