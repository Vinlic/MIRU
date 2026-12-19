import { Fragment, useEffect, useMemo, useRef } from 'react';
import {
  ArrowUp,
  Brain,
  Camera,
  Eye,
  Image as ImageIcon,
  Mic,
  Play,
  RotateCcw,
  Sparkles,
  X,
  Zap,
} from 'lucide-react';
import type { CharacterInfo, ChatMessage, Phase } from '../types';
import { EMOTION_LABELS, GESTURE_LABELS, resolvePose } from '../avatar/poses';

interface ChatPanelProps {
  messages: ChatMessage[];
  character: CharacterInfo | null;
  phase: Phase;
  input: string;
  onInputChange: (value: string) => void;
  onSend: (text?: string) => void;
  onLook: () => void;
  onReset: () => void;
  onPlayFrames?: (msg: ChatMessage) => void;
  onCloseMobile?: () => void;
  connected: boolean;
  cameraReady: boolean;
  autoVision: boolean;
  handsFree: boolean;
  thinkingEnabled: boolean;
  onThinkingChange: (enabled: boolean) => void;
  realtimeEnabled: boolean;
  onRealtimeChange: (enabled: boolean) => void;
}

const SUGGESTIONS: { label: string; look?: boolean }[] = [
  { label: '今天过得怎么样？' },
  { label: '看看我现在的样子', look: true },
  { label: '夸夸我吧' },
  { label: '陪我聊会儿天' },
];

function formatTime(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function controlChips(msg: ChatMessage): string[] {
  if (!msg.controls) return [];
  const r = resolvePose(msg.controls);
  const chips: string[] = [];
  if (msg.controls.emotion) chips.push(EMOTION_LABELS[r.emotion]);
  if (r.gesture !== 'none' && r.gesture !== 'relaxed') chips.push(GESTURE_LABELS[r.gesture]);
  return chips;
}

function ThinkingLive({ text }: { text: string }) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [text]);
  return (
    <div className="thinking-live" ref={ref}>
      {text}
    </div>
  );
}

function TypingBubble({ name }: { name: string }) {
  return (
    <div className="msg msg--assistant msg--typing">
      <div className="msg__avatar">{name.slice(0, 1)}</div>
      <div className="msg__body">
        <div className="bubble bubble--assistant bubble--typing">
          <span />
          <span />
          <span />
          <em>她正在想怎么回应…</em>
        </div>
      </div>
    </div>
  );
}

