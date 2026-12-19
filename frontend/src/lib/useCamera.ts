import { useCallback, useEffect, useRef, useState } from 'react';

export interface CameraController {
  videoRef: React.RefObject<HTMLVideoElement | null>;
  active: boolean;
  starting: boolean;
  error: string | null;
  start: () => Promise<boolean>;
  stop: () => void;
  capture: (maxEdge?: number, quality?: number) => string | null;
  isReady: () => boolean;
}

function cameraErrorMessage(e: unknown): string {
  const err = e as { name?: string; message?: string };
  switch (err?.name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
      return '摄像头权限被拒绝，请在浏览器地址栏允许访问后重试';
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return '没有检测到摄像头设备';
    case 'NotReadableError':
    case 'TrackStartError':
      return '摄像头正被其他应用占用，请关闭后重试';
    case 'OverconstrainedError':
      return '摄像头不支持当前分辨率，请重试';
    case 'SecurityError':
      return '摄像头只能在 localhost 或 HTTPS 页面中使用';
    default:
      return `无法打开摄像头：${err?.message || '未知错误'}`;
  }
}

export function useCamera(): CameraController {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const [active, setActive] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const attach = useCallback(() => {
    const v = videoRef.current;
    const s = streamRef.current;
    if (v && s && v.srcObject !== s) {
      v.srcObject = s;
      v.muted = true;
      v.playsInline = true;
      v.play().catch(() => undefined);
    }
  }, []);

  useEffect(() => {
    if (active) {
      attach();
      const t = window.setTimeout(attach, 60);
      return () => window.clearTimeout(t);
    }
  }, [active, attach]);

  const start = useCallback(async (): Promise<boolean> => {
    if (streamRef.current && streamRef.current.active) {
      attach();
      setActive(true);
      return true;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      setError('当前浏览器不支持摄像头访问');
      return false;
    }
    setStarting(true);
    setError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: 1280 },
          height: { ideal: 720 },
          frameRate: { ideal: 30, max: 30 },
          facingMode: 'user',
        },
        audio: false,
      });
      streamRef.current = stream;
      setActive(true);
      attach();
      const t1 = window.setTimeout(attach, 30);
      const t2 = window.setTimeout(attach, 150);
      window.setTimeout(() => {
        window.clearTimeout(t1);
        window.clearTimeout(t2);
      }, 400);
      return true;
    } catch (e) {
      setError(cameraErrorMessage(e));
      return false;
    } finally {
      setStarting(false);
    }
  }, [attach]);

  const stop = useCallback(() => {
    const s = streamRef.current;
    if (s) {
      for (const t of s.getTracks()) t.stop();
    }
    streamRef.current = null;
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setActive(false);
  }, []);

  useEffect(() => () => {
    const s = streamRef.current;
    if (s) for (const t of s.getTracks()) t.stop();
    streamRef.current = null;
  }, []);

  const isReady = useCallback((): boolean => {
    const v = videoRef.current;
    return !!(v && streamRef.current?.active && v.readyState >= 2 && v.videoWidth > 0);
  }, []);

  const capture = useCallback((maxEdge = 768, quality = 0.86): string | null => {
    const v = videoRef.current;
    if (!v || !streamRef.current?.active || v.readyState < 2 || !v.videoWidth || !v.videoHeight) {
      return null;
    }
    const w = v.videoWidth;
    const h = v.videoHeight;
    const scale = Math.min(1, maxEdge / Math.max(w, h));
    const cw = Math.max(1, Math.round(w * scale));
    const ch = Math.max(1, Math.round(h * scale));
    const canvas = document.createElement('canvas');
    canvas.width = cw;
    canvas.height = ch;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    // Capture the real (un-mirrored) scene; mirroring is only a preview effect.
    ctx.drawImage(v, 0, 0, cw, ch);
    try {
      return canvas.toDataURL('image/jpeg', quality);
    } catch {
      return null;
    }
  }, []);

  return { videoRef, active, starting, error, start, stop, capture, isReady };
}
