import { useEffect, useRef, useState } from 'react';
import type { HandTrackingFrame, TrackedHand } from '../types';
import type { CameraController } from './useCamera';

/**
 * Camera-driven hand tracking (MediaPipe Hand Landmarker, local WASM + task).
 *
 * The heavy landmarker runs inside a Web Worker (handWorker.ts) so its
 * synchronous inference never blocks the main thread / WebGL loop. This hook
 * grabs camera frames as ImageBitmaps (~30 fps, one frame in flight) and
 * stitches the returned 21-point hands into `frameRef`, which AvatarEngine
 * polls every animation frame through a provider. React state only updates on
 * status / hand-count changes.
 */
export type HandTrackingStatus = 'off' | 'waiting' | 'loading' | 'ready' | 'error';

export interface HandTrackingController {
  enabled: boolean;
  status: HandTrackingStatus;
  error: string | null;
  /** Number of hands currently tracked (0..2). */
  count: number;
  frameRef: React.RefObject<HandTrackingFrame>;
}

const DETECT_MIN_INTERVAL_MS = 24; // send at most ~40 frames/s to the worker
const HOLD_MS = 90; // bridge short single-frame dropouts
const EMPTY_FRAME: HandTrackingFrame = { ts: 0, hands: [] };

function friendlyError(e: unknown): string {
  const msg = typeof e === 'string' ? e : e instanceof Error ? e.message : String(e);
  return `手部模型加载失败：${msg || '未知错误'}`;
}

interface RawHand {
  handedness: string;
  score: number;
  landmarks: { x: number; y: number; z: number }[];
  world: { x: number; y: number; z: number }[];
}

