/// <reference lib="webworker" />
import type { AmbientSourceFrame, BuiltAmbientSheets } from './contactSheet';

/**
 * Off-main-thread contact-sheet builder for ambient observation.
 *
 * Building camera/screen/stage grids on the page's main thread (JPEG decode,
 * unsharp-mask pixel loops, sheet rendering + JPEG encode) stalled the page
 * for hundreds of milliseconds every ambient batch, which showed up as
 * stutter while the virtual hands were being tracked. Everything now runs in
 * this worker using OffscreenCanvas + createImageBitmap; only the final data
 * URLs cross back to the page.
 */

const HEADER_PX = 34;
const SCREEN_TILE_W = 768;
const CAMERA_TILE_W = 640;
const STAGE_TILE_W = 380;
const TILE_SCALE_BASE = 8;
const SHEET_QUALITY = 0.84;
const SHARPEN_AMOUNT = 0.22;
const REPLAY_W = 768;
const REPLAY_H = 262;
const REPLAY_HEADER = 24;
const FONT = '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif';

type Ctx = OffscreenCanvasRenderingContext2D;

interface BuildRequest {
  id: number;
  frames: AmbientSourceFrame[];
  intervalMs: number;
}

const scope = self as unknown as {
  onmessage: ((ev: MessageEvent<BuildRequest>) => void) | null;
  postMessage: (msg: unknown) => void;
};

function sheetGrid(count: number): { cols: number; rows: number } {
  if (count <= 1) return { cols: 1, rows: 1 };
  if (count <= 2) return { cols: 2, rows: 1 };
  if (count <= 4) return { cols: 2, rows: 2 };
  if (count <= 6) return { cols: 3, rows: 2 };
  return { cols: 4, rows: Math.ceil(count / 4) };
}

function tileWidths(count: number): { screen: number; camera: number; stage: number } {
  const scale = count > TILE_SCALE_BASE ? Math.sqrt(TILE_SCALE_BASE / count) : 1;
  const even = (v: number, min = 360) => Math.max(min, Math.round(v / 2) * 2);
  return {
    screen: even(SCREEN_TILE_W * scale),
    camera: even(CAMERA_TILE_W * scale),
    stage: even(STAGE_TILE_W * scale, 240),
  };
}

async function loadImage(url: string): Promise<ImageBitmap> {
  const res = await fetch(url);
  if (!res.ok) throw new Error('image fetch failed');
  const blob = await res.blob();
  return createImageBitmap(blob);
}

function fillMissing(list: (string | undefined)[]): string[] | null {
  const first = list.findIndex((v) => !!v);
  if (first === -1) return null;
  const out: string[] = [];
  for (let i = 0; i < list.length; i += 1) {
    if (list[i]) {
      out.push(list[i] as string);
      continue;
    }
    let chosen = list[first] as string;
    for (let d = 1; d < list.length; d += 1) {
      if (i - d >= 0 && list[i - d]) {
        chosen = list[i - d] as string;
        break;
      }
      if (i + d < list.length && list[i + d]) {
        chosen = list[i + d] as string;
        break;
      }
    }
    out.push(chosen);
  }
  return out;
}

let sharpenCanvas: OffscreenCanvas | null = null;
let sharpenCtx: Ctx | null = null;

function sharpenTile(img: ImageBitmap, w: number, h: number): OffscreenCanvas | null {
  if (!sharpenCanvas) {
    sharpenCanvas = new OffscreenCanvas(Math.max(1, w), Math.max(1, h));
    sharpenCtx = sharpenCanvas.getContext('2d', { willReadFrequently: true }) as Ctx | null;
  }
  if (!sharpenCtx || w < 3 || h < 3) return null;
  if (sharpenCanvas.width !== w || sharpenCanvas.height !== h) {
    sharpenCanvas.width = w;
    sharpenCanvas.height = h;
  }
  sharpenCtx.clearRect(0, 0, w, h);
  sharpenCtx.imageSmoothingEnabled = true;
  sharpenCtx.imageSmoothingQuality = 'high';
  sharpenCtx.drawImage(img, 0, 0, w, h);
  try {
    const image = sharpenCtx.getImageData(0, 0, w, h);
    const d = image.data;
    const src = new Uint8ClampedArray(d);
    const amt = SHARPEN_AMOUNT;
    const stride = w * 4;
    for (let y = 1; y < h - 1; y += 1) {
      const row = y * w;
      for (let x = 1; x < w - 1; x += 1) {
        const i = (row + x) * 4;
        const il = i - 4;
        const ir = i + 4;
        const iu = i - stride;
        const id = i + stride;
        let c = src[i];
        d[i] = c + amt * (4 * c - src[il] - src[ir] - src[iu] - src[id]);
        c = src[i + 1];
        d[i + 1] = c + amt * (4 * c - src[il + 1] - src[ir + 1] - src[iu + 1] - src[id + 1]);
        c = src[i + 2];
        d[i + 2] = c + amt * (4 * c - src[il + 2] - src[ir + 2] - src[iu + 2] - src[id + 2]);
      }
    }
    sharpenCtx.putImageData(image, 0, 0);
  } catch {
    /* fallback: unmodified render already on canvas */
  }
  return sharpenCanvas;
}

