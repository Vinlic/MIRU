/**
 * Import-time VRM analysis for the character library.
 *
 * Loads a .vrm file in a throwaway three.js scene (never modifies the file),
 * then:
 *   1. bakes every mesh to normalized world-space vertices (same framing as
 *      AvatarEngine: 1.64 m tall, centered, feet at y = 0) and groups its
 *      triangles by base material name ("Skirt" + "Skirt (Outline)" merge);
 *   2. scores/filters those components into a handful of garment candidates
 *      using mesh/material names + skin-weight bone roles (humanoid bones are
 *      resolved through the VRM humanoid mapping, so this works across VRM
 *      0.x / 1.0 rigs);
 *   3. renders a character card thumbnail, full-body reference views, and a
 *      numbered contact sheet (ghost silhouette + highlighted candidate) that
 *      the local vision model uses to classify which parts are cloth;
 *   4. builds the cloth profile JSON from the final verdicts.
 *
 * Candidate vertex ranges are merged [start, end] ranges in the mesh's
 * geometry vertex order, captured *after* the same VRMUtils preprocessing
 * AvatarEngine runs at load time, so they map 1:1 onto the runtime meshes.
 */
import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, VRMUtils, type VRM } from '@pixiv/three-vrm';
import type {
  ClothCandidateDigest,
  ClothFabric,
  ClothPin,
  ClothProfile,
  ClothProfilePart,
  ClothRole,
  ClothVerdict,
} from '../types';

const MODEL_HEIGHT = 1.64;
const MIN_VERTS = 32;
const MAX_CANDIDATES = 12;
const THUMB_W = 640;
const THUMB_H = 692;

const HUMAN_BONES = [
  'hips',
  'spine',
  'chest',
  'upperChest',
  'neck',
  'head',
  'leftShoulder',
  'rightShoulder',
  'leftUpperArm',
  'rightUpperArm',
  'leftLowerArm',
  'rightLowerArm',
  'leftHand',
  'rightHand',
  'leftUpperLeg',
  'rightUpperLeg',
  'leftLowerLeg',
  'rightLowerLeg',
  'leftFoot',
  'rightFoot',
  'leftToes',
  'rightToes',
] as const;

const CANDIDATE_COLORS = [
  '#ef4444',
  '#22d3ee',
  '#f59e0b',
  '#a855f7',
  '#22c55e',
  '#ec4899',
  '#3b82f6',
  '#eab308',
  '#14b8a6',
  '#f97316',
  '#8b5cf6',
  '#84cc16',
];

const CLOTH_KEYWORD =
  /skirt|dress|apron|cape|cloak|robe|gown|cloth|hem|frill|ruffle|sleeve|ribbon|裙|衣|披风|斗篷|摆|袖|围裙/i;
const NON_CLOTH_NAME = /hair|skin|face|eye|brow|lash|teeth|tongue|nail|mouth|lip|头发|皮肤|脸|眼|眉|睫|牙|舌|甲/i;
const PANTS_NAME = /pants|trousers|jeans|shorts|裤/i;

/**
 * Skin / hair / body parts that must never become cloth candidates. Generic
 * "body" material names such as `Material_upper_body` / `Material_lower_body`
 * actually describe clothing regions, so they are allowed; bare `body` /
 * `head` tokens (e.g. skin meshes) are still excluded.
 */
function isNonClothName(text: string): boolean {
  const lower = text.toLowerCase();
  if (NON_CLOTH_NAME.test(lower)) return true;
  const tokens = lower.replace(/\(outline\)/g, '').split(/[^a-z0-9\u4e00-\u9fff]+/).filter(Boolean);
  for (const tok of tokens) {
    if (tok === 'head' || tok === 'neck' || tok === 'ear' || tok === 'ears') return true;
    if (tok === 'body') {
      const region = tokens.some((t) =>
        ['upper', 'lower', 'top', 'bottom', 'dress', 'coat', 'cloth', 'outfit', 'wear', 'shirt', 'skirt'].includes(t),
      );
      if (!region) return true;
    }
  }
  return false;
}

type SkinAttr = THREE.BufferAttribute | THREE.InterleavedBufferAttribute;

interface MeshBake {
  isSkinned: boolean;
  meshIndex: number;
  name: string;
  vertexCount: number;
  /** Normalized world-space positions (see module header). */
  positions: Float32Array;
  triangles: Uint32Array;
  triMaterial: Uint16Array;
  materialNames: string[];
  materials: THREE.Material[];
  bones?: {
    names: string[];
    roles: string[];
    skinIndex: SkinAttr;
    skinWeight: SkinAttr;
  };
  attachedRole: string | null;
}

