import { useCallback, useEffect, useRef, useState } from 'react';
import { audioEngine } from './audio';

export type RecordMode = 'manual' | 'auto';

export interface VoiceInputOptions {
  handsFree: boolean;
  /** True while idle with hands-free on: auto-start recording on speech. */
  vadEnabled: boolean;
  /** True while she is thinking/streaming/speaking: listen for an interjection. */
  bargeInEnabled?: boolean;
  /** Called the moment the user starts talking over her (stop TTS + cancel turn). */
  onBargeIn?: () => void;
  entered: boolean;
  onRecordStart: (mode: RecordMode) => void;
  onAudioReady: (blob: Blob, info: { durationMs: number; mode: RecordMode }) => void;
  onRecordAbort?: (mode: RecordMode) => void;
  onError: (message: string) => void;
}

export interface VoiceInputController {
  isRecording: boolean;
  recordingMode: RecordMode | null;
  micActive: boolean;
  level: number;
  micError: string | null;
  ensureMic: () => Promise<boolean>;
  startManual: () => Promise<void>;
  stopManual: () => void;
}

interface CaptureState {
  mode: RecordMode;
  chunks: Float32Array[];
  totalSamples: number;
  sampleRate: number;
  startedAt: number; // performance.now() at speech trigger / mic click
  preRollMs: number;
  stopTimer: number | null;
  stopping: boolean;
}

const PREROLL_SECONDS = 0.6;
const PROCESSOR_BUFFER = 4096;
const MAX_SILENCE_MS = 880;
const TAIL_KEEP_MS = 260;

function micErrorMessage(e: unknown): string {
  const err = e as { name?: string; message?: string };
  switch (err?.name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
      return '麦克风权限被拒绝，请在浏览器地址栏允许访问后重试';
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return '没有检测到麦克风设备';
    case 'NotReadableError':
    case 'TrackStartError':
      return '麦克风正被其他应用占用，请关闭后重试';
    case 'SecurityError':
      return '麦克风只能在 localhost 或 HTTPS 页面中使用';
    default:
      return `无法打开麦克风：${err?.message || '未知错误'}`;
  }
}

/** Encode mono Float32 PCM chunks into a 16-bit WAV file. */
function encodeWav(chunks: Float32Array[], totalSamples: number, sampleRate: number): ArrayBuffer {
  const buffer = new ArrayBuffer(44 + totalSamples * 2);
  const view = new DataView(buffer);
  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + totalSamples * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, totalSamples * 2, true);
  let offset = 44;
  let written = 0;
  for (const chunk of chunks) {
    const remaining = totalSamples - written;
    if (remaining <= 0) break;
    const n = Math.min(chunk.length, remaining);
    for (let i = 0; i < n; i++) {
      let s = chunk[i];
      if (s > 1) s = 1;
      else if (s < -1) s = -1;
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      offset += 2;
    }
    written += n;
  }
  return buffer;
}

/**
 * Microphone capture with:
 *  - hand-free VAD + a 0.6 s PCM pre-roll ring buffer (no clipped first syllable),
 *  - exact stop points and light trailing-silence trimming,
 *  - native WAV upload (decoded by ffmpeg on the backend).
 * PCM capture replaced MediaRecorder because MediaRecorder only starts producing
 * audio ~50-100 ms after the VAD trigger, which clipped Chinese initials.
 */
