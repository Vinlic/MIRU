/**
 * Contact-sheet builder for ambient observation (worker client).
 *
 * The actual image decoding, grid tiling, sharpening and JPEG encoding run in
 * `sheetWorker.ts` (OffscreenCanvas in a Web Worker), so building the 1~3
 * camera / screen / stage sheets for an ambient batch never blocks the page's
 * main thread (snapshots are taken ~2 fps while the virtual hands are tracked,
 * and main-thread sheet building used to stall frames for hundreds of ms).
 */

export interface AmbientSourceFrame {
  ts: number;
  cam?: string;
  scr?: string;
  /** 3D stage snapshot (avatar + virtual hands / props) when active. */
  stage?: string;
  /** Label for the stage source panel (defaults to 「你自己与虚拟手」). */
  stageLabel?: string;
}

export interface AmbientGridMeta {
  cols: number;
  rows: number;
  header_px: number;
}

export interface BuiltAmbientSheets {
  images: string[];
  sources: ('camera' | 'screen' | 'stage')[];
  count: number;
  grid: AmbientGridMeta;
  /** Per-time-point preview images (composed when multiple sources exist). */
  replayFrames: string[];
  /** Real relative timestamps (ms from first selected frame) of the selected frames. */
  frameTimesMs: number[];
}

export function sheetGrid(count: number): { cols: number; rows: number } {
  if (count <= 1) return { cols: 1, rows: 1 };
  if (count <= 2) return { cols: 2, rows: 1 };
  if (count <= 4) return { cols: 2, rows: 2 };
  if (count <= 6) return { cols: 3, rows: 2 };
  return { cols: 4, rows: Math.ceil(count / 4) };
}

interface PendingRequest {
  resolve: (value: BuiltAmbientSheets | null) => void;
  reject: (reason: Error) => void;
}

let worker: Worker | null = null;
let seq = 0;
const pending = new Map<number, PendingRequest>();

function failAll(message: string): void {
  for (const [, p] of pending) p.reject(new Error(message));
  pending.clear();
}

function getWorker(): Worker {
  if (!worker) {
    worker = new Worker(new URL('./sheetWorker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (ev: MessageEvent) => {
      const msg = ev.data as { id?: number; ok?: boolean; result?: BuiltAmbientSheets | null; error?: string };
      if (!msg || typeof msg.id !== 'number') return;
      const req = pending.get(msg.id);
      if (!req) return;
      pending.delete(msg.id);
      if (msg.ok) req.resolve(msg.result ?? null);
      else req.reject(new Error(msg.error || 'sheet worker failed'));
    };
    worker.onerror = (ev) => {
      failAll(ev.message || 'sheet worker error');
      try {
        worker?.terminate();
      } catch {
        /* ignore */
      }
      worker = null;
    };
  }
  return worker;
}

/**
 * Build contact sheet image(s) + replay previews from the selected ambient
 * source frames. Returns null if nothing usable could be built.
 */
export async function buildAmbientSheets(
  frames: AmbientSourceFrame[],
  intervalMs: number,
): Promise<BuiltAmbientSheets | null> {
  if (!frames.length) return null;
  const id = ++seq;
  return new Promise<BuiltAmbientSheets | null>((resolve, reject) => {
    try {
      const w = getWorker();
      pending.set(id, { resolve, reject });
      w.postMessage({ id, frames, intervalMs });
    } catch (e) {
      pending.delete(id);
      reject(e instanceof Error ? e : new Error(String(e)));
    }
  });
}
