import { useCallback, useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';

export interface ScreenShareController {
  videoRef: RefObject<HTMLVideoElement | null>;
  active: boolean;
  starting: boolean;
  error: string | null;
  start: () => Promise<boolean>;
  stop: () => void;
  capture: (maxEdge?: number, quality?: number) => string | null;
  isReady: () => boolean;
}

function screenErrorMessage(e: unknown): string {
  const err = e as { name?: string; message?: string };
  switch (err?.name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
    case 'AbortError':
      return '已取消屏幕分享，或未授予共享权限';
    case 'NotFoundError':
    case 'NotReadableError':
      return '没有可共享的屏幕内容，或系统阻止了屏幕录制';
    case 'SecurityError':
      return '屏幕分享只能在 localhost 或 HTTPS 页面中使用';
    case 'TypeError':
      return '当前浏览器不支持屏幕分享';
    default:
      return `无法开始屏幕分享：${err?.message || '未知错误'}`;
  }
}

/** Screen / window / tab sharing via getDisplayMedia. */
export function useScreenShare(): ScreenShareController {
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
      const t = window.setTimeout(attach, 80);
      return () => window.clearTimeout(t);
    }
  }, [active, attach]);

  const start = useCallback(async (): Promise<boolean> => {
    if (!navigator.mediaDevices?.getDisplayMedia) {
      setError('当前浏览器不支持屏幕分享（需要桌面版 Chrome / Edge / Safari）');
      return false;
    }
    if (streamRef.current && streamRef.current.active) {
      attach();
      setActive(true);
      return true;
    }
    setStarting(true);
    setError(null);
    try {
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getDisplayMedia({
          video: { frameRate: { ideal: 10, max: 15 } },
          audio: false,
        });
      } catch (e) {
        const name = (e as { name?: string })?.name;
        if (name === 'OverconstrainedError' || name === 'TypeError') {
          stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
        } else {
          throw e;
        }
      }
      streamRef.current = stream;
      setActive(true);
      attach();
      const t1 = window.setTimeout(attach, 40);
      const t2 = window.setTimeout(attach, 180);
      window.setTimeout(() => {
        window.clearTimeout(t1);
        window.clearTimeout(t2);
      }, 450);
      for (const track of stream.getVideoTracks()) {
        track.onended = () => {
          // User stopped sharing from the browser's own floating bar.
          if (streamRef.current === stream) {
            streamRef.current = null;
            if (videoRef.current) videoRef.current.srcObject = null;
            setActive(false);
          }
        };
      }
      return true;
    } catch (e) {
      setError(screenErrorMessage(e));
      return false;
    } finally {
      setStarting(false);
    }
  }, [attach]);

  const stop = useCallback(() => {
    const s = streamRef.current;
    streamRef.current = null;
    if (s) {
      for (const t of s.getTracks()) {
        t.onended = null;
        t.stop();
      }
    }
    if (videoRef.current) videoRef.current.srcObject = null;
    setActive(false);
  }, []);

  useEffect(
    () => () => {
      const s = streamRef.current;
      streamRef.current = null;
      if (s) {
        for (const t of s.getTracks()) {
          t.onended = null;
          t.stop();
        }
      }
    },
    [],
  );

  const isReady = useCallback((): boolean => {
    const v = videoRef.current;
    return !!(v && streamRef.current?.active && v.readyState >= 2 && v.videoWidth > 0);
  }, []);

  const capture = useCallback((maxEdge = 1280, quality = 0.86): string | null => {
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
    ctx.drawImage(v, 0, 0, cw, ch);
    try {
      return canvas.toDataURL('image/jpeg', quality);
    } catch {
      return null;
    }
  }, []);

  return { videoRef, active, starting, error, start, stop, capture, isReady };
}