export function useVoiceInput(options: VoiceInputOptions): VoiceInputController {
  const propsRef = useRef(options);
  useEffect(() => {
    propsRef.current = options;
  });

  const [isRecording, setIsRecording] = useState(false);
  const [recordingMode, setRecordingMode] = useState<RecordMode | null>(null);
  const [micActive, setMicActive] = useState(false);
  const [level, setLevel] = useState(0);
  const [micError, setMicError] = useState<string | null>(null);

  const streamRef = useRef<MediaStream | null>(null);
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const sinkRef = useRef<GainNode | null>(null);
  const dataRef = useRef<Float32Array<ArrayBuffer> | null>(null);
  const pendingMicRef = useRef<Promise<boolean> | null>(null);

  const captureRef = useRef<CaptureState | null>(null);
  const ringRef = useRef<Float32Array[]>([]);
  const ringSamplesRef = useRef(0);
  const sampleRateRef = useRef(48000);

  const rafRef = useRef<number | null>(null);
  const noiseFloorRef = useRef(0.012);
  const vadStartRef = useRef<number | null>(null);
  const bargeStartRef = useRef<number | null>(null);
  const echoBaseRef = useRef(0.012);
  const lastLoudRef = useRef(0);
  const cooldownUntilRef = useRef(0);
  const lastLevelPushRef = useRef(0);
  const smoothedLevelRef = useRef(0);

  const emitError = useCallback((message: string) => {
    setMicError(message);
    propsRef.current.onError(message);
  }, []);

  const releaseMic = useCallback(() => {
    const proc = processorRef.current;
    if (proc) {
      proc.onaudioprocess = null;
      try {
        proc.disconnect();
      } catch {
        /* ignore */
      }
    }
    processorRef.current = null;
    const sink = sinkRef.current;
    if (sink) {
      try {
        sink.disconnect();
      } catch {
        /* ignore */
      }
    }
    sinkRef.current = null;
    const src = sourceRef.current;
    if (src) {
      try {
        src.disconnect();
      } catch {
        /* ignore */
      }
    }
    sourceRef.current = null;
    analyserRef.current = null;
    dataRef.current = null;
    ringRef.current = [];
    ringSamplesRef.current = 0;
    const stream = streamRef.current;
    streamRef.current = null;
    if (stream) {
      for (const t of stream.getTracks()) {
        try {
          t.stop();
        } catch {
          /* ignore */
        }
      }
    }
    vadStartRef.current = null;
    bargeStartRef.current = null;
    echoBaseRef.current = 0.012;
    smoothedLevelRef.current = 0;
    setMicActive(false);
    setLevel(0);
  }, []);

  const ensureMic = useCallback(async (): Promise<boolean> => {
    const existing = streamRef.current;
    if (existing && existing.getTracks().some((t) => t.readyState === 'live')) return true;
    if (!navigator.mediaDevices?.getUserMedia) {
      emitError('当前浏览器不支持麦克风录音，请使用新版 Chrome / Edge / Safari');
      return false;
    }
    if (pendingMicRef.current) return pendingMicRef.current;

    const p = (async () => {
      try {
        await audioEngine.unlock();
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
            channelCount: 1,
          },
          video: false,
        });
        const ctx = audioEngine.getContext();
        sampleRateRef.current = ctx.sampleRate || 48000;
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 1024;
        analyser.smoothingTimeConstant = 0.3;
        source.connect(analyser);

        // ScriptProcessorNode is deprecated but universally available (incl. Safari)
        // and gives us raw PCM with zero startup latency for VAD + pre-roll.
        const processor: ScriptProcessorNode = ctx.createScriptProcessor(PROCESSOR_BUFFER, 1, 1);
        const sink = ctx.createGain();
        sink.gain.value = 0;
        source.connect(processor);
        processor.connect(sink);
        sink.connect(ctx.destination);
        processor.onaudioprocess = (ev: AudioProcessingEvent) => {
          const input = ev.inputBuffer.getChannelData(0);
          const copy = new Float32Array(input.length);
          copy.set(input);
          const cap = captureRef.current;
          if (cap) {
            cap.chunks.push(copy);
            cap.totalSamples += copy.length;
          } else {
            const ring = ringRef.current;
            ring.push(copy);
            ringSamplesRef.current += copy.length;
            const maxSamples = Math.round(sampleRateRef.current * PREROLL_SECONDS);
            while (ringSamplesRef.current > maxSamples + PROCESSOR_BUFFER && ring.length > 1) {
              const dropped = ring.shift() as Float32Array;
              ringSamplesRef.current -= dropped.length;
            }
          }
        };

        streamRef.current = stream;
        sourceRef.current = source;
        analyserRef.current = analyser;
        processorRef.current = processor;
        sinkRef.current = sink;
        dataRef.current = new Float32Array(new ArrayBuffer(analyser.fftSize * 4));
        ringRef.current = [];
        ringSamplesRef.current = 0;
        noiseFloorRef.current = 0.012;
        setMicError(null);
        setMicActive(true);
        for (const track of stream.getAudioTracks()) {
          track.onended = () => {
            if (streamRef.current === stream) {
              releaseMic();
            }
          };
        }
        return true;
      } catch (e) {
        emitError(micErrorMessage(e));
        return false;
      } finally {
        pendingMicRef.current = null;
      }
    })();
    pendingMicRef.current = p;
    return p;
  }, [emitError, releaseMic]);

  const stopCapture = useCallback(() => {
    const cap = captureRef.current;
    if (!cap || cap.stopping) return;
    cap.stopping = true;
    if (cap.stopTimer !== null) {
      window.clearTimeout(cap.stopTimer);
      cap.stopTimer = null;
    }
    captureRef.current = null;
    setIsRecording(false);
    setRecordingMode(null);
    cooldownUntilRef.current = performance.now() + 260;

    const now = performance.now();
    const sampleRate = cap.sampleRate || 48000;
    let keepSamples = cap.totalSamples;
    let trimMs = 0;
    if (cap.mode === 'auto' && lastLoudRef.current > 0) {
      const trailMs = Math.max(0, now - lastLoudRef.current);
      if (trailMs > TAIL_KEEP_MS + 120) {
        const cutMs = trailMs - TAIL_KEEP_MS;
        const cutSamples = Math.min(cap.totalSamples, Math.floor((cutMs / 1000) * sampleRate));
        keepSamples = Math.max(0, cap.totalSamples - cutSamples);
        trimMs = (cutSamples / sampleRate) * 1000;
      }
    }
    const durationMs = cap.preRollMs + (now - cap.startedAt) - trimMs;

    if (durationMs < 320 || keepSamples < Math.floor(sampleRate * 0.22)) {
      if (cap.mode === 'manual') emitError('录音太短了，再多说一点吧');
      else propsRef.current.onRecordAbort?.(cap.mode);
    } else {
      const wav = encodeWav(cap.chunks, keepSamples, sampleRate);
      const blob = new Blob([wav], { type: 'audio/wav' });
      propsRef.current.onAudioReady(blob, { durationMs, mode: cap.mode });
    }
    if (!propsRef.current.handsFree) releaseMic();
  }, [emitError, releaseMic]);

  const stopManual = useCallback(() => {
    stopCapture();
  }, [stopCapture]);

  const stopCaptureRef = useRef(stopCapture);
  useEffect(() => {
    stopCaptureRef.current = stopCapture;
  }, [stopCapture]);

  const startCapture = useCallback((mode: RecordMode) => {
    if (captureRef.current) return;
    const sampleRate = sampleRateRef.current || 48000;
    let pre: Float32Array[] = [];
    if (mode === 'auto') {
      // Snapshot the rolling pre-roll so the first syllable is never clipped.
      pre = ringRef.current.map((c) => c);
      ringRef.current = [];
      // Keep ringSamples count consistent with the cleared ring.
      ringSamplesRef.current = 0;
    } else {
      ringRef.current = [];
      ringSamplesRef.current = 0;
    }
    const preSamples = pre.reduce((n, c) => n + c.length, 0);
    const cap: CaptureState = {
      mode,
      chunks: pre,
      totalSamples: preSamples,
      sampleRate,
      startedAt: performance.now(),
      preRollMs: (preSamples / sampleRate) * 1000,
      stopTimer: null,
      stopping: false,
    };
    captureRef.current = cap;
    lastLoudRef.current = performance.now();
    cooldownUntilRef.current = 0;
    cap.stopTimer = window.setTimeout(() => {
      // Timers call the latest function through a ref-like closure.
      if (captureRef.current === cap) stopCaptureRef.current();
    }, mode === 'auto' ? 24000 : 60000);
    setIsRecording(true);
    setRecordingMode(mode);
    propsRef.current.onRecordStart(mode);
  }, []);

  const startCaptureRef = useRef(startCapture);
  useEffect(() => {
    startCaptureRef.current = startCapture;
  }, [startCapture]);

  const startManual = useCallback(async () => {
    if (captureRef.current) return;
    const ok = await ensureMic();
    if (!ok) return;
    if (captureRef.current) return;
    startCaptureRef.current('manual');
  }, [ensureMic]);

  // Main rAF loop: mic level + voice activity detection for hands-free mode.
  useEffect(() => {
    const tick = (now: number) => {
      rafRef.current = requestAnimationFrame(tick);
      const analyser = analyserRef.current;
      const data = dataRef.current;
      if (!analyser || !data) return;
      try {
        analyser.getFloatTimeDomainData(data);
      } catch {
        return;
      }
      let sum = 0;
      for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
      const rms = Math.sqrt(sum / data.length);

      if (now - lastLevelPushRef.current > 62) {
        lastLevelPushRef.current = now;
        const target = Math.min(1, Math.max(0, (rms - 0.004) * 6.0));
        smoothedLevelRef.current = smoothedLevelRef.current * 0.5 + target * 0.5;
        setLevel(smoothedLevelRef.current);
      }

      const opts = propsRef.current;
      const cap = captureRef.current;
      const nf = noiseFloorRef.current;
      const threshold = Math.max(0.021, nf * 3.0);

      if (!cap) {
        if (rms < threshold * 0.8) {
          noiseFloorRef.current = Math.min(0.04, Math.max(0.004, nf * 0.996 + rms * 0.004));
        }
        if (opts.vadEnabled && opts.handsFree && now > cooldownUntilRef.current) {
          // Idle listening: normal VAD starts a new utterance.
          bargeStartRef.current = null;
          echoBaseRef.current = echoBaseRef.current * 0.96 + noiseFloorRef.current * 0.04;
          if (rms > threshold) {
            if (vadStartRef.current === null) vadStartRef.current = now;
            else if (now - vadStartRef.current >= 55) {
              vadStartRef.current = null;
              startCaptureRef.current('auto');
            }
          } else {
            vadStartRef.current = null;
          }
        } else if (opts.bargeInEnabled && opts.handsFree && now > cooldownUntilRef.current) {
          // Full-duplex barge-in: she is thinking / streaming / speaking. If the
          // user talks over her (sustained, clearly above ambient noise, residual
          // echo and scaled playback level), stop her and start recording from
          // the pre-roll buffer so the first syllable is kept.
          vadStartRef.current = null;
          const outLevel = audioEngine.getLevel();
          const bargeThreshold = Math.max(
            0.035,
            nf * 3.2,
            echoBaseRef.current * 1.9,
            0.016 + outLevel * 0.085,
          );
          if (rms > bargeThreshold) {
            if (bargeStartRef.current === null) bargeStartRef.current = now;
            else if (now - bargeStartRef.current >= 170) {
              bargeStartRef.current = null;
              echoBaseRef.current = Math.max(0.008, nf);
              opts.onBargeIn?.();
              startCaptureRef.current('auto');
              return;
            }
          } else {
            bargeStartRef.current = null;
            // Learn the residual echo / room level while she talks.
            echoBaseRef.current = Math.min(0.08, echoBaseRef.current * 0.93 + rms * 0.07);
          }
        } else {
          vadStartRef.current = null;
          bargeStartRef.current = null;
          echoBaseRef.current = echoBaseRef.current * 0.98 + noiseFloorRef.current * 0.02;
        }
      } else {
        vadStartRef.current = null;
        bargeStartRef.current = null;
        if (cap.mode === 'auto' && !cap.stopping) {
          const elapsed = now - cap.startedAt;
          if (rms > threshold * 0.8) lastLoudRef.current = now;
          if (elapsed > 300 && now - lastLoudRef.current > MAX_SILENCE_MS) {
            stopCaptureRef.current();
          }
        }
      }
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    };
  }, []);

  // Acquire / release the microphone with hands-free mode.
  useEffect(() => {
    if (!options.entered) return;
    if (options.handsFree) {
      void ensureMic();
    } else {
      const cap = captureRef.current;
      if (cap && cap.mode === 'auto') stopCaptureRef.current();
      if (!captureRef.current) releaseMic();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [options.handsFree, options.entered, ensureMic, releaseMic]);

  useEffect(
    () => () => {
      const cap = captureRef.current;
      if (cap) {
        cap.stopping = true;
        if (cap.stopTimer !== null) window.clearTimeout(cap.stopTimer);
        captureRef.current = null;
      }
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
      releaseMic();
    },
    [releaseMic],
  );

  return {
    isRecording,
    recordingMode,
    micActive,
    level,
    micError,
    ensureMic,
    startManual,
    stopManual,
  };
}
