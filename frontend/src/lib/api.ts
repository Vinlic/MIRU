import type {
  AppConfig,
  AsrResult,
  AvatarControls,
  CharacterInfo,
  CharacterMemory,
  CloneModelStatus,
  ClothCandidateDigest,
  ClothProfile,
  ClothVerdict,
  HealthInfo,
  OwnerProfile,
  PropCatalog,
  PropItem,
  PropSceneState,
  SessionInfo,
  VoiceInfo,
} from '../types';

export class ApiError extends Error {
  status: number;
  constructor(message: string, status = 0) {
    super(message);
    this.status = status;
  }
}

async function parseError(resp: Response): Promise<string> {
  try {
    const data = await resp.json();
    if (typeof data?.detail === 'string') return data.detail;
    if (Array.isArray(data?.detail)) {
      return data.detail.map((d: { msg?: string }) => d.msg || String(d)).join('; ');
    }
    return JSON.stringify(data).slice(0, 240);
  } catch {
    return resp.statusText || `HTTP ${resp.status}`;
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let resp: Response;
  try {
    resp = await fetch(path, init);
  } catch (e) {
    throw new ApiError(`无法连接本地服务：${(e as Error).message}`);
  }
  if (!resp.ok) {
    throw new ApiError(await parseError(resp), resp.status);
  }
  return (await resp.json()) as T;
}

export function getConfig(): Promise<AppConfig> {
  return request<AppConfig>('/api/config');
}

export function getHealth(force = false): Promise<HealthInfo> {
  return request<HealthInfo>(`/api/health${force ? '?force=true' : ''}`);
}

export interface SessionInit {
  character?: string;
  voice?: string;
  style?: string;
  tts_enabled?: boolean;
  vision?: boolean;
  thinking?: boolean;
  realtime?: boolean;
  asr_language?: string;
}

export async function createSession(body: SessionInit): Promise<SessionInfo> {
  const data = await request<{ ok: boolean; session: SessionInfo }>('/api/sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return data.session;
}

export async function patchSession(
  id: string,
  patch: Partial<SessionInit>,
): Promise<SessionInfo> {
  const data = await request<{ ok: boolean; session: SessionInfo }>(`/api/sessions/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  return data.session;
}

export interface CharacterPatch {
  name?: string;
  latin?: string;
  tagline?: string;
  bio?: string;
  persona?: string;
  default_voice?: string;
  accent?: string;
}

export interface CharacterUpdateResult {
  character: CharacterInfo;
  config: Partial<AppConfig>;
}

export async function updateCharacter(id: string, patch: CharacterPatch): Promise<CharacterUpdateResult> {
  const data = await request<{ ok: boolean; character: CharacterInfo; config: Partial<AppConfig> }>(
    `/api/characters/${encodeURIComponent(id)}`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    },
  );
  return { character: data.character, config: data.config };
}

export async function resetCharacter(id: string): Promise<CharacterUpdateResult> {
  const data = await request<{ ok: boolean; character: CharacterInfo; config: Partial<AppConfig> }>(
    `/api/characters/${encodeURIComponent(id)}`,
    { method: 'DELETE' },
  );
  return { character: data.character, config: data.config };
}

export async function deleteCustomCharacter(id: string): Promise<{ config: Partial<AppConfig> }> {
  const data = await request<{ ok: boolean; deleted?: boolean; config: Partial<AppConfig> }>(
    `/api/characters/${encodeURIComponent(id)}`,
    { method: 'DELETE' },
  );
  return { config: data.config };
}

export async function getCharacterMemory(id: string): Promise<CharacterMemory> {
  const data = await request<{ ok: boolean; memory: CharacterMemory }>(
    `/api/characters/${encodeURIComponent(id)}/memory`,
  );
  return data.memory;
}

export async function updateCharacterMemory(id: string, summary: string): Promise<CharacterMemory> {
  const data = await request<{ ok: boolean; memory: CharacterMemory }>(
    `/api/characters/${encodeURIComponent(id)}/memory`,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ summary }),
    },
  );
  return data.memory;
}

export async function clearCharacterMemory(id: string): Promise<CharacterMemory> {
  const data = await request<{ ok: boolean; memory: CharacterMemory }>(
    `/api/characters/${encodeURIComponent(id)}/memory`,
    { method: 'DELETE' },
  );
  return data.memory;
}

// ---------------------------------------------------------------------------
// Manual VRM import
// ---------------------------------------------------------------------------
export interface ImportUploadResult {
  upload_id: string;
  filename: string;
  size: number;
  sha256: string;
  vrm_version: string;
}

export function uploadVrmFile(
  file: File,
  onProgress: (ratio: number) => void,
): Promise<ImportUploadResult> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/characters/import/upload');
    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && ev.total > 0) {
        onProgress(Math.max(0, Math.min(1, ev.loaded / ev.total)));
      }
    };
    const fail = (status: number, text: string) => {
      let msg = text || `HTTP ${status}`;
      try {
        const data = JSON.parse(text);
        if (typeof data?.detail === 'string') msg = data.detail;
        else if (Array.isArray(data?.detail)) {
          msg = data.detail.map((d: { msg?: string }) => d.msg || String(d)).join('; ');
        }
      } catch {
        /* keep raw body */
      }
      reject(new ApiError(msg, status));
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(JSON.parse(xhr.responseText) as ImportUploadResult);
        } catch {
          reject(new ApiError('上传响应格式不正确', xhr.status));
        }
      } else {
        fail(xhr.status, xhr.responseText);
      }
    };
    xhr.onerror = () => reject(new ApiError('上传失败：无法连接本地服务'));
    xhr.onabort = () => reject(new ApiError('上传已取消'));
    const fd = new FormData();
    fd.append('file', file, file.name);
    xhr.send(fd);
  });
}

export async function analyzeCloth(
  uploadId: string,
  body: { model_name: string; candidates: ClothCandidateDigest[]; images: string[] },
): Promise<{ verdicts: ClothVerdict[]; elapsed_ms: number }> {
  return request<{ verdicts: ClothVerdict[]; elapsed_ms: number }>(
    `/api/characters/import/${encodeURIComponent(uploadId)}/analyze`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
  );
}

export interface ClothImportMeta {
  name: string;
  latin: string;
  tagline: string;
  bio: string;
  persona: string;
  default_voice: string;
  accent: string;
}

export interface ClothImportProfileSummary {
  source: 'vlm' | 'heuristic';
  cloth_parts: string[];
  part_count: number;
  parts: Array<{
    id: string;
    role: string;
    cloth: boolean;
    pin: string;
    confidence: number;
    source: string;
  }>;
  profile_url: string;
}

export interface ClothImportResult {
  character: CharacterInfo;
  profile: ClothImportProfileSummary;
  config: Partial<AppConfig>;
}

export async function commitCharacterImport(
  uploadId: string,
  payload: ClothImportMeta & { profile: ClothProfile; thumbnail: string },
): Promise<ClothImportResult> {
  const data = await request<{
    ok: boolean;
    character: CharacterInfo;
    profile: ClothImportProfileSummary;
    config: Partial<AppConfig>;
  }>(`/api/characters/import/${encodeURIComponent(uploadId)}/commit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return { character: data.character, profile: data.profile, config: data.config };
}

// ---------------------------------------------------------------------------
// Stage props library + scene/animation state
// ---------------------------------------------------------------------------
function catalogFrom(data: { props?: PropItem[]; instances?: PropCatalog['instances']; animations?: PropCatalog['animations'] }): PropCatalog {
  return {
    props: data.props || [],
    instances: data.instances || [],
    animations: data.animations || [],
  };
}

export async function getProps(): Promise<PropCatalog> {
  return catalogFrom(await request<PropCatalog>('/api/props'));
}

export async function uploadProp(
  file: File,
  title: string,
  description: string,
): Promise<{ prop: PropItem; catalog: PropCatalog }> {
  const fd = new FormData();
  fd.append('file', file, file.name);
  fd.append('title', title);
  fd.append('description', description);
  let resp: Response;
  try {
    resp = await fetch('/api/props', { method: 'POST', body: fd });
  } catch (e) {
    throw new ApiError(`无法连接本地服务：${(e as Error).message}`);
  }
  if (!resp.ok) throw new ApiError(await parseError(resp), resp.status);
  const data = (await resp.json()) as { prop: PropItem } & PropCatalog;
  return { prop: data.prop, catalog: catalogFrom(data) };
}

export async function updateProp(
  propId: string,
  patch: { title?: string; description?: string },
): Promise<PropCatalog> {
  const data = await request<PropCatalog>(`/api/props/${encodeURIComponent(propId)}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  return catalogFrom(data);
}

export async function deleteProp(propId: string): Promise<PropCatalog> {
  const data = await request<PropCatalog>(`/api/props/${encodeURIComponent(propId)}`, {
    method: 'DELETE',
  });
  return catalogFrom(data);
}

export async function savePropScene(state: PropSceneState): Promise<PropCatalog> {
  const data = await request<PropCatalog>('/api/props/scene', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      instances: state.instances,
      animations: state.animations,
    }),
  });
  return catalogFrom(data);
}

export async function updateOwner(patch: Partial<OwnerProfile>): Promise<OwnerProfile> {
  const data = await request<{ ok: boolean; owner: OwnerProfile }>('/api/owner', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  return data.owner;
}

export async function resetSession(id: string): Promise<SessionInfo> {
  const data = await request<{ ok: boolean; session: SessionInfo }>(
    `/api/sessions/${id}/reset`,
    { method: 'POST' },
  );
  return data.session;
}

export async function transcribeAudio(
  blob: Blob,
  language: string,
  signal?: AbortSignal,
  hint?: string,
): Promise<AsrResult> {
  const form = new FormData();
  const type = blob.type || '';
  const ext = type.includes('wav') ? 'wav' : type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : 'webm';
  form.append('file', blob, `speech.${ext}`);
  form.append('language', language);
  if (hint) form.append('hint', hint);
  let resp: Response;
  try {
    resp = await fetch('/api/asr', { method: 'POST', body: form, signal });
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw e;
    throw new ApiError(`语音识别请求失败：${(e as Error).message}`);
  }
  if (!resp.ok) throw new ApiError(await parseError(resp), resp.status);
  return (await resp.json()) as AsrResult;
}

export interface TtsPreviewOptions {
  voice?: string;
  style?: string;
  emotion?: string;
  instruct?: string;
}

export async function synthesizePreview(
  text: string,
  opts: TtsPreviewOptions,
  signal?: AbortSignal,
): Promise<{ wav: ArrayBuffer; elapsedMs: number; duration: number }> {
  let resp: Response;
  try {
    resp = await fetch('/api/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, ...opts }),
      signal,
    });
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw e;
    throw new ApiError(`语音合成请求失败：${(e as Error).message}`);
  }
  if (!resp.ok) throw new ApiError(await parseError(resp), resp.status);
  return {
    wav: await resp.arrayBuffer(),
    elapsedMs: Number(resp.headers.get('X-TTS-Elapsed-Ms') || 0),
    duration: Number(resp.headers.get('X-TTS-Duration') || 0),
  };
}

export function wsUrl(sessionId: string): string {
  const proto = window.location.protocol === 'https:' ? 'wss' : 'ws';
  return `${proto}://${window.location.host}/api/ws/${sessionId}`;
}

export async function createVoiceClone(
  file: Blob,
  opts: { name: string; text?: string; language?: string; filename?: string },
): Promise<{ clone: VoiceInfo; config: Partial<AppConfig> }> {
  const form = new FormData();
  const filename = opts.filename || (file instanceof File && file.name) || 'reference.wav';
  form.append('file', file, filename);
  form.append('name', opts.name);
  if (opts.text) form.append('text', opts.text);
  if (opts.language) form.append('language', opts.language);
  let resp: Response;
  try {
    resp = await fetch('/api/voices/clones', { method: 'POST', body: form });
  } catch (e) {
    throw new ApiError(`克隆音色请求失败：${(e as Error).message}`);
  }
  if (!resp.ok) throw new ApiError(await parseError(resp), resp.status);
  const data = (await resp.json()) as { ok: boolean; clone: VoiceInfo; config: Partial<AppConfig> };
  return { clone: data.clone, config: data.config };
}

export async function deleteVoiceClone(id: string): Promise<{ config: Partial<AppConfig> }> {
  const data = await request<{ ok: boolean; config: Partial<AppConfig> }>(
    `/api/voices/clones/${encodeURIComponent(id)}`,
    { method: 'DELETE' },
  );
  return { config: data.config };
}

export function getCloneModelStatus(): Promise<CloneModelStatus> {
  return request<CloneModelStatus>('/api/voices/clone-model');
}

export function installCloneModel(): Promise<CloneModelStatus> {
  return request<CloneModelStatus>('/api/voices/clone-model/install', { method: 'POST' });
}

export function controlsToSummary(controls?: AvatarControls): string {
  if (!controls) return '';
  const parts: string[] = [];
  if (controls.emotion) parts.push(controls.emotion);
  if (controls.gesture && controls.gesture !== 'none') parts.push(controls.gesture);
  return parts.join(' · ');
}
