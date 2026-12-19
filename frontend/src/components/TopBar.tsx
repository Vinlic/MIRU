import { Box, ChevronDown, MessageCircle, Settings, SlidersHorizontal, Wifi, WifiOff } from 'lucide-react';
import type { CharacterInfo, HealthInfo, Phase } from '../types';

interface TopBarProps {
  character: CharacterInfo | null;
  phase: Phase;
  health: HealthInfo | null;
  wsConnected: boolean;
  onOpenCharacters: () => void;
  onOpenProps: () => void;
  onOpenSettings: () => void;
  onToggleRig: () => void;
  onToggleChat: () => void;
  unreadCount: number;
  propCount: number;
  chatOpen: boolean;
  rigOpen: boolean;
}

function StatusPill({
  label,
  state,
  title,
}: {
  label: string;
  state: 'ok' | 'warn' | 'err' | 'loading';
  title: string;
}) {
  return (
    <span className={`status-pill status-pill--${state}`} title={title}>
      <i />
      <span>{label}</span>
    </span>
  );
}

export function BiliLogo() {
  return (
    <span className="brand-mark" aria-hidden="true">
      <svg viewBox="0 0 40 40" width="34" height="34">
        <defs>
          <linearGradient id="bm-a" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0" stopColor="#ffe1ea" />
            <stop offset="0.5" stopColor="#ff9fb9" />
            <stop offset="1" stopColor="#8d6bff" />
          </linearGradient>
        </defs>
        <circle cx="20" cy="20" r="14.5" fill="none" stroke="url(#bm-a)" strokeWidth="2.2" opacity="0.95" />
        <circle cx="20" cy="20" r="6" fill="url(#bm-a)" />
        <circle cx="29.5" cy="10.5" r="2.6" fill="#ffd6a5" />
        <path d="M7 27.5c4 4.5 9.5 6.8 15 5.2" fill="none" stroke="#ff9fb9" strokeWidth="1.4" strokeLinecap="round" opacity="0.7" />
      </svg>
    </span>
  );
}

export function TopBar({
  character,
  phase,
  health,
  wsConnected,
  onOpenCharacters,
  onOpenProps,
  onOpenSettings,
  onToggleRig,
  onToggleChat,
  unreadCount,
  propCount,
  chatOpen,
  rigOpen,
}: TopBarProps) {
  const llmState: 'ok' | 'warn' | 'err' | 'loading' = !health
    ? 'loading'
    : !wsConnected
      ? 'err'
      : health.llm.ok
        ? 'ok'
        : 'err';
  const visionState: 'ok' | 'warn' | 'err' | 'loading' = !health
    ? 'loading'
    : health.llm.ok
      ? health.llm.vision
        ? 'ok'
        : 'warn'
      : 'err';
  const speechReady = health
    ? (health.tts.status === 'ready' ? 1 : 0) + (health.asr.status === 'ready' ? 1 : 0)
    : 0;
  const speechState: 'ok' | 'warn' | 'err' | 'loading' = !health
    ? 'loading'
    : speechReady === 2
      ? 'ok'
      : speechReady === 1
        ? 'warn'
        : health.tts.status === 'error' && health.asr.status === 'error'
          ? 'err'
          : 'warn';

  const llmTitle = health
    ? health.llm.ok
      ? `本地模型 ${health.llm.model} · 延迟 ${health.llm.latency_ms}ms${health.llm.vision ? ' · 视觉已启用' : ' · 未启用视觉'}`
      : `模型未连接：${health.llm.error || '未知错误'}`
    : '正在检测模型服务…';
  const voiceTitle = health
    ? `TTS: ${health.tts.status}${health.tts.error ? ` (${health.tts.error})` : ''} · ASR: ${health.asr.status}${health.asr.error ? ` (${health.asr.error})` : ''}`
    : '正在检测语音服务…';

  const busy = phase === 'thinking' || phase === 'streaming' || phase === 'speaking';

  return (
    <header className="topbar">
      <div className="topbar__brand">
        <BiliLogo />
        <div className="topbar__brand-text">
          <div className="topbar__name">
            MIRU <span>镜语</span>
          </div>
          <div className="topbar__tagline">本地实时镜像对话</div>
        </div>
      </div>

      <div className="topbar__status">
        <StatusPill label="模型" state={llmState} title={llmTitle} />
        <StatusPill label="视觉" state={visionState} title={llmTitle} />
        <StatusPill label="语音" state={speechState} title={voiceTitle} />
      </div>

      <div className="topbar__actions">
        <button
          type="button"
          className={`icon-btn topbar__mobile-rig ${rigOpen ? 'is-active' : ''}`}
          onClick={onToggleRig}
          title="肢体控制台"
          aria-label="切换肢体控制台"
        >
          <SlidersHorizontal size={17} />
        </button>
        <button
          type="button"
          className={`icon-btn topbar__mobile-chat ${chatOpen ? 'is-active' : ''}`}
          onClick={onToggleChat}
          title="对话"
          aria-label="切换对话面板"
        >
          <MessageCircle size={17} />
          {unreadCount > 0 && !chatOpen && <span className="dot-badge">{Math.min(9, unreadCount)}</span>}
        </button>

        <button type="button" className="character-pill prop-pill" onClick={onOpenProps} title="舞台道具（道具库 / 画面中的道具 / 动画序列）">
          <Box size={15} />
          <span className="character-pill__name">道具</span>
          {propCount > 0 && <span className="prop-pill__count">{propCount}</span>}
        </button>

        <button type="button" className="character-pill" onClick={onOpenCharacters} title="切换角色">
          <span className="character-pill__dot" style={{ background: character?.accent || '#f4a9bb' }} />
          <span className="character-pill__name">{character?.name || '诗乃'}</span>
          <span className="character-pill__latin">{character?.latin || 'Shino'}</span>
          <ChevronDown size={14} />
        </button>

        <button type="button" className="icon-btn" onClick={onOpenSettings} title="设置" aria-label="打开设置">
          <Settings size={17} />
        </button>

        <span
          className={`conn-indicator ${wsConnected ? 'is-on' : ''}`}
          title={wsConnected ? '已连接本地后端' : '后端连接已断开'}
        >
          {wsConnected ? <Wifi size={15} /> : <WifiOff size={15} />}
          {busy && <i className="conn-indicator__pulse" />}
        </span>
      </div>
    </header>
  );
}
