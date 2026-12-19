import { LoaderCircle, Mic, Radio, Square } from 'lucide-react';
import type { Phase } from '../types';

interface VoiceDockProps {
  phase: Phase;
  handsFree: boolean;
  onToggleHandsFree: () => void;
  onMicClick: () => void;
  micLevel: number;
  outputLevel: number;
  recordingMode: 'manual' | 'auto' | null;
  ttsEnabled: boolean;
  connected: boolean;
}

const BAR_COUNT = 30;

function statusFor(phase: Phase, handsFree: boolean, recordingMode: string | null): { title: string; hint: string } {
  switch (phase) {
    case 'recording':
      return handsFree && recordingMode === 'auto'
        ? { title: '我在听，你慢慢说…', hint: '说完停顿一下，我会自动发送' }
        : { title: '正在聆听…', hint: '再点一下麦克风结束并发送' };
    case 'transcribing':
      return { title: '正在听懂你的话…', hint: '本地 Qwen3-ASR 转写中' };
    case 'thinking':
      return {
        title: '她在想怎么回应…',
        hint: handsFree ? '免提中：直接开口就能打断她，随时插话' : '点麦克风可以打断并直接说话',
      };
    case 'streaming':
      return {
        title: '她正在组织语言…',
        hint: handsFree ? '免提中：直接开口就能打断她，随时插话' : '点麦克风可以打断并直接说话',
      };
    case 'speaking':
      return {
        title: '她在说话…',
        hint: handsFree ? '直接开口就能打断她，随时插话（建议戴耳机）' : '点麦克风可以打断，直接开口说',
      };
    default:
      return handsFree
        ? { title: '我在听，你随时说', hint: '免提已开启 · 随时开口；她说话时也能直接插话' }
        : { title: '点一下麦克风，或直接打字', hint: '' };
  }
}

export function VoiceDock({
  phase,
  handsFree,
  onToggleHandsFree,
  onMicClick,
  micLevel,
  outputLevel,
  recordingMode,
  ttsEnabled,
  connected,
}: VoiceDockProps) {
  const status = statusFor(phase, handsFree, recordingMode);
  const hint =
    !ttsEnabled && (phase === 'idle' || phase === 'transcribing')
      ? '文字模式 · 语音回复已关闭'
      : status.hint;
  const recording = phase === 'recording';
  const speaking = phase === 'speaking';
  const liveBars = recording || speaking;
  const amp = recording ? micLevel : outputLevel;
  const busy = phase === 'transcribing';
  const micDisabled = !connected || busy;

  let micTitle = '开始说话';
  if (recording) micTitle = '结束录音并发送';
  else if (phase === 'speaking' || phase === 'thinking' || phase === 'streaming') micTitle = '打断她，直接说话';

  return (
    <div className={`voice-dock voice-dock--${phase} ${handsFree ? 'is-handsfree' : ''}`}>
      <button
        type="button"
        className={`mic-btn ${recording ? 'is-recording' : ''} ${speaking ? 'is-speaking' : ''} ${phase === 'thinking' || phase === 'streaming' ? 'is-waiting' : ''}`}
        onClick={onMicClick}
        disabled={micDisabled}
        title={micTitle}
        aria-label={micTitle}
      >
        <span className="mic-btn__ring mic-btn__ring--a" />
        <span className="mic-btn__ring mic-btn__ring--b" />
        <span className="mic-btn__core">
          {busy ? (
            <LoaderCircle size={19} className="spin" />
          ) : recording ? (
            <Square size={16} fill="currentColor" strokeWidth={1.5} />
          ) : (
            <Mic size={19} />
          )}
        </span>
      </button>

      <div className="voice-dock__mid">
        <div className="voice-dock__text">
          <span className="voice-dock__title">{connected ? status.title : '正在连接本地服务…'}</span>
          {hint ? <span className="voice-dock__hint">{hint}</span> : null}
        </div>
        <div className={`wavebars ${liveBars ? 'is-live' : 'is-idle'}`} aria-hidden="true">
          {Array.from({ length: BAR_COUNT }).map((_, i) => {
            const shape = 0.35 + 0.65 * Math.abs(Math.sin(i * 1.37 + 0.6) * Math.cos(i * 0.47 + 0.2));
            const h = liveBars
              ? Math.round(12 + Math.min(1, amp * 1.35 + 0.04) * 78 * shape)
              : Math.round(18 + 42 * Math.abs(Math.sin(i * 0.83 + 0.4)));
            return (
              <i
                key={i}
                style={{
                  height: `${h}%`,
                  animationDelay: `${(i % 9) * -0.18}s`,
                  opacity: liveBars ? 0.55 + shape * 0.45 : 0.65,
                }}
              />
            );
          })}
        </div>
      </div>

      <button
        type="button"
        className={`hf-toggle ${handsFree ? 'is-on' : ''}`}
        onClick={onToggleHandsFree}
        disabled={!connected}
        aria-pressed={handsFree}
        title={handsFree ? '关闭免提对话' : '开启免提对话：直接开口即可对话；她说话时也能直接插话打断'}
      >
        <Radio size={15} />
        <span className="hf-toggle__text">
          <b>免提对话</b>
          <em>{handsFree ? 'ON' : 'OFF'}</em>
        </span>
        <i className="switch" aria-hidden="true" />
      </button>
    </div>
  );
}