export function ChatPanel({
  messages,
  character,
  phase,
  input,
  onInputChange,
  onSend,
  onLook,
  onReset,
  onPlayFrames,
  onCloseMobile,
  connected,
  cameraReady,
  autoVision,
  handsFree,
  thinkingEnabled,
  onThinkingChange,
  realtimeEnabled,
  onRealtimeChange,
}: ChatPanelProps) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const name = character?.name || '诗乃';

  const lastAssistantStreaming = useMemo(
    () => messages.some((m) => m.role === 'assistant' && m.streaming),
    [messages],
  );
  const last = messages[messages.length - 1];
  const showTyping = phase === 'thinking' && (!last || last.role !== 'assistant' || !last.streaming);
  const hasUser = messages.some((m) => m.role === 'user');
  const showSuggestions = !hasUser && phase === 'idle';

  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: lastAssistantStreaming ? 'auto' : 'smooth' });
  }, [messages, phase, lastAssistantStreaming]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(132, el.scrollHeight)}px`;
  }, [input]);

  const submit = () => {
    const text = input.trim();
    if (!text || !connected) return;
    onSend(text);
  };

  return (
    <aside className="panel chat-panel" aria-label="对话">
      <div className="chat-head">
        <div>
          <span className="panel__eyebrow">CONVERSATION</span>
          <h3>
            与{name}的对话
            <span className="chat-head__dot" />
            <em>{phase === 'idle' ? '空闲' : phase === 'speaking' ? '说话中' : '进行中'}</em>
          </h3>
        </div>
        <div className="chat-head__actions">
          <button type="button" className="btn-ghost" onClick={onReset} title="清空当前角色的对话与记忆，重新开始">
            <RotateCcw size={14} />
            <span>新对话</span>
          </button>
          {onCloseMobile && (
            <button type="button" className="icon-btn chat-close-mobile" onClick={onCloseMobile} aria-label="收起对话">
              <X size={17} />
            </button>
          )}
        </div>
      </div>

      <div className="chat-list" ref={listRef}>
        {messages.length === 0 && !showTyping && (
          <div className="chat-empty">
            <div className="chat-empty__orb" style={{ background: character?.accent || '#f4a9bb' }} />
            <h4>和{name}说点什么吧</h4>
            <p>她看得见镜头里的你，也会用自己的声音、表情和动作回应。</p>
          </div>
        )}

        {messages.map((msg) => {
          if (msg.role === 'system' || msg.kind === 'error') {
            return (
              <div key={msg.id} className={`sys-chip ${msg.kind === 'error' ? 'sys-chip--error' : ''}`}>
                {msg.kind === 'error' ? <Sparkles size={13} /> : <ImageIcon size={13} />}
                <span>{msg.text}</span>
              </div>
            );
          }
          if (msg.role === 'user' && msg.kind === 'look') {
            return (
              <div key={msg.id} className="action-chip">
                <Eye size={14} />
                <span>{msg.text}</span>
                <em>{formatTime(msg.createdAt)}</em>
              </div>
            );
          }
          if (msg.role === 'user') {
            return (
              <div key={msg.id} className="msg msg--user">
                <div className="msg__body">
                  <div className="bubble bubble--user">
                    {msg.image && (
                      <div className="bubble__image">
                        <img src={msg.image} alt="随消息发送的摄像头画面" />
                        <span>
                          <Camera size={12} /> 附带画面
                        </span>
                      </div>
                    )}
                    <span className="bubble__text">{msg.text}</span>
                  </div>
                  <div className="msg__meta msg__meta--user">
                    {msg.viaVoice && (
                      <span>
                        <Mic size={11} /> 语音
                      </span>
                    )}
                    <span>{formatTime(msg.createdAt)}</span>
                  </div>
                </div>
              </div>
            );
          }

          const chips = controlChips(msg);
          const m = msg.metrics;
          const reasoning = msg.reasoning || '';
          const isThinking = !!msg.thinking;
          const waitingFirstToken = msg.streaming && !msg.text && !isThinking;
          return (
            <Fragment key={msg.id}>
              {msg.ambient && (
                <div className="action-chip action-chip--ambient">
                  <Sparkles size={13} />
                  <span>她主动看了看周围</span>
                  <em>{formatTime(msg.createdAt)}</em>
                </div>
              )}
              <div className={`msg msg--assistant ${isThinking ? 'msg--thinking' : ''}`}>
                <div className="msg__avatar">{name.slice(0, 1)}</div>
                <div className="msg__body">
                  {isThinking ? (
                    <div className="bubble bubble--assistant bubble--thinking" role="status" aria-live="polite">
                      <div className="thinking-head">
                        <Brain size={13} className="thinking-spark" />
                        <span className="thinking-label">思考中</span>
                        <span className="thinking-dots" aria-hidden="true">
                          <i />
                          <i />
                          <i />
                        </span>
                      </div>
                      {reasoning ? (
                        <ThinkingLive text={reasoning} />
                      ) : (
                        <div className="thinking-wait">正在认真想想怎么回应你…</div>
                      )}
                    </div>
                  ) : waitingFirstToken ? (
                    <div className="bubble bubble--assistant bubble--typing">
                      <span />
                      <span />
                      <span />
                      <em>正在想怎么回应…</em>
                    </div>
                  ) : (
                    <div className={`bubble bubble--assistant ${msg.streaming ? 'is-streaming' : ''}`}>
                      {reasoning && (
                        <details className="thinking-details">
                          <summary>
                            <Brain size={12} /> 思考过程 <em>{reasoning.length} 字</em>
                          </summary>
                          <div className="thinking-details__body">{reasoning}</div>
                        </details>
                      )}
                      <span className="bubble__text">
                        {msg.text}
                        {msg.streaming && <i className="caret" />}
                      </span>
                    </div>
                  )}
                  <div className="msg__meta">
                    <span>{formatTime(msg.createdAt)}</span>
                    {msg.interrupted && <span className="msg__tag msg__tag--warn">已打断</span>}
                    {msg.ambient && msg.frames && msg.frames.length > 0 && !msg.streaming && (
                      <button
                        type="button"
                        className="ambient-replay-btn"
                        onClick={() => onPlayFrames?.(msg)}
                        title="以帧动画回放她当时看到的那段画面"
                      >
                        <Play size={11} fill="currentColor" />
                        回放她看到的 {msg.frames.length} 帧
                      </button>
                    )}
                    {chips.map((c) => (
                      <span key={c} className="msg__tag">
                        {c}
                      </span>
                    ))}
                    {!msg.streaming && m && (
                      <span className="msg__metrics" title="首字延迟 / 生成速度 / 首段语音延迟">
                        {m.ttft_ms != null ? `首字 ${(m.ttft_ms / 1000).toFixed(2)}s` : ''}
                        {m.ttft_ms != null ? ' · ' : ''}
                        {m.chars_per_s} 字/秒
                        {m.tts_first_ms != null ? ` · 语音 ${(m.tts_first_ms / 1000).toFixed(2)}s` : ''}
                      </span>
                    )}
                  </div>
                </div>
              </div>
            </Fragment>
          );
        })}

        {showTyping && <TypingBubble name={name} />}

        {showSuggestions && (
          <div className="suggestions">
            {SUGGESTIONS.map((s) => (
              <button
                key={s.label}
                type="button"
                className="suggestion"
                disabled={!connected || (!!s.look && !cameraReady)}
                title={s.look && !cameraReady ? '开启摄像头后可以让她看看你' : undefined}
                onClick={() => (s.look ? onLook() : onSend(s.label))}
              >
                {s.look && <Eye size={13} />}
                {s.label}
              </button>
            ))}
          </div>
        )}
      </div>

      <div className="composer">
        <div className="composer__chips">
          <button
            type="button"
            className={`mini-chip mini-chip--toggle ${thinkingEnabled ? 'is-on' : ''}`}
            onClick={() => onThinkingChange(!thinkingEnabled)}
            aria-pressed={thinkingEnabled}
            aria-label="深度思考"
            title={
              thinkingEnabled
                ? '深度思考已开启：回答前会先推理，对应消息显示「思考中」并可展开思考过程；点击关闭'
                : '深度思考已关闭：直接回答，响应更快；点击开启'
            }
          >
            <Brain size={12} />
            深度思考 {thinkingEnabled ? 'ON' : 'OFF'}
          </button>
          <button
            type="button"
            className={`mini-chip mini-chip--toggle mini-chip--realtime ${realtimeEnabled ? 'is-on' : ''}`}
            onClick={() => onRealtimeChange(!realtimeEnabled)}
            aria-pressed={realtimeEnabled}
            aria-label="实时模式"
            title={
              realtimeEnabled
                ? '实时模式已开启：即使画面没有变化，每段画面也会送模型且她必须开口回应；她说话时只保留最新一段画面。点击关闭'
                : '实时模式已关闭：画面没变化时跳过，模型可保持安静；点击开启后每一段画面都必须回应'
            }
          >
            <Zap size={12} />
            实时模式 {realtimeEnabled ? 'ON' : 'OFF'}
          </button>
          {autoVision && (
            <span className={`mini-chip ${cameraReady ? 'is-on' : ''}`}>
              <Camera size={12} />
              {cameraReady ? '发送时附带当前镜头' : '开启摄像头后附带画面'}
            </span>
          )}
          {handsFree && (
            <span className="mini-chip is-on">
              <Mic size={12} />
              免提聆听中
            </span>
          )}
        </div>
        <div className="composer__box">
          <textarea
            ref={textareaRef}
            rows={1}
            value={input}
            onChange={(e) => onInputChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                submit();
              }
            }}
            placeholder={`和${name}说点什么…`}
            aria-label={`和${name}说点什么`}
            disabled={!connected}
          />
          <button
            type="button"
            className="composer__send"
            onClick={submit}
            disabled={!input.trim() || !connected}
            aria-label="发送消息"
            title="发送（Enter）"
          >
            <ArrowUp size={18} />
          </button>
        </div>
        <div className="composer__hint">
          <span>Enter 发送 · Shift+Enter 换行</span>
          <span>{messages.length > 0 ? `${messages.filter((m) => m.role === 'assistant' && !m.streaming).length} 条回复` : '本地生成'}</span>
        </div>
      </div>
    </aside>
  );
}
