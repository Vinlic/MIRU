import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Eye, Hand } from 'lucide-react';
import { AvatarStage } from './avatar/AvatarStage';
import { AmbientPlayback } from './components/AmbientPlayback';
import type { Presence } from './avatar/AvatarEngine';
import type { ClothPartInfo, ClothTearEvent } from './avatar/clothSim';
import { EMOTION_LABELS, GESTURE_LABELS, resolvePose } from './avatar/poses';
import { CameraPanel } from './components/CameraPanel';
import { ChatPanel } from './components/ChatPanel';
import { CharacterPicker, type CharacterSaveResult } from './components/CharacterPicker';
import { IntroOverlay } from './components/IntroOverlay';
import { LimbRigPanel } from './components/LimbRigPanel';
import { PropPanel } from './components/PropPanel';
import { SettingsModal } from './components/SettingsModal';
import { Toasts } from './components/Toasts';
import { TopBar } from './components/TopBar';
import { VoiceDock } from './components/VoiceDock';
import { audioEngine } from './lib/audio';
import * as api from './lib/api';
import { composeCameraAndScreen, composeVisionPanels, type VisionPanel } from './lib/composite';
import { buildAmbientSheets } from './lib/contactSheet';
import { useCamera } from './lib/useCamera';
import { useGazeFollow } from './lib/useGazeFollow';
import { useHandTracking } from './lib/useHandTracking';
import { useScreenShare } from './lib/useScreenShare';
import { useVoiceInput, type RecordMode } from './lib/useVoiceInput';
import type {
  AppConfig,
  AvatarControls,
  CharacterInfo,
  ChatMessage,
  HealthInfo,
  Phase,
  PropCatalog,
  PropCommand,
  PropSceneState,
  SessionInfo,
  ToastItem,
  TurnMetrics,
  AvatarMotion,
  Vec3,
} from './types';


const PREFS_KEY = 'miru.prefs.v1';
// One-time migration: “attach vision to every message” now defaults to OFF,
// including for browsers that saved the previous ON default.
const AUTO_VISION_DEFAULT_FLAG = 'miru.prefs.v1.autoVisionDefaultOff';
// Ambient vision: continuous buffered video. Every 500 ms we capture the
// camera and screen share separately into a pending buffer (kept up to 48
// samples ≈ 24 s). When idle, up to 16 samples evenly spanning the whole gap
// (then snapped to nearby visual changes) are tiled into contact sheets (one
// for camera, one for screen share) and sent as at most TWO images per
// request: frames stay in chronological order inside a 3×2 / 4×2 / 4×3 / 4×4
// grid with burned-in #numbers, and tiles keep high resolution (screen 768px,
// camera 640px at ≤8 frames; scaled by sqrt(8/count) for >8 frames so total
// sheet pixels / vision prefill stay roughly constant). The same selected
// samples are composed into replay frames.
const AMBIENT_CAPTURE_MS = 500;
const AMBIENT_MIN_BATCH_FRAMES = 5;
const AMBIENT_BATCH_MAX_FRAMES = 16;
const AMBIENT_PENDING_MAX_FRAMES = 48;
const AMBIENT_CAM_EDGE = 640;
const AMBIENT_SCREEN_EDGE = 768;
const AMBIENT_FRAME_QUALITY = 0.8;
// Snap-to-change threshold on a 16x16 RGB fingerprint (same sensitive score as
// the backend change gate). Snap only within each target's local window.
const AMBIENT_SNAP_THRESHOLD = 0.025;
// Replay frames are full JPEG data URLs kept in page memory; only retain them
// for the most recent ambient replies so long sessions don't grow unbounded.
const AMBIENT_REPLAY_KEEP = 12;
// Default pause after a proactive reply finishes generating before the next
// ambient batch is submitted; gives the previous utterance time to finish and
// leaves a natural gap while she keeps observing. Overridable via /api/config.
const AMBIENT_REPLY_PAUSE_MS_DEFAULT = 3500;

function pruneAmbientFrames(msgs: ChatMessage[]): ChatMessage[] {
  let seen = 0;
  let changed = false;
  const out = msgs.map((m) => m);
  for (let i = out.length - 1; i >= 0; i -= 1) {
    const m = out[i];
    if (!m.frames || m.frames.length === 0) continue;
    seen += 1;
    if (seen > AMBIENT_REPLAY_KEEP) {
      out[i] = { ...m, frames: undefined, frameIntervalMs: undefined, frameTimesMs: undefined };
      changed = true;
    }
  }
  return changed ? out : msgs;
}

interface AmbientFrame {
  ts: number;
  cam?: string;
  scr?: string;
  /** 3D stage snapshot (avatar + virtual hands / props) when active. */
  stage?: string;
  /** Panel label burned into the contact sheet for the stage source. */
  stageLabel?: string;
  /** Visual change score vs the previous captured sample (0..~2). */
  change?: number;
}

interface StageEngineApi {
  isStageActive?: () => boolean;
  hasProps?: () => boolean;
  getStageMode?: () => 'hands' | 'mouse' | null;
  captureStageCanvas?: () => HTMLCanvasElement | null;
  captureStageDataUrl?: (maxEdge?: number, quality?: number) => string | null;
  captureStageDataUrlAsync?: (maxEdge?: number, quality?: number) => Promise<string | null>;
}

function getStageEngine(): StageEngineApi | null {
  return (window as unknown as { __MIRU_ENGINE__?: StageEngineApi }).__MIRU_ENGINE__ ?? null;
}

interface StageCapture {
  canvas: HTMLCanvasElement;
  mode: 'hands' | 'mouse' | null;
}

function captureStageCanvasIfActive(): StageCapture | null {
  const eng = getStageEngine();
  if (!eng || !eng.isStageActive?.()) return null;
  const canvas = eng.captureStageCanvas?.() ?? null;
  if (!canvas) return null;
  return { canvas, mode: eng.getStageMode?.() ?? null };
}

function captureStageDataIfActive(maxEdge = 520, quality = 0.82): string | null {
  const eng = getStageEngine();
  if (!eng || !eng.isStageActive?.()) return null;
  return eng.captureStageDataUrl?.(maxEdge, quality) ?? null;
}

function captureStageDataIfActiveAsync(maxEdge = 400, quality = 0.78): Promise<string | null> {
  const eng = getStageEngine();
  if (!eng || !eng.isStageActive?.()) return Promise.resolve(null);
  if (eng.captureStageDataUrlAsync) return eng.captureStageDataUrlAsync(maxEdge, quality);
  return Promise.resolve(eng.captureStageDataUrl?.(maxEdge, quality) ?? null);
}

/** Grab one video frame as a JPEG data URL without blocking on the encode. */
function captureVideoFrameAsync(
  video: HTMLVideoElement | null,
  maxEdge: number,
  quality: number,
): Promise<string | null> {
  if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return Promise.resolve(null);
  const w = video.videoWidth;
  const h = video.videoHeight;
  const scale = Math.min(1, maxEdge / Math.max(w, h));
  const cw = Math.max(1, Math.round(w * scale));
  const ch = Math.max(1, Math.round(h * scale));
  const canvas = document.createElement('canvas');
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext('2d');
  if (!ctx) return Promise.resolve(null);
  ctx.drawImage(video, 0, 0, cw, ch);
  return new Promise((resolve) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          resolve(null);
          return;
        }
        const reader = new FileReader();
        reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null);
        reader.onerror = () => resolve(null);
        reader.readAsDataURL(blob);
      },
      'image/jpeg',
      quality,
    );
  });
}

let ambientFpCanvas: HTMLCanvasElement | null = null;
let ambientFpCtx: CanvasRenderingContext2D | null = null;

/** Tiny 16x16 RGB fingerprint straight from a video element (cheap, no JPEG). */
function videoFingerprint(video: HTMLVideoElement | null): Float32Array | null {
  if (!video || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return null;
  if (!ambientFpCanvas) {
    ambientFpCanvas = document.createElement('canvas');
    ambientFpCanvas.width = 16;
    ambientFpCanvas.height = 16;
    ambientFpCtx = ambientFpCanvas.getContext('2d', { willReadFrequently: true });
  }
  if (!ambientFpCtx) return null;
  ambientFpCtx.drawImage(video, 0, 0, 16, 16);
  const data = ambientFpCtx.getImageData(0, 0, 16, 16).data;
  const out = new Float32Array(16 * 16 * 3);
  for (let i = 0, j = 0; i < data.length; i += 4) {
    out[j++] = data[i] / 255;
    out[j++] = data[i + 1] / 255;
    out[j++] = data[i + 2] / 255;
  }
  return out;
}

/** Mean + P95/P99/P99.6 absolute difference (matches backend sensitivity). */
function fingerprintChangeScore(cur: Float32Array, prev: Float32Array): number {
  if (cur.length !== prev.length) return 0;
  const diffs = new Float32Array(cur.length);
  let sum = 0;
  for (let i = 0; i < cur.length; i += 1) {
    const d = Math.abs(cur[i] - prev[i]);
    diffs[i] = d;
    sum += d;
  }
  const sorted = Array.from(diffs).sort((a, b) => a - b);
  const pct = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * (sorted.length - 1)))];
  return sum / cur.length + 0.4 * pct(0.95) + 0.4 * pct(0.99) + 0.2 * pct(0.996);
}

/**
 * "先等间隔铺满，再吸附到最近一次画面变化":
 * 1) compute `maxFrames` evenly spaced base targets across the buffered span
 *    (first and newest/current frame stay fixed);
 * 2) inside each interior target's local window, snap to the nearest sample
 *    whose change score reaches AMBIENT_SNAP_THRESHOLD (if any); otherwise
 *    keep the evenly spaced frame. Choices stay strictly increasing.
 */
function snapAmbientFrames(frames: AmbientFrame[], maxFrames: number): AmbientFrame[] {
  const n = frames.length;
  if (n <= maxFrames) return frames.slice();
  const base: number[] = [];
  for (let i = 0; i < maxFrames; i += 1) {
    base.push(Math.round((i * (n - 1)) / (maxFrames - 1)));
  }
  const chosen: number[] = [0];
  const step = (n - 1) / (maxFrames - 1);
  const half = Math.max(1, Math.floor(step / 2));
  for (let i = 1; i < maxFrames - 1; i += 1) {
    const target = base[i];
    const prevChosen = chosen[chosen.length - 1];
    const lo = Math.max(prevChosen + 1, target - half);
    const hi = Math.min(n - 2, target + half, base[i + 1] - 1);
    let pick = Math.min(hi, Math.max(lo, target));
    let bestDist = Infinity;
    let bestScore = -Infinity;
    for (let j = lo; j <= hi; j += 1) {
      const score = frames[j].change ?? 0;
      if (score < AMBIENT_SNAP_THRESHOLD) continue;
      const dist = Math.abs(j - target);
      if (dist < bestDist || (dist === bestDist && score > bestScore)) {
        bestDist = dist;
        bestScore = score;
        pick = j;
      }
    }
    if (pick <= prevChosen) pick = Math.min(n - 2, prevChosen + 1);
    chosen.push(pick);
  }
  chosen.push(n - 1);
  return chosen.map((idx) => frames[idx]);
}

interface Prefs {
  character?: string;
  voice?: string;
  style?: string;
  ttsEnabled?: boolean;
  thinkingEnabled?: boolean;
  realtimeEnabled?: boolean;
  autoVision?: boolean;
  ambientEnabled?: boolean;
  handsEnabled?: boolean;
  asrLanguage?: string;
  volume?: number;
}

function loadPrefs(): Prefs {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    const prefs = raw ? (JSON.parse(raw) as Prefs) : {};
    if (!localStorage.getItem(AUTO_VISION_DEFAULT_FLAG)) {
      prefs.autoVision = false;
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
      localStorage.setItem(AUTO_VISION_DEFAULT_FLAG, '1');
    }
    return prefs;
  } catch {
    return {};
  }
}

function savePrefs(p: Prefs): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(p));
  } catch {
    /* storage can be unavailable in private mode */
  }
}

