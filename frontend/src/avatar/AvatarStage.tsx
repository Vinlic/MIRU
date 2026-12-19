import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { AvatarControls, AvatarMotion, HandTrackingFrame, PropAnimation, PropInstance, Vec3 } from '../types';
import { AvatarEngine, type Presence, type PropTransformMode } from './AvatarEngine';
import type { ClothPartInfo, ClothTearEvent } from './clothSim';
import { OrbitGizmo, ORBIT_PITCH_MAX, ORBIT_PITCH_MIN } from '../components/OrbitGizmo';
import { PropTransformBar } from '../components/PropTransformBar';

interface AvatarStageProps {
  modelUrl: string;
  profileUrl?: string;
  characterName: string;
  controls?: AvatarControls;
  controlsTurnId: number;
  presence: Presence;
  getLevel: () => number;
  getGazeFollow?: () => [number, number];
  getHands?: () => HandTrackingFrame | null;
  onStageTouchStart?: (mode: 'hands' | 'mouse') => void;
  /** Latest full-body motion payload (seq changes for each new motion). */
  motion?: { seq: number; data: AvatarMotion } | null;
  /** Props placed on the 3D stage + their animation sequences. */
  propInstances?: PropInstance[];
  propAnimations?: PropAnimation[];
  /** Manual stage-edit commit from clicking/dragging a prop or its gizmo. */
  onPropTransformCommit?: (
    propId: string,
    transform: { position: Vec3; rotation: Vec3; scale: number },
  ) => void;
  onClothState?: (parts: ClothPartInfo[]) => void;
  onClothTear?: (events: ClothTearEvent[]) => void;
}

interface LoadState {
  loading: boolean;
  progress: number;
  error: string | null;
}

