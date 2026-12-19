import { useEffect, useMemo, useState } from 'react';
import { Activity, Sparkles } from 'lucide-react';
import type { GazeFollowRef } from '../lib/useGazeFollow';
import type { AvatarControls, Gesture } from '../types';
import {
  EMOTION_EN,
  EMOTION_LABELS,
  GESTURE_LABELS,
  REST_POSE,
  clonePose,
  resolvePose,
  type PoseChannels,
} from '../avatar/poses';

interface LimbRigPanelProps {
  controls?: AvatarControls;
  updatedAt: number;
  characterName: string;
  gazeFollow?: GazeFollowRef;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function signed(v: number, digits = 1): string {
  const s = v.toFixed(digits);
  return v > 0 ? `+${s}` : s;
}

function SignedBar({
  label,
  value,
  min,
  max,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
}) {
  const zero = (0 - min) / (max - min);
  const pos = clamp((value - min) / (max - min), 0, 1);
  const left = Math.min(zero, pos) * 100;
  const width = Math.abs(pos - zero) * 100;
  return (
    <div className="mbar">
      <span className="mbar__label">{label}</span>
      <div className="mbar__track">
        <i className="mbar__zero" style={{ left: `${zero * 100}%` }} />
        <i className="mbar__fill" style={{ left: `${left}%`, width: `${Math.max(width, 0.8)}%` }} />
      </div>
      <span className="mbar__value">{signed(value)}</span>
    </div>
  );
}

function GazePad({ x, y }: { x: number; y: number }) {
  return (
    <div className="gaze-pad" aria-label={`注视方向 水平 ${x.toFixed(2)} 垂直 ${y.toFixed(2)}`}>
      <span className="gaze-pad__axis gaze-pad__axis--h" />
      <span className="gaze-pad__axis gaze-pad__axis--v" />
      <span className="gaze-pad__ring" />
      <span
        className="gaze-pad__dot"
        style={{ left: `${50 + clamp(x, -1, 1) * 42}%`, top: `${50 - clamp(y, -1, 1) * 42}%` }}
      />
    </div>
  );
}

const ARM_LEN_1 = 15;
const ARM_LEN_2 = 13.5;

function ArmGlyph({ side, arm }: { side: 'left' | 'right'; arm: [number, number, number, number] }) {
  const [raise, , spread, elbow] = arm;
  const elevation = (raise + spread * 0.55) * (Math.PI / 180);
  const upperAngle = elevation - Math.PI / 2;
  const foreAngle = upperAngle - (elbow * 0.82 * Math.PI) / 180;
  const sx = 14;
  const sy = 15;
  const ex = sx + Math.cos(upperAngle) * ARM_LEN_1;
  const ey = sy - Math.sin(upperAngle) * ARM_LEN_1;
  const hx = ex + Math.cos(foreAngle) * ARM_LEN_2;
  const hy = ey - Math.sin(foreAngle) * ARM_LEN_2;
  return (
    <svg
      className="arm-glyph"
      viewBox="0 0 52 54"
      width="52"
      height="54"
      aria-hidden="true"
      style={side === 'right' ? { transform: 'scaleX(-1)' } : undefined}
    >
      <circle cx="26" cy="28" r="23" className="arm-glyph__bg" />
      <path d={`M ${sx} ${sy} L ${ex} ${ey} L ${hx} ${hy}`} className="arm-glyph__limb" />
      <circle cx={sx} cy={sy} r="2.6" className="arm-glyph__joint" />
      <circle cx={ex} cy={ey} r="2.2" className="arm-glyph__joint" />
      <circle cx={hx} cy={hy} r="3.1" className="arm-glyph__hand" />
    </svg>
  );
}

function ArmCard({ side, arm }: { side: 'left' | 'right'; arm: [number, number, number, number] }) {
  return (
    <div className="arm-card">
      <div className="arm-card__head">
        <span className="arm-card__title">{side === 'left' ? '左臂' : '右臂'}</span>
        <span className="arm-card__en">{side === 'left' ? 'L.ARM' : 'R.ARM'}</span>
      </div>
      <div className="arm-card__body">
        <ArmGlyph side={side} arm={arm} />
        <div className="arm-card__values">
          <div>
            <em>抬</em>
            <b>{Math.round(arm[0])}°</b>
          </div>
          <div>
            <em>前</em>
            <b>{Math.round(arm[1])}°</b>
          </div>
          <div>
            <em>展</em>
            <b>{Math.round(arm[2])}°</b>
          </div>
          <div>
            <em>肘</em>
            <b>{Math.round(arm[3])}°</b>
          </div>
        </div>
      </div>
    </div>
  );
}

export function LimbRigPanel({ controls, updatedAt, characterName, gazeFollow }: LimbRigPanelProps) {
  // Camera gaze-follow is applied by AvatarEngine on top of the <ctrl> gaze;
  // sample it so the rig readout shows the effective gaze, not just ctrl.
  const [follow, setFollow] = useState<{ x: number; y: number; active: boolean }>({
    x: 0,
    y: 0,
    active: false,
  });
  useEffect(() => {
    if (!gazeFollow) {
      setFollow({ x: 0, y: 0, active: false });
      return;
    }
    const sync = () => {
      const next = {
        x: gazeFollow.current.gaze[0],
        y: gazeFollow.current.gaze[1],
        active: gazeFollow.current.active,
      };
      setFollow((prev) =>
        Math.abs(prev.x - next.x) < 0.004 &&
        Math.abs(prev.y - next.y) < 0.004 &&
        prev.active === next.active
          ? prev
          : next,
      );
    };
    sync();
    const id = window.setInterval(sync, 80);
    return () => window.clearInterval(id);
  }, [gazeFollow]);

  const resolved = useMemo(() => {
    const base = resolvePose(controls);
    base.pose.gaze = [
      clamp(base.pose.gaze[0] + follow.x, -1, 1),
      clamp(base.pose.gaze[1] + follow.y, -1, 1),
    ];
    return base;
  }, [controls, follow]);
  const pose: PoseChannels = resolved.pose;
  const hasData = (!!controls && updatedAt > 0) || follow.active;
  const gesture: Gesture = resolved.gesture;
  const gestureActive = gesture !== 'none' && gesture !== 'relaxed';

  return (
    <aside className="panel rig-panel" aria-label="肢体驱动点位">
      <div className="panel__head">
        <span className="panel__eyebrow">
          <Activity size={13} />
          LIMB RIG
        </span>
        <span className={`rig-live ${hasData ? 'is-on' : ''}`} key={updatedAt}>
          <i />
          {hasData ? '模型主动驱动' : '等待指令'}
        </span>
      </div>

      <div className="rig-hero">
        <div className="rig-hero__title">
          <h3>肢体驱动点位</h3>
          <p>{characterName} 通过控制工具/指令自主调整姿态</p>
        </div>
        <div className="rig-badges">
          <span className={`rig-badge rig-badge--emotion ${hasData ? 'is-on' : ''}`}>
            <em>{EMOTION_EN[resolved.emotion]}</em>
            {hasData ? EMOTION_LABELS[resolved.emotion] : '——'}
          </span>
          <span className={`rig-badge rig-badge--gesture ${gestureActive && hasData ? 'is-on' : ''}`}>
            <Sparkles size={12} />
            {hasData ? GESTURE_LABELS[gesture] : '——'}
          </span>
        </div>
      </div>

      <div className="rig-grid rig-grid--gaze">
        <div className="rig-cell">
          <div
            className={`rig-cell__head ${follow.active ? 'is-tracking' : ''}`}
            title={follow.active ? '摄像头人脸跟随中：控制注视 + 面部偏移' : '来自控制指令的注视方向'}
          >
            <span>
              注视
              {follow.active && <i className="track-dot" aria-label="人脸跟随中" />}
            </span>
            <b>{signed(pose.gaze[0], 1)}, {signed(pose.gaze[1], 1)}</b>
          </div>
          <GazePad x={pose.gaze[0]} y={pose.gaze[1]} />
        </div>
        <div className="rig-cell rig-cell--bars">
          <div className="rig-cell__head">
            <span>头部</span>
            <em>HEAD</em>
          </div>
          <SignedBar label="偏航" value={pose.head[0]} min={-35} max={35} />
          <SignedBar label="俯仰" value={pose.head[1]} min={-25} max={25} />
          <SignedBar label="侧倾" value={pose.head[2]} min={-25} max={25} />
        </div>
      </div>

      <div className="rig-grid rig-grid--half">
        <div className="rig-cell rig-cell--bars">
          <div className="rig-cell__head">
            <span>躯干</span>
            <em>TORSO</em>
          </div>
          <SignedBar label="扭转" value={pose.torso[0]} min={-20} max={20} />
          <SignedBar label="前倾" value={pose.torso[1]} min={-15} max={15} />
          <SignedBar label="侧倾" value={pose.torso[2]} min={-15} max={15} />
        </div>
        <div className="rig-cell rig-cell--bars">
          <div className="rig-cell__head">
            <span>腕与髋</span>
            <em>WRIST / HIPS</em>
          </div>
          <SignedBar label="左腕" value={pose.left_wrist} min={-60} max={60} />
          <SignedBar label="右腕" value={pose.right_wrist} min={-60} max={60} />
          <SignedBar label="髋摆" value={pose.hips} min={-15} max={15} />
        </div>
      </div>

      <div className="rig-arms">
        <ArmCard side="left" arm={pose.left_arm} />
        <ArmCard side="right" arm={pose.right_arm} />
      </div>

      <div className="rig-foot">
        <span className="rig-foot__dot" />
        {hasData
          ? gestureActive
            ? `当前动作：${GESTURE_LABELS[gesture]} · 表情：${EMOTION_LABELS[resolved.emotion]} · 动作结束后自然回落`
            : `表情：${EMOTION_LABELS[resolved.emotion]} · 自然站姿 · 持续呼吸与眨眼`
          : '聊一句试试，她会用表情和肢体回应你'}
      </div>
    </aside>
  );
}

export const REST_POSE_REF = REST_POSE;
export const CLONE_POSE_REF = clonePose;