interface Candidate {
  id: string;
  color: string;
  colorHex: number;
  bake: MeshBake;
  meshIndex: number;
  meshName: string;
  materialName: string;
  geometryVertexCount: number;
  partVertexCount: number;
  ranges: [number, number][];
  triList: number[];
  yMin: number;
  yMax: number;
  width: number;
  height: number;
  depth: number;
  centerX: number;
  bones: { name: string; role: string; weight: number }[];
  roleTotals: Map<string, number>;
  transparent: boolean;
  doubleSided: boolean;
  score: number;
}

export interface VrmImportAnalysis {
  /** Candidate metadata sent to the backend VLM. */
  digest: ClothCandidateDigest[];
  /** Preview images (contact sheet + full-body front) as data URLs. */
  images: string[];
  /** Character-card thumbnail (640×692 JPEG data URL). */
  thumbnail: string;
  /** Geometric/heuristic guesses, used as fallback and to fill gaps. */
  heuristicVerdicts: ClothVerdict[];
  /** Build the final cloth profile from merged verdicts. */
  buildProfile(verdicts: ClothVerdict[], source: 'vlm' | 'heuristic'): ClothProfile;
  dispose(): void;
}

type ProgressFn = (ratio: number, label: string) => void;

function errText(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === 'string') return e;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

/** Strip material suffixes like " (Outline)" so split layers group together. */
function stripOutlineSuffix(name: string): string {
  return name
    .replace(/\s*[\(\（]\s*(?:outline|シェーダー|shader)\s*[\)\）]\s*$/i, '')
    .trim();
}

function mergeRanges(sorted: number[]): [number, number][] {
  const out: [number, number][] = [];
  if (!sorted.length) return out;
  let start = sorted[0];
  let prev = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    const v = sorted[i];
    if (v === prev) continue;
    if (v === prev + 1) {
      prev = v;
      continue;
    }
    out.push([start, prev]);
    start = v;
    prev = v;
  }
  out.push([start, prev]);
  return out;
}

function skinComp(attr: SkinAttr, index: number, k: number): number {
  switch (k) {
    case 0:
      return attr.getX(index);
    case 1:
      return attr.getY(index);
    case 2:
      return attr.getZ(index);
    default:
      return attr.getW ? attr.getW(index) : 0;
  }
}

const FABRIC_PATTERNS: Array<[RegExp, ClothFabric]> = [
  [/chiffon|tulle|organza|gauze|\bvoile\b|雪纺|薄纱|欧根纱|纱/, 'chiffon'],
  [/lace|蕾丝/, 'lace'],
  [/silk|satin|velvet|丝绸|缎|绸/, 'silk'],
  [/knit|sweater|jersey|针织|毛衣/, 'knit'],
  [/linen|亚麻/, 'linen'],
  [/pleat|百褶/, 'pleated'],
  [/wool|tweed|felt|毛呢|羊毛|呢料/, 'wool'],
  [/denim|jean|twill|牛仔/, 'denim'],
  [/leather|suede|皮/, 'leather'],
];

/** Fallback fabric guess from names/roles when the VLM did not provide one. */
function guessFabric(text: string, role: ClothRole): ClothFabric {
  for (const [re, fabric] of FABRIC_PATTERNS) {
    if (re.test(text)) return fabric;
  }
  if (role === 'skirt' && /uniform|school|制服|校服|百褶/.test(text)) return 'pleated';
  return 'cotton';
}

