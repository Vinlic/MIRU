import { useMemo, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent, KeyboardEvent as ReactKeyboardEvent } from 'react';

interface OrbitGizmoProps {
  yaw: number;
  pitch: number;
  onChange: (yaw: number, pitch: number) => void;
  onReset: () => void;
}

import { ORBIT_PITCH_MAX, ORBIT_PITCH_MIN } from '../avatar/AvatarEngine';

export { ORBIT_PITCH_MAX, ORBIT_PITCH_MIN };

const DEG = Math.PI / 180;
const CX = 50;
const CY = 50;
const R = 30; // screen radius of the unit sphere

function clampPitch(p: number): number {
  return Math.max(ORBIT_PITCH_MIN, Math.min(ORBIT_PITCH_MAX, p));
}

interface Projected {
  x: number;
  y: number;
  depth: number;
}

/** Orthographic camera basis for the gizmo at the given yaw/pitch (radians). */
function basis(yaw: number, pitch: number) {
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);
  // Direction from the character toward the viewing camera (matches AvatarEngine).
  const camDir = [sy * cp, sp, cy * cp] as const;
  const right = [cy, 0, -sy] as const;
  const up = [-sp * sy, cp, -sp * cy] as const;
  return { camDir, right, up };
}

function project(p: readonly [number, number, number], b: ReturnType<typeof basis>): Projected {
  const x = p[0] * b.right[0] + p[1] * b.right[1] + p[2] * b.right[2];
  const y = p[0] * b.up[0] + p[1] * b.up[1] + p[2] * b.up[2];
  const depth = p[0] * b.camDir[0] + p[1] * b.camDir[1] + p[2] * b.camDir[2];
  return { x: CX + x * R, y: CY - y * R, depth };
}

/** Split a projected closed loop into front-facing and back-facing path segments. */
function splitLoop(points: Projected[]): { front: string; back: string } {
  let front = '';
  let back = '';
  const n = points.length;
  for (let i = 0; i < n; i++) {
    const a = points[i];
    const c = points[(i + 1) % n];
    const midDepth = (a.depth + c.depth) / 2;
    const seg = `M${a.x.toFixed(2)} ${a.y.toFixed(2)}L${c.x.toFixed(2)} ${c.y.toFixed(2)}`;
    if (midDepth >= 0) front += seg;
    else back += seg;
  }
  return { front, back };
}

function circlePoints(gen: (theta: number) => [number, number, number], b: ReturnType<typeof basis>): Projected[] {
  const pts: Projected[] = [];
  const steps = 48;
  for (let i = 0; i < steps; i++) {
    const theta = (i / steps) * Math.PI * 2;
    pts.push(project(gen(theta), b));
  }
  return pts;
}

const AXES: { key: 'x' | 'y' | 'z'; dir: [number, number, number]; color: string; label: string }[] = [
  { key: 'x', dir: [1, 0, 0], color: '#ff8098', label: 'X' },
  { key: 'y', dir: [0, 1, 0], color: '#7fe0b8', label: 'Y' },
  { key: 'z', dir: [0, 0, 1], color: '#b39cff', label: 'Z' },
];