function drawContain(
  ctx: Ctx,
  img: ImageBitmap,
  x: number,
  y: number,
  w: number,
  h: number,
): void {
  ctx.fillStyle = '#07050b';
  ctx.fillRect(x, y, w, h);
  const s = Math.min(w / Math.max(1, img.width), h / Math.max(1, img.height));
  const dw = img.width * s;
  const dh = img.height * s;
  ctx.drawImage(img, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
}

async function canvasToJpeg(canvas: OffscreenCanvas, quality: number): Promise<string | null> {
  try {
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
    const buf = await blob.arrayBuffer();
    const bytes = new Uint8Array(buf);
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return `data:image/jpeg;base64,${btoa(binary)}`;
  } catch {
    return null;
  }
}

async function buildSheet(
  label: string,
  accent: string,
  images: ImageBitmap[],
  timesSec: number[],
  cols: number,
  rows: number,
  targetW: number,
  sharpen = true,
  quality = SHEET_QUALITY,
): Promise<string | null> {
  const first = images[0];
  if (!first) return null;
  const aspect = first.height / Math.max(1, first.width);
  let cellW = targetW;
  let imgH = Math.round(cellW * aspect);
  if (imgH > targetW * 1.4) {
    imgH = Math.round(targetW * 1.4);
    cellW = Math.round(imgH / aspect);
  }
  imgH = Math.max(80, imgH);
  const cellH = HEADER_PX + imgH;
  const canvas = new OffscreenCanvas(cols * cellW, rows * cellH);
  const ctx = canvas.getContext('2d') as Ctx | null;
  if (!ctx) return null;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = '#0b0811';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  const n = images.length;
  for (let i = 0; i < n; i += 1) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const x = col * cellW;
    const y = row * cellH;
    const isLast = i === n - 1;
    ctx.fillStyle = '#160f22';
    ctx.fillRect(x, y, cellW, HEADER_PX);
    const badgeW = 54;
    const badgeH = HEADER_PX - 8;
    const bx = x + 6;
    const by = y + 4;
    ctx.fillStyle = accent;
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') {
      ctx.roundRect(bx, by, badgeW, badgeH, 7);
    } else {
      ctx.rect(bx, by, badgeW, badgeH);
    }
    ctx.fill();
    ctx.fillStyle = '#140c1a';
    ctx.font = `800 20px ${FONT}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(`#${i + 1}`, bx + badgeW / 2, y + HEADER_PX / 2 + 1);
    ctx.textAlign = 'left';
    ctx.fillStyle = '#f6f0f7';
    ctx.font = `600 15px ${FONT}`;
    const timeText = `${timesSec[i].toFixed(1)}s`;
    ctx.fillText(`${label} · ${timeText}${isLast ? ' · 当前' : ''}`, bx + badgeW + 10, y + HEADER_PX / 2 + 1);
    const tile = sharpen ? sharpenTile(images[i], cellW, imgH) : null;
    if (tile) {
      ctx.drawImage(tile, x, y + HEADER_PX);
    } else {
      drawContain(ctx, images[i], x, y + HEADER_PX, cellW, imgH);
    }
    ctx.strokeStyle = isLast ? 'rgba(255, 157, 184, 0.75)' : 'rgba(255, 255, 255, 0.1)';
    ctx.lineWidth = isLast ? 3 : 1;
    ctx.strokeRect(x + 0.5, y + 0.5, cellW - 1, cellH - 1);
  }
  return canvasToJpeg(canvas, quality);
}