function guessVerdict(c: Candidate): ClothVerdict {
  const text = `${c.meshName} ${c.materialName}`;
  const base = { id: c.id, source: 'heuristic' as const };
  const make = (
    role: ClothRole,
    cloth: boolean,
    pin: ClothPin,
    confidence: number,
  ): ClothVerdict => ({
    ...base,
    role,
    cloth,
    pin,
    fabric: cloth ? guessFabric(text, role) : 'other',
    confidence,
  });
  const role = (r: string) => c.roleTotals.get(r) ?? 0;
  const lower = role('hips') + role('leftUpperLeg') + role('rightUpperLeg') + role('leftLowerLeg') + role('rightLowerLeg');
  const nonSkirtPants = PANTS_NAME.test(text);

  if (/skirt|裙/.test(text) && !nonSkirtPants) return make('skirt', true, 'waist', 0.8);
  if (/apron|围裙/.test(text)) return make('apron', true, 'waist', 0.78);
  if (/dress|连衣裙|gown/.test(text)) return make('dress', true, 'waist', 0.72);
  if (/cape|cloak|披风|斗篷/.test(text)) return make('cape', true, 'shoulder', 0.72);
  if (/sleeve|袖/.test(text)) return make('sleeve', true, 'arm', 0.62);
  if (/ribbon|bow|丝带|飘带|蝴蝶结/.test(text) && /tail|丝带|飘带|长尾|ribbon|streamer/i.test(text)) {
    return make('ribbon', true, 'none', 0.66);
  }
  if (nonSkirtPants) return make('pants', false, 'none', 0.75);
  if (/top|shirt|blouse|sweater|jacket|上衣|衬衫|外套/.test(text)) return make('top', true, 'shoulder', 0.65);
  if (/hair|发/.test(text)) return make('hair', false, 'none', 0.75);
  if (/shoe|boot|sock|glove|hat|ribbon|bow|accessor|鞋|袜|手套|帽|蝴蝶结|饰/.test(text)) {
    return make('accessory', false, 'none', 0.65);
  }
  if (lower + role('hips') >= 0.35 && c.yMin > 0.02 && c.yMax < 0.88 && c.yMax - c.yMin >= 0.16) {
    return make('skirt', true, 'waist', 0.45);
  }
  return make('other', false, 'none', 0.25);
}