export function AvatarStage({
  modelUrl,
  profileUrl,
  characterName,
  controls,
  controlsTurnId,
  presence,
  getLevel,
  getGazeFollow,
  getHands,
  onStageTouchStart,
  motion,
  propInstances,
  propAnimations,
  onPropTransformCommit,
  onClothState,
  onClothTear,
}: AvatarStageProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const engineRef = useRef<AvatarEngine | null>(null);
  const [load, setLoad] = useState<LoadState>({ loading: true, progress: 0, error: null });
  const [retryNonce, setRetryNonce] = useState(0);
  const [orbit, setOrbit] = useState({ yaw: 0, pitch: 0 });
  const [stageHost, setStageHost] = useState<HTMLElement | null>(null);
  const [activeMotion, setActiveMotion] = useState<{
    active: boolean;
    loop: boolean;
    label: string | null;
  } | null>(null);
  const [selectedPropId, setSelectedPropId] = useState<string | null>(null);
  const [propMode, setPropMode] = useState<PropTransformMode>('translate');

  const latest = useRef({
    controls,
    controlsTurnId,
    presence,
    getLevel,
    getGazeFollow,
    getHands,
    onStageTouchStart,
    onPropTransformCommit,
    onClothState,
    onClothTear,
  });
  latest.current = {
    controls,
    controlsTurnId,
    presence,
    getLevel,
    getGazeFollow,
    getHands,
    onStageTouchStart,
    onPropTransformCommit,
    onClothState,
    onClothTear,
  };

  useEffect(() => {
    const host = containerRef.current?.closest('.stage');
    if (host instanceof HTMLElement) setStageHost(host);
  }, []);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const engine = new AvatarEngine(el, {
      onLoadStart: () => setLoad({ loading: true, progress: 0, error: null }),
      onProgress: (ratio) =>
        setLoad((prev) => (prev.loading ? { ...prev, progress: Math.max(prev.progress, ratio) } : prev)),
      onReady: () => {
        setLoad({ loading: false, progress: 1, error: null });
        const l = latest.current;
        engine.setLevelProvider(() => latest.current.getLevel());
        engine.setPresence(l.presence);
        engine.setControls(l.controls, l.controlsTurnId);
      },
      onError: (message) => setLoad({ loading: false, progress: 0, error: message }),
      onTouchStart: (mode) => latest.current.onStageTouchStart?.(mode),
      onMotionChange: (state) => setActiveMotion(state),
      onClothState: (parts) => latest.current.onClothState?.(parts),
      onClothTear: (events) => latest.current.onClothTear?.(events),
      onPropSelect: (propId) => setSelectedPropId(propId),
      onPropTransformCommit: (propId, transform) =>
        latest.current.onPropTransformCommit?.(propId, transform),
    });
    engineRef.current = engine;
    (window as unknown as { __MIRU_ENGINE__?: AvatarEngine }).__MIRU_ENGINE__ = engine;
    engine.setLevelProvider(() => latest.current.getLevel());
    engine.setGazeFollowProvider(() => latest.current.getGazeFollow?.() ?? [0, 0]);
    engine.setHandsProvider(() => latest.current.getHands?.() ?? null);
    return () => {
      engineRef.current = null;
      engine.dispose();
    };
  }, []);

  useEffect(() => {
    const engine = engineRef.current;
    if (!engine) return;
    setOrbit({ yaw: 0, pitch: 0 });
    void engine.loadCharacter(modelUrl, profileUrl);
    // retryNonce lets the user reload the same model after an error.
  }, [modelUrl, profileUrl, retryNonce]);

  const handleOrbitChange = (yaw: number, pitch: number) => {
    const clampedPitch = Math.max(ORBIT_PITCH_MIN, Math.min(ORBIT_PITCH_MAX, pitch));
    setOrbit({ yaw, pitch: clampedPitch });
    engineRef.current?.setOrbit(yaw, clampedPitch);
  };

  const handleOrbitReset = () => {
    setOrbit({ yaw: 0, pitch: 0 });
    engineRef.current?.resetOrbit();
  };

  useEffect(() => {
    engineRef.current?.setControls(controls, controlsTurnId);
  }, [controls, controlsTurnId]);

  useEffect(() => {
    if (motion) engineRef.current?.playMotion(motion.data);
  }, [motion]);

  useEffect(() => {
    engineRef.current?.setProps(propInstances || [], propAnimations || []);
  }, [propInstances, propAnimations]);

  useEffect(() => {
    engineRef.current?.setPropMode(propMode);
  }, [propMode]);

  useEffect(() => {
    if (!selectedPropId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        engineRef.current?.selectProp(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selectedPropId]);

  const handlePropModeChange = (mode: PropTransformMode) => {
    setPropMode(mode);
    engineRef.current?.setPropMode(mode);
  };

  const handlePropReset = () => {
    engineRef.current?.resetSelectedProp();
  };

  const handlePropDeselect = () => {
    engineRef.current?.selectProp(null);
  };

  const selectedPropTitle = selectedPropId
    ? (propInstances || []).find((p) => p.id === selectedPropId)?.title || '道具'
    : '';

  useEffect(() => {
    engineRef.current?.setPresence(presence);
  }, [presence]);

  return (
    <>
    <div className="avatar-stage">
      <div className="avatar-canvas" ref={containerRef} />
      {load.loading && (
        <div className="avatar-loading" role="status" aria-live="polite">
          <div className="avatar-loading__ring">
            <span style={{ transform: `rotate(${load.progress * 360}deg)` }} />
          </div>
          <div className="avatar-loading__title">正在唤醒 {characterName}</div>
          <div className="avatar-loading__bar">
            <i style={{ width: `${Math.max(6, Math.round(load.progress * 100))}%` }} />
          </div>
          <div className="avatar-loading__hint">
            {load.progress > 0.02 ? `载入角色模型 ${Math.round(load.progress * 100)}%` : '载入角色模型…'}
          </div>
        </div>
      )}
      {load.error && (
        <div className="avatar-error" role="alert">
          <div className="avatar-error__title">角色模型没能醒来</div>
          <div className="avatar-error__detail">{load.error}</div>
          <button type="button" className="btn-soft" onClick={() => setRetryNonce((n) => n + 1)}>
            重新载入
          </button>
        </div>
      )}
    </div>
    {stageHost &&
      createPortal(
        <>
          <OrbitGizmo yaw={orbit.yaw} pitch={orbit.pitch} onChange={handleOrbitChange} onReset={handleOrbitReset} />
          {selectedPropId ? (
            <PropTransformBar
              title={selectedPropTitle}
              mode={propMode}
              onModeChange={handlePropModeChange}
              onReset={handlePropReset}
              onClose={handlePropDeselect}
            />
          ) : (
            (propInstances || []).length > 0 && (
              <div className="prop-select-hint" role="note">
                点击舞台上的道具，可拖动调整位置 / 方向 / 大小
              </div>
            )
          )}
          {activeMotion?.active && activeMotion.loop && (
            <button
              type="button"
              className="motion-stop"
              title="停止并删除当前循环/往复动画"
              onClick={() => engineRef.current?.stopMotion()}
            >
              <span className="motion-stop__dot" aria-hidden="true" />
              停止动画{activeMotion.label ? ` · ${activeMotion.label}` : ''}
            </button>
          )}
        </>,
        stageHost,
      )}
    </>
  );
}