async function buildReplayFrame(
  cam: ImageBitmap | null,
  scr: ImageBitmap | null,
  stage: ImageBitmap | null,
  stageLabel = '你自己与虚拟手',
): Promise<string | null> {
  const panels: { img: ImageBitmap; label: string; accent: string }[] = [];
  if (cam) panels.push({ img: cam, label: '摄像头', accent: '#ff9db8' });
  if (scr) panels.push({ img: scr, label: '屏幕分享', accent: '#8fe3c0' });
  if (stage) panels.push({ img: stage, label: stageLabel, accent: '#c9a6ff' });
  if (panels.length < 2) return null;
  const tileW = panels.length >= 3 ? 340 : Math.round(REPLAY_W / panels.length);
  const H = panels.length >= 3 ? 300 : REPLAY_H;
  const tileH = H - REPLAY_HEADER;
  const canvas = new OffscreenCanvas(tileW * panels.length, H);
  const ctx = canvas.getContext('2d') as Ctx | null;
  if (!ctx) return null;
  ctx.fillStyle = '#0b0811';
  ctx.fillRect(0, 0, canvas.width, H);
  panels.forEach((p, i) => {
    const x = i * tileW;
    ctx.fillStyle = '#1d1528';
    ctx.fillRect(x, 0, tileW, REPLAY_HEADER);
    ctx.fillStyle = p.accent;
    ctx.beginPath();
    ctx.arc(x + 14, REPLAY_HEADER / 2, 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#f6f0f7';
    ctx.font = `600 13px ${FONT}`;
    ctx.textBaseline = 'middle';
    ctx.fillText(p.label, x + 24, REPLAY_HEADER / 2 + 1);
    drawContain(ctx, p.img, x, REPLAY_HEADER, tileW, tileH);
    if (i > 0) {
      ctx.fillStyle = '#32263f';
      ctx.fillRect(x - 1, 0, 2, H);
    }
  });
  return canvasToJpeg(canvas, SHEET_QUALITY);
}

async function buildAmbientSheets(
  frames: AmbientSourceFrame[],
  intervalMs: number,
): Promise<BuiltAmbientSheets | null> {
  const count = frames.length;
  if (!count) return null;
  const camFilled = fillMissing(frames.map((f) => f.cam));
  const scrFilled = fillMissing(frames.map((f) => f.scr));
  const stageFilled = fillMissing(frames.map((f) => f.stage));
  if (!camFilled && !scrFilled && !stageFilled) return null;
  const stageLabel = frames.find((f) => f.stageLabel)?.stageLabel || '你自己与虚拟手';
  const { cols, rows } = sheetGrid(count);
  const urls = Array.from(new Set([...(camFilled || []), ...(scrFilled || []), ...(stageFilled || [])]));
  let loaded: Map<string, ImageBitmap>;
  try {
    const imgs = await Promise.all(urls.map((url) => loadImage(url)));
    loaded = new Map(urls.map((url, i) => [url, imgs[i]]));
  } catch {
    return null;
  }
  const timesMs = frames.map((f) => Math.max(0, f.ts - frames[0].ts));
  const timesSec = timesMs.map((ms) => ms / 1000);
  const widths = tileWidths(count);
  const images: string[] = [];
  const sources: ('camera' | 'screen' | 'stage')[] = [];
  if (camFilled) {
    const camImgs = camFilled.map((u) => loaded.get(u) as ImageBitmap);
    const sheet = await buildSheet('摄像头', '#ff9db8', camImgs, timesSec, cols, rows, widths.camera, false, 0.8);
    if (sheet) {
      images.push(sheet);
      sources.push('camera');
    }
  }
  if (scrFilled) {
    const scrImgs = scrFilled.map((u) => loaded.get(u) as ImageBitmap);
    const sheet = await buildSheet('屏幕分享', '#8fe3c0', scrImgs, timesSec, cols, rows, widths.screen, true, 0.82);
    if (sheet) {
      images.push(sheet);
      sources.push('screen');
    }
  }
  if (stageFilled) {
    const stageImgs = stageFilled.map((u) => loaded.get(u) as ImageBitmap);
    const sheet = await buildSheet(stageLabel, '#c9a6ff', stageImgs, timesSec, cols, rows, widths.stage, false, 0.76);
    if (sheet) {
      images.push(sheet);
      sources.push('stage');
    }
  }
  if (!images.length) return null;
  const replayFrames: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const camImg = camFilled ? (loaded.get(camFilled[i]) as ImageBitmap) : null;
    const scrImg = scrFilled ? (loaded.get(scrFilled[i]) as ImageBitmap) : null;
    const stageImg = stageFilled ? (loaded.get(stageFilled[i]) as ImageBitmap) : null;
    const present = [camImg, scrImg, stageImg].filter(Boolean).length;
    if (present > 1) {
      const composed = await buildReplayFrame(camImg, scrImg, stageImg, stageLabel);
      if (composed) replayFrames.push(composed);
    } else if (scrImg && scrFilled) {
      replayFrames.push(scrFilled[i]);
    } else if (camImg && camFilled) {
      replayFrames.push(camFilled[i]);
    } else if (stageImg && stageFilled) {
      replayFrames.push(stageFilled[i]);
    }
  }
  for (const img of loaded.values()) {
    try {
      img.close();
    } catch {
      /* ignore */
    }
  }
  void intervalMs;
  return {
    images,
    sources,
    count,
    grid: { cols, rows, header_px: HEADER_PX },
    replayFrames,
    frameTimesMs: timesMs,
  };
}

scope.onmessage = (ev: MessageEvent<BuildRequest>) => {
  const { id, frames, intervalMs } = ev.data || ({} as BuildRequest);
  buildAmbientSheets(frames || [], intervalMs || 500)
    .then((result) => scope.postMessage({ id, ok: true, result }))
    .catch((e) => scope.postMessage({ id, ok: false, error: e instanceof Error ? e.message : String(e) }));
};