export function OrbitGizmo({ yaw, pitch, onChange, onReset }: OrbitGizmoProps) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{ pointerId: number; lastX: number; lastY: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const latest = useRef({ yaw, pitch });
  latest.current = { yaw, pitch };

  const geometry = useMemo(() => {
    const b = basis(yaw * DEG, pitch * DEG);
    const equator = splitLoop(circlePoints((t) => [Math.cos(t), 0, Math.sin(t)], b));
    const meridianXY = splitLoop(circlePoints((t) => [Math.cos(t), Math.sin(t), 0], b));
    const meridianYZ = splitLoop(circlePoints((t) => [0, Math.cos(t), Math.sin(t)], b));
    const axes = AXES.map((axis) => ({ ...axis, p: project(axis.dir, b) })).sort((a, c) => a.p.depth - c.p.depth);
    return { equator, meridianXY, meridianYZ, axes };
  }, [yaw, pitch]);

  const wrapYaw = ((((yaw + 180) % 360) + 360) % 360) - 180;
  const rotated = Math.abs(wrapYaw) > 0.5 || Math.abs(pitch) > 0.5;

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    wrapRef.current?.setPointerCapture(e.pointerId);
    dragRef.current = { pointerId: e.pointerId, lastX: e.clientX, lastY: e.clientY };
    setDragging(true);
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    const dx = e.clientX - drag.lastX;
    const dy = e.clientY - drag.lastY;
    if (dx === 0 && dy === 0) return;
    drag.lastX = e.clientX;
    drag.lastY = e.clientY;
    // ~425px horizontal drag = one full turn; vertical tilts the camera.
    const nextYaw = latest.current.yaw + dx * 0.85;
    const nextPitch = clampPitch(latest.current.pitch + dy * 0.5);
    latest.current = { yaw: nextYaw, pitch: nextPitch };
    onChange(nextYaw, nextPitch);
  };

  const endDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragRef.current = null;
    if (wrapRef.current?.hasPointerCapture(e.pointerId)) {
      wrapRef.current.releasePointerCapture(e.pointerId);
    }
    setDragging(false);
  };

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    let handled = true;
    if (e.key === 'ArrowLeft') onChange(latest.current.yaw - 15, latest.current.pitch);
    else if (e.key === 'ArrowRight') onChange(latest.current.yaw + 15, latest.current.pitch);
    else if (e.key === 'ArrowUp') onChange(latest.current.yaw, clampPitch(latest.current.pitch + 8));
    else if (e.key === 'ArrowDown') onChange(latest.current.yaw, clampPitch(latest.current.pitch - 8));
    else if (e.key === 'Home' || e.key === '0') onReset();
    else handled = false;
    if (handled) e.preventDefault();
  };

  return (
    <div
      ref={wrapRef}
      className={`orbit-gizmo${dragging ? ' is-dragging' : ''}${rotated ? ' is-rotated' : ''}`}
      role="application"
      tabIndex={0}
      aria-label="3D 视角坐标球：按住拖动旋转角色视角，双击复位。也可以使用方向键旋转，Home 键复位。"
      title={`按住拖动旋转视角 · 双击复位（水平 ${Math.round(wrapYaw)}° / 俯仰 ${Math.round(pitch)}°）`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={endDrag}
      onDoubleClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onReset();
      }}
      onKeyDown={onKeyDown}
    >
      <span className="orbit-gizmo__ring" aria-hidden="true" />
      <svg className="orbit-gizmo__svg" viewBox="0 0 100 100" aria-hidden="true">
        <circle cx={CX} cy={CY} r={34} className="orbit-gizmo__sphere" />
        <g className="orbit-gizmo__globe-back">
          <path d={geometry.equator.back} />
          <path d={geometry.meridianXY.back} />
          <path d={geometry.meridianYZ.back} />
        </g>
        <g className="orbit-gizmo__globe-front">
          <path d={geometry.equator.front} />
          <path d={geometry.meridianXY.front} />
          <path d={geometry.meridianYZ.front} />
        </g>
        {geometry.axes.map((axis) => {
          const front = axis.p.depth >= 0;
          const opacity = front ? 1 : 0.42;
          return (
            <g key={axis.key} opacity={opacity}>
              <line
                x1={CX}
                y1={CY}
                x2={axis.p.x}
                y2={axis.p.y}
                stroke={axis.color}
                strokeWidth={front ? 2.3 : 1.6}
                strokeLinecap="round"
                strokeDasharray={front ? undefined : '2.5 2.5'}
              />
              <circle
                cx={axis.p.x}
                cy={axis.p.y}
                r={front ? 5.2 : 4.2}
                fill={axis.color}
                stroke="rgba(255,255,255,0.55)"
                strokeWidth={0.7}
              />
              <text
                x={axis.p.x}
                y={axis.p.y + 1.9}
                textAnchor="middle"
                fontSize={6.2}
                fontWeight={700}
                fill="rgba(20,14,30,0.78)"
              >
                {axis.label}
              </text>
            </g>
          );
        })}
        <circle cx={CX} cy={CY} r={2.2} className="orbit-gizmo__hub" />
      </svg>
      {rotated && (
        <button
          type="button"
          className="orbit-gizmo__reset"
          title="视角复位（双击球也可复位）"
          aria-label="视角复位"
          onPointerDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            onReset();
          }}
        >
          <svg viewBox="0 0 24 24" width="12" height="12" aria-hidden="true">
            <path
              d="M4 12a8 8 0 1 0 2.6-5.9L4 8.6M4 4v4.6h4.6"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>
      )}
    </div>
  );
}