export async function analyzeVrmForImport(file: File, onProgress: ProgressFn): Promise<VrmImportAnalysis> {
  onProgress(0.02, '读取 VRM 模型…');
  const objectUrl = URL.createObjectURL(file);
  let renderer: THREE.WebGLRenderer | null = null;
  let vrm: VRM | null = null;
  const tempGeos: THREE.BufferGeometry[] = [];
  const tempMats: THREE.Material[] = [];
  let cleaned = false;

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    for (const g of tempGeos) {
      try {
        g.dispose();
      } catch {
        /* ignore */
      }
    }
    for (const m of tempMats) {
      try {
        m.dispose();
      } catch {
        /* ignore */
      }
    }
    if (renderer) {
      try {
        renderer.dispose();
        renderer.forceContextLoss();
      } catch {
        /* ignore */
      }
      renderer = null;
    }
    if (vrm) {
      try {
        VRMUtils.deepDispose(vrm.scene);
      } catch {
        /* ignore */
      }
      vrm = null;
    }
    try {
      URL.revokeObjectURL(objectUrl);
    } catch {
      /* ignore */
    }
  };

  try {
    const loader = new GLTFLoader();
    loader.register((parser) => new VRMLoaderPlugin(parser));
    const gltf = await new Promise<{ scene: THREE.Group; userData: Record<string, unknown> }>(
      (resolve, reject) => {
        loader.load(
          objectUrl,
          (g) => resolve(g as unknown as { scene: THREE.Group; userData: Record<string, unknown> }),
          (ev) => {
            if (ev.total > 0) {
              const ratio = Math.min(1, ev.loaded / ev.total);
              onProgress(0.04 + 0.5 * ratio, '读取 VRM 模型…');
            }
          },
          (err) => reject(new Error(`VRM 解析失败：${errText((err as { message?: string })?.message ?? err)}`)),
        );
      },
    );
    const loaded = gltf.userData.vrm as VRM | undefined;
    if (!loaded) throw new Error('模型文件不是有效的 VRM');
    vrm = loaded;

    // Same preprocessing order as AvatarEngine.loadCharacter so vertex order
    // and mesh traversal order line up with runtime.
    VRMUtils.removeUnnecessaryVertices(gltf.scene);
    VRMUtils.removeUnnecessaryJoints(gltf.scene);
    VRMUtils.rotateVRM0(loaded);
    gltf.scene.traverse((obj) => {
      obj.frustumCulled = false;
    });

    onProgress(0.58, '解析骨骼与网格…');
    gltf.scene.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(gltf.scene);
    const size = box.getSize(new THREE.Vector3());
    const center = box.getCenter(new THREE.Vector3());
    const rawHeight = Math.max(0.6, size.y);
    const scale = Math.min(1.5, Math.max(0.8, MODEL_HEIGHT / rawHeight));
    const holder = new THREE.Group();
    holder.add(gltf.scene);
    holder.scale.setScalar(scale);
    holder.position.set(-center.x * scale, -box.min.y * scale, -center.z * scale * 0.5);
    holder.updateMatrixWorld(true);

    // Raw skeleton bone -> VRM humanoid role (generic across rigs).
    const roleByBoneUuid = new Map<string, string>();
    for (const role of HUMAN_BONES) {
      try {
        const rawBone = loaded.humanoid.getRawBoneNode(role as never);
        if (rawBone) roleByBoneUuid.set(rawBone.uuid, role);
      } catch {
        /* optional bone */
      }
    }

    const bakes: MeshBake[] = [];
    let meshOrdinal = 0;
    const v3 = new THREE.Vector3();
    loaded.scene.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh) return;
      const meshIndex = meshOrdinal++;
      const geometry = mesh.geometry as THREE.BufferGeometry | undefined;
      const posAttr = geometry?.attributes?.position as SkinAttr | undefined;
      if (!geometry || !posAttr || posAttr.count === 0) return;
      const vertexCount = posAttr.count;
      const positions = new Float32Array(vertexCount * 3);
      for (let i = 0; i < vertexCount; i++) {
        mesh.getVertexPosition(i, v3);
        v3.applyMatrix4(mesh.matrixWorld);
        positions[i * 3] = v3.x;
        positions[i * 3 + 1] = v3.y;
        positions[i * 3 + 2] = v3.z;
      }
      const indexAttr = geometry.index;
      const triCount = Math.floor((indexAttr ? indexAttr.count : vertexCount) / 3);
      const triangles = new Uint32Array(triCount * 3);
      for (let t = 0; t < triCount * 3; t++) {
        triangles[t] = indexAttr ? indexAttr.getX(t) : t;
      }
      const materialArray = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      const materials = materialArray.filter(Boolean) as THREE.Material[];
      const materialNames = materials.map((m) => m?.name || '');
      const triMaterial = new Uint16Array(triCount);
      if (Array.isArray(mesh.material) && geometry.groups && geometry.groups.length) {
        for (const g of geometry.groups) {
          const startTri = Math.floor(g.start / 3);
          const endTri = Math.min(triCount, Math.floor((g.start + g.count) / 3));
          const mi = Math.max(0, Math.min(Math.max(0, materials.length - 1), g.materialIndex ?? 0));
          for (let t = startTri; t < endTri; t++) triMaterial[t] = mi;
        }
      }
      const isSkinned = (mesh as THREE.SkinnedMesh).isSkinnedMesh === true;
      let bones: MeshBake['bones'];
      if (isSkinned) {
        const skinned = mesh as THREE.SkinnedMesh;
        const skinIndex = geometry.attributes.skinIndex as SkinAttr | undefined;
        const skinWeight = geometry.attributes.skinWeight as SkinAttr | undefined;
        if (skinned.skeleton && skinIndex && skinWeight) {
          const boneNames = skinned.skeleton.bones.map((b) => b?.name || '');
          const boneRoles = skinned.skeleton.bones.map((b) =>
            b ? roleByBoneUuid.get(b.uuid) ?? 'other' : 'other',
          );
          bones = { names: boneNames, roles: boneRoles, skinIndex, skinWeight };
        }
      }
      let attachedRole: string | null = null;
      if (!isSkinned) {
        for (let p = mesh.parent; p; p = p.parent) {
          const role = roleByBoneUuid.get(p.uuid);
          if (role) {
            attachedRole = role;
            break;
          }
        }
      }
      bakes.push({
        isSkinned,
        meshIndex,
        name: mesh.name || '',
        vertexCount,
        positions,
        triangles,
        triMaterial,
        materialNames,
        materials,
        bones,
        attachedRole,
      });
    });

    if (!bakes.length) throw new Error('模型里没有可用的网格');

    let globalMinY = Infinity;
    let globalMaxY = -Infinity;
    for (const b of bakes) {
      for (let i = 1; i < b.positions.length; i += 3) {
        const y = b.positions[i];
        if (y < globalMinY) globalMinY = y;
        if (y > globalMaxY) globalMaxY = y;
      }
    }
    if (!Number.isFinite(globalMinY) || !Number.isFinite(globalMaxY)) {
      globalMinY = 0;
      globalMaxY = MODEL_HEIGHT;
    }
    const modelSpan = Math.max(0.01, globalMaxY - globalMinY);
    const yFraction = (y: number) => Math.max(0, Math.min(1, (y - globalMinY) / modelSpan));

    onProgress(0.68, '提取服装候选区域…');

    const candidates: Candidate[] = [];
    for (const bake of bakes) {
      if (bake.vertexCount < 3 || bake.triangles.length === 0) continue;
      // Garment meshes are frequently split across several material slots
      // (e.g. VRoid exports "Skirt" + "Skirt (Outline)") and disconnected
      // strips. Group slots by their base material name so one garment piece
      // becomes one candidate instead of dozens of tiny fragments.
      const matCount = Math.max(1, bake.materials.length);
      const groupsByBase = new Map<string, number[]>();
      for (let mi = 0; mi < matCount; mi++) {
        const rawName = bake.materialNames[mi] ?? '';
        const base = stripOutlineSuffix(rawName).toLowerCase() || `__mat${mi}`;
        let arr = groupsByBase.get(base);
        if (!arr) {
          arr = [];
          groupsByBase.set(base, arr);
        }
        arr.push(mi);
      }
      for (const mis of groupsByBase.values()) {
        const miSet = new Set(mis);
        const used = new Uint8Array(bake.vertexCount);
        const triList: number[] = [];
        for (let t = 0; t < bake.triMaterial.length; t++) {
          if (!miSet.has(bake.triMaterial[t])) continue;
          const a = bake.triangles[t * 3];
          const b = bake.triangles[t * 3 + 1];
          const c = bake.triangles[t * 3 + 2];
          if (a >= bake.vertexCount || b >= bake.vertexCount || c >= bake.vertexCount) continue;
          used[a] = 1;
          used[b] = 1;
          used[c] = 1;
          triList.push(a, b, c);
        }
        if (triList.length === 0) continue;
        const verts: number[] = [];
        for (let i = 0; i < bake.vertexCount; i++) {
          if (used[i]) verts.push(i);
        }
        if (verts.length < 8) continue;
        const cand = buildCandidate(bake, verts, mis, triList, yFraction);
        if (cand) candidates.push(cand);
      }
    }

    // Rank candidates so the VLM sees the most plausible garment parts first.
    candidates.sort(
      (a, b) =>
        b.score - a.score ||
        a.meshIndex - b.meshIndex ||
        a.ranges[0][0] - b.ranges[0][0],
    );
    const picked = candidates.slice(0, MAX_CANDIDATES);
    picked.forEach((c, i) => {
      c.id = `c${i + 1}`;
      c.color = CANDIDATE_COLORS[i % CANDIDATE_COLORS.length];
      c.colorHex = parseInt(c.color.slice(1), 16);
    });

    onProgress(0.76, '渲染角色预览图…');

    renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: true,
      preserveDrawingBuffer: true,
      powerPreference: 'low-power',
    });
    renderer.setPixelRatio(1);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.0;

    const renderScene = new THREE.Scene();
    renderScene.add(holder);
    renderScene.add(new THREE.HemisphereLight(0xfff1f6, 0x3a2948, 0.55));
    const keyLight = new THREE.DirectionalLight(0xfff5ee, 1.05);
    keyLight.position.set(1.4, 2.6, 2.6);
    const rimLight = new THREE.DirectionalLight(0xff9cbd, 0.85);
    rimLight.position.set(-2.0, 2.2, -1.8);
    const fillLight = new THREE.DirectionalLight(0xc0b0ff, 0.3);
    fillLight.position.set(2.4, 1.4, 1.2);
    renderScene.add(keyLight, rimLight, fillLight);

    const renderToCanvas = (
      w: number,
      h: number,
      camera: THREE.PerspectiveCamera,
      clearAlpha: number,
      clearColor: number,
    ): HTMLCanvasElement => {
      renderer!.setClearColor(clearColor, clearAlpha);
      renderer!.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer!.render(renderScene, camera);
      const out = document.createElement('canvas');
      out.width = w;
      out.height = h;
      const ctx = out.getContext('2d')!;
      ctx.drawImage(renderer!.domElement, 0, 0, w, h);
      return out;
    };

    // --- Character card thumbnail: bust framing matching the curated avatars ---
    const thumbCam = new THREE.PerspectiveCamera(28, THUMB_W / THUMB_H, 0.1, 30);
    thumbCam.position.set(0, 1.34, 1.48);
    thumbCam.lookAt(0, 1.3, 0);
    const rawThumb = renderToCanvas(THUMB_W, THUMB_H, thumbCam, 0, 0x000000);
    const thumbCanvas = document.createElement('canvas');
    thumbCanvas.width = THUMB_W;
    thumbCanvas.height = THUMB_H;
    const tctx = thumbCanvas.getContext('2d')!;
    const grad = tctx.createRadialGradient(
      THUMB_W * 0.5,
      THUMB_H * 0.2,
      20,
      THUMB_W * 0.5,
      THUMB_H * 0.38,
      THUMB_H * 0.78,
    );
    grad.addColorStop(0, '#56406d');
    grad.addColorStop(0.46, '#2a1a38');
    grad.addColorStop(0.82, '#130d1c');
    tctx.fillStyle = grad;
    tctx.fillRect(0, 0, THUMB_W, THUMB_H);
    tctx.drawImage(rawThumb, 0, 0);
    const thumbnail = thumbCanvas.toDataURL('image/jpeg', 0.9);

    // --- Full-body reference view for the VLM ---
    const viewHeight = Math.max(MODEL_HEIGHT, globalMaxY);
    const centerY = viewHeight * 0.5;
    const fullDist = ((viewHeight * 0.5) / Math.tan((14 * Math.PI) / 180)) * 1.12;
    const fullCam = new THREE.PerspectiveCamera(28, 480 / 640, 0.1, 30);
    fullCam.position.set(0, centerY + 0.06, fullDist);
    fullCam.lookAt(0, centerY, 0);
    const frontCanvas = renderToCanvas(480, 640, fullCam, 1, 0x241b2e);
    const frontImage = frontCanvas.toDataURL('image/jpeg', 0.82);

    // --- Numbered candidate contact sheet (ghost + highlighted part) ---
    const images: string[] = [];
    if (picked.length > 0) {
      onProgress(0.84, '渲染服装候选对照图…');
      const bakeScene = new THREE.Scene();
      renderScene.remove(holder);
      const ghostMat = new THREE.MeshBasicMaterial({ color: 0xd7d0db, side: THREE.DoubleSide });
      tempMats.push(ghostMat);
      const ghostGroup = new THREE.Group();
      for (const bake of bakes) {
        if (bake.triangles.length === 0) continue;
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.BufferAttribute(bake.positions, 3));
        g.setIndex(new THREE.BufferAttribute(bake.triangles, 1));
        tempGeos.push(g);
        const m = new THREE.Mesh(g, ghostMat);
        m.frustumCulled = false;
        ghostGroup.add(m);
      }
      bakeScene.add(ghostGroup);

      const cols = Math.min(4, picked.length);
      const rows = Math.ceil(picked.length / cols);
      const TW = 200;
      const TH = 262;
      const LABEL = 26;
      const GAP = 8;
      const sheet = document.createElement('canvas');
      sheet.width = cols * TW + (cols + 1) * GAP;
      sheet.height = rows * (TH + LABEL) + (rows + 1) * GAP;
      const sctx = sheet.getContext('2d')!;
      sctx.fillStyle = '#140e1c';
      sctx.fillRect(0, 0, sheet.width, sheet.height);

      const tileCam = new THREE.PerspectiveCamera(28, TW / TH, 0.1, 30);
      const az = (22 * Math.PI) / 180;
      tileCam.position.set(Math.sin(az) * fullDist, centerY + 0.2, Math.cos(az) * fullDist);
      tileCam.lookAt(0, centerY * 0.98, 0);
      tileCam.updateProjectionMatrix();

      for (let i = 0; i < picked.length; i++) {
        const cand = picked[i];
        const triArray = new Uint32Array(cand.triList);
        const cg = new THREE.BufferGeometry();
        cg.setAttribute('position', new THREE.BufferAttribute(cand.bake.positions, 3));
        cg.setIndex(new THREE.BufferAttribute(triArray, 1));
        tempGeos.push(cg);
        const cm = new THREE.MeshBasicMaterial({
          color: cand.colorHex,
          side: THREE.DoubleSide,
          depthTest: false,
          depthWrite: false,
        });
        tempMats.push(cm);
        const cmesh = new THREE.Mesh(cg, cm);
        cmesh.renderOrder = 10;
        cmesh.frustumCulled = false;
        cmesh.visible = false;
        bakeScene.add(cmesh);

        renderer.setClearColor(0x1b1424, 1);
        renderer.setSize(TW, TH, false);
        renderer.render(bakeScene, tileCam);
        cmesh.visible = true;
        renderer.autoClear = false;
        renderer.clearDepth();
        renderer.render(bakeScene, tileCam);
        renderer.autoClear = true;
        bakeScene.remove(cmesh);

        const col = i % cols;
        const row = Math.floor(i / cols);
        const x = GAP + col * (TW + GAP);
        const y = GAP + row * (TH + LABEL + GAP);
        sctx.fillStyle = '#0d0912';
        sctx.fillRect(x, y, TW, LABEL);
        sctx.fillStyle = '#ffffff';
        sctx.font = '700 16px ui-sans-serif, system-ui, -apple-system, "PingFang SC", sans-serif';
        sctx.textBaseline = 'middle';
        sctx.fillText(`#${cand.id}`, x + 10, y + LABEL / 2 + 1);
        sctx.fillStyle = cand.color;
        sctx.fillRect(x + TW - 26, y + 7, 16, 12);
        sctx.drawImage(renderer.domElement, x, y + LABEL, TW, TH);
      }
      images.push(sheet.toDataURL('image/jpeg', 0.86));
    }
    images.push(frontImage);

    // --- Spring-bone skirt joints (fallback metadata for the future solver) ---
    const skirtBones: string[] = [];
    try {
      const seen = new Set<string>();
      for (const joint of loaded.springBoneManager?.joints ?? []) {
        const name = joint.bone?.name || '';
        if (name && !seen.has(name) && /skirt|dress|hem|裙/i.test(name)) {
          seen.add(name);
          skirtBones.push(name);
          if (skirtBones.length >= 32) break;
        }
      }
    } catch {
      /* spring bones are optional */
    }

    // --- Lightweight return payload (no THREE objects kept alive) ---
    const baseParts: Array<Omit<ClothProfilePart, 'role' | 'cloth' | 'pin' | 'confidence' | 'source'>> =
      picked.map((c) => ({
        id: c.id,
        mesh_index: c.meshIndex,
        mesh_name: c.meshName,
        material_name: c.materialName,
        vertex_count: c.geometryVertexCount,
        vertex_ranges: c.ranges,
        y_min: Math.round(c.yMin * 10000) / 10000,
        y_max: Math.round(c.yMax * 10000) / 10000,
      }));

    const digest: ClothCandidateDigest[] = picked.map((c) => ({
      id: c.id,
      mesh_name: c.meshName,
      material_name: c.materialName,
      vertex_count: c.partVertexCount,
      y_min: Math.round(c.yMin * 1000) / 1000,
      y_max: Math.round(c.yMax * 1000) / 1000,
      width: Math.round(c.width * 100) / 100,
      height: Math.round(c.height * 100) / 100,
      depth: Math.round(c.depth * 100) / 100,
      center_x: Math.round(c.centerX * 100) / 100,
      bones: c.bones.map((b) => ({
        name: b.name,
        role: b.role,
        weight: Math.round(b.weight * 1000) / 1000,
      })),
      transparent: c.transparent,
      double_sided: c.doubleSided,
      color: c.color,
    }));

    const heuristicById = new Map<string, ClothVerdict>();
    for (const c of picked) heuristicById.set(c.id, guessVerdict(c));
    const heuristicVerdicts = picked.map((c) => heuristicById.get(c.id)!);

    onProgress(0.99, '构建分析结果…');

    return {
      digest,
      images,
      thumbnail,
      heuristicVerdicts,
      buildProfile: (verdicts: ClothVerdict[], source: 'vlm' | 'heuristic'): ClothProfile => {
        const byId = new Map<string, ClothVerdict>();
        for (const v of verdicts) byId.set(v.id, v);
        const parts: ClothProfilePart[] = baseParts.map((base) => {
          const hv = heuristicById.get(base.id)!;
          const v = byId.get(base.id) ?? hv;
          const fabric: ClothFabric = v.cloth
            ? v.fabric ?? hv.fabric ?? guessFabric(`${base.mesh_name} ${base.material_name}`, v.role)
            : 'other';
          return {
            ...base,
            role: v.role,
            cloth: v.cloth,
            pin: v.pin,
            fabric,
            confidence: v.confidence,
            source: v.source ?? source,
          };
        });
        return {
          version: 1,
          source,
          generated_at: new Date().toISOString(),
          parts,
          cloth_parts: parts.filter((p) => p.cloth).map((p) => p.id),
          skirt_bones: skirtBones,
        };
      },
      dispose: cleanup,
    };
  } finally {
    cleanup();
  }
}

