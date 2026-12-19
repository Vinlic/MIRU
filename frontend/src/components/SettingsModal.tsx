import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import {
  Check,
  Download,
  Languages,
  LoaderCircle,
  Mic,
  Play,
  Plus,
  RefreshCw,
  SlidersHorizontal,
  Square,
  Trash2,
  Upload,
  User,
  Volume2,
  X,
} from 'lucide-react';
import * as api from '../lib/api';
import type { AppConfig, CloneModelStatus, HealthInfo, OwnerProfile, SessionInfo, VoiceInfo } from '../types';

interface SettingsModalProps {
  open: boolean;
  onClose: () => void;
  config: AppConfig | null;
  session: SessionInfo | null;
  health: HealthInfo | null;
  autoVision: boolean;
  ambientEnabled: boolean;
  thinkingEnabled: boolean;
  thinkingEffort?: string;
  realtimeEnabled: boolean;
  owner?: OwnerProfile;
  volume: number;
  previewing: boolean;
  previewInfo: string | null;
  previewError: string | null;
  onVoiceChange: (voice: string) => void;
  onStyleChange: (style: string) => void;
  onAsrLanguageChange: (lang: string) => void;
  onTtsEnabledChange: (enabled: boolean) => void;
  onThinkingChange: (enabled: boolean) => void;
  onRealtimeChange: (enabled: boolean) => void;
  onSaveOwner: (name: string, profile: string) => Promise<boolean>;
  onAutoVisionChange: (enabled: boolean) => void;
  onAmbientEnabledChange: (enabled: boolean) => void;
  onVolumeChange: (volume: number) => void;
  onPreview: () => void;
  onStopPreview: () => void;
  onRefreshHealth: () => void;
  onConfigChange: (partial: Partial<AppConfig>) => void;
}

const LANG_LABELS: Record<string, string> = {
  auto: '自动检测',
  zh: '普通话',
  en: 'English',
  ja: '日本語',
  ko: '한국어',
};

const VOICE_LANG: Record<string, string> = {
  zh: '中文',
  en: 'EN',
  ja: '日本語',
  ko: '한국어',
  yue: '粤语',
};

function errMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function healthDot(ok: boolean | null, warn = false): string {
  if (ok === null) return 'is-loading';
  if (ok) return 'is-ok';
  return warn ? 'is-warn' : 'is-err';
}

