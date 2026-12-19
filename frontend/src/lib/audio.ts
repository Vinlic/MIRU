/** Web Audio playback queue with gapless scheduling and an output analyser
 * used for lip-sync and the speaking waveform. */

export type IdleReason = 'finished' | 'stopped';
type IdleListener = (reason: IdleReason) => void;

function base64ToArrayBuffer(b64: string): ArrayBuffer {
  const bin = atob(b64);
  const len = bin.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private analyser: AnalyserNode | null = null;
  private timeData: Float32Array<ArrayBuffer> | null = null;
  private sources = new Set<AudioBufferSourceNode>();
  private scheduled = new Map<
    AudioBufferSourceNode,
    { start: number; end: number; gain: GainNode }
  >();
  private chain: Promise<void> = Promise.resolve();
  private token = 0;
  private pending = 0;
  private nextTime = 0;
  private active = false;
  private idleListeners = new Set<IdleListener>();
  unlocked = false;
  private volume = 1;

  getContext(): AudioContext {
    if (!this.ctx) {
      const Ctor: typeof AudioContext =
        window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new Ctor({ latencyHint: 'interactive' });
      this.master = this.ctx.createGain();
      this.master.gain.value = this.volume;
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 512;
      this.analyser.smoothingTimeConstant = 0.55;
      this.master.connect(this.analyser);
      this.analyser.connect(this.ctx.destination);
      this.timeData = new Float32Array(new ArrayBuffer(this.analyser.fftSize * 4));
    }
    return this.ctx;
  }

  async unlock(): Promise<void> {
    const ctx = this.getContext();
    if (ctx.state !== 'running') {
      try {
        await ctx.resume();
      } catch {
        /* needs a user gesture; caller retries on the next click */
      }
    }
    this.unlocked = ctx.state === 'running';
  }

  setVolume(v: number): void {
    this.volume = Math.max(0, Math.min(1, v));
    if (this.master && this.ctx) {
      this.master.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.03);
    }
  }

  getVolume(): number {
    return this.volume;
  }

  onIdle(listener: IdleListener): () => void {
    this.idleListeners.add(listener);
    return () => this.idleListeners.delete(listener);
  }

  private emitIdle(reason: IdleReason): void {
    for (const l of Array.from(this.idleListeners)) {
      try {
        l(reason);
      } catch {
        /* ignore listener errors */
      }
    }
  }

  private maybeFinish(): void {
    if (!this.active) return;
    if (this.pending > 0 || this.sources.size > 0) return;
    this.active = false;
    this.nextTime = 0;
    this.emitIdle('finished');
  }

  async enqueueWavBase64(b64: string): Promise<void> {
    let buffer: ArrayBuffer;
    try {
      buffer = base64ToArrayBuffer(b64);
    } catch {
      return;
    }
    await this.enqueueArrayBuffer(buffer);
  }

  async enqueueArrayBuffer(buffer: ArrayBuffer): Promise<void> {
    await this.unlock();
    const ctx = this.ctx;
    if (!ctx || !this.master) return;
    const token = this.token;
    this.pending += 1;
    this.active = true;
    this.chain = this.chain
      .then(async () => {
        if (token !== this.token) return;
        let audioBuf: AudioBuffer;
        try {
          audioBuf = await ctx.decodeAudioData(buffer.slice(0));
        } catch {
          if (token === this.token) {
            this.pending = Math.max(0, this.pending - 1);
            this.maybeFinish();
          }
          return;
        }
        if (token !== this.token) return;
        const src = ctx.createBufferSource();
        src.buffer = audioBuf;
        const srcGain = ctx.createGain();
        srcGain.gain.value = 1;
        src.connect(srcGain);
        srcGain.connect(this.master as GainNode);
        const now = ctx.currentTime;
        const when = this.nextTime > now + 0.01 ? this.nextTime : now + 0.045;
        const end = when + audioBuf.duration;
        this.nextTime = end;
        this.sources.add(src);
        this.scheduled.set(src, { start: when, end, gain: srcGain });
        src.onended = () => {
          if (token !== this.token) return;
          this.sources.delete(src);
          this.scheduled.delete(src);
          try {
            srcGain.disconnect();
          } catch {
            /* ignore */
          }
          this.pending = Math.max(0, this.pending - 1);
          this.maybeFinish();
        };
        try {
          src.start(when);
        } catch {
          if (token === this.token) {
            this.sources.delete(src);
            this.scheduled.delete(src);
            try {
              srcGain.disconnect();
            } catch {
              /* ignore */
            }
            this.pending = Math.max(0, this.pending - 1);
            this.maybeFinish();
          }
        }
      })
      .catch(() => undefined);
    await this.chain;
  }

  /** Play a one-off preview; stops whatever was playing before. */
  async playPreview(wav: ArrayBuffer): Promise<void> {
    this.stopPlayback();
    await this.enqueueArrayBuffer(wav);
  }

  /**
   * Hand playback over to a newer ambient reply: drop queued chunks that have
   * not started yet, and quickly fade out any currently playing chunk (if it
   * is not about to end naturally). The new reply then starts right after the
   * short fade — no multi-second backlog, no abrupt mid-word click.
   */
  replaceAmbientPlayback(fadeSec = 0.16): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const now = ctx.currentTime;
    let keepEnd = 0;
    for (const [src, info] of Array.from(this.scheduled.entries())) {
      if (info.start > now + 0.01) {
        src.onended = null;
        try {
          src.stop();
        } catch {
          /* already ended */
        }
        try {
          info.gain.disconnect();
        } catch {
          /* ignore */
        }
        this.sources.delete(src);
        this.scheduled.delete(src);
        this.pending = Math.max(0, this.pending - 1);
        continue;
      }
      const remaining = info.end - now;
      if (remaining > fadeSec + 0.02) {
        const stopAt = now + fadeSec;
        try {
          const g = info.gain.gain;
          g.cancelScheduledValues(now);
          g.setValueAtTime(Math.max(0.0001, g.value), now);
          g.linearRampToValueAtTime(0, stopAt);
          src.stop(stopAt + 0.01);
          info.end = stopAt + 0.01;
        } catch {
          /* let it finish if it cannot be rescheduled */
        }
      }
      if (info.end > keepEnd) keepEnd = info.end;
    }
    this.nextTime = keepEnd > now ? keepEnd : 0;
    if (this.sources.size === 0 && this.pending === 0) {
      this.active = false;
      this.nextTime = 0;
    }
  }

  stopPlayback(): void {
    this.token += 1;
    this.pending = 0;
    this.active = false;
    this.nextTime = 0;
    this.chain = Promise.resolve();
    for (const src of Array.from(this.sources)) {
      src.onended = null;
      try {
        src.stop();
      } catch {
        /* already ended */
      }
    }
    this.sources.clear();
    this.scheduled.clear();
    this.emitIdle('stopped');
  }

  isPlaying(): boolean {
    return this.sources.size > 0 || this.pending > 0;
  }

  /** Smoothed output level 0..1 for lip-sync and meters. */
  getLevel(): number {
    if (!this.analyser || !this.timeData || !this.ctx || this.ctx.state !== 'running') return 0;
    if (this.sources.size === 0) return 0;
    this.analyser.getFloatTimeDomainData(this.timeData);
    let sum = 0;
    const data = this.timeData;
    for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
    const rms = Math.sqrt(sum / data.length);
    return Math.max(0, Math.min(1, rms * 4.2));
  }
}

export const audioEngine = new AudioEngine();