function buildCandidate(
  bake: MeshBake,
  verts: number[],
  materialIndices: number[],
  triList: number[],
  yFraction: (y: number) => number,
): Candidate | null {
  const vertsSorted = verts.slice().sort((a, b) => a - b);
  const ranges = mergeRanges(vertsSorted);
  const pos = bake.positions;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const vi of vertsSorted) {
    const x = pos[vi * 3];
    const y = pos[vi * 3 + 1];
    const z = pos[vi * 3 + 2];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }

  const boneWeights = new Map<string, { name: string; role: string; weight: number }>();
  const roleTotals = new Map<string, number>();
  let totalWeight = 0;
  if (bake.bones) {
    const { names, roles, skinIndex, skinWeight } = bake.bones;
    for (const vi of vertsSorted) {
      for (let k = 0; k < 4; k++) {
        const w = skinComp(skinWeight, vi, k);
        if (!(w > 0)) continue;
        const bi = Math.round(skinComp(skinIndex, vi, k));
        totalWeight += w;
        const role = roles[bi] ?? 'other';
        const name = names[bi] || role;
        roleTotals.set(role, (roleTotals.get(role) ?? 0) + w);
        const key = `${name}|${role}`;
        const cur = boneWeights.get(key);
        if (cur) cur.weight += w;
        else boneWeights.set(key, { name, role, weight: w });
      }
    }
  } else if (bake.attachedRole) {
    roleTotals.set(bake.attachedRole, 1);
    boneWeights.set(bake.attachedRole, { name: bake.attachedRole, role: bake.attachedRole, weight: 1 });
    totalWeight = 1;
  }
  const norm = totalWeight > 0 ? 1 / totalWeight : 1;
  const bones = Array.from(boneWeights.values())
    .map((b) => ({ ...b, weight: b.weight * norm }))
    .sort((a, b) => b.weight - a.weight)
    .slice(0, 4)
    .map((b) => ({ name: b.name, role: b.role, weight: Math.round(b.weight * 1000) / 1000 }));
  const rolesNorm = new Map<string, number>();
  for (const [k, v] of roleTotals) rolesNorm.set(k, v * norm);

  const groupMaterials = materialIndices
    .map((mi) => bake.materials[mi])
    .filter(Boolean) as THREE.Material[];
  const baseName = materialIndices
    .map((mi) => bake.materialNames[mi] || '')
    .find((n) => n && stripOutlineSuffix(n) === n);
  const materialName = baseName || stripOutlineSuffix(bake.materialNames[materialIndices[0]] || '') || '';
  const meshName = bake.name;
  const width = maxX - minX;
  const height = maxY - minY;
  const depth = maxZ - minZ;
  const yMin = yFraction(minY);
  const yMax = yFraction(maxY);
  const centerX = (minX + maxX) / 2;

  // Filtering: keep garment-like skinned parts, skip hair / skin / face / tiny bits.
  const text = `${meshName} ${materialName}`;
  const clothHit = CLOTH_KEYWORD.test(text);
  if (vertsSorted.length < MIN_VERTS && !clothHit) return null;
  if (!clothHit && isNonClothName(text)) return null;
  const role = (r: string) => rolesNorm.get(r) ?? 0;
  const headW = role('head') + role('neck');
  const extremityW =
    role('leftHand') + role('rightHand') + role('leftFoot') + role('rightFoot') + role('leftToes') + role('rightToes');
  if (!clothHit && (headW >= 0.45 || extremityW >= 0.45)) return null;
  const bodyRoles = [
    'hips',
    'spine',
    'chest',
    'upperChest',
    'leftShoulder',
    'rightShoulder',
    'leftUpperArm',
    'rightUpperArm',
    'leftLowerArm',
    'rightLowerArm',
    'leftUpperLeg',
    'rightUpperLeg',
    'leftLowerLeg',
    'rightLowerLeg',
    'other',
  ];
  const bodyWeight = bodyRoles.reduce((s, r) => s + role(r), 0);
  if (!clothHit && bodyWeight < 0.45) return null;
  if (!clothHit && yMin > 0.8) return null;
  if (!clothHit && width < 0.03 && height < 0.03) return null;

  if (triList.length === 0 && !clothHit) return null;

  // Heuristic ranking score (higher = more likely to be a garment part).
  let score = 0;
  if (clothHit) score += 3;
  const lower = role('hips') + role('leftUpperLeg') + role('rightUpperLeg') + role('leftLowerLeg') + role('rightLowerLeg');
  const torso = role('spine') + role('chest') + role('upperChest') + role('leftShoulder') + role('rightShoulder');
  const arms = role('leftUpperArm') + role('rightUpperArm') + role('leftLowerArm') + role('rightLowerArm');
  if (lower >= 0.25) score += 2;
  if (torso >= 0.25) score += 1;
  if (arms >= 0.25) score += 0.6;
  score += Math.min(1, vertsSorted.length / 2500) * 0.6;
  if (PANTS_NAME.test(text)) score -= 0.8;
  if (NON_CLOTH_NAME.test(text)) score -= 1;

  return {
    id: '',
    color: CANDIDATE_COLORS[0],
    colorHex: 0xef4444,
    bake,
    meshIndex: bake.meshIndex,
    meshName,
    materialName,
    geometryVertexCount: bake.vertexCount,
    partVertexCount: vertsSorted.length,
    ranges,
    triList,
    yMin,
    yMax,
    width,
    height,
    depth,
    centerX,
    bones,
    roleTotals: rolesNorm,
    transparent: groupMaterials.some((m) => !!m.transparent),
    doubleSided: groupMaterials.some((m) => m.side === THREE.DoubleSide),
    score,
  };
}
