/// <reference lib="webworker" />
import { FilesetResolver, HandLandmarker } from '@mediapipe/tasks-vision';

/**
 * Off-main-thread hand tracking worker.
 *
 * MediaPipe's HandLandmarker.detectForVideo is synchronous and blocks for tens
 * of milliseconds; running it on the page's main thread tanked the animation
 * loop (measured ~15 fps). The worker receives ImageBitmaps grabbed from the
 * camera video element, runs the landmarker (GPU delegate, CPU fallback) and
 * posts the 21 landmarks back.
 */
interface InitMsg {
  type: 'init';
  wasmPath: string;
  modelPath: string;
}
interface DetectMsg {
  type: 'detect';
  id: number;
  ts: number;
  bitmap: ImageBitmap;
}
type InMsg = InitMsg | DetectMsg;

interface RawHand {
  handedness: string;
  score: number;
  landmarks: { x: number; y: number; z: number }[];
  world: { x: number; y: number; z: number }[];
}

const scope = self as unknown as {
  onmessage: ((ev: MessageEvent<InMsg>) => void) | null;
  postMessage: (msg: unknown, transfer?: Transferable[]) => void;
};

let landmarker: HandLandmarker | null = null;

/**
 * In module workers `importScripts` doesn't exist, so MediaPipe's loader falls
 * back to dynamic `import()` of its classic Emscripten script — which keeps
 * `ModuleFactory` module-scoped instead of on `self`, failing with
 * "ModuleFactory not set.". Fetch and evaluate the loader as a classic script
 * first so it registers `self.ModuleFactory`, then let tasks-vision use it.
 */
async function preloadWasmLoader(url: string): Promise<void> {
  if ((self as unknown as { ModuleFactory?: unknown }).ModuleFactory) return;
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const code = await res.text();
    // eslint-disable-next-line no-eval
    (0, eval)(code);
  } catch (e) {
    console.warn('[handWorker] wasm loader preload failed', e);
  }
}

scope.onmessage = async (ev: MessageEvent<InMsg>) => {
  const msg = ev.data;
  if (!msg) return;
  if (msg.type === 'init') {
    try {
      await preloadWasmLoader(`${msg.wasmPath}/vision_wasm_internal.js`);
      const fileset = await FilesetResolver.forVisionTasks(msg.wasmPath);
      const options = (delegate: 'GPU' | 'CPU') => ({
        baseOptions: { modelAssetPath: msg.modelPath, delegate },
        runningMode: 'VIDEO' as const,
        numHands: 2,
        minHandDetectionConfidence: 0.5,
        minHandPresenceConfidence: 0.5,
        minTrackingConfidence: 0.5,
      });
      let created: HandLandmarker;
      try {
        created = await HandLandmarker.createFromOptions(fileset, options('GPU'));
      } catch {
        created = await HandLandmarker.createFromOptions(fileset, options('CPU'));
      }
      landmarker = created;
      scope.postMessage({ type: 'ready' });
    } catch (e) {
      scope.postMessage({ type: 'error', message: e instanceof Error ? e.message : String(e) });
    }
    return;
  }
  if (msg.type === 'detect') {
    const { bitmap, id, ts } = msg;
    if (!landmarker) {
      bitmap.close();
      return;
    }
    try {
      const res = landmarker.detectForVideo(bitmap, ts);
      const hands: RawHand[] = [];
      const rows = res.landmarks?.length ?? 0;
      for (let i = 0; i < rows; i++) {
        const lms = res.landmarks[i];
        const wlds = res.worldLandmarks?.[i];
        if (!lms || lms.length < 21 || !wlds || wlds.length < 21) continue;
        const cat = res.handedness?.[i]?.[0];
        hands.push({
          handedness: cat?.categoryName || 'Right',
          score: cat?.score ?? 0,
          landmarks: lms.map((p) => ({ x: p.x, y: p.y, z: p.z })),
          world: wlds.map((p) => ({ x: p.x, y: p.y, z: p.z })),
        });
      }
      scope.postMessage({ type: 'result', id, ts, hands });
    } catch (e) {
      scope.postMessage({ type: 'detect-error', id, message: e instanceof Error ? e.message : String(e) });
    } finally {
      bitmap.close();
    }
  }
};
