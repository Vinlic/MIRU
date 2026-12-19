import { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, Film, Pause, Play, X } from 'lucide-react';

export interface AmbientPlaybackData {
  frames: string[];
  intervalMs: number;
  frameTimesMs?: number[];
  createdAt: number;
}

interface AmbientPlaybackProps {
  playback: AmbientPlaybackData | null;
  characterName: string;
  onClose: () => void;
}

/** Frame-animation viewer for the exact frames she saw when she spoke proactively. */
export function AmbientPlayback({ playback, characterName, onClose }: AmbientPlaybackProps) {
  const frames = playback?.frames || [];
  const count = frames.length;
  const intervalMs = Math.max(150, Math.min(3000, playback?.intervalMs || 500));
  const [index, setIndex] = useState(0);
  const [playing, setPlaying] = useState(true);

  useEffect(() => {
    if (!playback || frames.length === 0) return;
    setIndex(0);
    setPlaying(frames.length > 1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playback]);

  useEffect(() => {
    if (!playback || !playing || count <= 1) return;
    const cur = Math.min(index, count - 1);
    let delay = intervalMs;
    const times = playback.frameTimesMs;
    if (times && times.length === count) {
      const next = (cur + 1) % count;
      if (next > cur) {
        delay = Math.max(120, Math.min(5000, times[next] - times[cur]));
      } else {
        // Loop back to the first frame after the final frame's remaining gap.
        delay = Math.max(120, Math.min(5000, times[count - 1] - times[cur] + intervalMs));
      }
    }
    const timer = window.setTimeout(() => {
      setIndex((i) => (i + 1) % count);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [playback, playing, count, intervalMs, index]);

  useEffect(() => {
    if (!playback) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === ' ') {
        e.preventDefault();
        if (count > 1) setPlaying((p) => !p);
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setPlaying(false);
        setIndex((i) => (i - 1 + count) % Math.max(1, count));
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        setPlaying(false);
        setIndex((i) => (i + 1) % Math.max(1, count));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [playback, count, onClose]);

  if (!playback || count === 0) return null;

  const safeIndex = Math.min(index, count - 1);
  const timesMs =
    playback.frameTimesMs && playback.frameTimesMs.length === count ? playback.frameTimesMs : null;
  const durationSec = timesMs
    ? Math.max(intervalMs, timesMs[count - 1] + intervalMs) / 1000
    : (count * intervalMs) / 1000;
  const fps = count / Math.max(0.1, durationSec);
  const frameClock = timesMs ? timesMs[safeIndex] / 1000 : (safeIndex * intervalMs) / 1000;
  const clock = new Date(playback.createdAt);
  const clockText = `${String(clock.getHours()).padStart(2, '0')}:${String(clock.getMinutes()).padStart(2, '0')}:${String(clock.getSeconds()).padStart(2, '0')}`;

  const step = (delta: number) => {
    setPlaying(false);
    setIndex((i) => (i + delta + count) % count);
  };

  return (
    <div className="modal-backdrop playback-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal playback-modal" role="dialog" aria-modal="true" aria-label="主动观察画面回放">
        <div className="modal__head">
          <div>
            <span className="panel__eyebrow">AMBIENT REPLAY · {clockText}</span>
            <h2>{characterName} 当时看到的画面</h2>
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="关闭回放">
            <X size={18} />
          </button>
        </div>

        <div className="modal__body playback-body">
          <div className="playback-stage">
            <img src={frames[safeIndex]} alt={`第 ${safeIndex + 1} 帧`} />
            <span className="playback-badge">
              <i />
              帧 {safeIndex + 1} / {count}
            </span>
            <span className="playback-time">{frameClock.toFixed(1)}s</span>
          </div>

          <div className="playback-controls">
            <button type="button" className="icon-btn" onClick={() => step(-1)} title="上一帧" aria-label="上一帧">
              <ChevronLeft size={17} />
            </button>
            <button
              type="button"
              className="btn-primary playback-toggle"
              onClick={() => setPlaying((p) => !p)}
              disabled={count <= 1}
              title={playing ? '暂停（空格）' : '播放（空格）'}
            >
              {playing ? <Pause size={14} fill="currentColor" /> : <Play size={14} fill="currentColor" />}
              {playing ? '暂停' : '播放'}
            </button>
            <button type="button" className="icon-btn" onClick={() => step(1)} title="下一帧" aria-label="下一帧">
              <ChevronRight size={17} />
            </button>

            <div className="playback-timeline">
              <input
                type="range"
                min={0}
                max={Math.max(0, count - 1)}
                step={1}
                value={safeIndex}
                onChange={(e) => {
                  setPlaying(false);
                  setIndex(Number(e.target.value));
                }}
                aria-label="选择帧"
              />
              <div className="playback-dots" aria-hidden="true">
                {frames.map((_, i) => (
                  <i key={i} className={i === safeIndex ? 'is-on' : ''} />
                ))}
              </div>
            </div>
            <span className="playback-meta">
              {count} 帧 · 约 {durationSec.toFixed(1)} 秒 · {fps.toFixed(1)} 帧/秒
            </span>
          </div>

          <div className="playback-thumbs">
            {frames.map((src, i) => (
              <button
                key={i}
                type="button"
                className={`playback-thumb ${i === safeIndex ? 'is-active' : ''}`}
                onClick={() => {
                  setPlaying(false);
                  setIndex(i);
                }}
                title={`查看第 ${i + 1} 帧`}
              >
                <img src={src} alt={`第 ${i + 1} 帧缩略图`} />
                <span>{i + 1}</span>
              </button>
            ))}
          </div>

          <p className="playback-note">
            <Film size={13} />
            这里回放的就是这次观察实际「切」出来并送进网格拼图的 {count} 帧（按编号 #1 → #{count} 的时间顺序、按真实时间间隔播放，非均匀采样时按实际时间戳步进）；发送给模型时它们被拼成带烧入编号的网格拼图，点任意缩略图即可细看那一帧。
          </p>
        </div>

        <div className="modal__foot">
          <span>空格 播放/暂停 · ← → 切换帧 · Esc 关闭</span>
          <button type="button" className="btn-soft" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}