export function useHandTracking(camera: CameraController, enabled: boolean): HandTrackingController {
  const cameraRef = useRef(camera);
  cameraRef.current = camera;
  const frameRef = useRef<HandTrackingFrame>(EMPTY_FRAME);
  const [status, setStatus] = useState<HandTrackingStatus>('off');
  const [error, setError] = useState<string | null>(null);
  const [count, setCount] = useState(0);

  useEffect(() => {
    if (!enabled) {
      frameRef.current = EMPTY_FRAME;
      setStatus('off');
      setError(null);
      setCount(0);
      return;
    }
    if (!camera.active) {
      frameRef.current = EMPTY_FRAME;
      setStatus('waiting');
      setError(null);
      setCount(0);
      return;
    }

    let cancelled = false;
    let raf: number | null = null;
    let worker: Worker | null = null;
    let workerReady = false;
    let inFlight = false;
    let lastVideoTime = -1;
    let lastSent = 0;
    let msgId = 0;
    let lastCount = 0;
    const live = new Map<'left' | 'right', TrackedHand>();
    const lastSeen = new Map<'left' | 'right', number>();

    setStatus('loading');
    setError(null);
    setCount(0);
    frameRef.current = EMPTY_FRAME;

    const publishHands = (now: number, detected: RawHand[]) => {
      const usedSlots = new Set<'left' | 'right'>();
      for (const d of detected) {
        if (!d || !Array.isArray(d.landmarks) || d.landmarks.length < 21) continue;
        if (!Array.isArray(d.world) || d.world.length < 21) continue;
        const handedness = d.handedness === 'Left' ? 'Left' : d.handedness === 'Right' ? 'Right' : 'Right';
        let slot: 'left' | 'right' = handedness === 'Left' ? 'left' : 'right';
        if (usedSlots.has(slot)) slot = slot === 'left' ? 'right' : 'left';
        if (usedSlots.has(slot)) continue;
        usedSlots.add(slot);
        live.set(slot, {
          slot,
          handedness,
          score: d.score,
          landmarks: d.landmarks,
          world: d.world,
          updatedAt: now,
        });
        lastSeen.set(slot, now);
      }
      const hands: TrackedHand[] = [];
      for (const slot of ['left', 'right'] as const) {
        const h = live.get(slot);
        if (!h) continue;
        if (usedSlots.has(slot)) {
          hands.push(h);
        } else if (now - (lastSeen.get(slot) ?? -Infinity) < HOLD_MS) {
          // Keep the last pose briefly so a one-frame dropout doesn't flicker.
          hands.push(h);
        } else {
          live.delete(slot);
          lastSeen.delete(slot);
        }
      }
      frameRef.current = { ts: now, hands };
      const nextCount = hands.length;
      if (nextCount !== lastCount) {
        lastCount = nextCount;
        setCount(nextCount);
      }
    };

    const tick = (now: number) => {
      if (cancelled) return;
      raf = requestAnimationFrame(tick);
      if (!worker || !workerReady || inFlight) return;
      const cam = cameraRef.current;
      const video = cam?.videoRef.current;
      if (!cam?.active || !video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
      if (video.currentTime === lastVideoTime) return;
      if (now - lastSent < DETECT_MIN_INTERVAL_MS) return;
      lastVideoTime = video.currentTime;
      lastSent = now;
      inFlight = true;
      const id = ++msgId;
      const ts = now;
      // Downscale the camera frame before sending it to the worker: MediaPipe
      // resizes internally anyway, and a 512px frame transfers/preprocesses
      // much faster (lower latency + higher tracking fps) with identical
      // normalized landmarks.
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      const scale = Math.min(1, 512 / Math.max(vw, vh));
      const rw = Math.max(2, Math.round(vw * scale));
      const rh = Math.max(2, Math.round(vh * scale));
      createImageBitmap(video, { resizeWidth: rw, resizeHeight: rh, resizeQuality: 'low' })
        .then((bitmap) => {
          if (cancelled || !worker) {
            bitmap.close();
            inFlight = false;
            return;
          }
          worker.postMessage({ type: 'detect', id, ts, bitmap }, [bitmap]);
        })
        .catch((e) => {
          inFlight = false;
          console.warn('[hands] frame grab failed', e);
        });
    };

    const onWorkerMessage = (ev: MessageEvent) => {
      if (cancelled) return;
      const msg = ev.data as {
        type?: string;
        message?: string;
        hands?: RawHand[];
      };
      if (!msg) return;
      if (msg.type === 'ready') {
        workerReady = true;
        setStatus('ready');
      } else if (msg.type === 'error') {
        setError(friendlyError(msg.message));
        setStatus('error');
      } else if (msg.type === 'detect-error') {
        inFlight = false;
        console.warn('[hands] detect failed', msg.message);
      } else if (msg.type === 'result') {
        inFlight = false;
        publishHands(performance.now(), msg.hands || []);
      }
    };

    try {
      worker = new Worker(new URL('./handWorker.ts', import.meta.url), { type: 'module' });
      worker.onmessage = onWorkerMessage;
      worker.onerror = (ev) => {
        if (cancelled) return;
        console.warn('[hands] 手部追踪 Worker 错误', ev.message);
        setError(friendlyError(ev.message || 'Worker 错误'));
        setStatus('error');
      };
      const base = import.meta.env.BASE_URL || '/';
      worker.postMessage({
        type: 'init',
        wasmPath: `${base}hand/wasm`,
        modelPath: `${base}hand/hand_landmarker.task`,
      });
      raf = requestAnimationFrame(tick);
    } catch (e) {
      console.warn('[hands] 手部追踪不可用', e);
      setError(friendlyError(e));
      setStatus('error');
    }

    return () => {
      cancelled = true;
      if (raf !== null) cancelAnimationFrame(raf);
      if (worker) {
        worker.onmessage = null;
        worker.onerror = null;
        worker.terminate();
        worker = null;
      }
      live.clear();
      lastSeen.clear();
      frameRef.current = EMPTY_FRAME;
    };
  }, [enabled, camera.active]);

  return { enabled, status, error, count, frameRef };
}