function uid(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

interface StreamState {
  active: boolean;
  assistantId: string | null;
  speakRequested: boolean;
  audioStarted: boolean;
  startedAt: number;
  ambient?: boolean;
  thinking?: boolean;
  reasoning?: string;
  frames?: string[];
  frameIntervalMs?: number;
  frameTimesMs?: number[];
}

interface ServerEvent {
  type: string;
  turn_id?: number;
  phase?: Phase;
  text?: string;
  controls?: AvatarControls;
  merged?: AvatarControls;
  motion?: AvatarMotion;
  state?: PropSceneState;
  command?: PropCommand | null;
  seq?: number;
  data?: string;
  mime?: string;
  ttft_ms?: number;
  tts_first_ms?: number;
  session?: SessionInfo;
  metrics?: TurnMetrics;
  ambient?: boolean;
  ambient_seq?: number;
  thinking?: boolean;
  reason?: string;
  detail?: string;
  next_in?: number;
  diff?: number;
  frames?: number;
  message?:
    | string
    | {
        id: string;
        role: 'assistant';
        text: string;
        controls?: AvatarControls;
        ambient?: boolean;
        reasoning?: string;
        thinking?: boolean;
        created_at?: string;
      };
}

export default function App() {
  // ------------------------------------------------------------------ config & health
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [selectedCharacterId, setSelectedCharacterId] = useState('shino');
  const [voice, setVoice] = useState('Serena');
  const [style, setStyle] = useState('auto');
  const [ttsEnabled, setTtsEnabled] = useState(true);
  const [thinkingEnabled, setThinkingEnabled] = useState(true);
  const [realtimeEnabled, setRealtimeEnabled] = useState(false);
  const [autoVision, setAutoVision] = useState(false);
  const [ambientEnabled, setAmbientEnabled] = useState(true);
  const [handsEnabled, setHandsEnabled] = useState(false);
  const [asrLanguage, setAsrLanguage] = useState('zh');
  const [volume, setVolume] = useState(0.9);

  // ------------------------------------------------------------------ UI state
  const [entered, setEntered] = useState(false);
  const [entering, setEntering] = useState(false);
  const [wsConnected, setWsConnected] = useState(false);
  const [phase, setPhaseState] = useState<Phase>('idle');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [avatarTarget, setAvatarTarget] = useState<AvatarControls | undefined>(undefined);
  const [avatarMotion, setAvatarMotion] = useState<{ seq: number; data: AvatarMotion } | null>(null);
  const [avatarTurnId, setAvatarTurnId] = useState(0);
  const [rigUpdatedAt, setRigUpdatedAt] = useState(0);
  const [handsFree, setHandsFreeState] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [charactersOpen, setCharactersOpen] = useState(false);
  const [propsOpen, setPropsOpen] = useState(false);
  const [propCatalog, setPropCatalog] = useState<PropCatalog>({ props: [], instances: [], animations: [] });
  const [rigOpen, setRigOpen] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [outputLevel, setOutputLevel] = useState(0);
  const [previewing, setPreviewing] = useState(false);
  const [previewInfo, setPreviewInfo] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [ambientReplying, setAmbientReplying] = useState(false);
  const [ambientPlayback, setAmbientPlayback] = useState<{
    frames: string[];
    intervalMs: number;
    frameTimesMs?: number[];
    createdAt: number;
  } | null>(null);


  // ------------------------------------------------------------------ refs
  const wsRef = useRef<WebSocket | null>(null);
  const clothWsQueueRef = useRef<string[]>([]);
  const phaseRef = useRef<Phase>('idle');
  const enteredRef = useRef(false);
  const handsFreeRef = useRef(false);
  const autoVisionRef = useRef(false);
  const ambientEnabledRef = useRef(true);
  const ambientInFlightRef = useRef(false);
  // True while an ambient reply's TTS audio is still playing after the backend
  // already finished generating it. Lets the next ambient round start
  // immediately (pipeline overlap) instead of waiting for playback to end.
  const ambientAudioReplyRef = useRef(false);
  const ambientSeqRef = useRef(0);
  const ambientCaptureRef = useRef<AmbientFrame[]>([]);
  const ambientPrevFpRef = useRef<{ cam?: Float32Array; scr?: Float32Array }>({});
  const ambientSegmentSeqRef = useRef(0);
  const ambientBuildGenRef = useRef(0);
  const ambientCooldownUntilRef = useRef(0);
  const maybeSendAmbientRef = useRef<() => void>(() => undefined);
  const ambientInFlightFramesRef = useRef<{
    seq: number;
    frames: string[];
    intervalMs: number;
    timesMs?: number[];
  } | null>(null);
  const ambientReplyingRef = useRef(false);
  // Touch-triggered replies when neither camera nor screen share is on:
  // a touch start captures stage frames for 1 s, then sends one serial ambient
  // round (realtime: true so she must reply) once no other turn is running.
  const touchRoundRef = useRef<{
    active: boolean;
    capturing: boolean;
    queued: boolean;
    gen: number;
    intervalId: number | null;
    timerId: number | null;
    frames: AmbientFrame[];
  }>({ active: false, capturing: false, queued: false, gen: 0, intervalId: null, timerId: null, frames: [] });
  const flushTouchRoundRef = useRef<() => void>(() => undefined);
  const cameraRef = useRef<ReturnType<typeof useCamera> | null>(null);
  const ttsEnabledRef = useRef(true);
  const thinkingEnabledRef = useRef(true);
  const realtimeEnabledRef = useRef(false);
  const asrLanguageRef = useRef('zh');
  const sessionRef = useRef<SessionInfo | null>(null);
  const configRef = useRef<AppConfig | null>(null);
  const chatOpenRef = useRef(false);
  const messagesRef = useRef<ChatMessage[]>([]);
  const streamRef = useRef<StreamState | null>(null);
  const lastServerTurnIdRef = useRef(-1);
  const acceptTurnMinRef = useRef(0);
  const greetingPendingRef = useRef(false);
  const idleTimerRef = useRef<number | null>(null);
  const previewAbortRef = useRef<AbortController | null>(null);
  const handlersRef = useRef<{ onEvent: (ev: ServerEvent) => void }>({ onEvent: () => undefined });
  const prefsRef = useRef<Prefs>({});
  const toastTimers = useRef<number[]>([]);
  const propCatalogRef = useRef<PropCatalog>({ props: [], instances: [], animations: [] });

  sessionRef.current = session;
  propCatalogRef.current = propCatalog;
  configRef.current = config;
  chatOpenRef.current = chatOpen;
  messagesRef.current = messages;
  autoVisionRef.current = autoVision;
  ambientEnabledRef.current = ambientEnabled;
  ttsEnabledRef.current = ttsEnabled;
  thinkingEnabledRef.current = thinkingEnabled;
  realtimeEnabledRef.current = realtimeEnabled;
  asrLanguageRef.current = asrLanguage;

  const setPhase = useCallback((next: Phase) => {
    phaseRef.current = next;
    setPhaseState(next);
  }, []);

  const pushToast = useCallback((tone: ToastItem['tone'], title: string, detail?: string) => {
    const id = uid('toast');
    setToasts((prev) => [...prev.slice(-3), { id, tone, title, detail }]);
    const timer = window.setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 6200);
    toastTimers.current.push(timer);
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  useEffect(
    () => () => {
      for (const t of toastTimers.current) window.clearTimeout(t);
    },
    [],
  );

  const persistPrefs = useCallback((patch: Prefs) => {
    prefsRef.current = { ...prefsRef.current, ...patch };
    savePrefs(prefsRef.current);
  }, []);

  const character = useMemo(() => {
    if (!config) return null;
    const id = session?.character || selectedCharacterId;
    return config.characters.find((c) => c.id === id) || config.characters[0] || null;
  }, [config, session, selectedCharacterId]);

  const camera = useCamera();
  cameraRef.current = camera;
  const gazeFollowRef = useGazeFollow(camera);
  const getGazeFollow = useCallback((): [number, number] => gazeFollowRef.current.gaze, [gazeFollowRef]);
  const handTracking = useHandTracking(camera, handsEnabled);
  const getHands = useCallback(() => handTracking.frameRef.current, [handTracking.frameRef]);

  const screenShare = useScreenShare();
  const screenRef = useRef<ReturnType<typeof useScreenShare> | null>(null);
  screenRef.current = screenShare;
  const propStageActive = propCatalog.instances.length > 0;
  const visionSourceActive = camera.active || screenShare.active || propStageActive;

  // ------------------------------------------------------------------ initial load
  useEffect(() => {
    let alive = true;
    const load = async () => {
      try {
        const cfg = await api.getConfig();
        if (!alive) return;
        setConfig(cfg);
        setBootError(null);
        const prefs = loadPrefs();
        prefsRef.current = prefs;
        const chars = cfg.characters;
        const ch = chars.find((c) => c.id === prefs.character) || chars[0];
        if (ch) {
          setSelectedCharacterId(ch.id);
          const v = cfg.voices.find((x) => x.id === prefs.voice);
          setVoice(v ? v.id : ch.default_voice);
          if (!v) prefsRef.current = { ...prefsRef.current, voice: ch.default_voice };
        }
        const st = cfg.styles.find((s) => s.id === prefs.style);
        setStyle(st ? st.id : 'auto');
        setTtsEnabled(prefs.ttsEnabled ?? true);
        setThinkingEnabled(prefs.thinkingEnabled ?? cfg.thinking?.default ?? true);
        setRealtimeEnabled(prefs.realtimeEnabled ?? false);
        setAutoVision(prefs.autoVision ?? false);
        setAmbientEnabled(prefs.ambientEnabled ?? true);
        setHandsEnabled(prefs.handsEnabled ?? false);
        const lang = cfg.speech.asr_languages.includes(prefs.asrLanguage || '')
          ? (prefs.asrLanguage as string)
          : cfg.speech.default_asr_language || 'zh';
        setAsrLanguage(lang);
        const vol = typeof prefs.volume === 'number' ? Math.max(0, Math.min(1, prefs.volume)) : 0.9;
        setVolume(vol);
        audioEngine.setVolume(vol);
      } catch (e) {
        if (alive) setBootError(errText(e));
      }
      try {
        const cat = await api.getProps();
        if (alive) setPropCatalog(cat);
      } catch {
        /* props are optional until the backend is ready */
      }
      try {
        const h = await api.getHealth();
        if (alive) setHealth(h);
      } catch {
        /* health polling retries */
      }
    };
    void load();
    const poll = window.setInterval(async () => {
      try {
        const h = await api.getHealth();
        if (alive) setHealth(h);
      } catch {
        /* backend may be restarting */
      }
    }, 9000);
    return () => {
      alive = false;
      window.clearInterval(poll);
    };
  }, []);

  // Keep refs in sync for callbacks fired from native listeners.
  useEffect(() => {
    autoVisionRef.current = autoVision;
  }, [autoVision]);
  useEffect(() => {
    ttsEnabledRef.current = ttsEnabled;
  }, [ttsEnabled]);
  useEffect(() => {
    asrLanguageRef.current = asrLanguage;
  }, [asrLanguage]);
  useEffect(() => {
    handsFreeRef.current = handsFree;
  }, [handsFree]);

  useEffect(() => {
    audioEngine.setVolume(volume);
  }, [volume]);

  // When the camera opens, steer the ctrl gaze straight at the lens ([0, 0])
  // without disturbing the current emotion/gesture; any later <ctrl> from the
  // model takes over again as usual.
  const prevCameraActiveRef = useRef(false);
  useEffect(() => {
    const wasActive = prevCameraActiveRef.current;
    prevCameraActiveRef.current = camera.active;
    if (camera.active && !wasActive) {
      setAvatarTarget((prev) =>
        prev ? { ...prev, gaze: [0, 0] as [number, number] } : prev,
      );
      setRigUpdatedAt(Date.now());
    }
  }, [camera.active]);

  // Output level meter (for waveform + lip sync the engine reads the analyser directly).
  useEffect(() => {
    if (phase !== 'speaking') {
      setOutputLevel(0);
      return;
    }
    const id = window.setInterval(() => setOutputLevel(audioEngine.getLevel()), 50);
    return () => window.clearInterval(id);
  }, [phase]);

  // ------------------------------------------------------------------ helpers
  const cancelIdleTimer = useCallback(() => {
    if (idleTimerRef.current !== null) {
      window.clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
  }, []);

  // Unified vision frame for chat / "look".
  //  - Camera and/or screen share only: same behaviour as before (camera+screen
  //    side-by-side composite, otherwise whichever single source is on).
  //  - When the 3D stage is interacting (virtual hands in frame, or mouse
  //    pressed on the model) a third labelled panel 「模型与虚拟手」 (avatar +
  //    hands) joins the composite. The returned `stage` mode ('hands' | 'mouse')
  //    is sent with the turn so the backend tells the model in its prompt that
  //    the user is touching it through the camera / mouse.
  const captureVisionImage = useCallback(
    (
      includeCameras = true,
    ): { image: string; stage: 'hands' | 'mouse' | null; stagePanel: boolean } | null => {
      const cam = cameraRef.current;
      const scr = screenRef.current;
      const camReady = includeCameras && !!(cam && cam.active && cam.isReady());
      const scrReady = includeCameras && !!(scr && scr.active && scr.isReady());
      const stage = captureStageCanvasIfActive();
      if (!camReady && !scrReady && !stage) return null;

      if (!stage) {
        if (camReady && scrReady) {
          const composed = composeCameraAndScreen(cam!.videoRef.current, scr!.videoRef.current, 0.86);
          if (composed) return { image: composed, stage: null, stagePanel: false };
        }
        if (camReady) {
          const image = cam!.capture(768, 0.86);
          return image ? { image, stage: null, stagePanel: false } : null;
        }
        if (scrReady) {
          const image = scr!.capture(1280, 0.86);
          return image ? { image, stage: null, stagePanel: false } : null;
        }
        return null;
      }

      const stageTouch = stage.mode;
      const stageLabel = stageTouch ? '你自己与虚拟手' : '你自己与道具';
      const panels: VisionPanel[] = [];
      if (camReady) panels.push({ label: '摄像头', accent: '#ff9db8', source: cam!.videoRef.current! });
      if (scrReady) panels.push({ label: '屏幕分享', accent: '#8fe3c0', source: scr!.videoRef.current! });
      panels.push({ label: stageLabel, accent: '#c9a6ff', source: stage.canvas });
      if (panels.length === 1) {
        // Stage-only turn: send the stage snapshot directly instead of stuffing
        // it into the wide multi-panel composite (which letterboxed it with
        // large black bars on both sides).
        try {
          const image = stage.canvas.toDataURL('image/jpeg', 0.86);
          return image ? { image, stage: stageTouch, stagePanel: true } : null;
        } catch {
          return null;
        }
      }
      const image = composeVisionPanels(panels, 0.86);
      return image ? { image, stage: stageTouch, stagePanel: true } : null;
    },
    [],
  );

  // Ambient observation (contact-sheet video):
  //  1) capture camera/screen frames every 500 ms into the pending buffer;
  //  2) when idle, no ambient request is in flight and >=5 samples are
  //     buffered, take up to 8 samples evenly spanning the whole buffered
  //     period and tile each source into a labelled contact sheet (<=2 images);
  //  3) send them as one serial ambient request with grid metadata.
  const maybeSendAmbient = useCallback(() => {
    if (!enteredRef.current || !ambientEnabledRef.current) return;
    const phase = phaseRef.current;
    // Pipeline overlap: once the backend finished generating + synthesizing a
    // proactive reply (`done`), the next ambient inference may start right away
    // even while that reply's TTS audio is still playing. Do not overlap during
    // a user turn's speech or while recording/transcribing.
    const overlapAmbientSpeech = phase === 'speaking' && ambientAudioReplyRef.current;
    if (phase !== 'idle' && !overlapAmbientSpeech) return;
    if (ambientInFlightRef.current || ambientReplyingRef.current) return;
    if (Date.now() < ambientCooldownUntilRef.current) return;
    const pending = ambientCaptureRef.current;
    if (pending.length < AMBIENT_MIN_BATCH_FRAMES) return;
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    const selected = snapAmbientFrames(pending, AMBIENT_BATCH_MAX_FRAMES);
    // Snapshot & clear the buffered span; new captures during async sheet
    // building accumulate in a fresh buffer for the next batch.
    pending.splice(0, pending.length);
    const spanMs = selected[selected.length - 1].ts - selected[0].ts;
    const avgInterval = selected.length > 1 ? spanMs / (selected.length - 1) : AMBIENT_CAPTURE_MS;
    const intervalMs = Math.max(100, Math.min(3000, Math.round(avgInterval)));
    ambientSeqRef.current += 1;
    const seq = ambientSeqRef.current;
    const gen = ambientBuildGenRef.current;
    ambientInFlightRef.current = true;
    void (async () => {
      try {
        const built = await buildAmbientSheets(selected, intervalMs);
        if (!built || built.images.length === 0) throw new Error('contact sheet build failed');
        if (!ambientInFlightRef.current || gen !== ambientBuildGenRef.current) return;
        const activeWs = wsRef.current;
        if (!activeWs || activeWs.readyState !== WebSocket.OPEN) throw new Error('ws closed');
        ambientSegmentSeqRef.current += 1;
        ambientInFlightFramesRef.current = {
          seq,
          frames: built.replayFrames,
          intervalMs,
          timesMs: built.frameTimesMs,
        };
        activeWs.send(
          JSON.stringify({
            type: 'ambient',
            images: built.images,
            count: built.count,
            grid: built.grid,
            sources: built.sources,
            interval_ms: intervalMs,
            segment_ms: intervalMs * built.count,
            segment_id: ambientSegmentSeqRef.current,
            seq,
            stage_touch: getStageEngine()?.getStageMode?.() ?? null,
            realtime: realtimeEnabledRef.current,
          }),
        );
      } catch {
        if (ambientInFlightRef.current && gen === ambientBuildGenRef.current) {
          ambientInFlightRef.current = false;
          ambientInFlightFramesRef.current = null;
          // Put the snapshot back ahead of newer captures so nothing is lost.
          const rest = [...selected, ...ambientCaptureRef.current];
          ambientCaptureRef.current = rest.slice(-AMBIENT_PENDING_MAX_FRAMES);
        }
      }
    })();
  }, []);
  maybeSendAmbientRef.current = maybeSendAmbient;

  const clearAmbientBuffers = useCallback(() => {
    ambientBuildGenRef.current += 1;
    ambientCaptureRef.current = [];
    ambientPrevFpRef.current = {};
  }, []);

  const captureAmbientFrame = useCallback(() => {
    if (!enteredRef.current || !ambientEnabledRef.current) return;
    // Capture camera, screen share and (while interacting) the 3D stage
    // snapshot separately for contact sheets. JPEG encoding is done
    // asynchronously (canvas.toBlob / FileReader) so the 2 fps capture loop
    // never blocks the main thread during hand tracking.
    const cam = cameraRef.current;
    const scr = screenRef.current;
    const camReady = !!(cam && cam.active && cam.isReady());
    const scrReady = !!(scr && scr.active && scr.isReady());
    const ts = Date.now();
    // Cheap 16x16 fingerprints for snap-to-change sampling (video elements).
    const prevFp = ambientPrevFpRef.current;
    const nextFp: { cam?: Float32Array; scr?: Float32Array } = {};
    let change = 0;
    if (camReady && cam) {
      const fp = videoFingerprint(cam.videoRef.current);
      if (fp) {
        nextFp.cam = fp;
        if (prevFp.cam) change = Math.max(change, fingerprintChangeScore(fp, prevFp.cam));
      }
    }
    if (scrReady && scr) {
      const fp = videoFingerprint(scr.videoRef.current);
      if (fp) {
        nextFp.scr = fp;
        if (prevFp.scr) change = Math.max(change, fingerprintChangeScore(fp, prevFp.scr));
      }
    }
    ambientPrevFpRef.current = nextFp;
    const captureActive = camReady || scrReady;
    const stageMode = getStageEngine()?.getStageMode?.() ?? null;
    void (async () => {
      const [camData, scrData, stageData] = await Promise.all([
        camReady && cam
          ? captureVideoFrameAsync(cam.videoRef.current, AMBIENT_CAM_EDGE, AMBIENT_FRAME_QUALITY)
          : Promise.resolve(null),
        scrReady && scr
          ? captureVideoFrameAsync(scr.videoRef.current, AMBIENT_SCREEN_EDGE, AMBIENT_FRAME_QUALITY)
          : Promise.resolve(null),
        captureStageDataIfActiveAsync(400, 0.78),
      ]);
      if (!camData && !scrData && !stageData) return;
      if (!enteredRef.current || !ambientEnabledRef.current) return;
      if (!captureActive && !getStageEngine()?.isStageActive?.()) return;
      const pending = ambientCaptureRef.current;
      pending.push({
        ts,
        cam: camData || undefined,
        scr: scrData || undefined,
        stage: stageData || undefined,
        stageLabel: stageData ? (stageMode ? '你自己与虚拟手' : '你自己与道具') : undefined,
        change,
      });
      pending.sort((a, b) => a.ts - b.ts);
      if (pending.length > AMBIENT_PENDING_MAX_FRAMES) {
        pending.splice(0, pending.length - AMBIENT_PENDING_MAX_FRAMES);
      }
      maybeSendAmbientRef.current();
    })();
  }, []);

  const clearTouchRound = useCallback(() => {
    const tr = touchRoundRef.current;
    tr.gen += 1;
    if (tr.intervalId !== null) window.clearInterval(tr.intervalId);
    if (tr.timerId !== null) window.clearTimeout(tr.timerId);
    tr.intervalId = null;
    tr.timerId = null;
    tr.active = false;
    tr.capturing = false;
    tr.queued = false;
    tr.frames = [];
  }, []);

  const flushTouchRound = useCallback(() => {
    const tr = touchRoundRef.current;
    if (!tr.active || tr.capturing || !tr.queued || tr.frames.length === 0) return;
    if (!enteredRef.current) return;
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || !sessionRef.current) return;
    // Serial: never start a new round while any user turn / ambient reply runs.
    if (phaseRef.current !== 'idle') return;
    if (ambientInFlightRef.current || ambientReplyingRef.current || streamRef.current?.active) return;
    const frames = tr.frames.slice().sort((a, b) => a.ts - b.ts);
    const span = frames[frames.length - 1].ts - frames[0].ts;
    const intervalMs =
      frames.length > 1 ? Math.max(120, Math.min(1500, Math.round(span / (frames.length - 1)))) : 330;
    // Claim this round synchronously (before the async sheet build) so no other
    // request can start concurrently.
    tr.active = false;
    tr.capturing = false;
    tr.queued = false;
    tr.frames = [];
    tr.gen += 1;
    ambientInFlightRef.current = true;
    ambientSeqRef.current += 1;
    const seq = ambientSeqRef.current;
    const gen = ambientBuildGenRef.current;
    void (async () => {
      try {
        const built = await buildAmbientSheets(frames, intervalMs);
        if (!built || built.images.length === 0) throw new Error('touch contact sheet build failed');
        if (gen !== ambientBuildGenRef.current) return;
        const activeWs = wsRef.current;
        if (!activeWs || activeWs.readyState !== WebSocket.OPEN) throw new Error('ws closed');
        ambientSegmentSeqRef.current += 1;
        ambientInFlightFramesRef.current = {
          seq,
          frames: built.replayFrames,
          intervalMs,
          timesMs: built.frameTimesMs,
        };
        activeWs.send(
          JSON.stringify({
            type: 'ambient',
            images: built.images,
            count: built.count,
            grid: built.grid,
            sources: built.sources,
            interval_ms: intervalMs,
            segment_ms: intervalMs * built.count,
            segment_id: ambientSegmentSeqRef.current,
            seq,
            stage_touch: getStageEngine()?.getStageMode?.() ?? null,
            // Force a reply (must-reply ambient rules) — this round was triggered
            // explicitly by the user touching the model.
            realtime: true,
          }),
        );
      } catch {
        if (gen === ambientBuildGenRef.current && ambientInFlightRef.current && !ambientReplyingRef.current) {
          ambientInFlightRef.current = false;
          ambientInFlightFramesRef.current = null;
        }
      }
    })();
  }, []);
  flushTouchRoundRef.current = flushTouchRound;

  const startTouchRound = useCallback(() => {
    const tr = touchRoundRef.current;
    if (tr.active) return;
    tr.active = true;
    tr.capturing = true;
    tr.queued = false;
    tr.frames = [];
    const gen = ++tr.gen;
    const addFrame = () => {
      const ts = Date.now();
      void captureStageDataIfActiveAsync(400, 0.78).then((stage) => {
        const cur = touchRoundRef.current;
        if (!stage || cur.gen !== gen || !cur.active) return;
        cur.frames.push({ ts, stage });
      });
    };
    addFrame();
    tr.intervalId = window.setInterval(addFrame, 330);
    // Trigger exactly 1 s after the touch starts.
    tr.timerId = window.setTimeout(() => {
      const cur = touchRoundRef.current;
      if (cur.gen !== gen) return;
      if (cur.intervalId !== null) window.clearInterval(cur.intervalId);
      cur.intervalId = null;
      cur.timerId = null;
      const finalTs = Date.now();
      void captureStageDataIfActiveAsync(400, 0.78).then((stage) => {
        const nowTr = touchRoundRef.current;
        if (nowTr.gen !== gen || !nowTr.active) return;
        if (stage) nowTr.frames.push({ ts: finalTs, stage });
        nowTr.capturing = false;
        nowTr.queued = true;
        flushTouchRoundRef.current();
      });
    }, 1000);
  }, []);

  const cancelAmbientRequest = useCallback(() => {
    clearTouchRound();
    const had = ambientInFlightRef.current || ambientReplyingRef.current;
    ambientAudioReplyRef.current = false;
    ambientBuildGenRef.current += 1;
    ambientInFlightRef.current = false;
    ambientInFlightFramesRef.current = null;
    ambientReplyingRef.current = false;
    setAmbientReplying(false);
    if (!had) return;
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: 'cancel_ambient', ambient_seq: ambientSeqRef.current }));
      } catch {
        /* ignore */
      }
    }
  }, [clearTouchRound]);

  const setMessagesSafe = useCallback((updater: (prev: ChatMessage[]) => ChatMessage[]) => {
    setMessages((prev) => {
      const next = updater(prev);
      messagesRef.current = next;
      return next;
    });
  }, []);

  const addSystemMessage = useCallback(
    (text: string, kind: 'system' | 'error' = 'system') => {
      const msg: ChatMessage = {
        id: uid('sys'),
        role: 'system',
        kind,
        text,
        createdAt: Date.now(),
      };
      setMessagesSafe((prev) => [...prev, msg]);
    },
    [setMessagesSafe],
  );

  const finalizeCancelledStream = useCallback(
    (stream: StreamState | null) => {
      if (!stream) return;
      const id = stream.assistantId;
      if (!id) return;
      setMessagesSafe((prev) =>
        prev.flatMap((m) => {
          if (m.id !== id) return [m];
          if (!m.text.trim()) return [];
          return [{ ...m, streaming: false, thinking: false, interrupted: true }];
        }),
      );
    },
    [setMessagesSafe],
  );

  const maybeFinishSpeaking = useCallback(() => {
    cancelIdleTimer();
    const check = () => {
      idleTimerRef.current = null;
      if (audioEngine.isPlaying()) return;
      const s = streamRef.current;
      if (s?.active) return;
      const p = phaseRef.current;
      if (p === 'speaking' || p === 'streaming' || p === 'thinking') {
        ambientAudioReplyRef.current = false;
        setPhase('idle');
      }
    };
    idleTimerRef.current = window.setTimeout(() => {
      check();
      if (idleTimerRef.current === null && phaseRef.current === 'speaking' && !streamRef.current?.active) {
        // If audio was still playing, the idle listener will call us again.
      }
    }, 140);
  }, [cancelIdleTimer, setPhase]);

  // Audio queue drained naturally.
  useEffect(
    () =>
      audioEngine.onIdle((reason) => {
        if (reason === 'stopped') {
          ambientAudioReplyRef.current = false;
          return;
        }
        if (reason !== 'finished') return;
        ambientAudioReplyRef.current = false;
        const p = phaseRef.current;
        if (p === 'speaking' && !streamRef.current?.active) maybeFinishSpeaking();
      }),
    [maybeFinishSpeaking],
  );

  // ------------------------------------------------------------------ turn dispatch
  const startTurn = useCallback(
    (payload: Record<string, unknown>, speak: boolean) => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        pushToast('error', '还没有连上本地服务', '请确认后端已启动后重试');
        setPhase('idle');
        return false;
      }
      cancelAmbientRequest();
      cancelIdleTimer();
      ambientReplyingRef.current = false;
      setAmbientReplying(false);
      const old = streamRef.current;
      if (old?.active) {
        old.active = false;
        finalizeCancelledStream(old);
      }
      audioEngine.stopPlayback();
      acceptTurnMinRef.current = Math.max(0, lastServerTurnIdRef.current + 1);
      streamRef.current = {
        active: true,
        assistantId: null,
        speakRequested: speak,
        audioStarted: false,
        startedAt: Date.now(),
        thinking: false,
        reasoning: '',
      };
      setPhase('thinking');
      ws.send(JSON.stringify(payload));
      return true;
    },
    [cancelAmbientRequest, cancelIdleTimer, finalizeCancelledStream, pushToast, setPhase],
  );

  const interruptTurn = useCallback(() => {
    cancelAmbientRequest();
    cancelIdleTimer();
    audioEngine.stopPlayback();
    const stream = streamRef.current;
    if (stream) {
      stream.active = false;
      finalizeCancelledStream(stream);
    }
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'interrupt' }));
    }
    setPhase('idle');
  }, [cancelAmbientRequest, cancelIdleTimer, finalizeCancelledStream, setPhase]);

  const sendChat = useCallback(
    (rawText?: string, opts?: { viaVoice?: boolean }) => {
      const text = (rawText ?? input).trim();
      if (!text) return;
      if (!sessionRef.current) {
        pushToast('warn', '还没进入对话', '请先点击“进入镜语”');
        return;
      }
      void audioEngine.unlock();
      let image: string | undefined;
      let stageTouch: 'hands' | 'mouse' | null = null;
      let stagePanel = false;
      const stageOnly = !autoVisionRef.current && propCatalogRef.current.instances.length > 0;
      if (autoVisionRef.current || stageOnly) {
        const frame = captureVisionImage(autoVisionRef.current);
        if (frame) {
          image = frame.image;
          stageTouch = frame.stage;
          stagePanel = frame.stagePanel;
        }
      }
      const msg: ChatMessage = {
        id: uid('u'),
        role: 'user',
        kind: 'chat',
        text,
        image,
        viaVoice: opts?.viaVoice,
        createdAt: Date.now(),
      };
      setInput('');
      const sent = startTurn(
        {
          type: 'chat',
          text,
          image,
          speak: ttsEnabledRef.current,
          thinking: thinkingEnabledRef.current,
          ...(stageTouch ? { stage_touch: stageTouch } : {}),
          ...(stagePanel ? { stage_panel: true } : {}),
        },
        ttsEnabledRef.current,
      );
      if (sent) setMessagesSafe((prev) => [...prev, msg]);
    },
    [captureVisionImage, input, pushToast, setMessagesSafe, startTurn],
  );

  const sendLook = useCallback(() => {
    if (!sessionRef.current) return;
    const camOn = !!cameraRef.current?.active;
    const scrOn = !!screenRef.current?.active;
    const stageOn = (getStageEngine()?.isStageActive?.() ?? false) && propCatalogRef.current.instances.length > 0;
    if (!camOn && !scrOn && !stageOn) {
      pushToast('info', '先开启摄像头、屏幕分享或添加画面道具', '她需要看到画面才能回应你此刻的样子');
      return;
    }
    const frame = captureVisionImage();
    if (!frame) {
      pushToast('warn', '画面还没准备好', '稍等一秒再试一次');
      return;
    }
    void audioEngine.unlock();
    const name = character?.name || '诗乃';
    const base = camOn && scrOn ? '镜头里的你和你的屏幕' : scrOn ? '你的屏幕' : camOn ? '镜头里的你' : '画面里的道具';
    const suffix = frame.stagePanel && (camOn || scrOn) ? '和画面里的道具' : '';
    const label = `让${name}看了看${base}${suffix}`;
    const msg: ChatMessage = {
      id: uid('look'),
      role: 'user',
      kind: 'look',
      text: label,
      createdAt: Date.now(),
    };
    const sent = startTurn(
      {
        type: 'look',
        image: frame.image,
        speak: ttsEnabledRef.current,
        thinking: thinkingEnabledRef.current,
        ...(frame.stage ? { stage_touch: frame.stage } : {}),
        ...(frame.stagePanel ? { stage_panel: true } : {}),
      },
      ttsEnabledRef.current,
    );
    if (sent) setMessagesSafe((prev) => [...prev, msg]);
  }, [captureVisionImage, character, pushToast, setMessagesSafe, startTurn]);

  const dispatchGreet = useCallback(() => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN || !sessionRef.current) return;
    const speak = sessionRef.current.tts_enabled ?? true;
    const ok = startTurn(
      { type: 'greet', speak, thinking: thinkingEnabledRef.current },
      speak,
    );
    if (ok) greetingPendingRef.current = false;
  }, [startTurn]);
  const dispatchGreetRef = useRef(dispatchGreet);
  dispatchGreetRef.current = dispatchGreet;

  // ------------------------------------------------------------------ voice input
  const handleRecordStart = useCallback(
    (_mode: RecordMode) => {
      cancelAmbientRequest();
      cancelIdleTimer();
      audioEngine.stopPlayback();
      setPhase('recording');
    },
    [cancelAmbientRequest, cancelIdleTimer, setPhase],
  );

  const handleAudioReady = useCallback(
    async (blob: Blob, info: { durationMs: number; mode: RecordMode }) => {
      setPhase('transcribing');
      try {
        const res = await api.transcribeAudio(
          blob,
          asrLanguageRef.current === 'auto' ? 'auto' : asrLanguageRef.current,
          undefined,
          configRef.current?.characters.find((c) => c.id === sessionRef.current?.character)?.name ||
            sessionRef.current?.character_name ||
            '',
        );
        const text = (res.text || '').trim();
        if (!text) {
          // Manual push-to-talk gets a gentle hint; hands-free false triggers
          // (noise / echo) stay silent and simply return to idle.
          if (info.mode === 'manual') addSystemMessage('没太听清，可以再说一次吗？');
          setPhase('idle');
          return;
        }
        if (info.durationMs > 500) {
          // no-op: kept for readability of timing info
        }
        sendChat(text, { viaVoice: true });
      } catch (e) {
        addSystemMessage(`语音识别失败：${errText(e)}`, 'error');
        pushToast('error', '没能识别刚才的话', errText(e));
        setPhase('idle');
      }
    },
    [addSystemMessage, pushToast, sendChat, setPhase],
  );

  const handleRecordAbort = useCallback(
    (_mode: RecordMode) => {
      if (phaseRef.current === 'recording') setPhase('idle');
    },
    [setPhase],
  );

  const handleVoiceError = useCallback(
    (message: string) => {
      pushToast('error', '麦克风不可用', message);
    },
    [pushToast],
  );

  const vadEnabled = entered && handsFree && phase === 'idle' && wsConnected;
  const bargeInEnabled =
    entered &&
    handsFree &&
    wsConnected &&
    (phase === 'thinking' || phase === 'streaming' || phase === 'speaking');

  // Full-duplex barge-in: invoked the moment the user starts talking over her.
  // Stops local playback, cancels the in-flight reply on the backend and marks
  // the partial message as interrupted. The hook starts recording right after
  // this returns (onRecordStart switches the phase to 'recording').
  const handleBargeIn = useCallback(() => {
    cancelAmbientRequest();
    cancelIdleTimer();
    audioEngine.stopPlayback();
    const stream = streamRef.current;
    if (stream) {
      stream.active = false;
      finalizeCancelledStream(stream);
    }
    ambientInFlightRef.current = false;
    ambientReplyingRef.current = false;
    setAmbientReplying(false);
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: 'interrupt' }));
      } catch {
        /* ignore */
      }
    }
  }, [cancelAmbientRequest, cancelIdleTimer, finalizeCancelledStream]);

  const voiceInput = useVoiceInput({
    handsFree,
    vadEnabled,
    bargeInEnabled,
    onBargeIn: handleBargeIn,
    entered,
    onRecordStart: handleRecordStart,
    onAudioReady: (blob, info) => void handleAudioReady(blob, info),
    onRecordAbort: handleRecordAbort,
    onError: handleVoiceError,
  });
  const voiceRef = useRef(voiceInput);
  voiceRef.current = voiceInput;

  const handleMicClick = useCallback(() => {
    if (!enteredRef.current || !sessionRef.current) return;
    void audioEngine.unlock();
    const p = phaseRef.current;
    if (p === 'recording') {
      voiceRef.current.stopManual();
      return;
    }
    if (p === 'transcribing') return;
    if (p === 'thinking' || p === 'streaming' || p === 'speaking') {
      interruptTurn();
    }
    void voiceRef.current.startManual();
  }, [interruptTurn]);

  const handleToggleHandsFree = useCallback(async () => {
    if (!wsRef.current) return;
    void audioEngine.unlock();
    const next = !handsFreeRef.current;
    if (next) {
      const ok = await voiceRef.current.ensureMic();
      if (!ok) return;
      handsFreeRef.current = true;
      setHandsFreeState(true);
    } else {
      handsFreeRef.current = false;
      setHandsFreeState(false);
    }
  }, []);

  // ------------------------------------------------------------------ server events
  const handleServerEvent = useCallback(
    (ev: ServerEvent) => {
      if (typeof ev.turn_id === 'number') {
        if (ev.turn_id < acceptTurnMinRef.current) return; // stale event from an interrupted turn
        if (ev.turn_id > lastServerTurnIdRef.current) lastServerTurnIdRef.current = ev.turn_id;
      }
      if (ev.type === 'prop') {
        if (ev.state) {
          const st = ev.state;
          setPropCatalog((prev) => ({
            ...prev,
            instances: Array.isArray(st.instances) ? st.instances : prev.instances,
            animations: Array.isArray(st.animations) ? st.animations : prev.animations,
          }));
        }
        return;
      }
      const ambientEv = Boolean(ev.ambient);
      if (ambientEv && (phaseRef.current === 'recording' || phaseRef.current === 'transcribing')) return;
      const stream = streamRef.current;
      switch (ev.type) {
        case 'ambient_skip': {
          ambientInFlightRef.current = false;
          ambientInFlightFramesRef.current = null;
          if (ev.reason === 'cooldown' && typeof ev.next_in === 'number' && ev.next_in > 0) {
            ambientCooldownUntilRef.current = Math.max(
              ambientCooldownUntilRef.current,
              Date.now() + ev.next_in * 1000,
            );
          }
          maybeSendAmbientRef.current();
          flushTouchRoundRef.current();
          break;
        }
        case 'hello': {
          if (ev.session) {
            sessionRef.current = ev.session;
            setSession(ev.session);
            if (typeof ev.session.thinking === 'boolean' && ev.session.thinking !== thinkingEnabledRef.current) {
              thinkingEnabledRef.current = ev.session.thinking;
              setThinkingEnabled(ev.session.thinking);
              persistPrefs({ thinkingEnabled: ev.session.thinking });
            }
            if (typeof ev.session.realtime === 'boolean' && ev.session.realtime !== realtimeEnabledRef.current) {
              realtimeEnabledRef.current = ev.session.realtime;
              setRealtimeEnabled(ev.session.realtime);
              persistPrefs({ realtimeEnabled: ev.session.realtime });
            }
          }
          break;
        }
        case 'session': {
          if (ev.session) {
            sessionRef.current = ev.session;
            setSession(ev.session);
            if (typeof ev.session.thinking === 'boolean' && ev.session.thinking !== thinkingEnabledRef.current) {
              thinkingEnabledRef.current = ev.session.thinking;
              setThinkingEnabled(ev.session.thinking);
              persistPrefs({ thinkingEnabled: ev.session.thinking });
            }
            if (typeof ev.session.realtime === 'boolean' && ev.session.realtime !== realtimeEnabledRef.current) {
              realtimeEnabledRef.current = ev.session.realtime;
              setRealtimeEnabled(ev.session.realtime);
              persistPrefs({ realtimeEnabled: ev.session.realtime });
            }
          }
          break;
        }
        case 'status': {
          if (ev.phase === 'thinking' && ambientEv) {
            // Ambient check passed: she chose to speak on her own.
            const cur = streamRef.current;
            const meta = ambientInFlightFramesRef.current;
            const frames = meta && (ev.ambient_seq === undefined || meta.seq === ev.ambient_seq) ? meta.frames : undefined;
            const frameIntervalMs = meta && frames === meta.frames ? meta.intervalMs : undefined;
            const frameTimesMs = meta && frames === meta.frames ? meta.timesMs : undefined;
            if (!cur?.active) {
              streamRef.current = {
                active: true,
                assistantId: null,
                speakRequested: sessionRef.current?.tts_enabled ?? true,
                audioStarted: false,
                startedAt: Date.now(),
                ambient: true,
                frames,
                frameIntervalMs,
                frameTimesMs,
              };
            } else {
              cur.ambient = true;
              if (frames) {
                cur.frames = frames;
                cur.frameIntervalMs = frameIntervalMs;
                cur.frameTimesMs = frameTimesMs;
              }
            }
            ambientReplyingRef.current = true;
            setAmbientReplying(true);
            if (phaseRef.current === 'idle') setPhase('thinking');
          } else if (ev.phase === 'thinking' && stream?.active) {
            // Normal turn: bind the "thinking" state to the assistant reply
            // placeholder right below the user's message.
            const useThinking =
              ev.thinking !== undefined ? Boolean(ev.thinking) : thinkingEnabledRef.current;
            stream.thinking = useThinking;
            if (!stream.assistantId) {
              const id = uid('a');
              stream.assistantId = id;
              stream.reasoning = stream.reasoning || '';
              setMessagesSafe((prev) => [
                ...prev,
                {
                  id,
                  role: 'assistant',
                  text: '',
                  streaming: true,
                  thinking: useThinking,
                  createdAt: Date.now(),
                },
              ]);
            }
          } else if (ev.phase === 'streaming') {
            if (stream?.active && !stream.audioStarted && phaseRef.current === 'thinking') setPhase('streaming');
          } else if (ev.phase === 'idle' && ambientEv) {
            // Backend task for this ambient round is finished (done + session +
            // status idle already sent); if the buffered span is ready, start the
            // next inference immediately — even while TTS audio keeps playing.
            maybeSendAmbientRef.current();
          } else if (ev.phase === 'speaking') {
            if (stream?.active) {
              stream.audioStarted = true;
              if (phaseRef.current !== 'speaking') setPhase('speaking');
            }
          }
          break;
        }
        case 'reasoning': {
          if (!stream?.active || stream.ambient) return;
          const piece = ev.text || '';
          if (!piece) return;
          if (!stream.assistantId) {
            const id = uid('a');
            stream.assistantId = id;
            stream.reasoning = '';
            setMessagesSafe((prev) => [
              ...prev,
              {
                id,
                role: 'assistant',
                text: '',
                streaming: true,
                thinking: true,
                reasoning: piece,
                createdAt: Date.now(),
              },
            ]);
            stream.reasoning = piece;
            stream.thinking = true;
            return;
          }
          stream.reasoning = (stream.reasoning || '') + piece;
          stream.thinking = true;
          const id = stream.assistantId;
          setMessagesSafe((prev) =>
            prev.map((m) =>
              m.id === id
                ? { ...m, reasoning: (m.reasoning || '') + piece, thinking: true }
                : m,
            ),
          );
          break;
        }
        case 'delta': {
          if (!stream?.active) return;
          const piece = ev.text || '';
          if (!piece) return;
          stream.thinking = false;
          if (!stream.assistantId) {
            const id = uid('a');
            stream.assistantId = id;
            const msg: ChatMessage = {
              id,
              role: 'assistant',
              text: piece,
              streaming: true,
              thinking: false,
              reasoning: stream.reasoning || undefined,
              ambient: ambientEv || stream.ambient || false,
              frames: stream.ambient ? stream.frames : undefined,
              frameIntervalMs: stream.ambient ? stream.frameIntervalMs : undefined,
              frameTimesMs: stream.ambient ? stream.frameTimesMs : undefined,
              createdAt: Date.now(),
            };
            setMessagesSafe((prev) => [...prev, msg]);
          } else {
            const id = stream.assistantId;
            setMessagesSafe((prev) =>
              prev.map((m) =>
                m.id === id ? { ...m, text: m.text + piece, thinking: false } : m,
              ),
            );
          }
          if (phaseRef.current === 'thinking') setPhase('streaming');
          break;
        }
        case 'motion': {
          if (ev.motion && Array.isArray(ev.motion.keyframes)) {
            setAvatarMotion((prev) => ({ seq: (prev?.seq ?? 0) + 1, data: ev.motion as AvatarMotion }));
          }
          break;
        }
        case 'avatar': {
          const merged = ev.merged || ev.controls;
          if (merged) {
            setAvatarTarget(merged);
            setAvatarTurnId(ev.turn_id ?? 0);
            setRigUpdatedAt(Date.now());
            const id = streamRef.current?.assistantId;
            if (id) {
              setMessagesSafe((prev) =>
                prev.map((m) => (m.id === id ? { ...m, controls: merged } : m)),
              );
            }
          }
          break;
        }
        case 'audio': {
          if (!stream?.active || !ev.data) return;
          if (ambientEv && ambientAudioReplyRef.current) {
            // A newer ambient reply is ready: drop stale queued chunks and
            // quickly fade the current chunk so realtime stays in sync without
            // accumulating a multi-second playback backlog.
            audioEngine.replaceAmbientPlayback();
            ambientAudioReplyRef.current = false;
          }
          stream.audioStarted = true;
          cancelIdleTimer();
          if (phaseRef.current !== 'speaking') setPhase('speaking');
          void audioEngine.enqueueWavBase64(ev.data);
          break;
        }
        case 'tts_error': {
          const detail = typeof ev.message === 'string' ? ev.message : '未知错误';
          pushToast('warn', '语音合成出了点小问题', detail);
          break;
        }
        case 'done': {
          if (!stream?.active) return;
          stream.active = false;
          cancelIdleTimer();
          ambientInFlightRef.current = false;
          ambientInFlightFramesRef.current = null;
          ambientReplyingRef.current = false;
          setAmbientReplying(false);
          const m = typeof ev.message === 'object' && ev.message ? ev.message : null;
          const finalText = m?.text || '';
          const finalControls = m?.controls;
          const existingId = stream.assistantId;
          const wasAmbient = Boolean(m?.ambient || ev.ambient || stream.ambient);
          if (wasAmbient) {
            // Leave a natural pause after this reply instead of immediately
            // firing the next observation; capture keeps running so the next
            // round sees a longer span of frames.
            const cfgPause = Number(configRef.current?.limits?.ambient_reply_pause_ms);
            const pauseMs =
              Number.isFinite(cfgPause) && cfgPause >= 0
                ? cfgPause
                : AMBIENT_REPLY_PAUSE_MS_DEFAULT;
            ambientCooldownUntilRef.current = Math.max(
              ambientCooldownUntilRef.current,
              Date.now() + pauseMs,
            );
          }
          const audioStillPlaying = audioEngine.isPlaying();
          const finalReasoning =
            stream.reasoning || (typeof m?.reasoning === 'string' ? m.reasoning : '') || undefined;
          const finalMsg: ChatMessage = {
            id: existingId || m?.id || uid('a'),
            role: 'assistant',
            text: finalText,
            controls: finalControls,
            metrics: ev.metrics,
            createdAt: Date.now(),
            streaming: false,
            thinking: false,
            reasoning: finalReasoning,
            ambient: wasAmbient,
            frames: stream.frames,
            frameIntervalMs: stream.frameIntervalMs,
            frameTimesMs: stream.frameTimesMs,
          };
          setMessagesSafe((prev) => {
            const next =
              existingId && prev.some((x) => x.id === existingId)
                ? prev.map((x) =>
                    x.id === existingId ? { ...finalMsg, createdAt: x.createdAt } : x,
                  )
                : [...prev, finalMsg];
            return pruneAmbientFrames(next);
          });
          stream.frames = undefined;
          stream.frameIntervalMs = undefined;
          stream.frameTimesMs = undefined;
          stream.reasoning = undefined;
          stream.thinking = false;
          if (finalControls) {
            setAvatarTarget(finalControls);
            setAvatarTurnId(ev.turn_id ?? 0);
            setRigUpdatedAt(Date.now());
          }
          if (!chatOpenRef.current) setUnreadCount((n) => n + 1);
          if (wasAmbient && audioStillPlaying) {
            ambientAudioReplyRef.current = true;
          }
          if (stream.audioStarted || audioStillPlaying) {
            maybeFinishSpeaking();
          } else {
            ambientAudioReplyRef.current = false;
            setPhase('idle');
          }
          break;
        }
        case 'error': {
          const message = typeof ev.message === 'string' ? ev.message : '未知错误';
          ambientInFlightRef.current = false;
          ambientReplyingRef.current = false;
          setAmbientReplying(false);
          if (stream) {
            stream.active = false;
            const id = stream.assistantId;
            if (id) {
              setMessagesSafe((prev) =>
                prev.flatMap((m) => {
                  if (m.id !== id) return [m];
                  if (!m.text.trim()) return [];
                  return [{ ...m, streaming: false, thinking: false, interrupted: true }];
                }),
              );
            }
          }
          addSystemMessage(friendlyError(message), 'error');
          setPhase('idle');
          break;
        }
        case 'interrupted': {
          ambientInFlightRef.current = false;
          ambientReplyingRef.current = false;
          setAmbientReplying(false);
          break;
        }
        case 'pong':
        case 'vision':
        default:
          break;
      }
    },
    [
      addSystemMessage,
      cancelIdleTimer,
      maybeFinishSpeaking,
      persistPrefs,
      pushToast,
      setMessagesSafe,
      setPhase,
    ],
  );

  useEffect(() => {
    handlersRef.current.onEvent = handleServerEvent;
  }, [handleServerEvent]);

  // ------------------------------------------------------------------ WebSocket lifecycle
  useEffect(() => {
    if (!entered || !session?.id) return;
    let closedByUs = false;
    let retry = 0;
    let reconnectTimer: number | null = null;
    let ws: WebSocket | null = null;

    const connect = () => {
      if (closedByUs) return;
      ws = new WebSocket(api.wsUrl(session!.id));
      wsRef.current = ws;
      ws.onopen = () => {
        if (wsRef.current !== ws) return;
        retry = 0;
        lastServerTurnIdRef.current = -1;
        acceptTurnMinRef.current = 0;
        setWsConnected(true);
        const queued = clothWsQueueRef.current;
        if (queued.length) {
          clothWsQueueRef.current = [];
          for (const text of queued) {
            try {
              ws?.send(text);
            } catch {
              break;
            }
          }
        }
        if (greetingPendingRef.current) {
          window.setTimeout(() => {
            if (wsRef.current === ws) dispatchGreetRef.current();
          }, 0);
        }
      };
      ws.onmessage = (event) => {
        try {
          const data = JSON.parse(event.data) as ServerEvent;
          handlersRef.current.onEvent(data);
        } catch {
          /* ignore malformed frames */
        }
      };
      ws.onclose = () => {
        if (wsRef.current === ws) wsRef.current = null;
        setWsConnected(false);
        if (closedByUs) return;
        retry = Math.min(retry + 1, 6);
        reconnectTimer = window.setTimeout(connect, 500 * retry);
      };
      ws.onerror = () => {
        try {
          ws?.close();
        } catch {
          /* ignore */
        }
      };
    };
    connect();
    return () => {
      closedByUs = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      if (ws) {
        ws.onclose = null;
        ws.onmessage = null;
        ws.onopen = null;
        ws.onerror = null;
        try {
          ws.close();
        } catch {
          /* ignore */
        }
      }
      wsRef.current = null;
      clearAmbientBuffers();
      clearTouchRound();
      ambientCooldownUntilRef.current = 0;
      ambientInFlightRef.current = false;
      ambientReplyingRef.current = false;
      setAmbientReplying(false);
      setWsConnected(false);
    };
  }, [entered, session?.id]);

  // ------------------------------------------------------------------ ambient vision (2 fps capture → 2.5 s segments → serial queue)
  // Capture at 2 fps whenever the camera/screen vision source is on and ambient
  // observation is enabled — also while she is recording/thinking/speaking.
  // Every 5 frames become one ordered video segment; queued segments are sent
  // one by one only when idle, and dropped from the front if more than 3 pile up.
  useEffect(() => {
    const eligible = entered && ambientEnabled && visionSourceActive && wsConnected && !!session?.id;
    if (!eligible) {
      clearAmbientBuffers();
      return;
    }
    captureAmbientFrame();
    const id = window.setInterval(captureAmbientFrame, AMBIENT_CAPTURE_MS);
    return () => {
      window.clearInterval(id);
      clearAmbientBuffers();
    };
  }, [entered, ambientEnabled, visionSourceActive, wsConnected, session?.id, captureAmbientFrame, clearAmbientBuffers]);

  // As soon as a busy period ends and we are back to idle, drain queued
  // segments (e.g. what happened while she was talking) in order.
  useEffect(() => {
    if (phase !== 'idle') return;
    if (!entered || !ambientEnabled || !visionSourceActive || !wsConnected || !session?.id) return;
    maybeSendAmbientRef.current();
  }, [phase, entered, ambientEnabled, visionSourceActive, wsConnected, session?.id, ambientReplying]);

  // Touch-triggered replies wait for serial clearance (idle, no ambient/turn in
  // flight) before starting the next round.
  useEffect(() => {
    if (phase !== 'idle') return;
    if (!entered || !wsConnected || !session?.id) return;
    flushTouchRoundRef.current();
  }, [phase, entered, wsConnected, session?.id, ambientReplying]);

  // ------------------------------------------------------------------ enter & sessions
  const enterApp = useCallback(async () => {
    if (entering) return;
    setEntering(true);
    try {
      // Unlock Web Audio inside the user gesture before any await.
      await audioEngine.unlock();
      audioEngine.setVolume(volume);
      const cfg = configRef.current;
      if (!sessionRef.current) {
        const input0 = {
          character: selectedCharacterId,
          voice,
          style,
          tts_enabled: ttsEnabledRef.current,
          vision: autoVisionRef.current,
          thinking: thinkingEnabledRef.current,
          realtime: realtimeEnabledRef.current,
          asr_language: asrLanguageRef.current,
        };
        try {
          const s = await api.createSession(input0);
          sessionRef.current = s;
          setSession(s);
        } catch (e) {
          // Allow entering even if the backend is briefly unavailable; chat will explain.
          pushToast('warn', '未能创建会话', errText(e));
        }
      }
      greetingPendingRef.current = true;
      enteredRef.current = true;
      setEntered(true);
      persistPrefs({
        character: selectedCharacterId,
        voice,
        style,
        ttsEnabled: ttsEnabledRef.current,
        thinkingEnabled: thinkingEnabledRef.current,
        realtimeEnabled: realtimeEnabledRef.current,
        autoVision: autoVisionRef.current,
        asrLanguage: asrLanguageRef.current,
        volume,
      });
      void api
        .getHealth(true)
        .then(setHealth)
        .catch(() => undefined);
    } finally {
      setEntering(false);
    }
  }, [entering, persistPrefs, pushToast, selectedCharacterId, style, voice, volume]);

  const beginNewSession = useCallback(
    async (opts: { character?: string; voice?: string; keepCharacter?: boolean } = {}) => {
      const cfg = configRef.current;
      const cur = sessionRef.current;
      const charId = opts.character || cur?.character || selectedCharacterId;
      const ch = cfg?.characters.find((c) => c.id === charId) || cfg?.characters[0];
      const nextVoice =
        opts.voice ||
        (opts.character ? ch?.default_voice : cur?.voice) ||
        ch?.default_voice ||
        'Serena';
      const nextStyle = cur?.style || style;
      const nextTts = cur?.tts_enabled ?? ttsEnabledRef.current;
      const nextThinking = thinkingEnabledRef.current;
      const nextRealtime = realtimeEnabledRef.current;
      const nextVision = autoVisionRef.current;
      const nextLang = asrLanguageRef.current;

      // Stop current activity before switching.
      cancelAmbientRequest();
      clearAmbientBuffers();
      ambientCooldownUntilRef.current = 0;
      ambientInFlightRef.current = false;
      ambientReplyingRef.current = false;
      setAmbientReplying(false);
      cancelIdleTimer();
      audioEngine.stopPlayback();
      const oldStream = streamRef.current;
      if (oldStream) oldStream.active = false;
      streamRef.current = null;
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        try {
          wsRef.current.send(JSON.stringify({ type: 'interrupt' }));
        } catch {
          /* ignore */
        }
      }
      setMessagesSafe(() => []);
      setAvatarTarget(undefined);
      setAvatarMotion(null);
      setAvatarTurnId(0);
      setRigUpdatedAt(0);
      setInput('');
      setUnreadCount(0);
      setPhase('idle');
      setSelectedCharacterId(charId);
      setVoice(nextVoice);
      try {
        const s = await api.createSession({
          character: charId,
          voice: nextVoice,
          style: nextStyle,
          tts_enabled: nextTts,
          vision: nextVision,
          thinking: nextThinking,
          realtime: nextRealtime,
          asr_language: nextLang,
        });
        sessionRef.current = s;
        setSession(s);
        persistPrefs({
          character: charId,
          voice: s.voice,
          style: s.style,
          ttsEnabled: s.tts_enabled,
          thinkingEnabled: nextThinking,
          realtimeEnabled: nextRealtime,
          autoVision: nextVision,
          asrLanguage: s.asr_language,
          volume,
        });
        greetingPendingRef.current = true;
      } catch (e) {
        pushToast('error', '切换失败', errText(e));
      }
    },
    [cancelAmbientRequest, cancelIdleTimer, persistPrefs, pushToast, selectedCharacterId, setMessagesSafe, setPhase, style, volume],
  );

  const resetConversation = useCallback(async () => {
    const cur = sessionRef.current;
    if (!cur) return;
    if (
      !window.confirm(
        '确定开始新对话吗？\n当前角色的对话记录与该角色对你的记忆都会被清空（其他角色的记忆不受影响）。',
      )
    ) {
      return;
    }
    cancelAmbientRequest();
    clearAmbientBuffers();
    ambientCooldownUntilRef.current = 0;
    ambientInFlightRef.current = false;
    ambientReplyingRef.current = false;
    setAmbientReplying(false);
    cancelIdleTimer();
    audioEngine.stopPlayback();
    const s = streamRef.current;
    if (s) s.active = false;
    streamRef.current = null;
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      try {
        wsRef.current.send(JSON.stringify({ type: 'interrupt' }));
      } catch {
        /* ignore */
      }
    }
    setMessagesSafe(() => []);
    setAvatarTarget(undefined);
    setAvatarMotion(null);
    setRigUpdatedAt(0);
    setPhase('idle');
    try {
      const fresh = await api.resetSession(cur.id);
      sessionRef.current = fresh;
      setSession(fresh);
      greetingPendingRef.current = true;
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        dispatchGreet();
      }
    } catch (e) {
      pushToast('error', '重置对话失败', errText(e));
    }
  }, [cancelAmbientRequest, cancelIdleTimer, dispatchGreet, pushToast, setMessagesSafe, setPhase]);

  // ------------------------------------------------------------------ settings updates
  const patchSessionLocal = useCallback((patch: Partial<SessionInfo>) => {
    setSession((prev) => {
      if (!prev) return prev;
      const next = { ...prev, ...patch };
      sessionRef.current = next;
      return next;
    });
  }, []);

  const updateSessionRemote = useCallback(
    async (
      patch: Partial<
        Pick<
          SessionInfo,
          'voice' | 'style' | 'tts_enabled' | 'vision' | 'thinking' | 'realtime' | 'asr_language'
        >
      >,
    ) => {
      const id = sessionRef.current?.id;
      if (!id) return;
      try {
        const s = await api.patchSession(id, patch);
        sessionRef.current = s;
        setSession(s);
      } catch (e) {
        pushToast('warn', '设置同步失败', errText(e));
      }
    },
    [pushToast],
  );

  const handleVoiceChange = useCallback(
    (v: string) => {
      setVoice(v);
      patchSessionLocal({ voice: v });
      persistPrefs({ voice: v });
      void updateSessionRemote({ voice: v });
    },
    [patchSessionLocal, persistPrefs, updateSessionRemote],
  );

  const handleStyleChange = useCallback(
    (v: string) => {
      setStyle(v);
      patchSessionLocal({ style: v });
      persistPrefs({ style: v });
      void updateSessionRemote({ style: v });
    },
    [patchSessionLocal, persistPrefs, updateSessionRemote],
  );

  const handleAsrLanguageChange = useCallback(
    (v: string) => {
      setAsrLanguage(v);
      patchSessionLocal({ asr_language: v });
      persistPrefs({ asrLanguage: v });
      void updateSessionRemote({ asr_language: v });
    },
    [patchSessionLocal, persistPrefs, updateSessionRemote],
  );

  const handleTtsEnabledChange = useCallback(
    (v: boolean) => {
      setTtsEnabled(v);
      patchSessionLocal({ tts_enabled: v });
      persistPrefs({ ttsEnabled: v });
      void updateSessionRemote({ tts_enabled: v });
    },
    [patchSessionLocal, persistPrefs, updateSessionRemote],
  );

  const handleThinkingChange = useCallback(
    (v: boolean) => {
      thinkingEnabledRef.current = v;
      setThinkingEnabled(v);
      patchSessionLocal({ thinking: v });
      persistPrefs({ thinkingEnabled: v });
      void updateSessionRemote({ thinking: v });
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: 'update', thinking: v }));
        } catch {
          /* ignore */
        }
      }
    },
    [patchSessionLocal, persistPrefs, updateSessionRemote],
  );

  const handleAutoVisionChange = useCallback(
    (v: boolean) => {
      setAutoVision(v);
      patchSessionLocal({ vision: v });
      persistPrefs({ autoVision: v });
      if (v && !camera.active && !screenRef.current?.active) void camera.start();
      void updateSessionRemote({ vision: v });
    },
    [camera, patchSessionLocal, persistPrefs, updateSessionRemote],
  );

  const handleHandsChange = useCallback(
    (v: boolean) => {
      setHandsEnabled(v);
      persistPrefs({ handsEnabled: v });
      if (v && !camera.active) void camera.start();
    },
    [camera, persistPrefs],
  );

  // Touch-only path: no camera and no screen share, but the user is pressing
  // on the model with the mouse. Start collecting stage frames; exactly 1 s
  // after the touch start a single serial reply round is sent (see flushTouchRound).
  const sendClothMessage = useCallback((payload: unknown) => {
    const text = JSON.stringify(payload);
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(text);
        return;
      } catch {
        /* fall through to queue */
      }
    }
    clothWsQueueRef.current.push(text);
    if (clothWsQueueRef.current.length > 64) {
      clothWsQueueRef.current.splice(0, clothWsQueueRef.current.length - 64);
    }
  }, []);

  const handleClothState = useCallback(
    (parts: ClothPartInfo[]) => sendClothMessage({ type: 'cloth_reset', parts }),
    [sendClothMessage],
  );

  const handleClothTear = useCallback(
    (events: ClothTearEvent[]) => sendClothMessage({ type: 'cloth_torn', events }),
    [sendClothMessage],
  );

  const handleStageTouchStart = useCallback(
    (mode: 'hands' | 'mouse') => {
      if (mode !== 'mouse') return;
      if (cameraRef.current?.active || screenRef.current?.active) return;
      if (!enteredRef.current || !sessionRef.current) return;
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      if (touchRoundRef.current.active) return; // one pending touch round at a time
      startTouchRound();
    },
    [startTouchRound],
  );

  // Commit a manual drag / gizmo edit of a stage prop: update local state
  // immediately and persist the new transform to the backend scene.
  const handlePropTransformCommit = useCallback(
    (propId: string, transform: { position: Vec3; rotation: Vec3; scale: number }) => {
      const cur = propCatalogRef.current;
      const target = cur.instances.find((i) => i.id === propId);
      if (!target) return;
      const instances = cur.instances.map((i) =>
        i.id === propId
          ? {
              ...i,
              position: transform.position,
              rotation: transform.rotation,
              scale: transform.scale,
              playing: null,
            }
          : i,
      );
      const next: PropCatalog = { ...cur, instances };
      propCatalogRef.current = next;
      setPropCatalog(next);
      void api
        .savePropScene({ instances, animations: cur.animations })
        .then((cat) => {
          propCatalogRef.current = cat;
          setPropCatalog(cat);
        })
        .catch((e) => pushToast('error', '保存道具位置失败', errText(e)));
    },
    [pushToast],
  );

  const handleVolumeChange = useCallback(
    (v: number) => {
      setVolume(v);
      audioEngine.setVolume(v);
      persistPrefs({ volume: v });
    },
    [persistPrefs],
  );

  const stopPreview = useCallback(() => {
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    audioEngine.stopPlayback();
    setPreviewing(false);
  }, []);

  const handlePreview = useCallback(async () => {
    const cur = sessionRef.current;
    if (!cur) return;
    void audioEngine.unlock();
    if (phaseRef.current === 'speaking' || phaseRef.current === 'thinking' || phaseRef.current === 'streaming') {
      interruptTurn();
    } else {
      audioEngine.stopPlayback();
    }
    const ctrl = new AbortController();
    previewAbortRef.current = ctrl;
    setPreviewing(true);
    setPreviewError(null);
    setPreviewInfo(null);
    const name = configRef.current?.characters.find((c) => c.id === cur.character)?.name || '诗乃';
    try {
      const text = `你好呀，我是${name}。很高兴在这样的时刻，遇见你。`;
      const res = await api.synthesizePreview(
        text,
        { voice: cur.voice, style: cur.style, emotion: 'happy' },
        ctrl.signal,
      );
      if (ctrl.signal.aborted) return;
      setPreviewInfo(
        `已合成 ${res.duration.toFixed(1)} 秒语音 · 耗时 ${(res.elapsedMs / 1000).toFixed(2)} 秒`,
      );
      await audioEngine.playPreview(res.wav);
    } catch (e) {
      if ((e as Error).name === 'AbortError') return;
      setPreviewError(errText(e));
    } finally {
      if (previewAbortRef.current === ctrl) previewAbortRef.current = null;
      setPreviewing(false);
    }
  }, [interruptTurn]);

  const handleAmbientEnabledChange = useCallback(
    (enabled: boolean) => {
      ambientEnabledRef.current = enabled;
      setAmbientEnabled(enabled);
      persistPrefs({ ambientEnabled: enabled });
      if (!enabled) {
        cancelAmbientRequest();
        clearAmbientBuffers();
        ambientCooldownUntilRef.current = 0;
        // Realtime mode is meaningless without ambient observation.
        if (realtimeEnabledRef.current) {
          realtimeEnabledRef.current = false;
          setRealtimeEnabled(false);
          persistPrefs({ realtimeEnabled: false });
          patchSessionLocal({ realtime: false });
          void updateSessionRemote({ realtime: false });
        }
      }
    },
    [cancelAmbientRequest, patchSessionLocal, persistPrefs, updateSessionRemote],
  );

  const handleRealtimeChange = useCallback(
    (enabled: boolean) => {
      realtimeEnabledRef.current = enabled;
      setRealtimeEnabled(enabled);
      patchSessionLocal({ realtime: enabled });
      persistPrefs({ realtimeEnabled: enabled });
      void updateSessionRemote({ realtime: enabled });
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: 'update', realtime: enabled }));
        } catch {
          /* ignore */
        }
      }
      if (enabled) {
        // Realtime always replies to every segment, so it needs ambient capture on.
        if (!ambientEnabledRef.current) handleAmbientEnabledChange(true);
        const camOn = !!cameraRef.current?.active;
        const scrOn = !!screenRef.current?.active;
        if (!camOn && !scrOn) {
          pushToast(
            'info',
            '实时模式已开启',
            '打开摄像头或屏幕分享后，她会持续对每一段画面开口回应',
          );
        }
      }
    },
    [handleAmbientEnabledChange, patchSessionLocal, persistPrefs, pushToast, updateSessionRemote],
  );

  const applyCharacterUpdate = useCallback((character: CharacterInfo, partial: Partial<AppConfig>) => {
    setConfig((prev) => (prev ? { ...prev, ...partial } : prev));
    if (sessionRef.current?.character === character.id) {
      const patch = { character_name: character.name, character_latin: character.latin };
      sessionRef.current = { ...sessionRef.current, ...patch };
      setSession((prev) => (prev ? { ...prev, ...patch } : prev));
    }
  }, []);

  const handleConfigChange = useCallback((partial: Partial<AppConfig>) => {
    setConfig((prev) => (prev ? { ...prev, ...partial } : prev));
  }, []);

  const handleSaveCharacter = useCallback(
    async (id: string, patch: api.CharacterPatch): Promise<CharacterSaveResult> => {
      try {
        const res = await api.updateCharacter(id, patch);
        applyCharacterUpdate(res.character, res.config);
        pushToast('success', '角色设定已保存', `「${res.character.name}」的新设定会在下一句对话生效`);
        return { ok: true, character: res.character };
      } catch (e) {
        const msg = errText(e);
        pushToast('error', '保存角色设定失败', msg);
        return { ok: false, error: msg };
      }
    },
    [applyCharacterUpdate, pushToast],
  );

  const handleSaveOwner = useCallback(
    async (name: string, profile: string): Promise<boolean> => {
      try {
        const next = await api.updateOwner({ name, profile });
        setConfig((prev) => (prev ? { ...prev, owner: next } : prev));
        pushToast(
          'success',
          next.name || next.profile ? '主人设定已保存' : '主人设定已清空',
          next.name || next.profile ? '之后的对话会按你的设定来认识你' : '她会重新从对话中认识你',
        );
        return true;
      } catch (e) {
        pushToast('error', '保存主人设定失败', errText(e));
        return false;
      }
    },
    [pushToast],
  );

  const handleResetCharacter = useCallback(
    async (id: string): Promise<CharacterSaveResult> => {
      try {
        const res = await api.resetCharacter(id);
        applyCharacterUpdate(res.character, res.config);
        const isCustom = !!configRef.current?.characters.find((c) => c.id === id)?.custom;
        pushToast(
          'success',
          isCustom ? '已恢复导入时设定' : '已恢复默认设定',
          `「${res.character.name}」恢复为初始角色设定`,
        );
        return { ok: true, character: res.character };
      } catch (e) {
        const msg = errText(e);
        pushToast('error', '恢复默认设定失败', msg);
        return { ok: false, error: msg };
      }
    },
    [applyCharacterUpdate, pushToast],
  );

  const handleDeleteCharacter = useCallback(
    async (id: string): Promise<{ ok: true } | { ok: false; error: string }> => {
      try {
        const res = await api.deleteCustomCharacter(id);
        setConfig((prev) => (prev ? { ...prev, ...res.config } : prev));
        pushToast('success', '已从角色库移除', '模型、缩略图与布料分析档案已一并删除');
        return { ok: true };
      } catch (e) {
        const msg = errText(e);
        pushToast('error', '删除角色失败', msg);
        return { ok: false, error: msg };
      }
    },
    [pushToast],
  );

  const handleCharacterImported = useCallback(
    (
      character: CharacterInfo,
      partial: Partial<AppConfig>,
      profile: api.ClothImportProfileSummary,
      warning: string | null,
    ) => {
      setConfig((prev) => (prev ? { ...prev, ...partial } : prev));
      const clothCount = profile.parts.filter((p) => p.cloth).length;
      if (warning) {
        pushToast('warn', `已导入角色「${character.name}」`, warning);
      } else {
        pushToast(
          'success',
          `已导入角色「${character.name}」`,
          clothCount > 0
            ? `布料分析完成：识别出 ${clothCount} 个可模拟的布料部件`
            : '布料分析完成：未发现需要模拟的布料部件',
        );
      }
    },
    [pushToast],
  );

  const refreshHealth = useCallback(() => {
    void api
      .getHealth(true)
      .then((h) => {
        setHealth(h);
        pushToast('info', '已重新检测服务状态');
      })
      .catch((e) => pushToast('error', '检测失败', errText(e)));
  }, [pushToast]);

  // ------------------------------------------------------------------ derived UI values
  const name = character?.name || '诗乃';
  const busy = phase !== 'idle';
  const presence: Presence = useMemo(() => {
    if (phase === 'thinking') return 'thinking';
    if (phase === 'recording' || phase === 'transcribing') return 'listening';
    if (phase === 'speaking' || phase === 'streaming') return 'speaking';
    if (phase === 'idle' && handsFree) return 'listening';
    return 'idle';
  }, [phase, handsFree]);

  const stateText = useMemo(() => {
    switch (phase) {
      case 'recording':
        return '正在认真听你说…';
      case 'transcribing':
        return '正在理解你的话…';
      case 'thinking':
        return ambientReplying ? '她好像注意到了什么…' : '正在想怎么回应你…';
      case 'streaming':
        return '正在回应你…';
      case 'speaking':
        return '正在对你说…';
      default:
        if (!wsConnected) return '正在连接本地服务…';
        return handsFree ? '在安静地听你说' : '在看着你，等你开口';
    }
  }, [phase, handsFree, wsConnected, ambientReplying]);

  const resolvedNow = useMemo(() => resolvePose(avatarTarget), [avatarTarget]);
  const hasMood = !!avatarTarget && rigUpdatedAt > 0;
  const getLevel = useCallback(() => audioEngine.getLevel(), []);
  const activeCharacterId = session?.character || selectedCharacterId;
  const modelUrl = character?.model || '/models/shino.vrm';

  const stageClass = `stage-wrap ${rigOpen ? 'rig-open' : ''} ${chatOpen ? 'chat-open' : ''}`;

  const handleToggleRig = () => {
    setRigOpen((v) => !v);
    setChatOpen(false);
  };
  const handleToggleChat = () => {
    setChatOpen((v) => {
      const next = !v;
      if (next) {
        setUnreadCount(0);
        setRigOpen(false);
      }
      return next;
    });
  };

  return (
    <div className="app">
      <div className="app__bg" aria-hidden="true">
        <span className="app__orb app__orb--1" />
        <span className="app__orb app__orb--2" />
        <span className="app__orb app__orb--3" />
        <span className="app__grid" />
      </div>

      <TopBar
        character={character}
        phase={phase}
        health={health}
        wsConnected={wsConnected}
        onOpenCharacters={() => setCharactersOpen(true)}
        onOpenProps={() => setPropsOpen(true)}
        onOpenSettings={() => setSettingsOpen(true)}
        onToggleRig={handleToggleRig}
        onToggleChat={handleToggleChat}
        unreadCount={unreadCount}
        propCount={propCatalog.instances.length}
        chatOpen={chatOpen}
        rigOpen={rigOpen}
      />

      {bootError && !config && (
        <div className="boot-error">
          <b>无法连接本地后端</b>
          <span>{bootError}</span>
          <em>请确认后端已在 127.0.0.1:8788 启动，然后刷新页面。</em>
        </div>
      )}

      <main className={stageClass}>
        <div className={`rail ${rigOpen ? 'is-open' : ''}`}>
          <LimbRigPanel
            controls={avatarTarget}
            updatedAt={rigUpdatedAt}
            characterName={name}
            gazeFollow={gazeFollowRef}
          />
          <CameraPanel
            camera={camera}
            screen={screenShare}
            autoVision={autoVision}
            onAutoVisionChange={handleAutoVisionChange}
            onLook={sendLook}
            busy={busy}
            characterName={name}
            handsEnabled={handsEnabled}
            handsStatus={handTracking.status}
            handsCount={handTracking.count}
            handsError={handTracking.error}
            onHandsChange={handleHandsChange}
          />
        </div>

        <section className="panel stage" aria-label="3D 角色舞台">
          <div className="stage__aura" aria-hidden="true" />
          <AvatarStage
            modelUrl={modelUrl}
            profileUrl={character?.cloth_profile}
            characterName={name}
            controls={avatarTarget}
            controlsTurnId={avatarTurnId}
            presence={presence}
            getLevel={getLevel}
            getGazeFollow={getGazeFollow}
            getHands={getHands}
            onStageTouchStart={handleStageTouchStart}
            onPropTransformCommit={handlePropTransformCommit}
            onClothState={handleClothState}
            onClothTear={handleClothTear}
            motion={avatarMotion}
            propInstances={propCatalog.instances}
            propAnimations={propCatalog.animations}
          />
          <div className="stage__vignette" aria-hidden="true" />

          <div className="stage__nameplate">
            <div className="stage__eyebrow-row">
              <span className="panel__eyebrow">YOUR COMPANION</span>
              <span className="stage__online">
                <i />
                {wsConnected ? 'ONLINE' : 'CONNECTING'}
              </span>
            </div>
            <div className="stage__name-row">
              <h1>{name}</h1>
              <span>{character?.latin || 'Shino'}</span>
            </div>
            <p className="stage__state" key={stateText}>
              {stateText}
            </p>
            <p className="stage__tagline">{character?.tagline || '温柔 · 细腻 · 小俏皮'}</p>
          </div>

          <div className="stage__topright">
            {hasMood && (
              <div className="mood-pill" key={`${resolvedNow.emotion}-${rigUpdatedAt}`}>
                <em>{EMOTION_LABELS[resolvedNow.emotion]}</em>
                <span>·</span>
                <b>{GESTURE_LABELS[resolvedNow.gesture]}</b>
              </div>
            )}
            {visionSourceActive && (
              <div className={`vision-pill ${autoVision || ambientEnabled ? 'is-on' : ''}`}>
                <Eye size={13} />
                {ambientEnabled && phase === 'idle'
                  ? realtimeEnabled
                    ? '实时模式 · 持续回应画面'
                    : '主动观察中 · 分段视频串行'
                  : ambientEnabled && phase !== 'idle' && !ambientReplying
                    ? realtimeEnabled
                      ? '实时模式 · 画面采集中'
                      : '画面采集中 · 2 帧/秒'
                    : ambientReplying && phase !== 'idle'
                      ? '她注意到了什么…'
                      : autoVision
                        ? '视觉在线 · 每条消息带画面'
                        : '视觉已开启'}
              </div>
            )}
            {handsEnabled && (
              <div className={`vision-pill hands-pill ${handTracking.count > 0 ? 'is-on' : ''}`}>
                <Hand size={13} />
                {handTracking.status === 'loading'
                  ? '手部模型加载中…'
                  : handTracking.status === 'waiting'
                    ? '手部互动 · 等待摄像头'
                    : handTracking.status === 'error'
                      ? '手部追踪不可用'
                      : handTracking.count > 0
                        ? `手部互动 · 已追踪 ${handTracking.count} 只手`
                        : '手部互动 · 把手伸到镜头前'}
              </div>
            )}
          </div>

          <VoiceDock
            phase={phase}
            handsFree={handsFree}
            onToggleHandsFree={() => void handleToggleHandsFree()}
            onMicClick={handleMicClick}
            micLevel={voiceInput.level}
            outputLevel={outputLevel}
            recordingMode={voiceInput.recordingMode}
            ttsEnabled={ttsEnabled}
            connected={wsConnected && !!session}
          />
        </section>

        <div className={`chat-column ${chatOpen ? 'is-open' : ''}`}>
          <ChatPanel
            messages={messages}
            character={character}
            phase={phase}
            input={input}
            onInputChange={setInput}
            onSend={(text) => sendChat(text)}
            onLook={sendLook}
            onReset={() => void resetConversation()}
            onPlayFrames={(m) =>
              m.frames &&
              m.frames.length > 0 &&
              setAmbientPlayback({
                frames: m.frames,
                intervalMs: m.frameIntervalMs || 500,
                frameTimesMs: m.frameTimesMs,
                createdAt: m.createdAt,
              })
            }
            onCloseMobile={() => setChatOpen(false)}
            connected={wsConnected && !!session}
            cameraReady={camera.active}
            autoVision={autoVision}
            handsFree={handsFree}
            thinkingEnabled={thinkingEnabled}
            onThinkingChange={handleThinkingChange}
            realtimeEnabled={realtimeEnabled}
            onRealtimeChange={handleRealtimeChange}
          />
        </div>
      </main>

      {(rigOpen || chatOpen) && (
        <div
          className="drawer-scrim"
          onClick={() => {
            setRigOpen(false);
            setChatOpen(false);
          }}
        />
      )}

      <PropPanel
        open={propsOpen}
        onClose={() => setPropsOpen(false)}
        catalog={propCatalog}
        onCatalog={setPropCatalog}
        onToast={pushToast}
      />

      <CharacterPicker
        open={charactersOpen}
        onClose={() => setCharactersOpen(false)}
        characters={config?.characters || []}
        voices={config?.voices || []}
        currentId={activeCharacterId}
        onSelect={(id) => {
          setCharactersOpen(false);
          if (id === activeCharacterId) return;
          void beginNewSession({ character: id });
        }}
        onSave={handleSaveCharacter}
        onReset={handleResetCharacter}
        onDelete={handleDeleteCharacter}
        onImported={handleCharacterImported}
      />

      <SettingsModal
        open={settingsOpen}
        onClose={() => {
          setSettingsOpen(false);
          stopPreview();
        }}
        config={config}
        session={session}
        health={health}
        autoVision={autoVision}
        ambientEnabled={ambientEnabled}
        thinkingEnabled={thinkingEnabled}
        thinkingEffort={config?.thinking?.effort}
        realtimeEnabled={realtimeEnabled}
        owner={config?.owner}
        volume={volume}
        previewing={previewing}
        previewInfo={previewInfo}
        previewError={previewError}
        onVoiceChange={handleVoiceChange}
        onStyleChange={handleStyleChange}
        onAsrLanguageChange={handleAsrLanguageChange}
        onTtsEnabledChange={handleTtsEnabledChange}
        onThinkingChange={handleThinkingChange}
        onRealtimeChange={handleRealtimeChange}
        onSaveOwner={handleSaveOwner}
        onAutoVisionChange={handleAutoVisionChange}
        onAmbientEnabledChange={handleAmbientEnabledChange}
        onVolumeChange={handleVolumeChange}
        onPreview={() => void handlePreview()}
        onStopPreview={stopPreview}
        onRefreshHealth={refreshHealth}
        onConfigChange={handleConfigChange}
      />

      <AmbientPlayback
        playback={ambientPlayback}
        characterName={name}
        onClose={() => setAmbientPlayback(null)}
      />

      <IntroOverlay
        visible={!entered}
        entering={entering}
        onEnter={() => void enterApp()}
        character={character}
      />

      <Toasts toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}

function friendlyError(message: string): string {
  if (/无法连接本地模型服务|模型服务|Connect|timed out/i.test(message)) {
    return `本地模型暂时没有回应：${message}`;
  }
  return message;
}
