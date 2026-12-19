import { useEffect, useRef } from 'react';
import type { FaceDetection, FaceDetector } from 'momo-ultra-light-fast-generic-face-detector';
import type { CameraController } from './useCamera';

/**
 * Camera-driven gaze following.
 *
 * While the camera is on, a lightweight local face detector — momo's
 * UltraFace slim-320 compiled to NCNN WebAssembly (~2.85 MB total, served
 * locally from /momo) — locates the user's FACE in the raw (un-mirrored)
 * video frame ~12 times per second. The face box center becomes the gaze
 * anchor; its offset from the frame center is mapped to a gaze offset in
 * [-1, 1]. The value is read each animation frame by AvatarEngine and added
 * on top of the model's <ctrl> gaze, so the avatar keeps following <ctrl>
 * while her eyes also track the face.
 *
 * Sign convention (matches the ctrl protocol):
 *   +x = look toward the right side of the screen (user's right / raw-image left)
 *   +y = look up (raw-image top)
 */
export interface GazeFollowTarget {
  gaze: [number, number];
  /** True while a face is being tracked (or held briefly after loss). */
  active: boolean;
}

export interface GazeFollowRef {
  current: GazeFollowTarget;
}

const DETECT_INTERVAL_MS = 80;
const MIN_SCORE = 0.6;
const SMOOTHING = 0.35;
const RECENTER_RATE = 0.08;
const LOST_HOLD_MS = 900;
const DEADZONE = 0.035;
const GAIN_X = 1.0;
const GAIN_Y = 0.85;
// Downscaled inference frame width; UltraFace slim-320 runs on tiny inputs.
const INPUT_WIDTH = 320;

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function applyDeadzone(v: number, dz: number): number {
  const a = Math.abs(v);
  if (a <= dz) return 0;
  const scaled = (a - dz) / (1 - dz);
  return Math.sign(v) * Math.min(1, scaled);
}

function pickFace(detections: readonly FaceDetection[]): FaceDetection | null {
  let best: FaceDetection | null = null;
  let bestWeight = 0;
  for (const det of detections) {
    if (det.score < MIN_SCORE) continue;
    const weight = det.score * Math.sqrt(Math.max(1, det.box.width * det.box.height));
    if (weight > bestWeight) {
      bestWeight = weight;
      best = det;
    }
  }
  return best;
}

export function useGazeFollow(camera: CameraController): GazeFollowRef {
  const targetRef = useRef<GazeFollowTarget>({ gaze: [0, 0], active: false });
  const cameraRef = useRef(camera);
  cameraRef.current = camera;

  useEffect(() => {
    if (!camera.active) {
      targetRef.current.gaze = [0, 0];
      targetRef.current.active = false;
      return;
    }
    let cancelled = false;
    let timer: number | null = null;
    let detector: FaceDetector | null = null;
    let busy = false;
    let lastSeenAt = 0;
    let canvas: HTMLCanvasElement | null = null;
    let ctx: CanvasRenderingContext2D | null = null;
    const smooth: [number, number] = [0, 0];

    const updateFollow = (cx: number, cy: number, now: number) => {
      // The video element is un-mirrored: the user moving to their right
      // (screen-right) appears on the left of the raw frame, so flip both axes.
      const gx = applyDeadzone(clamp((0.5 - cx) * 2 * GAIN_X, -1, 1), DEADZONE);
      const gy = applyDeadzone(clamp((0.5 - cy) * 2 * GAIN_Y, -1, 1), DEADZONE);
      smooth[0] += (gx - smooth[0]) * SMOOTHING;
      smooth[1] += (gy - smooth[1]) * SMOOTHING;
      lastSeenAt = now;
      targetRef.current.gaze = [smooth[0], smooth[1]];
      targetRef.current.active = true;
    };

    const tick = () => {
      if (cancelled || !detector || busy) return;
      const cam = cameraRef.current;
      const video = cam?.videoRef.current;
      if (!cam?.active || !video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) {
        return;
      }
      const now = performance.now();
      const vw = video.videoWidth;
      const vh = video.videoHeight;
      const cw = INPUT_WIDTH;
      const ch = Math.max(1, Math.round((INPUT_WIDTH * vh) / vw));
      if (!canvas) {
        canvas = document.createElement('canvas');
        canvas.width = cw;
        canvas.height = ch;
        ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) return;
      }
      if (canvas.width !== cw || canvas.height !== ch) {
        canvas.width = cw;
        canvas.height = ch;
      }
      ctx!.drawImage(video, 0, 0, cw, ch);
      const imageData = ctx!.getImageData(0, 0, cw, ch);
      busy = true;
      detector
        .detect(imageData, { scoreThreshold: MIN_SCORE, maxFaces: 8 })
        .then((detections) => {
          if (cancelled) return;
          const best = pickFace(detections);
          if (best) {
            const cx = (best.box.x + best.box.width / 2) / cw;
            const cy = (best.box.y + best.box.height / 2) / ch;
            updateFollow(cx, cy, performance.now());
          } else if (now - lastSeenAt > LOST_HOLD_MS) {
            // Keep the last target briefly, then drift back to the ctrl gaze.
            smooth[0] += (0 - smooth[0]) * RECENTER_RATE;
            smooth[1] += (0 - smooth[1]) * RECENTER_RATE;
            targetRef.current.gaze = [smooth[0], smooth[1]];
            targetRef.current.active = false;
          } else if (now - lastSeenAt > 0) {
            targetRef.current.active = false;
          }
        })
        .catch(() => undefined)
        .finally(() => {
          busy = false;
        });
    };

    const start = async () => {
      try {
        const { createFaceDetector } = await import(
          'momo-ultra-light-fast-generic-face-detector'
        );
        if (cancelled) return;
        const created = await createFaceDetector({
          scoreThreshold: MIN_SCORE,
          maxFaces: 8,
        });
        if (cancelled) {
          created.dispose();
          return;
        }
        detector = created;
        timer = window.setInterval(tick, DETECT_INTERVAL_MS);
      } catch (e) {
        console.warn('[gaze] 人脸跟随不可用，已退回仅 ctrl 注视', e);
      }
    };
    void start();

    return () => {
      cancelled = true;
      if (timer !== null) window.clearInterval(timer);
      if (detector) {
        try {
          detector.dispose();
        } catch {
          /* ignore */
        }
        detector = null;
      }
      canvas = null;
      ctx = null;
      targetRef.current.gaze = [0, 0];
      targetRef.current.active = false;
    };
  }, [camera.active]);

  return targetRef;
}
