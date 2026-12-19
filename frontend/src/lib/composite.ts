/** Side-by-side vision composite: camera on the left, screen share on the right. */

export const COMPOSITE_WIDTH = 1280;
export const COMPOSITE_HEIGHT = 436;
const TILE_W = 640;
const HEADER_H = 36;
const TILE_H = 400;

function usable(v: HTMLVideoElement | null): v is HTMLVideoElement {
  return !!(v && v.readyState >= 2 && v.videoWidth > 0 && v.videoHeight > 0);
}

function drawContain(
  ctx: CanvasRenderingContext2D,
  v: HTMLVideoElement,
  x: number,
  y: number,
  w: number,
  h: number,
): void {
  ctx.fillStyle = '#07050b';
  ctx.fillRect(x, y, w, h);
  const vw = v.videoWidth;
  const vh = v.videoHeight;
  const scale = Math.min(w / vw, h / vh);
  const dw = vw * scale;
  const dh = vh * scale;
  const dx = x + (w - dw) / 2;
  const dy = y + (h - dh) / 2;
  ctx.drawImage(v, dx, dy, dw, dh);
}

function drawHeader(
  ctx: CanvasRenderingContext2D,
  x: number,
  tileW: number,
  headerH: number,
  scale: number,
  label: string,
  dotColor: string,
): void {
  ctx.fillStyle = '#1d1528';
  ctx.fillRect(x, 0, tileW, headerH);
  ctx.fillStyle = dotColor;
  ctx.beginPath();
  ctx.arc(x + 22 * scale, headerH / 2, Math.max(2.5, 5 * scale), 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#f6f0f7';
  const fontPx = Math.max(10, Math.round(19 * scale));
  ctx.font = `600 ${fontPx}px "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif`;
  ctx.textBaseline = 'middle';
  ctx.fillText(label, x + 36 * scale, headerH / 2 + 1);
}

/**
 * Compose the current camera + screen-share frames into one labelled JPEG data
 * URL (camera left, screen right). Returns null unless both videos are usable.
 */
export function composeCameraAndScreen(
  cameraVideo: HTMLVideoElement | null,
  screenVideo: HTMLVideoElement | null,
  quality = 0.86,
  width = COMPOSITE_WIDTH,
): string | null {
  if (!usable(cameraVideo) || !usable(screenVideo)) return null;
  const w = Math.max(320, Math.round(width));
  const scale = w / COMPOSITE_WIDTH;
  const h = Math.max(120, Math.round(COMPOSITE_HEIGHT * scale));
  const tileW = w / 2;
  const headerH = Math.max(16, Math.round(HEADER_H * scale));
  const tileH = h - headerH;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = '#0d0a13';
  ctx.fillRect(0, 0, w, h);
  drawHeader(ctx, 0, tileW, headerH, scale, '摄像头', '#ff9db8');
  drawHeader(ctx, tileW, tileW, headerH, scale, '屏幕分享', '#8fe3c0');
  drawContain(ctx, cameraVideo, 0, headerH, tileW, tileH);
  drawContain(ctx, screenVideo, tileW, headerH, tileW, tileH);
  ctx.fillStyle = '#32263f';
  ctx.fillRect(tileW - 1, 0, 2, h);
  try {
    return canvas.toDataURL('image/jpeg', quality);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// General multi-panel vision composite
// ---------------------------------------------------------------------------

export type VisionSource = HTMLVideoElement | HTMLImageElement | HTMLCanvasElement;

export interface VisionPanel {
  label: string;
  accent: string;
  source: VisionSource;
}

function sourceSize(src: VisionSource): [number, number] | null {
  if (src instanceof HTMLVideoElement) {
    return src.readyState >= 2 && src.videoWidth > 0 && src.videoHeight > 0
      ? [src.videoWidth, src.videoHeight]
      : null;
  }
  if (src instanceof HTMLImageElement) {
    return src.naturalWidth > 0 && src.naturalHeight > 0 ? [src.naturalWidth, src.naturalHeight] : null;
  }
  return src.width > 0 && src.height > 0 ? [src.width, src.height] : null;
}

function drawContainSource(
  ctx: CanvasRenderingContext2D,
  source: VisionSource,
  x: number,
  y: number,
  w: number,
  h: number,
): void {
  const size = sourceSize(source);
  if (!size) return;
  ctx.fillStyle = '#07050b';
  ctx.fillRect(x, y, w, h);
  const scale = Math.min(w / size[0], h / size[1]);
  const dw = size[0] * scale;
  const dh = size[1] * scale;
  ctx.drawImage(source, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
}

/**
 * Compose 1~3 labelled panels side by side into one JPEG data URL. Used for
 * vision turns where the 3D stage snapshot ("模型与虚拟手") joins the camera
 * and/or screen-share panels. Labels are burned into each panel's header.
 */
export function composeVisionPanels(panels: VisionPanel[], quality = 0.86, width = COMPOSITE_WIDTH): string | null {
  const valid = panels.filter((p) => sourceSize(p.source) !== null);
  if (valid.length === 0) return null;
  const w = Math.max(320, Math.round(width));
  const scale = w / COMPOSITE_WIDTH;
  const h = Math.max(120, Math.round(COMPOSITE_HEIGHT * scale));
  const headerH = Math.max(16, Math.round(HEADER_H * scale));
  const tileH = h - headerH;
  const tileW = w / valid.length;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = '#0d0a13';
  ctx.fillRect(0, 0, w, h);
  valid.forEach((panel, i) => {
    const x = i * tileW;
    drawHeader(ctx, x, tileW, headerH, scale, panel.label, panel.accent);
    drawContainSource(ctx, panel.source, x, headerH, tileW, tileH);
    if (i > 0) {
      ctx.fillStyle = '#32263f';
      ctx.fillRect(x - 1, 0, 2, h);
    }
  });
  try {
    return canvas.toDataURL('image/jpeg', quality);
  } catch {
    return null;
  }
}
