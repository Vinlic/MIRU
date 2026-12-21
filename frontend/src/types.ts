export type Emotion =
  | 'neutral'
  | 'happy'
  | 'playful'
  | 'shy'
  | 'surprised'
  | 'sad'
  | 'thinking'
  | 'relaxed';

export type Gesture =
  | 'wave'
  | 'open_palms'
  | 'hand_on_heart'
  | 'thinking_chin'
  | 'shy_hair'
  | 'skirt_lift'
  | 'point_self'
  | 'blush'
  | 'thumbs_up'
  | 'peace'
  | 'relaxed'
  | 'listening'
  | 'none';

export type ArmTuple = [number, number, number, number];
export type LegTuple = [number, number, number, number];
export type Vec3 = [number, number, number];

export interface AvatarControls {
  emotion?: Emotion;
  intensity?: number;
  gaze?: [number, number];
  head?: Vec3;
  torso?: Vec3;
  left_arm?: ArmTuple;
  right_arm?: ArmTuple;
  left_wrist?: number;
  right_wrist?: number;
  hips?: number;
  /** Whole-body offset in metres: [x screen right, y up, z toward camera]. */
  body_pos?: Vec3;
  /** Whole-body rotation in degrees around the hips: [yaw, pitch, roll]. */
  body_rot?: Vec3;
  /** Leg tuple: [hip_forward, hip_spread, knee_bend, ankle] in degrees. */
  left_leg?: LegTuple;
  right_leg?: LegTuple;
  /** Finger curl 0 (open) .. 1 (fist/grip). */
  left_grip?: number;
  right_grip?: number;
  /** Hand IK target in metres relative to the hip centre: [x right, y up, z front]. */
  left_hand_pos?: Vec3;
  right_hand_pos?: Vec3;
  /** Hand IK weight 0~1; supplying hand_pos turns IK on automatically. */
  left_hand_ik?: number;
  right_hand_ik?: number;
  gesture?: Gesture;
}

/** One keyframe of a model-authored body motion (t in 0..1). */
export interface MotionKeyframe {
  t?: number;
  gaze?: [number, number];
  head?: Vec3;
  torso?: Vec3;
  left_arm?: ArmTuple;
  right_arm?: ArmTuple;
  left_wrist?: number;
  right_wrist?: number;
  hips?: number;
  body_pos?: Vec3;
  body_rot?: Vec3;
  left_leg?: LegTuple;
  right_leg?: LegTuple;
  left_grip?: number;
  right_grip?: number;
  left_hand_pos?: Vec3;
  right_hand_pos?: Vec3;
  left_hand_ik?: number;
  right_hand_ik?: number;
}

export interface AvatarMotion {
  label?: string;
  duration: number;
  loop?: boolean;
  pingpong?: boolean;
  hold?: boolean;
  /** Special control payload: stop/delete the active looping motion. */
  stop?: boolean;
  keyframes: MotionKeyframe[];
}

// ---------------------------------------------------------------------------
// Stage props (uploaded generic 3D models) + animation sequences
// ---------------------------------------------------------------------------
export interface PropItem {
  id: string;
  title: string;
  description: string;
  filename: string;
  /** Lowercase extension without the dot: stl / obj / glb / gltf. */
  ext: string;
  url: string;
  size: number;
  created_at?: string;
}

export interface PropInstance {
  id: string;
  prop_id: string;
  title: string;
  description: string;
  url: string;
  ext: string;
  filename?: string;
  position: Vec3;
  rotation: Vec3;
  scale: number;
  visible?: boolean;
  playing?: string | null;
  play_token?: number;
}

export interface PropKeyframe {
  t: number;
  position?: Vec3;
  rotation?: Vec3;
  scale?: number;
}

export interface PropAnimation {
  id: string;
  name: string;
  /** Target prop instance id. */
  prop: string;
  duration: number;
  loop?: boolean;
  keyframes: PropKeyframe[];
  created_at?: string;
  updated_at?: string;
}

export interface PropSceneState {
  instances: PropInstance[];
  animations: PropAnimation[];
}

export interface PropCatalog extends PropSceneState {
  props: PropItem[];
}

export interface PropCommand {
  action: string;
  prop?: string;
  animation?: PropAnimation;
  animation_id?: string;
  position?: Vec3;
  rotation?: Vec3;
  scale?: number;
  play?: boolean;
  reset?: boolean;
}