export function SettingsModal({
  open,
  onClose,
  config,
  session,
  health,
  autoVision,
  ambientEnabled,
  thinkingEnabled,
  thinkingEffort,
  realtimeEnabled,
  owner,
  volume,
  previewing,
  previewInfo,
  previewError,
  onVoiceChange,
  onStyleChange,
  onAsrLanguageChange,
  onTtsEnabledChange,
  onThinkingChange,
  onRealtimeChange,
  onSaveOwner,
  onAutoVisionChange,
  onAmbientEnabledChange,
  onVolumeChange,
  onPreview,
  onStopPreview,
  onRefreshHealth,
  onConfigChange,
}: SettingsModalProps) {
  const [tab, setTab] = useState<'voice' | 'owner' | 'profile' | 'system'>('voice');
  const [ownerName, setOwnerName] = useState('');
  const [ownerProfile, setOwnerProfile] = useState('');
  const [ownerDirty, setOwnerDirty] = useState(false);
  const [ownerSaving, setOwnerSaving] = useState(false);

  // Voice cloning state
  const [cloneOpen, setCloneOpen] = useState(false);
  const [cloneNotice, setCloneNotice] = useState<string | null>(null);
  const [cloneError, setCloneError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [cloneModel, setCloneModel] = useState<CloneModelStatus | null>(null);
  const [cloneName, setCloneName] = useState('');
  const [cloneText, setCloneText] = useState('');
  const [cloneAudio, setCloneAudio] = useState<File | Blob | null>(null);
  const [cloneAudioName, setCloneAudioName] = useState('');
  const [cloneAudioUrl, setCloneAudioUrl] = useState<string | null>(null);
  const [cloneAudioDuration, setCloneAudioDuration] = useState<number | null>(null);
  const [cloneBusy, setCloneBusy] = useState(false);
  const [cloneStep, setCloneStep] = useState('');
  const [transcribing, setTranscribing] = useState(false);
  const [recording, setRecording] = useState(false);
  const [recordMs, setRecordMs] = useState(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const recordStreamRef = useRef<MediaStream | null>(null);
  const recordTimerRef = useRef<number | null>(null);
  const recordCancelledRef = useRef(false);
  const noticeTimerRef = useRef<number | null>(null);

  const stopRecording = () => {
    const rec = recorderRef.current;
    recorderRef.current = null;
    if (rec && rec.state !== 'inactive') {
      try {
        rec.stop();
      } catch {
        /* ignore */
      }
    }
    if (recordTimerRef.current !== null) {
      window.clearInterval(recordTimerRef.current);
      recordTimerRef.current = null;
    }
    const stream = recordStreamRef.current;
    recordStreamRef.current = null;
    stream?.getTracks().forEach((t) => t.stop());
    setRecording(false);
  };

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  useEffect(() => {
    if (!open) return;
    setOwnerName(owner?.name || '');
    setOwnerProfile(owner?.profile || '');
    setOwnerDirty(false);
    // Reset drafts only when the modal opens or switches session.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, session?.id]);

  useEffect(() => {
    if (!open || ownerDirty) return;
    setOwnerName(owner?.name || '');
    setOwnerProfile(owner?.profile || '');
  }, [open, owner?.name, owner?.profile, ownerDirty]);

  // Preview URL for the selected reference clip.
  useEffect(() => {
    if (!cloneAudio) {
      setCloneAudioUrl(null);
      return;
    }
    const url = URL.createObjectURL(cloneAudio);
    setCloneAudioUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [cloneAudio]);

  // Refresh clone-model status when the modal opens; reset the clone form on close.
  useEffect(() => {
    if (!open) {
      recordCancelledRef.current = true;
      stopRecording();
      setCloneOpen(false);
      setCloneName('');
      setCloneText('');
      setCloneAudio(null);
      setCloneAudioName('');
      setCloneAudioDuration(null);
      setCloneError(null);
      setDeleteError(null);
      setCloneNotice(null);
      setTranscribing(false);
      setCloneStep('');
      return;
    }
    let alive = true;
    void api
      .getCloneModelStatus()
      .then((s) => {
        if (alive) setCloneModel(s);
      })
      .catch(() => {
        /* health polling / panel refresh will retry */
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Poll download progress while the clone model is installing.
  const cloneDownloading = cloneModel?.status === 'downloading';
  useEffect(() => {
    if (!open || !cloneOpen || !cloneDownloading) return;
    const timer = window.setInterval(() => {
      void api
        .getCloneModelStatus()
        .then(setCloneModel)
        .catch(() => {
          /* keep polling */
        });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [open, cloneOpen, cloneDownloading]);

  // Never leave the microphone recording when switching away from the voice tab.
  useEffect(() => {
    if (tab !== 'voice' && recording) stopRecording();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, recording]);

  useEffect(
    () => () => {
      recordCancelledRef.current = true;
      stopRecording();
      if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  if (!open) return null;

  const saveOwner = async () => {
    setOwnerSaving(true);
    try {
      if (await onSaveOwner(ownerName.trim(), ownerProfile.trim())) setOwnerDirty(false);
    } finally {
      setOwnerSaving(false);
    }
  };
  const clearOwner = async () => {
    if (!window.confirm('确定清空主人个人设定吗？')) return;
    setOwnerSaving(true);
    try {
      if (await onSaveOwner('', '')) {
        setOwnerName('');
        setOwnerProfile('');
        setOwnerDirty(false);
      }
    } finally {
      setOwnerSaving(false);
    }
  };
  const ttsOn = session?.tts_enabled ?? true;
  const voice = session?.voice ?? 'Serena';
  const style = session?.style ?? 'auto';
  const asrLang = session?.asr_language ?? 'zh';

  // ---------------------------------------------------------------- voice cloning
  const refreshCloneModel = () => {
    void api
      .getCloneModelStatus()
      .then(setCloneModel)
      .catch(() => {
        /* ignore */
      });
  };

  const startInstallCloneModel = async () => {
    setCloneError(null);
    try {
      setCloneModel(await api.installCloneModel());
    } catch (e) {
      setCloneError(errMessage(e));
    }
  };

  const showCloneNotice = (text: string) => {
    setCloneNotice(text);
    if (noticeTimerRef.current !== null) window.clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = window.setTimeout(() => setCloneNotice(null), 6000);
  };

  const onPickCloneFile = (e: ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    e.target.value = '';
    if (!f) return;
    if (f.size > 20 * 1024 * 1024) {
      setCloneError('参考音频文件太大（最多 20 MB）');
      return;
    }
    setCloneError(null);
    setCloneAudio(f);
    setCloneAudioName(f.name);
    setCloneAudioDuration(null);
    setCloneText('');
  };

  const startRecording = async () => {
    setCloneError(null);
    try {
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
        throw new Error('当前浏览器不支持录音，请改用上传音频文件');
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
      });
      const rec = new MediaRecorder(stream);
      const chunks: BlobPart[] = [];
      recordCancelledRef.current = false;
      rec.ondataavailable = (ev) => {
        if (ev.data && ev.data.size > 0) chunks.push(ev.data);
      };
      rec.onstop = () => {
        if (recordCancelledRef.current) return;
        const type = rec.mimeType || 'audio/webm';
        const blob = new Blob(chunks, { type });
        if (blob.size > 0) {
          const ext = type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : 'webm';
          setCloneAudio(blob);
          setCloneAudioName(`录音.${ext}`);
          setCloneAudioDuration(null);
          setCloneText('');
        }
      };
      rec.onerror = () => {
        setCloneError('录音失败，请重试或上传音频文件');
        stopRecording();
      };
      recorderRef.current = rec;
      recordStreamRef.current = stream;
      rec.start();
      setRecording(true);
      setRecordMs(0);
      const startedAt = Date.now();
      recordTimerRef.current = window.setInterval(() => {
        const elapsed = Date.now() - startedAt;
        setRecordMs(elapsed);
        if (elapsed >= 30000) stopRecording();
      }, 200);
    } catch (e) {
      const err = e as { name?: string; message?: string };
      const msg =
        err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError'
          ? '麦克风权限被拒绝，请在浏览器地址栏允许访问后重试'
          : err?.name === 'NotFoundError'
            ? '没有检测到麦克风设备'
            : err?.name === 'NotReadableError'
              ? '麦克风正被其他应用占用，请关闭后重试'
              : `无法开始录音：${err?.message || '未知错误'}`;
      setCloneError(msg);
    }
  };

  const transcribeCloneAudio = async () => {
    if (!cloneAudio) return;
    setTranscribing(true);
    setCloneError(null);
    try {
      const res = await api.transcribeAudio(cloneAudio, 'auto');
      const t = (res.text || '').trim();
      if (t) setCloneText(t);
      else setCloneError('没有识别到说话内容，请换一段更清晰的录音，或直接手动填写文字');
    } catch (e) {
      setCloneError(`自动识别失败：${errMessage(e)}`);
    } finally {
      setTranscribing(false);
    }
  };

  const submitClone = async () => {
    const name = cloneName.trim();
    if (!name) {
      setCloneError('请给这个音色起个名字');
      return;
    }
    if (!cloneAudio) {
      setCloneError('请上传或录制一段参考音频');
      return;
    }
    setCloneBusy(true);
    setCloneError(null);
    setCloneStep(cloneText.trim() ? '正在处理参考音频并保存克隆音色…' : '正在处理音频并自动识别参考文字…');
    try {
      const res = await api.createVoiceClone(cloneAudio, {
        name,
        text: cloneText.trim(),
        language: 'auto',
        filename: cloneAudioName || undefined,
      });
      onConfigChange(res.config);
      setCloneOpen(false);
      setCloneName('');
      setCloneText('');
      setCloneAudio(null);
      setCloneAudioName('');
      onVoiceChange(res.clone.id);
      showCloneNotice(`已克隆音色「${res.clone.name}」并切换为当前音色，可以点下方「试听一句」听听看`);
      refreshCloneModel();
    } catch (e) {
      setCloneError(errMessage(e));
    } finally {
      setCloneBusy(false);
      setCloneStep('');
    }
  };

  const deleteClone = async (v: VoiceInfo) => {
    if (!window.confirm(`确定删除克隆音色「${v.name}」吗？参考音频与文字也会一并删除。`)) return;
    setDeletingId(v.id);
    setDeleteError(null);
    setCloneError(null);
    try {
      const res = await api.deleteVoiceClone(v.id);
      onConfigChange(res.config);
      if (voice === v.id) {
        const ch = config?.characters.find((c) => c.id === session?.character);
        const presets = (config?.voices || []).filter((x) => !x.cloned);
        const fallback = presets.find((x) => x.id === ch?.default_voice)?.id || presets[0]?.id || 'Serena';
        onVoiceChange(fallback);
      }
      showCloneNotice(`已删除克隆音色「${v.name}」`);
    } catch (e) {
      setDeleteError(errMessage(e));
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal settings-modal" role="dialog" aria-modal="true" aria-label="设置">
        <div className="modal__head">
          <div>
            <span className="panel__eyebrow">PREFERENCES</span>
            <h2>设置</h2>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭设置">
            <X size={18} />
          </button>
        </div>

        <div className="tabs">
          <button type="button" className={tab === 'voice' ? 'is-active' : ''} onClick={() => setTab('voice')}>
            <Volume2 size={15} /> 声音与对话
          </button>
          <button type="button" className={tab === 'owner' ? 'is-active' : ''} onClick={() => setTab('owner')}>
            <User size={15} /> 主人
          </button>
          <button type="button" className={tab === 'profile' ? 'is-active' : ''} onClick={() => setTab('profile')}>
            <SlidersHorizontal size={15} /> 输入与视觉
          </button>
          <button type="button" className={tab === 'system' ? 'is-active' : ''} onClick={() => setTab('system')}>
            <Languages size={15} /> 运行状态
          </button>
        </div>

        <div className="modal__body">
          {tab === 'voice' && (
            <>
              <section className="set-section">
                <div className="set-section__head">
                  <h4>音色</h4>
                  <p>Qwen3-TTS 预设音色全部在本机合成；也可以用一段参考音频克隆你自己的专属音色。</p>
                </div>
                <div className="voice-grid">
                  {(config?.voices || []).map((v) =>
                    v.cloned ? (
                      <div
                        key={v.id}
                        role="button"
                        tabIndex={0}
                        className={`voice-card voice-card--clone ${voice === v.id ? 'is-selected' : ''}`}
                        onClick={() => onVoiceChange(v.id)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            onVoiceChange(v.id);
                          }
                        }}
                      >
                        <div className="voice-card__top">
                          <b>{v.name}</b>
                          <span>{VOICE_LANG[v.lang] || v.lang}</span>
                          <span className="voice-clone-tag">克隆</span>
                          {voice === v.id && (
                            <i>
                              <Check size={12} />
                            </i>
                          )}
                        </div>
                        <strong>{v.label}</strong>
                        <em>{v.desc}</em>
                        <button
                          type="button"
                          className="voice-card__del"
                          title={`删除克隆音色「${v.name}」`}
                          aria-label={`删除克隆音色「${v.name}」`}
                          disabled={deletingId === v.id}
                          onClick={(e) => {
                            e.stopPropagation();
                            void deleteClone(v);
                          }}
                        >
                          {deletingId === v.id ? (
                            <LoaderCircle size={12} className="spin" />
                          ) : (
                            <Trash2 size={12} />
                          )}
                        </button>
                      </div>
                    ) : (
                      <button
                        key={v.id}
                        type="button"
                        className={`voice-card ${voice === v.id ? 'is-selected' : ''}`}
                        onClick={() => onVoiceChange(v.id)}
                      >
                        <div className="voice-card__top">
                          <b>{v.name}</b>
                          <span>{VOICE_LANG[v.lang] || v.lang}</span>
                          {voice === v.id && (
                            <i>
                              <Check size={12} />
                            </i>
                          )}
                        </div>
                        <strong>{v.label}</strong>
                        <em>{v.desc}</em>
                      </button>
                    ),
                  )}
                  <button
                    type="button"
                    className={`voice-card voice-card--add ${cloneOpen ? 'is-open' : ''}`}
                    aria-expanded={cloneOpen}
                    onClick={() => {
                      const next = !cloneOpen;
                      setCloneOpen(next);
                      setCloneError(null);
                      setDeleteError(null);
                      if (next) refreshCloneModel();
                    }}
                  >
                    <div className="voice-card__top">
                      <b>
                        <Plus size={15} /> 克隆音色
                      </b>
                    </div>
                    <strong>用你的声音</strong>
                    <em>上传或录制 5~15 秒参考音频，在本机克隆专属音色</em>
                  </button>
                </div>

                {cloneNotice && <div className="clone-notice">{cloneNotice}</div>}
                {deleteError && <div className="preview-msg preview-msg--err">{deleteError}</div>}

                {cloneOpen && (
                  <div className="clone-panel">
                    <div className="clone-model">
                      {cloneModel?.installed ? (
                        <span className="clone-model__ok">
                          <Check size={13} /> 克隆模型已就绪（{cloneModel.model || 'Qwen3-TTS Base'}）
                        </span>
                      ) : cloneModel?.status === 'downloading' ? (
                        <div className="clone-model__dl">
                          <div className="clone-model__row">
                            <LoaderCircle size={13} className="spin" />
                            <span>
                              正在下载克隆模型 {cloneModel.progress.toFixed(0)}%
                              {cloneModel.stage ? ` · ${cloneModel.stage}` : ''}
                            </span>
                          </div>
                          <div className="clone-progress">
                            <i style={{ width: `${Math.max(2, Math.min(100, cloneModel.progress))}%` }} />
                          </div>
                          <em>
                            首次使用需下载约 3.1 GB 的 Qwen3-TTS Base 模型，仅保存在本机；下载期间可以先准备参考音频。
                          </em>
                        </div>
                      ) : cloneModel?.status === 'error' ? (
                        <div className="clone-model__err">
                          <span>{cloneModel.error || '克隆模型下载失败'}</span>
                          <button
                            type="button"
                            className="btn-soft"
                            onClick={() => void startInstallCloneModel()}
                          >
                            <RefreshCw size={12} /> 重试下载
                          </button>
                        </div>
                      ) : cloneModel ? (
                        <div className="clone-model__need">
                          <span>首次使用克隆音色需要下载 Qwen3-TTS Base 模型（约 3.1 GB，仅保存在本机）。</span>
                          <button
                            type="button"
                            className="btn-soft"
                            onClick={() => void startInstallCloneModel()}
                          >
                            <Download size={12} /> 下载克隆模型
                          </button>
                        </div>
                      ) : (
                        <span className="clone-model__need">
                          <LoaderCircle size={12} className="spin" /> 正在检查克隆模型…
                        </span>
                      )}
                    </div>

                    <div className="clone-form">
                      <label className="form-field">
                        <span>音色名称（最多 16 字）</span>
                        <input
                          value={cloneName}
                          maxLength={16}
                          placeholder="例如：小美的声音"
                          disabled={cloneBusy}
                          onChange={(e) => setCloneName(e.target.value)}
                        />
                      </label>

                      <div className="form-field">
                        <span>参考音频（推荐 5~15 秒，最多 30 秒；单人清晰说话、无背景音乐）</span>
                        <div className="clone-audio-row">
                          <button
                            type="button"
                            className="btn-soft"
                            disabled={cloneBusy || recording}
                            onClick={() => fileInputRef.current?.click()}
                          >
                            <Upload size={13} /> 选择音频文件
                          </button>
                          {recording ? (
                            <button
                              type="button"
                              className="btn-soft clone-rec-stop"
                              onClick={stopRecording}
                            >
                              <Square size={11} fill="currentColor" /> 停止录音{' '}
                              {(recordMs / 1000).toFixed(1)}s
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="btn-soft"
                              disabled={cloneBusy}
                              onClick={() => void startRecording()}
                            >
                              <Mic size={13} /> 录制参考音频
                            </button>
                          )}
                          <input
                            ref={fileInputRef}
                            type="file"
                            accept="audio/*,.wav,.mp3,.m4a,.webm,.ogg,.flac,.aac"
                            hidden
                            onChange={onPickCloneFile}
                          />
                          {cloneAudio && (
                            <span className="clone-audio-name">
                              {cloneAudioName}
                              {cloneAudioDuration ? ` · ${cloneAudioDuration.toFixed(1)} 秒` : ''}
                            </span>
                          )}
                        </div>
                        {cloneAudioUrl && (
                          <audio
                            className="clone-audio-player"
                            controls
                            src={cloneAudioUrl}
                            onLoadedMetadata={(e) => {
                              const d = e.currentTarget.duration;
                              if (Number.isFinite(d)) setCloneAudioDuration(d);
                            }}
                          />
                        )}
                      </div>

                      <label className="form-field">
                        <span>参考音频里说的文字（留空提交时自动识别；建议核对后再克隆）</span>
                        <textarea
                          rows={3}
                          maxLength={400}
                          value={cloneText}
                          disabled={cloneBusy}
                          placeholder="例如：你好呀，今天过得怎么样？记得按时吃饭哦。"
                          onChange={(e) => setCloneText(e.target.value)}
                        />
                      </label>

                      <div className="clone-form__actions">
                        <button
                          type="button"
                          className="btn-soft"
                          disabled={!cloneAudio || transcribing || cloneBusy || recording}
                          onClick={() => void transcribeCloneAudio()}
                        >
                          {transcribing ? (
                            <LoaderCircle size={13} className="spin" />
                          ) : (
                            <Play size={12} />
                          )}
                          {transcribing ? '正在识别…' : '自动识别文字'}
                        </button>
                        <span className="clone-form__hint">
                          文字必须与参考音频内容一致，否则克隆效果会变差
                        </span>
                        <button
                          type="button"
                          className="btn-soft"
                          disabled={cloneBusy || recording}
                          onClick={() => {
                            setCloneOpen(false);
                            setCloneError(null);
                          }}
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          className="btn-primary clone-submit"
                          disabled={cloneBusy || recording || !cloneAudio || !cloneName.trim()}
                          onClick={() => void submitClone()}
                        >
                          {cloneBusy ? (
                            <LoaderCircle size={13} className="spin" />
                          ) : (
                            <Plus size={13} />
                          )}
                          {cloneBusy ? cloneStep || '正在克隆…' : '开始克隆'}
                        </button>
                      </div>
                      {cloneError && <span className="preview-msg preview-msg--err">{cloneError}</span>}
                    </div>
                  </div>
                )}
              </section>

              <section className="set-section">
                <div className="set-section__head">
                  <h4>语气气质</h4>
                  <p>决定她说话时的情绪底色；选“跟随情绪”时，会按她此刻的表情自动调整语气。</p>
                </div>
                <div className="style-grid">
                  {(config?.styles || []).map((s) => (
                    <button
                      key={s.id}
                      type="button"
                      className={`style-chip ${style === s.id ? 'is-selected' : ''}`}
                      onClick={() => onStyleChange(s.id)}
                      title={s.desc}
                    >
                      <b>{s.label}</b>
                      <em>{s.desc}</em>
                    </button>
                  ))}
                </div>
              </section>

              <section className="set-section set-row">
                <div>
                  <h4>语音回复</h4>
                  <p>关闭后只显示文字，可随时再打开。</p>
                </div>
                <button
                  type="button"
                  className={`big-switch ${ttsOn ? 'is-on' : ''}`}
                  role="switch"
                  aria-checked={ttsOn}
                  aria-label="语音回复"
                  onClick={() => onTtsEnabledChange(!ttsOn)}
                >
                  <i />
                </button>
              </section>

              <section className="set-section set-row">
                <div>
                  <h4>深度思考（Thinking）</h4>
                  <p>
                    开启后，她在回答前会先推理（当前强度：{thinkingEffort || 'low'}），对应消息气泡会显示「思考中」和实时思考内容，回答完成后可展开「思考过程」；关闭则跳过推理直接回答，响应更快。对话输入框上方也有同样开关，可随时切换。
                  </p>
                </div>
                <button
                  type="button"
                  className={`big-switch ${thinkingEnabled ? 'is-on' : ''}`}
                  role="switch"
                  aria-checked={thinkingEnabled}
                  aria-label="深度思考"
                  onClick={() => onThinkingChange(!thinkingEnabled)}
                >
                  <i />
                </button>
              </section>

              <section className="set-section">
                <div className="set-section__head">
                  <h4>音量</h4>
                  <p>只影响她说话与试听的播放音量。</p>
                </div>
                <div className="volume-row">
                  <Volume2 size={16} />
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.02}
                    value={volume}
                    onChange={(e) => onVolumeChange(Number(e.target.value))}
                    aria-label="播放音量"
                  />
                  <span>{Math.round(volume * 100)}%</span>
                </div>
              </section>

              <section className="set-section preview-card">
                <div>
                  <h4>试听当前音色</h4>
                  <p>用「{config?.voices.find((v) => v.id === voice)?.label || voice}」与所选语气念一句问候。</p>
                  {previewError && <span className="preview-msg preview-msg--err">{previewError}</span>}
                  {previewInfo && !previewError && <span className="preview-msg">{previewInfo}</span>}
                </div>
                <button
                  type="button"
                  className={`btn-primary ${previewing ? 'is-busy' : ''}`}
                  onClick={previewing ? onStopPreview : onPreview}
                  disabled={!health?.tts.status || health?.tts.status === 'error'}
                >
                  {previewing ? (
                    <>
                      <Square size={14} fill="currentColor" /> 停止试听
                    </>
                  ) : (
                    <>
                      {health?.tts.status === 'ready' ? <Play size={14} fill="currentColor" /> : <LoaderCircle size={14} className="spin" />}
                      试听一句
                    </>
                  )}
                </button>
              </section>
            </>
          )}

          {tab === 'owner' && (
            <>
              <section className="set-section owner-section">
                <div className="set-section__head">
                  <h4>主人个人设定（你自己）</h4>
                  <p>
                    这里填写的是<strong>你自己</strong>的设定，会以最高优先级放进她的 system 提示（普通对话与主动观察都生效），并优先于角色自己记住的内容：如果角色记忆里写错了你的信息，以这里为准。可以写称呼、身份/性格/喜好/雷区、希望她怎么对待你等。保存在本机 <code>data/owner.json</code>，不上传。
                  </p>
                </div>
                <div className="owner-form">
                  <label className="form-field">
                    <span>她怎么称呼你</span>
                    <input
                      value={ownerName}
                      maxLength={24}
                      placeholder="例如：阿明 / 主人（留空则让她自由称呼）"
                      onChange={(e) => {
                        setOwnerName(e.target.value);
                        setOwnerDirty(true);
                      }}
                    />
                  </label>
                  <label className="form-field">
                    <span>你的个人设定 / 自我介绍（最多 3000 字）</span>
                    <textarea
                      rows={7}
                      maxLength={3000}
                      value={ownerProfile}
                      placeholder="例如：我叫阿明，在北京做前端开发，养了一只叫年糕的橘猫。平时喜欢喝冰美式，周末喜欢去西湖散步。希望她说话直接一点，不用太客套……"
                      onChange={(e) => {
                        setOwnerProfile(e.target.value);
                        setOwnerDirty(true);
                      }}
                    />
                  </label>
                  <div className="owner-form__actions">
                    <span className="owner-form__hint">{ownerDirty ? '有未保存的修改' : '当前设定已保存'}</span>
                    <button type="button" className="btn-soft" onClick={() => void clearOwner()} disabled={ownerSaving || (!ownerName && !ownerProfile && !owner?.name && !owner?.profile)}>
                      清空设定
                    </button>
                    <button type="button" className="btn-primary" onClick={() => void saveOwner()} disabled={ownerSaving || !ownerDirty}>
                      {ownerSaving ? '保存中…' : '保存主人设定'}
                    </button>
                  </div>
                </div>
              </section>
            </>
          )}

          {tab === 'profile' && (
            <>
              <section className="set-section">
                <div className="set-section__head">
                  <h4>语音识别语言</h4>
                  <p>本地 Qwen3-ASR（MLX）转写，自带标点，并自动带上当前角色名与常用词做热词偏置。选“自动检测”可混合语言，指定语言通常更稳。</p>
                </div>
                <div className="segmented">
                  {(config?.speech.asr_languages || ['auto', 'zh', 'en', 'ja', 'ko']).map((lang) => (
                    <button
                      key={lang}
                      type="button"
                      className={asrLang === lang ? 'is-selected' : ''}
                      onClick={() => onAsrLanguageChange(lang)}
                    >
                      {LANG_LABELS[lang] || lang}
                    </button>
                  ))}
                </div>
              </section>

              <section className="set-section set-row">
                <div>
                  <h4>每条消息附带画面（摄像头 / 屏幕分享）</h4>
                  <p>开启后，只要摄像头或屏幕分享在工作，你每次发送消息都会抓取一帧当前画面给她看：只开摄像头或只共享屏幕就发送对应画面；两者同时开启时自动左右拼成一张带标签的合成图（左边“摄像头”是用户本人、右边“屏幕分享”是屏幕内容）。画面会先在本地压缩再送入本机视觉模型，不会保存。</p>
                </div>
                <button
                  type="button"
                  className={`big-switch ${autoVision ? 'is-on' : ''}`}
                  role="switch"
                  aria-checked={autoVision}
                  aria-label="每条消息附带画面"
                  onClick={() => onAutoVisionChange(!autoVision)}
                >
                  <i />
                </button>
              </section>

              <section className="set-section set-row">
                <div>
                  <h4>持续主动观察（连续视频缓冲）</h4>
                  <p>打开摄像头或屏幕分享后，无论她是否忙碌都会以每秒 2 帧连续采集摄像头与屏幕画面（分别保存，不再逐帧拼左右合成图），切到后台标签页或其他应用时也继续采集。采集到的样本进入内存缓冲（保留最新约 48 个时间点 / 24 秒）；当她空闲且没有观察请求在跑、缓冲至少 5 帧（约 2.5 秒）时，先在整段缓冲时间里等间隔选最多 16 个时间点（始终包含最早和最新/当前一帧），再在每个目标附近吸附到最近一次明显画面变化（没有变化时保持等间隔）；然后把每个来源的这些帧按时间顺序拼成网格拼图：每格标题栏左端把醒目的 #1、#2…编号直接画进图里，并标注来源、相对时间和「当前」，按编号从左到右、从上到下即为时间顺序。只开摄像头或屏幕分享时发送 1 张拼图，两者同时开启时分别发送「摄像头」和「屏幕分享」2 张拼图（每格保持较高分辨率：≤8 帧时屏幕 768px、摄像头 640px 宽，16 帧时约 544px / 452px，不再把两路挤在一张小图里，细节更清楚）。因此她思考/说话/播放期间帧会一直攒着，下一次观察覆盖两次回应之间的整段时间而不是只有 5 帧。她自己结合整段连续画面决定要不要主动开口；变化门控会对拼图里每一格画面逐帧比对，只有静止画面才跳过、不调用模型。所有观察请求严格串行，你说话、录音或她正在回应时只采集不提交，结束后再继续。她主动开口的消息下方有「回放她看到的 N 帧」按钮，可像播放视频一样查看组成这次拼图的每一帧画面。画面仅在本机处理。</p>
                </div>
                <button
                  type="button"
                  className={`big-switch ${ambientEnabled ? 'is-on' : ''}`}
                  role="switch"
                  aria-checked={ambientEnabled}
                  aria-label="空闲时持续主动观察"
                  onClick={() => onAmbientEnabledChange(!ambientEnabled)}
                >
                  <i />
                </button>
              </section>

              <section className="set-section set-row">
                <div>
                  <h4>实时模式（每段画面都回应）</h4>
                  <p>
                    开启后，即使画面没有变化，每段连续画面也会送给模型，并且要求她必须开口回应（不能只回 &lt;silent/&gt; 或保持安静；模型偶发沉默时会自动提醒重试）。她思考/说话/播放期间画面会持续缓冲，播完后把这段时间均匀抽成最多 16 个时间点并分别拼成摄像头/屏幕分享网格拼图（最多 2 张图）一次性回应，覆盖两次回复之间的整段画面。需要主动观察与摄像头/屏幕分享配合（开启实时模式会自动打开主动观察）。
                  </p>
                </div>
                <button
                  type="button"
                  className={`big-switch ${realtimeEnabled ? 'is-on' : ''}`}
                  role="switch"
                  aria-checked={realtimeEnabled}
                  aria-label="实时模式"
                  onClick={() => onRealtimeChange(!realtimeEnabled)}
                >
                  <i />
                </button>
              </section>

              <section className="set-section">
                <div className="set-section__head">
                  <h4>肢体与表情</h4>
                  <p>
                    她通过 <code>avatar_control</code> 工具调用（或旧版 <code>&lt;ctrl&gt;{'{...}'}&lt;/ctrl&gt;</code> 指令）主动调整 3D 姿态。
                    可控制：表情、注视、头部、躯干、左右手臂、手腕、髋部重心，以及挥手、摊手、抚心、托腮、撩发、比耶等手势。
                    后端会校验并限制所有数值在安全关节范围内。
                  </p>
                </div>
                <div className="chip-cloud">
                  {(config?.gestures || []).map((g) => (
                    <span key={g} className="soft-tag">
                      {g}
                    </span>
                  ))}
                </div>
              </section>

              <section className="set-section">
                <div className="set-section__head">
                  <h4>隐私说明</h4>
                  <p>
                    画面、录音与对话只在本机流转：浏览器 → 本地 FastAPI（127.0.0.1:8788）→ 本机 Splash / MLX 模型。
                    每个角色的对话历史与自动生成的「长期记忆摘要」独立保存在本机 <code>data/memories/</code>（不上传），刷新页面或重启后端后仍保留；点击“新对话”会清空当前角色的记忆；画面不会写入磁盘。
                  </p>
                </div>
              </section>
            </>
          )}

          {tab === 'system' && (
            <>
              <div className="sys-head">
                <p>实时检测本机三个模型服务的状态。</p>
                <button type="button" className="btn-soft" onClick={onRefreshHealth}>
                  <RefreshCw size={14} /> 重新检测
                </button>
              </div>
              <div className="sys-grid">
                <div className="sys-card">
                  <div className="sys-card__top">
                    <i className={healthDot(health ? health.llm.ok : null)} />
                    <b>对话与视觉模型</b>
                  </div>
                  <strong>{health?.llm.ok ? '在线' : health ? '未连接' : '检测中…'}</strong>
                  <span>{health?.llm.model || health?.llm.expected_model || 'Qwen4-35B-A3B-Uncensored'}</span>
                  <em>
                    {health?.llm.ok
                      ? `延迟 ${health.llm.latency_ms} ms · 视觉${health.llm.vision ? '已启用' : '未启用'}${health.llm.context_length ? ` · ${Math.round(health.llm.context_length / 1024)}K 上下文` : ''}`
                      : health?.llm.error || '…'}
                  </em>
                </div>
                <div className="sys-card">
                  <div className="sys-card__top">
                    <i
                      className={healthDot(
                        health ? health.tts.status === 'ready' : null,
                        health ? health.tts.status === 'loading' || health.tts.status === 'idle' : false,
                      )}
                    />
                    <b>语音合成 TTS</b>
                  </div>
                  <strong>
                    {health?.tts.status === 'ready' ? '就绪' : health?.tts.status === 'loading' ? '加载中…' : health?.tts.status === 'error' ? '加载失败' : '待唤醒'}
                  </strong>
                  <span>{health?.tts.model || 'Qwen3-TTS-12Hz-1.7B-CustomVoice-8bit (MLX)'}</span>
                  <em>
                    {health?.tts.error
                      ? health.tts.error
                      : health?.tts.status === 'ready'
                        ? `Qwen3-TTS · 24 kHz · 预热 ${health.tts.warm_ms ? `${(health.tts.warm_ms / 1000).toFixed(1)}s` : '—'}`
                        : '首次使用时自动加载到内存'}
                  </em>
                </div>
                <div className="sys-card">
                  <div className="sys-card__top">
                    <i
                      className={healthDot(
                        health ? health.asr.status === 'ready' : null,
                        health ? health.asr.status === 'loading' || health.asr.status === 'idle' : false,
                      )}
                    />
                    <b>语音识别 ASR</b>
                  </div>
                  <strong>
                    {health?.asr.status === 'ready' ? '就绪' : health?.asr.status === 'loading' ? '加载中…' : health?.asr.status === 'error' ? '加载失败' : '待唤醒'}
                  </strong>
                  <span>{health?.asr.model || 'Qwen3-ASR-0.6B-8bit (MLX)'}</span>
                  <em>
                    {health?.asr.error
                      ? health.asr.error
                      : health?.asr.status === 'ready'
                        ? `Qwen3-ASR · 预热 ${health.asr.warm_ms ? `${(health.asr.warm_ms / 1000).toFixed(1)}s` : '—'}`
                        : '首次使用时自动加载到内存'}
                  </em>
                </div>
              </div>
              <div className="sys-note sys-context">
                <b>上下文与长期记忆（参考 pi agent 的 compaction）</b>
                <p>
                  {session ? (
                    <>
                      当前保留最近 <strong>{session.history_messages ?? '—'}</strong> 条消息（约{' '}
                      <strong>{session.context_tokens_estimate ?? '—'}</strong> tokens），已把{' '}
                      <strong>{session.compacted_messages ?? 0}</strong> 条较早消息压缩进长期记忆摘要（
                      {session.memory_chars ?? 0} 字）。模型窗口{' '}
                      {Math.round((health?.llm?.context_length || config?.limits?.llm_context || 262144) / 1024)}K tokens，超过约{' '}
                      {Math.round((config?.limits?.context_trigger_tokens || 12000) / 1000)}K tokens 或{' '}
                      {config?.limits?.context_trigger_messages || 240} 条消息时自动压缩，最近约{' '}
                      {Math.round((config?.limits?.context_keep_recent_tokens || 8000) / 1000)}K tokens
                      的对话按原文保留；对话历史与长期记忆摘要按角色独立保存在本机 <code>data/memories/</code>，刷新或重启后仍保留。
                    </>
                  ) : (
                    '进入对话后开始记录上下文。'
                  )}
                </p>
                {session?.memory_summary ? (
                  <details className="memory-summary">
                    <summary>查看长期记忆摘要</summary>
                    <pre>{session.memory_summary}</pre>
                  </details>
                ) : null}
              </div>
              <div className="sys-note">
                <b>手动启动提示</b>
                <p>
                  Splash: <code>splash serve --port 8090 …</code>；后端: <code>uvicorn app.main:app --port 8787</code>；
                  前端: <code>npm run dev</code>。详细命令见项目 README 与 <code>scripts/</code>。
                </p>
              </div>
            </>
          )}
        </div>

        <div className="modal__foot">
          <span>所有模型均运行在本机 · MIRU v{config?.version || '1.0.0'}</span>
          <button type="button" className="btn-primary" onClick={onClose}>
            完成
          </button>
        </div>
      </div>
    </div>
  );
}