export interface CharacterInfo {
  id: string;
  name: string;
  latin: string;
  tagline: string;
  bio: string;
  persona: string;
  model: string;
  accent: string;
  default_voice: string;
  customized?: boolean;
  /** True for VRM models manually imported into the library. */
  custom?: boolean;
  /** Custom thumbnail URL (built-in characters use /characters/<id>.jpg). */
  thumb?: string;
  /** URL of the cloth-analysis profile generated at import time. */
  cloth_profile?: string;
}

/** A character's own persistent memory of the user (data/memories/<id>.json). */
export interface CharacterMemory {
  character: string;
  summary: string;
  history: Array<{ role: 'user' | 'assistant' | string; content: string }>;
  history_messages: number;
  turns: number;
  compacted_messages: number;
  compaction_count: number;
  memory_chars: number;
  context_tokens_estimate: number;
  summary_updated_at: number;
  updated_at: number;
}

export type ClothRole =
  | 'skirt'
  | 'dress'
  | 'apron'
  | 'cape'
  | 'sleeve'
  | 'ribbon'
  | 'top'
  | 'pants'
  | 'hair'
  | 'body'
  | 'accessory'
  | 'other';

export type ClothPin = 'waist' | 'shoulder' | 'neck' | 'arm' | 'none';

/** Fabric feel classified at import time; drives the runtime cloth physics. */
export type ClothFabric =
  | 'chiffon'
  | 'lace'
  | 'silk'
  | 'knit'
  | 'cotton'
  | 'linen'
  | 'pleated'
  | 'wool'
  | 'denim'
  | 'leather'
  | 'other';

export interface ClothCandidateBone {
  name: string;
  role: string;
  weight: number;
}

/** Compact feature summary of one garment candidate, sent to the local VLM. */
export interface ClothCandidateDigest {
  id: string;
  mesh_name: string;
  material_name: string;
  vertex_count: number;
  y_min: number;
  y_max: number;
  width: number;
  height: number;
  depth: number;
  center_x: number;
  bones: ClothCandidateBone[];
  transparent: boolean;
  double_sided: boolean;
  color: string;
}

export interface ClothVerdict {
  id: string;
  role: ClothRole;
  cloth: boolean;
  pin: ClothPin;
  confidence: number;
  /** Fabric material guess (only meaningful for cloth parts). */
  fabric?: ClothFabric;
  source?: 'vlm' | 'heuristic';
}

export interface ClothProfilePart extends ClothVerdict {
  mesh_index: number;
  mesh_name: string;
  material_name: string;
  vertex_count: number;
  /** Merged [start, end] vertex-index ranges inside the mesh geometry. */
  vertex_ranges: [number, number][];
  y_min?: number;
  y_max?: number;
}

export interface ClothProfile {
  version: 1;
  source: 'vlm' | 'heuristic';
  parts: ClothProfilePart[];
  cloth_parts: string[];
  skirt_bones: string[];
  generated_at?: string;
}

export interface VoiceInfo {
  id: string;
  name: string;
  label: string;
  desc: string;
  lang: string;
  /** True for user-cloned voices (Qwen3-TTS Base reference cloning). */
  cloned?: boolean;
  duration?: number;
  created_at?: number;
}

export interface CloneModelStatus {
  ok?: boolean;
  status: 'idle' | 'downloading' | 'installed' | 'error';
  installed: boolean;
  downloading?: boolean;
  progress: number;
  stage?: string;
  error: string | null;
  model?: string;
  path?: string;
  size_mb?: number;
}

export interface StyleInfo {
  id: string;
  label: string;
  desc: string;
  instruct: string;
}

export interface OwnerProfile {
  name: string;
  profile: string;
}

export interface AppConfig {
  version: string;
  app: { name: string; name_cn: string };
  owner?: OwnerProfile;
  characters: CharacterInfo[];
  voices: VoiceInfo[];
  styles: StyleInfo[];
  emotions: Emotion[];
  gestures: Gesture[];
  defaults: { character: string; voice: string | null; style: string };
  thinking?: { default: boolean; effort: string };
  speech: {
    asr_languages: string[];
    default_asr_language: string;
    tts_sample_rate: number;
    tts_max_chars: number;
    hints: { asr_installed: boolean; tts_installed: boolean };
  };
  limits: {
    max_image_edge: number;
    max_image_mb: number;
    max_audio_mb: number;
    history_messages: number;
    context_trigger_tokens?: number;
    context_keep_recent_tokens?: number;
    context_trigger_messages?: number;
    context_hard_limit_tokens?: number;
    context_window_tokens?: number;
    llm_context: number;
    ambient_reply_pause_ms?: number;
    ambient_history_rounds?: number;
  };
}

export interface HealthInfo {
  ok: boolean;
  version: string;
  llm: {
    ok: boolean;
    error?: string;
    latency_ms?: number;
    model?: string;
    expected_model?: string;
    vision?: boolean;
    context_length?: number;
    input_modalities?: string[];
    reasoning?: { thinks?: boolean | null; efforts?: string[]; default?: string | null } | null;
    base_url?: string;
  };
  asr: {
    status: 'idle' | 'loading' | 'ready' | 'error';
    error: string | null;
    engine?: string;
    model: string;
    installed: boolean;
    warm_ms: number | null;
    default_language: string;
    languages: string[];
    hotwords?: string[];
  };
  tts: {
    status: 'idle' | 'loading' | 'ready' | 'error';
    error: string | null;
    model: string;
    installed: boolean;
    warm_ms: number | null;
    voices: string[];
    sample_rate: number;
    clone?: {
      status: 'idle' | 'loading' | 'ready' | 'error';
      error: string | null;
      model: string;
      path?: string;
      installed: boolean;
    };
  };
}

export interface SessionInfo {
  id: string;
  character: string;
  character_name: string;
  character_latin: string;
  model: string;
  voice: string;
  style: string;
  tts_enabled: boolean;
  vision: boolean;
  thinking: boolean;
  realtime: boolean;
  asr_language: string;
  turns: number;
  history_messages?: number;
  compacted_messages?: number;
  compaction_count?: number;
  memory_chars?: number;
  memory_summary?: string;
  context_tokens_estimate?: number;
  created_at: number;
  /** Current cloth-part integrity tracked by the session (0..1 per part). */
  cloth?: Array<{ key: string; label: string; role: string; fabric: string; integrity: number }>;
  cloth_pending_events?: number;
}

export interface TurnMetrics {
  ttft_ms: number | null;
  llm_ms: number;
  tts_first_ms: number | null;
  audio_chunks: number;
  chars: number;
  chars_per_s: number;
  has_image?: boolean;
  reasoning_chars?: number;
}

export type MessageKind = 'chat' | 'look' | 'greet' | 'ambient' | 'error' | 'system';

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  kind?: MessageKind;
  text: string;
  image?: string;
  controls?: AvatarControls;
  metrics?: TurnMetrics;
  createdAt: number;
  streaming?: boolean;
  interrupted?: boolean;
  /** True while the model is still reasoning and has not started the answer. */
  thinking?: boolean;
  /** Model reasoning_content collected for this reply (shown in a collapsible block). */
  reasoning?: string;
  viaVoice?: boolean;
  ambient?: boolean;
  /** Frames she actually saw when she chose to speak proactively. */
  frames?: string[];
  frameIntervalMs?: number;
  /** Actual relative timestamps (ms) of the selected frames shown in replay. */
  frameTimesMs?: number[];
}

export type Phase =
  | 'idle'
  | 'recording'
  | 'transcribing'
  | 'thinking'
  | 'streaming'
  | 'speaking';

export interface AsrResult {
  ok: boolean;
  text: string;
  language: string;
  duration: number;
  elapsed_ms: number;
  rtf: number;
  total_ms: number;
}

export interface ToastItem {
  id: string;
  tone: 'info' | 'warn' | 'error' | 'success';
  title: string;
  detail?: string;
}

export interface HandPoint {
  x: number;
  y: number;
  z: number;
}

/** One detected hand (MediaPipe Hand Landmarker, 21 landmarks). */
export interface TrackedHand {
  /** Stable slot key derived from the user's own handedness. */
  slot: 'left' | 'right';
  handedness: string;
  score: number;
  /** Normalized image coordinates (0..1) in the raw, un-mirrored video frame. */
  landmarks: HandPoint[];
  /** Metric 3D coordinates (meters) in the camera frame (x right, y down, z away). */
  world: HandPoint[];
  updatedAt: number;
}

export interface HandTrackingFrame {
  ts: number;
  hands: TrackedHand[];
}
