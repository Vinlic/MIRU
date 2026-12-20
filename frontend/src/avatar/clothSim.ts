/**
 * Runtime cloth simulation for VRM garments described by a cloth profile
 * (generated at import time, or shipped under /models/profiles for the
 * built-in characters).
 *
 * How it works:
 *  - For every `cloth: true` profile part we locate the mesh by the profile's
 *    `mesh_index` (same traversal order as the import-time analysis) and map
 *    its `vertex_ranges` to geometry vertex indices.
 *  - The cloth vertices are sampled down to a few hundred simulation
 *    particles in a spatial grid. Particles are linked by distance constraints
 *    between nearby neighbours in the rest pose; the waistband / top band (or
 *    the shoulder region for sleeves) is pinned to the skeleton.
 *  - Each frame the skeleton-skinned world position of every particle is
 *    computed (`SkinnedMesh.getVertexPosition`), the particles are advanced
 *    with Verlet integration (soft gravity + damping), pulled softly toward
 *    their skinned position (so the cloth rides the body) and projected onto
 *    distance constraints, body capsule colliders (hips / torso / legs / arms)
 *    and optional interaction probes (virtual hands / mouse press).
 *  - The resulting world-space offset is written into a per-geometry
 *    `clothOffset` attribute (converted to mesh-local space), interpolated from
 *    the 4 nearest particles for every cloth vertex. A tiny shader injection
 *    (`transformed += clothOffset;` right after `<skinning_vertex>`) applies
 *    it to both the base material and MToon outline materials, so the model
 *    file is never touched and original skinning/materials keep working.
 */
import * as THREE from 'three';
import type { VRM } from '@pixiv/three-vrm';
import type { ClothFabric, ClothProfile, ClothProfilePart } from '../types';

export interface ClothProbe {
  palm: THREE.Vector3;
  points: THREE.Vector3[];
  vel: THREE.Vector3;
  strength: number;
}

export interface ClothTearEvent {
  key: string;
  label: string;
  role: string;
  fabric: string;
  /** Remaining integrity fraction (0..1) after this tear. */
  integrity: number;
}

export interface ClothPartInfo {
  key: string;
  label: string;
  role: string;
  fabric: string;
  integrity: number;
}

const CLOTH_ROLE_LABELS: Record<string, string> = {
  skirt: '半身裙',
  dress: '连衣裙',
  apron: '围裙',
  cape: '披风',
  sleeve: '袖子',
  ribbon: '飘带',
  top: '上衣',
  other: '布料',
};

const MAX_PARTICLES_PER_PART = 700;
const MIN_PARTICLES_PER_PART = 140;
const SUBSTEPS = 2;
const ITERATIONS = 3;
export interface FabricPhysics {
  /** Downward acceleration (m/s²); heavier fabrics fall faster and drape harder. */
  gravity: number;
  /** Velocity retention per substep; closer to 1 = floatier / livelier. */
  damping: number;
  /** Per-iteration pull toward the skinned pose; lower = looser, slower rebound. */
  anchor: number;
  /** Distance-constraint stiffness for short (structural) edges. */
  structK: number;
  /** Distance-constraint stiffness for long (bending) edges. */
  bendK: number;
  /** Pull distance from the pinch origin at which the fabric tears apart. */
  tearDist: number;
}

/**
 * Material presets chosen by the import-time fabric classification. Lighter
 * fabrics float and flutter; heavier ones drop quickly with more damping and
 * stiffer constraints (less rubbery stretch and rebound). All anchor values
 * are deliberately much softer than a rigid spring so releasing a pinch lets
 * the cloth sag back under gravity instead of snapping like a rubber band.
 */
export const FABRIC_PHYSICS: Record<ClothFabric, FabricPhysics> = {
  chiffon: { gravity: -2.4, damping: 0.965, anchor: 0.006, structK: 0.045, bendK: 0.015, tearDist: 0.38 },
  lace: { gravity: -2.8, damping: 0.96, anchor: 0.0065, structK: 0.05, bendK: 0.017, tearDist: 0.39 },
  silk: { gravity: -3.4, damping: 0.95, anchor: 0.007, structK: 0.052, bendK: 0.018, tearDist: 0.4 },
  knit: { gravity: -3.8, damping: 0.94, anchor: 0.008, structK: 0.042, bendK: 0.015, tearDist: 0.42 },
  cotton: { gravity: -4.6, damping: 0.925, anchor: 0.009, structK: 0.06, bendK: 0.022, tearDist: 0.44 },
  linen: { gravity: -4.8, damping: 0.92, anchor: 0.009, structK: 0.063, bendK: 0.024, tearDist: 0.45 },
  pleated: { gravity: -5.0, damping: 0.915, anchor: 0.0095, structK: 0.066, bendK: 0.026, tearDist: 0.46 },
  wool: { gravity: -5.6, damping: 0.9, anchor: 0.01, structK: 0.075, bendK: 0.03, tearDist: 0.48 },
  denim: { gravity: -6.4, damping: 0.89, anchor: 0.011, structK: 0.085, bendK: 0.035, tearDist: 0.5 },
  leather: { gravity: -7.0, damping: 0.88, anchor: 0.012, structK: 0.096, bendK: 0.04, tearDist: 0.52 },
  other: { gravity: -4.4, damping: 0.925, anchor: 0.009, structK: 0.06, bendK: 0.022, tearDist: 0.44 },
};

/** Pick simulation parameters for a cloth part (with name-based fallback for legacy profiles). */
export function resolveFabricPhysics(part: Pick<ClothProfilePart, 'fabric' | 'role' | 'mesh_name' | 'material_name'>): FabricPhysics {
  const key = String(part.fabric || '').toLowerCase() as ClothFabric;
  if (key && Object.prototype.hasOwnProperty.call(FABRIC_PHYSICS, key)) return FABRIC_PHYSICS[key];
  const text = `${part.mesh_name || ''} ${part.material_name || ''}`;
  if (/chiffon|tulle|organza|纱|雪纺/i.test(text)) return FABRIC_PHYSICS.chiffon;
  if (/lace|蕾丝/i.test(text)) return FABRIC_PHYSICS.lace;
  if (/silk|satin|丝绸|缎/i.test(text)) return FABRIC_PHYSICS.silk;
  if (/knit|sweater|针织|毛衣/i.test(text)) return FABRIC_PHYSICS.knit;
  if (/linen|亚麻/i.test(text)) return FABRIC_PHYSICS.linen;
  if (/pleat|百褶/i.test(text)) return FABRIC_PHYSICS.pleated;
  if (/wool|tweed|毛呢/i.test(text)) return FABRIC_PHYSICS.wool;
  if (/denim|jean|牛仔/i.test(text)) return FABRIC_PHYSICS.denim;
  if (/leather|皮/i.test(text)) return FABRIC_PHYSICS.leather;
  if (part.role === 'skirt' && /uniform|school|制服|校服/i.test(text)) return FABRIC_PHYSICS.pleated;
  return FABRIC_PHYSICS.cotton;
}
const STRUCT_RADIUS_FACTOR = 2.4;
const NEIGHBORS_PER_PARTICLE = 10;
const PROBE_RADIUS = 0.058;
const PROBE_DRAG = 0.42;
const MAX_OFFSET = 0.55;
const MAX_VELOCITY = 3.5; // m/s
const PIN_TOP_FRACTION = 0.12;
const PIN_TOP_MIN = 0.02;
const TEAR_RADIUS = 0.085; // world-space patch torn off around the pinch
// Required outward margin (toward the body axis reference) vs the skinned
// garment surface. VRoid-style outfits sit within a millimetre of the body skin
// at the bust/hips, so even a 1-2 mm inward drift lets skin poke through; the
// clamp keeps every free particle at least this far outside the skinned surface.
const OUTWARD_SKIN_MARGIN = 0.0015;
// Actual body-skin radial profile (sampled body skin vertices binned around
// the hips axis). Cloth is kept outside this profile instead of outside its
// own skinned rest shape, so loose garments can hang/drape inward naturally
// without forming a stiff flared shell, while skin still cannot poke through.
const BODY_SAMPLE_CELL = 0.013;
const BODY_GRID_Y_BIN = 0.02;
const BODY_GRID_Y_MAX = 2.4;
const BODY_GRID_ANG = 48;
const BODY_CLEARANCE = 0.005;
const BODY_INNER_LAYER_MARGIN = 0.012;
const TEAR_MAX_SHARDS = 18;
const WARMUP_STEPS = 14;

const ARM_ROLE_SET = new Set([
  'leftShoulder',
  'rightShoulder',
  'leftUpperArm',
  'rightUpperArm',
  'leftLowerArm',
  'rightLowerArm',
  'leftHand',
  'rightHand',
]);

const ROLE_BONES = [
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

type SkinAttr = THREE.BufferAttribute | THREE.InterleavedBufferAttribute;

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

const BODY_BONES = [
  'hips',
  'spine',
  'chest',
  'upperChest',
  'neck',
  'leftUpperArm',
  'leftLowerArm',
  'leftHand',
  'rightUpperArm',
  'rightLowerArm',
  'rightHand',
  'leftUpperLeg',
  'leftLowerLeg',
  'leftFoot',
  'rightUpperLeg',
  'rightLowerLeg',
  'rightFoot',
] as const;

type BodyBoneName = (typeof BODY_BONES)[number];

const patchedMaterials = new WeakSet<THREE.Material>();

/** Inject `transformed += clothOffset;` into a material's vertex shader. */
function patchMaterialForCloth(mat: THREE.Material): void {
  if (patchedMaterials.has(mat)) return;
  patchedMaterials.add(mat);
  const m = mat as THREE.Material & {
    onBeforeCompile?: (shader: THREE.WebGLProgramParametersWithUniforms, renderer: THREE.WebGLRenderer) => void;
    customProgramCacheKey?: () => string | string[];
  };
  const prevCompile = m.onBeforeCompile;
  const prevKey = m.customProgramCacheKey;
  m.onBeforeCompile = function (shader, renderer) {
    if (typeof prevCompile === 'function') prevCompile.call(this, shader, renderer);
    let vs = shader.vertexShader;
    if (!vs.includes('clothOffset')) {
      if (vs.includes('#include <common>')) {
        vs = vs.replace('#include <common>', '#include <common>\nattribute vec3 clothOffset;');
      } else {
        vs = 'attribute vec3 clothOffset;\n' + vs;
      }
      if (vs.includes('#include <skinning_vertex>')) {
        vs = vs.replace(
          '#include <skinning_vertex>',
          '#include <skinning_vertex>\n\ttransformed += clothOffset;',
        );
      } else if (vs.includes('#include <begin_vertex>')) {
        vs = vs.replace(
          '#include <begin_vertex>',
          '#include <begin_vertex>\n\ttransformed += clothOffset;',
        );
      }
      shader.vertexShader = vs;
    }
  };
  m.customProgramCacheKey = function () {
    let base: unknown = '';
    if (typeof prevKey === 'function') {
      try {
        base = prevKey.call(this);
      } catch {
        base = '';
      }
    }
    return `${Array.isArray(base) ? base.join(',') : String(base)}|miru-cloth`;
  };
  mat.needsUpdate = true;
}

interface PartRuntime {
  role: string;
  pin: string;
  meshIndex: number;
  vertexIndices: Uint32Array;
  /** 4 (particle index, inverse-distance weight) pairs per cloth vertex. */
  vParticle: Uint32Array;
  vWeight: Float32Array;
  offsetAttr: THREE.BufferAttribute;
  invMatrix: THREE.Matrix3;
  key: string;
  label: string;
  fabric: string;
  initialTris: number;
  remainingTris: number;
}

interface EdgeSet {
  a: Uint32Array;
  b: Uint32Array;
  rest: Float32Array;
  k: Float32Array;
}

interface ClothShard {
  mesh: THREE.Mesh;
  vel: THREE.Vector3;
  angVel: THREE.Vector3;
  gravity: number;
  age: number;
  life: number;
}

interface BodyColliders {
  ax: Float32Array;
  ay: Float32Array;
  az: Float32Array;
  bx: Float32Array;
  by: Float32Array;
  bz: Float32Array;
  r: Float32Array;
  n: number;
  /** Colliders [0..bodyN) are body capsules, [bodyN..n) are arm capsules. */
  bodyN: number;
}

/** Fill a radial body profile grid from sampled body-skin world positions. */
function fillBodyProfile(axisX: number, axisZ: number, samplePos: Float32Array, grid: Float32Array): void {
  grid.fill(0);
  const ANG = BODY_GRID_ANG;
  const yBins = Math.ceil(BODY_GRID_Y_MAX / BODY_GRID_Y_BIN);
  const n = samplePos.length / 3;
  for (let i = 0; i < n; i++) {
    const i3 = i * 3;
    const y = samplePos[i3 + 1];
    if (y < 0 || y >= BODY_GRID_Y_MAX) continue;
    const dx = samplePos[i3] - axisX;
    const dz = samplePos[i3 + 2] - axisZ;
    const r = Math.sqrt(dx * dx + dz * dz);
    let ang = Math.atan2(dx, dz);
    if (ang < 0) ang += Math.PI * 2;
    const yb = Math.floor(y / BODY_GRID_Y_BIN);
    const ab = Math.floor((ang / (Math.PI * 2)) * ANG) % ANG;
    const idx = yb * ANG + ab;
    if (idx >= 0 && idx < grid.length && r > grid[idx]) grid[idx] = r;
  }
  // Fill empty angular bins in each row by linear interpolation between the
  // nearest sampled bins so the radial profile is smooth and stable as cloth
  // moves between bins (no sudden radius jumps). Sparse rows with a single
  // sample are treated as a circle.
  for (let yb = 0; yb < yBins; yb++) {
    const base = yb * ANG;
    let first = -1;
    let count = 0;
    for (let a = 0; a < ANG; a++) {
      if (grid[base + a] > 0) {
        if (first < 0) first = a;
        count++;
      }
    }
    if (first < 0) continue;
    if (count === 1) {
      const v = grid[base + first];
      for (let a = 0; a < ANG; a++) grid[base + a] = v;
      continue;
    }
    let prev = first;
    let prevStep = 0;
    for (let step = 1; step <= ANG; step++) {
      const a = (first + step) % ANG;
      if (grid[base + a] <= 0) continue;
      const gap = step - prevStep;
      if (gap > 1) {
        const v0 = grid[base + prev];
        const v1 = grid[base + a];
        for (let k = 1; k < gap; k++) {
          const t = k / gap;
          grid[base + ((prev + k) % ANG)] = v0 * (1 - t) + v1 * t;
        }
      }
      prev = a;
      prevStep = step;
    }
  }
}

/** Bilinear (angle + height) lookup in a filled body profile grid. */
function sampleBodyProfile(
  grid: Float32Array,
  axisX: number,
  axisZ: number,
  x: number,
  y: number,
  z: number,
): number {
  if (y < 0 || y >= BODY_GRID_Y_MAX) return 0;
  const ANG = BODY_GRID_ANG;
  const yBins = Math.ceil(BODY_GRID_Y_MAX / BODY_GRID_Y_BIN);
  const dx = x - axisX;
  const dz = z - axisZ;
  let ang = Math.atan2(dx, dz);
  if (ang < 0) ang += Math.PI * 2;
  const af = (ang / (Math.PI * 2)) * ANG - 0.5;
  let a0 = Math.floor(af) % ANG;
  if (a0 < 0) a0 += ANG;
  const a1 = (a0 + 1) % ANG;
  const ta = af - Math.floor(af);
  const rowR = (yb: number): number => {
    if (yb < 0 || yb >= yBins) return 0;
    const base = yb * ANG;
    return grid[base + a0] * (1 - ta) + grid[base + a1] * ta;
  };
  const yf = y / BODY_GRID_Y_BIN - 0.5;
  const y0 = Math.floor(yf);
  const ty = yf - y0;
  const r0 = rowR(y0);
  const r1 = rowR(y0 + 1);
  if (r0 > 0 && r1 > 0) return r0 * (1 - ty) + r1 * ty;
  return r0 > 0 ? r0 : r1;
}

export class ClothSimulation {
  private meshList: THREE.Mesh[] = [];
  private particleMesh: Int16Array;
  private particleVert: Uint32Array;
  private rest: Float32Array;
  private pos: Float32Array;
  private prev: Float32Array;
  private skinned: Float32Array;
  private pinned: Uint8Array;
  private pGravity: Float32Array = new Float32Array(0);
  private pDamping: Float32Array = new Float32Array(0);
  private pAnchor: Float32Array = new Float32Array(0);
  /** 1 when the particle is dominated by arm/sleeve bones (limb group). */
  private pArmDriven: Uint8Array = new Uint8Array(0);
  private pTearDist: Float32Array = new Float32Array(0);
  /** Max outward displacement for cloth particles hugging non-cloth accessories. */
  private pOutClamp: Float32Array = new Float32Array(0);
  /** Downsampled body-skin vertices used to build a per-frame radial body profile. */
  private bodySamples: Array<{ mesh: THREE.Mesh; vertex: number }> = [];
  private bodySamplePos: Float32Array = new Float32Array(0);
  private bodyGrid: Float32Array = new Float32Array(0);
  /** 0 for hidden inner-layer particles that start deep inside the body. */
  private pBodyActive: Uint8Array = new Uint8Array(0);
  private hasFreeArmCloth = false;
  /** Torn-away particles no longer simulated or rendered in the garment mesh. */
  private dead: Uint8Array = new Uint8Array(0);
  private particlePart: Uint16Array = new Uint16Array(0);
  private edges: EdgeSet;
  private parts: PartRuntime[] = [];
  private rawBones = new Map<BodyBoneName, THREE.Object3D>();
  private scale: number;
  private particleCount = 0;
  private disposed = false;
  private time = 0;
  private tmpV = new THREE.Vector3();
  // --- mouse pinch/grab state ---
  private grabActive = false;
  private grabParticles = new Int32Array(0);
  private grabOffsets = new Float32Array(0);
  private grabWeights = new Float32Array(0);
  private grabCenter = new THREE.Vector3();
  private grabOrigin = new THREE.Vector3();
  private grabTearDist = 0.2;
  private tearPending = false;
  private tearTarget = new THREE.Vector3();
  private shards: ClothShard[] = [];
  private tmpQ = new THREE.Quaternion();
  private tmpE = new THREE.Euler();
  private onTear?: (events: ClothTearEvent[]) => void;
  private colliders: BodyColliders = {
    ax: new Float32Array(16),
    ay: new Float32Array(16),
    az: new Float32Array(16),
    bx: new Float32Array(16),
    by: new Float32Array(16),
    bz: new Float32Array(16),
    r: new Float32Array(16),
    n: 0,
    bodyN: 0,
  };

  constructor(
    vrm: VRM,
    profile: ClothProfile,
    modelHeight: number,
    onTear?: (events: ClothTearEvent[]) => void,
  ) {
    this.scale = Math.max(0.7, Math.min(1.6, modelHeight / 1.64));
    this.onTear = onTear;

    // Same traversal order as the import-time analysis: every `isMesh` object.
    const meshes: THREE.Mesh[] = [];
    vrm.scene.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) meshes.push(obj as THREE.Mesh);
    });
    this.meshList = meshes;

    // Raw humanoid bones for colliders and pinning.
    for (const name of BODY_BONES) {
      try {
        const bone = vrm.humanoid.getRawBoneNode(name as never);
        if (bone) this.rawBones.set(name, bone);
      } catch {
        /* optional bone */
      }
    }
    const roleByBoneUuid = new Map<string, string>();
    for (const name of ROLE_BONES) {
      try {
        const bone = vrm.humanoid.getRawBoneNode(name as never);
        if (bone) roleByBoneUuid.set(bone.uuid, name);
      } catch {
        /* optional bone */
      }
    }
    const ARM_BONE_NAME = /sleeve|shoulder|upperarm|lowerarm|hand|wrist|finger|袖|手臂/i;
    // True when the bone (or one of its ancestors) belongs to the arm chain,
    // including non-humanoid sleeve bones such as VRoid's J_Sec_*_TipSleeve.
    const armDrivenBone = (bone: THREE.Object3D | undefined): boolean => {
      let b: THREE.Object3D | null | undefined = bone;
      for (let depth = 0; b && depth < 10; depth++, b = b.parent) {
        const role = roleByBoneUuid.get(b.uuid);
        if (role && ARM_ROLE_SET.has(role)) return true;
        if (ARM_BONE_NAME.test(b.name || '')) return true;
      }
      return false;
    };
    // Which arm chain a bone belongs to (1 = left, 2 = right, 0 = unknown/none).
    const boneArmSide = (bone: THREE.Object3D | undefined): number => {
      let b: THREE.Object3D | null | undefined = bone;
      for (let depth = 0; b && depth < 10; depth++, b = b.parent) {
        const role = roleByBoneUuid.get(b.uuid);
        if (role && ARM_ROLE_SET.has(role)) return role.startsWith('left') ? 1 : 2;
        const nm = b.name || '';
        if (/left|(?:_|^)l(?:[._]|$)|arml\b|handl\b|shoulderl\b|左/i.test(nm)) return 1;
        if (/right|(?:_|^)r(?:[._]|$)|armr\b|handr\b|shoulderr\b|右/i.test(nm)) return 2;
      }
      return 0;
    };
    const vertexDriveInfo = (mesh: THREE.Mesh, vertexIndex: number): { role: string; limb: number } => {
      const skinned = mesh as THREE.SkinnedMesh;
      if (!skinned.isSkinnedMesh || !skinned.skeleton) return { role: 'other', limb: 0 };
      const geo = mesh.geometry as THREE.BufferGeometry;
      const skinIndex = geo.attributes.skinIndex as SkinAttr | undefined;
      const skinWeight = geo.attributes.skinWeight as SkinAttr | undefined;
      if (!skinIndex || !skinWeight) return { role: 'other', limb: 0 };
      const totals = new Map<string, number>();
      let total = 0;
      let armWeight = 0;
      let leftArmWeight = 0;
      let rightArmWeight = 0;
      let bestBone: THREE.Object3D | undefined;
      let bestW = 0;
      for (let k = 0; k < 4; k++) {
        const w = skinComp(skinWeight, vertexIndex, k);
        if (!(w > 0)) continue;
        const bi = Math.round(skinComp(skinIndex, vertexIndex, k));
        const bone = skinned.skeleton.bones[bi];
        const role = bone ? roleByBoneUuid.get(bone.uuid) ?? 'other' : 'other';
        totals.set(role, (totals.get(role) ?? 0) + w);
        total += w;
        if (armDrivenBone(bone)) {
          armWeight += w;
          const side = boneArmSide(bone);
          if (side === 1) leftArmWeight += w;
          else if (side === 2) rightArmWeight += w;
        }
        if (w > bestW) {
          bestW = w;
          bestBone = bone;
        }
      }
      let best = 'other';
      let bestRoleW = 0;
      for (const [role, w] of totals) {
        if (w > bestRoleW) {
          bestRoleW = w;
          best = role;
        }
      }
      let limb = 0;
      if (total > 0 && armWeight >= total * 0.5) {
        limb = leftArmWeight >= rightArmWeight && leftArmWeight > 0 ? 1 : rightArmWeight > 0 ? 2 : 1;
      }
      return { role: best, limb };
    };
    vrm.scene.updateMatrixWorld(true);
    const hipsWorld = new THREE.Vector3();
    const hipsBone = this.rawBones.get('hips');
    if (hipsBone) hipsBone.getWorldPosition(hipsWorld);
    else hipsWorld.set(0, 0.95, 0);

    const tmp = new THREE.Vector3();
    const clothParts = (profile.parts || []).filter(
      (p) =>
        p &&
        // Legacy profiles marked tops as cloth=false; tops are garments too,
        // so simulate them whenever a profile has them.
        (p.cloth || p.role === 'top') &&
        Array.isArray(p.vertex_ranges) &&
        p.vertex_ranges.length > 0,
    );

    // ---- Non-cloth accessories (bows, brooches, ribbon loops, tail, ...) ---
    // Keep them visible over nearby cloth: bias their depth slightly toward the
    // camera and clamp cloth particles around them so they cannot bulge outward
    // across the accessory surface.
    const accessoryPoints: number[] = [];
    // Count how many meshes use each material: polygonOffset is only safe on
    // materials exclusive to the accessory mesh. Biasing a material shared
    // with cloth/body layers (e.g. Dafeiyu's Material_lower_body used by the
    // skirt, lower body and whale tail) makes the shared layers intersect
    // unevenly and shows dark see-through lines across the garment.
    const matMeshCount = new Map<THREE.Material, number>();
    for (const m of meshes) {
      const mats = (Array.isArray(m.material) ? m.material : [m.material]).filter(Boolean) as THREE.Material[];
      const seen = new Set<THREE.Material>();
      for (const mat of mats) {
        if (seen.has(mat)) continue;
        seen.add(mat);
        matMeshCount.set(mat, (matMeshCount.get(mat) ?? 0) + 1);
      }
    }
    for (const p of profile.parts || []) {
      if (!p || p.cloth || (p.role !== 'accessory' && p.role !== 'other')) continue;
      if (!Array.isArray(p.vertex_ranges) || p.vertex_ranges.length === 0) continue;
      const mi = typeof p.mesh_index === 'number' ? p.mesh_index : -1;
      const m = mi >= 0 && mi < meshes.length ? meshes[mi] : undefined;
      const g = m?.geometry as THREE.BufferGeometry | undefined;
      const pa = g?.attributes?.position as THREE.BufferAttribute | undefined;
      if (!m || !g || !pa) continue;
      if (typeof p.vertex_count === 'number' && p.vertex_count > 0 && p.vertex_count !== pa.count) continue;
      const vcount = pa.count;
      const verts: number[] = [];
      for (const range of p.vertex_ranges) {
        if (!Array.isArray(range) || range.length !== 2) continue;
        const a = Math.max(0, range[0] | 0);
        const b = Math.min(vcount - 1, range[1] | 0);
        for (let v = a; v <= b; v++) verts.push(v);
      }
      if (verts.length === 0) continue;
      const mats = (Array.isArray(m.material) ? m.material : [m.material]).filter(Boolean) as THREE.Material[];
      for (const mat of mats) {
        // A strong negative bias keeps an exclusive accessory material drawn in
        // front of cloth that moved a few centimetres in front of it (e.g. a
        // blouse fold over a bow tie); far larger separations still occlude.
        // Shared materials are skipped (see matMeshCount above).
        if ((matMeshCount.get(mat) ?? 0) > 1) continue;
        mat.polygonOffset = true;
        mat.polygonOffsetFactor = -50;
        mat.polygonOffsetUnits = -50;
        mat.needsUpdate = true;
      }
      const stride = Math.max(1, Math.floor(verts.length / 400));
      for (let k = 0; k < verts.length; k += stride) {
        m.getVertexPosition(verts[k], tmp);
        tmp.applyMatrix4(m.matrixWorld);
        accessoryPoints.push(tmp.x, tmp.y, tmp.z);
      }
    }
    const ACC_GUARD_RADIUS = 0.045;
    const ACC_GUARD_RADIUS2 = ACC_GUARD_RADIUS * ACC_GUARD_RADIUS;
    const GUARD_MAX_OUTWARD = 0;

    // ---- Body-skin radial samples ------------------------------------------
    // Downsample skin material vertices on a world-space grid so the body
    // profile can be rebuilt cheaply every frame as the character poses.
    // Vertices dominated by arm/shoulder bones are skipped: arms moving in
    // front of the torso would otherwise dominate the radial profile and
    // balloon body cloth outward (sleeves collide with arm capsules instead).
    const bodySamples: Array<{ mesh: THREE.Mesh; vertex: number }> = [];
    {
      const seenCells = new Set<number>();
      const ARM_BONE_RE = /upperarm|lowerarm|hand|shoulder/i;
      const maxTorsoRadius = 0.26 * this.scale;
      // Only torso/leg/neck humanoid bones belong to the body profile. Extra
      // bones (tail, wings, ears, hair, accessories) can swing far from the
      // torso and must never inflate the radial profile and push cloth out.
      const allowedBodyBones = new Set<THREE.Object3D>();
      for (const name of [
        'hips',
        'spine',
        'chest',
        'upperChest',
        'neck',
        'leftUpperLeg',
        'rightUpperLeg',
        'leftLowerLeg',
        'rightLowerLeg',
        'leftFoot',
        'rightFoot',
      ] as const) {
        const b = this.rawBones.get(name);
        if (b) allowedBodyBones.add(b);
      }
      for (const m of meshes) {
        if (/face|head|hair|eye/i.test(m.name || '')) continue;
        const mats = (Array.isArray(m.material) ? m.material : [m.material]).filter(Boolean) as THREE.Material[];
        const matNames = mats.map((x) => x.name || '').join(' ');
        if (!/skin/i.test(matNames)) continue;
        if (/face|head|eye|hair/i.test(matNames)) continue;
        const pa = m.geometry?.attributes?.position as THREE.BufferAttribute | undefined;
        if (!pa) continue;
        const sm = m as THREE.SkinnedMesh;
        const skinIndex = sm.isSkinnedMesh ? (m.geometry.attributes.skinIndex as THREE.BufferAttribute | undefined) : undefined;
        const skinWeight = sm.isSkinnedMesh ? (m.geometry.attributes.skinWeight as THREE.BufferAttribute | undefined) : undefined;
        const bones = sm.isSkinnedMesh ? sm.skeleton?.bones : undefined;
        const armBone: boolean[] = [];
        if (bones) for (const b of bones) armBone.push(ARM_BONE_RE.test(b.name || ''));
        const hasSkinInfo = !!(skinIndex && skinWeight && bones && bones.length > 0);
        // Baked arm/hand skin sub-meshes only reference arm/finger/Root bones;
        // skip any mesh with no torso/leg bone in its skeleton.
        if (hasSkinInfo && bones) {
          if (allowedBodyBones.size > 0) {
            if (!bones.some((b) => allowedBodyBones.has(b))) continue;
          } else if (!bones.some((b) => /hips|spine|chest|upperleg|lowerleg|foot|toe/i.test(b.name || ''))) {
            continue;
          }
        }
        for (let vi = 0; vi < pa.count; vi++) {
          if (hasSkinInfo && skinIndex && skinWeight && bones) {
            const i0 = skinIndex.getX(vi);
            const i1 = skinIndex.getY(vi);
            const i2 = skinIndex.getZ(vi);
            const i3 = skinIndex.getW(vi);
            const w0 = skinWeight.getX(vi);
            const w1 = skinWeight.getY(vi);
            const w2 = skinWeight.getZ(vi);
            const w3 = skinWeight.getW(vi);
            let best = 0;
            let bestIdx = i0;
            if (w1 > best) { best = w1; bestIdx = i1; }
            if (w2 > best) { best = w2; bestIdx = i2; }
            if (w3 > best) { best = w3; bestIdx = i3; }
            if (bestIdx >= bones.length) continue;
            const dominantBone = bones[bestIdx];
            if (allowedBodyBones.size > 0) {
              if (!allowedBodyBones.has(dominantBone)) continue;
            } else {
              if (armBone[bestIdx]) continue;
              // Vertices weighted only to the scene root (baked hand/finger bits)
              // are not part of the torso surface.
              if (/^root$|^origin$/i.test(dominantBone.name || '')) continue;
            }
          }
          m.getVertexPosition(vi, tmp);
          tmp.applyMatrix4(m.matrixWorld);
          // Non-skinned fallback: skip vertices far from the torso axis at rest.
          if (!hasSkinInfo) {
            const rdx = tmp.x - hipsWorld.x;
            const rdz = tmp.z - hipsWorld.z;
            if (Math.sqrt(rdx * rdx + rdz * rdz) > maxTorsoRadius) continue;
          }
          const cx = Math.floor(tmp.x / BODY_SAMPLE_CELL);
          const cy = Math.floor(tmp.y / BODY_SAMPLE_CELL);
          const cz = Math.floor(tmp.z / BODY_SAMPLE_CELL);
          const key = ((cx + 512) * 2048 + (cy + 512)) * 2048 + (cz + 512);
          if (seenCells.has(key)) continue;
          seenCells.add(key);
          bodySamples.push({ mesh: m, vertex: vi });
        }
      }
    }
    this.bodySamples = bodySamples;
    this.bodySamplePos = new Float32Array(bodySamples.length * 3);
    this.bodyGrid = new Float32Array(Math.ceil(BODY_GRID_Y_MAX / BODY_GRID_Y_BIN) * BODY_GRID_ANG);

    // ---- Build particles and part metadata --------------------------------
    const particleMeshIdx: number[] = [];
    const particleVertexIdx: number[] = [];
    const particleRest: number[] = [];
    const particlePinned: number[] = [];
    const particleGravity: number[] = [];
    const particleDamping: number[] = [];
    const particleAnchor: number[] = [];
    const particleArmDriven: number[] = [];
    const particleTearDist: number[] = [];
    const particleOutClamp: number[] = [];
    const partSeeds: Array<{
      part: ClothProfilePart;
      meshLocalIndex: number;
      mesh: THREE.Mesh;
      geometry: THREE.BufferGeometry;
      offsetAttr: THREE.BufferAttribute;
      verts: Uint32Array;
      vertRest: Float32Array;
      // particle local indices (into the global particle arrays, filled below)
      pIndices: number[];
      restMinY: number;
      restMaxY: number;
      physics: FabricPhysics;
      vParticle?: Uint32Array;
      vWeight?: Float32Array;
    }> = [];

    for (const part of clothParts) {
      const mi = typeof part.mesh_index === 'number' ? part.mesh_index : -1;
      const mesh = mi >= 0 && mi < meshes.length ? meshes[mi] : undefined;
      if (!mesh) continue;
      const geometry = mesh.geometry as THREE.BufferGeometry | undefined;
      const posAttr = geometry?.attributes?.position as THREE.BufferAttribute | undefined;
      if (!geometry || !posAttr || posAttr.count === 0) continue;
      const vertexCount = posAttr.count;
      if (typeof part.vertex_count === 'number' && part.vertex_count > 0 && part.vertex_count !== vertexCount) {
        // Geometry changed since analysis — the vertex ranges would be wrong.
        console.warn(`[cloth] part ${part.id}: vertex count mismatch (${vertexCount} vs ${part.vertex_count}), skipped`);
        continue;
      }

      // Expand merged ranges to vertex indices.
      const idxList: number[] = [];
      for (const range of part.vertex_ranges) {
        if (!Array.isArray(range) || range.length !== 2) continue;
        const a = Math.max(0, range[0] | 0);
        const b = Math.min(vertexCount - 1, range[1] | 0);
        for (let v = a; v <= b; v++) idxList.push(v);
      }
      if (idxList.length < 8) continue;
      const verts = Uint32Array.from(idxList);
      const nVerts = verts.length;

      // Rest-pose world positions for the cloth vertices.
      const vertRest = new Float32Array(nVerts * 3);
      let minY = Infinity;
      let maxY = -Infinity;
      for (let j = 0; j < nVerts; j++) {
        mesh.getVertexPosition(verts[j], tmp);
        tmp.applyMatrix4(mesh.matrixWorld);
        vertRest[j * 3] = tmp.x;
        vertRest[j * 3 + 1] = tmp.y;
        vertRest[j * 3 + 2] = tmp.z;
        if (tmp.y < minY) minY = tmp.y;
        if (tmp.y > maxY) maxY = tmp.y;
      }

      // Downsample to particles with a spatial grid (one per cell).
      const target = Math.max(
        MIN_PARTICLES_PER_PART,
        Math.min(MAX_PARTICLES_PER_PART, Math.round(nVerts * 0.55)),
      );
      const sampled = sampleParticles(vertRest, nVerts, Math.min(target, nVerts));

      // Pinning: the top band (collar / waistband / shoulder band) stays
      // glued to the skeleton and suspends the rest of the garment. Sleeve
      // (arm-driven) cloth is additionally pinned right around the shoulder
      // joint so the rest of the sleeve can swing, be pinched and be torn
      // without transferring arm motion into body cloth (edges never cross
      // limb groups).
      const partHeight = Math.max(0.01, maxY - minY);
      const pinLine = maxY - Math.max(PIN_TOP_MIN, partHeight * PIN_TOP_FRACTION);
      const waistLine = hipsWorld.y + 0.03 * this.scale;
      const shoulderPts: THREE.Vector3[] = [];
      for (const bn of ['leftUpperArm', 'rightUpperArm'] as const) {
        const b = this.rawBones.get(bn);
        if (b) shoulderPts.push(b.getWorldPosition(new THREE.Vector3()));
      }
      const shoulderR = 0.105 * this.scale;
      const armFree =
        part.role === 'sleeve' || part.role === 'top' || part.role === 'dress' || part.role === 'cape';
      const isPinned = (x: number, y: number, z: number, armDriven: boolean): boolean => {
        if (armDriven) {
          // Skirts / aprons / ribbons never simulate arm-driven vertices.
          if (!armFree) return true;
          for (const sp of shoulderPts) {
            const dx = x - sp.x;
            const dy = y - sp.y;
            const dz = z - sp.z;
            if (dx * dx + dy * dy + dz * dz < shoulderR * shoulderR) return true;
          }
          return false;
        }
        if (y >= pinLine) return true;
        return false;
      };

      const basePhysics = resolveFabricPhysics(part);
      // Loose hanging garments (skirts, dresses, capes, ribbons, aprons) use
      // softer distance constraints so they drape and settle slowly instead of
      // snapping back like elastic sheets; fitted tops/sleeves keep full grip.
      const isLoose =
        part.role === 'skirt' ||
        part.role === 'dress' ||
        part.role === 'cape' ||
        part.role === 'ribbon' ||
        part.role === 'apron';
      const physics: FabricPhysics = isLoose
        ? {
            ...basePhysics,
            structK: basePhysics.structK * 0.12,
            bendK: basePhysics.bendK * 0.12,
          }
        : basePhysics;
      const pIndices: number[] = [];
      for (const local of sampled) {
        const base = particleMeshIdx.length;
        const x = vertRest[local * 3];
        const y = vertRest[local * 3 + 1];
        const z = vertRest[local * 3 + 2];
        particleMeshIdx.push(mi);
        particleVertexIdx.push(verts[local]);
        particleRest.push(x, y, z);
        const limb = vertexDriveInfo(mesh, verts[local]).limb;
        const armDriven = limb !== 0;
        const pinned = isPinned(x, y, z, armDriven) ? 1 : 0;
        particlePinned.push(pinned);
        // Limb id: 0 = torso cloth, 1 = left arm, 2 = right arm. Edges never
        // cross limb ids so opposite arms/sleeves cannot tug each other when
        // one arm is raised.
        particleArmDriven.push(limb);
        particleGravity.push(physics.gravity);
        particleDamping.push(physics.damping);
        // Fitted upper garments (tops / dress bodices) hug the torso with a
        // stronger shape anchor; sleeve cloth tracks the moving arm closely so
        // waving never leaves a lagging/oscillating sleeve. Skirts, capes and
        // ribbons keep the soft material anchor so they swing and settle freely.
        let anchor = physics.anchor;
        if (armDriven) {
          anchor = Math.max(anchor, 0.09);
          if (!pinned) this.hasFreeArmCloth = true;
        } else if (part.role === 'top' || (part.role === 'dress' && y >= waistLine)) {
          anchor = Math.max(anchor, 0.024);
        }
        particleAnchor.push(anchor);
        particleTearDist.push(physics.tearDist);
        let outClamp = Infinity;
        if (accessoryPoints.length > 0) {
          for (let a = 0; a < accessoryPoints.length; a += 3) {
            const dxa = accessoryPoints[a] - x;
            const dya = accessoryPoints[a + 1] - y;
            const dza = accessoryPoints[a + 2] - z;
            if (dxa * dxa + dya * dya + dza * dza <= ACC_GUARD_RADIUS2) {
              outClamp = GUARD_MAX_OUTWARD;
              break;
            }
          }
        }
        particleOutClamp.push(outClamp);
        pIndices.push(base);
      }
      if (pIndices.length === 0) continue;
      partSeeds.push({
        part,
        meshLocalIndex: meshes.indexOf(mesh),
        mesh,
        geometry,
        offsetAttr: ensureOffsetAttribute(geometry, vertexCount),
        verts,
        vertRest,
        pIndices,
        restMinY: minY,
        restMaxY: maxY,
        physics,
      });
    }

    this.particleCount = particleMeshIdx.length;
    this.particleMesh = Int16Array.from(particleMeshIdx);
    this.particleVert = Uint32Array.from(particleVertexIdx);
    this.rest = Float32Array.from(particleRest);
    this.pos = Float32Array.from(particleRest);
    this.prev = Float32Array.from(particleRest);
    this.skinned = Float32Array.from(particleRest);
    this.pinned = Uint8Array.from(particlePinned);
    this.pGravity = Float32Array.from(particleGravity);
    this.pDamping = Float32Array.from(particleDamping);
    this.pAnchor = Float32Array.from(particleAnchor);
    this.pArmDriven = Uint8Array.from(particleArmDriven);
    this.pTearDist = Float32Array.from(particleTearDist);
    this.pOutClamp = Float32Array.from(particleOutClamp);
    // Hidden inner-layer particles (rest geometry well inside the body) must
    // not be ejected by the body profile; let them follow anchors/edges.
    if (this.bodySamples.length > 0 && particleRest.length > 0) {
      const restSamplePos = new Float32Array(bodySamples.length * 3);
      for (let i = 0; i < bodySamples.length; i++) {
        const s = bodySamples[i];
        s.mesh.getVertexPosition(s.vertex, tmp);
        tmp.applyMatrix4(s.mesh.matrixWorld);
        restSamplePos[i * 3] = tmp.x;
        restSamplePos[i * 3 + 1] = tmp.y;
        restSamplePos[i * 3 + 2] = tmp.z;
      }
      const restGrid = new Float32Array(Math.ceil(BODY_GRID_Y_MAX / BODY_GRID_Y_BIN) * BODY_GRID_ANG);
      fillBodyProfile(hipsWorld.x, hipsWorld.z, restSamplePos, restGrid);
      const active = new Uint8Array(particleRest.length / 3);
      for (let i = 0; i < active.length; i++) {
        const i3 = i * 3;
        const x = particleRest[i3];
        const y = particleRest[i3 + 1];
        const z = particleRest[i3 + 2];
        const r = Math.hypot(x - hipsWorld.x, z - hipsWorld.z);
        const bodyR = sampleBodyProfile(restGrid, hipsWorld.x, hipsWorld.z, x, y, z);
        active[i] = bodyR > 0.02 && r < bodyR - BODY_INNER_LAYER_MARGIN ? 0 : 1;
      }
      this.pBodyActive = active;
    } else {
      this.pBodyActive = new Uint8Array(particleRest.length / 3).fill(1);
    }
    this.dead = new Uint8Array(this.particleCount);
    const particlePartArr: number[] = new Array(this.particleCount).fill(0);
    partSeeds.forEach((seed, si) => {
      for (const pi of seed.pIndices) particlePartArr[pi] = si;
    });
    this.particlePart = Uint16Array.from(particlePartArr);
    this.edges = { a: new Uint32Array(0), b: new Uint32Array(0), rest: new Float32Array(0), k: new Float32Array(0) };

    if (this.particleCount === 0) {
      this.edges = {
        a: new Uint32Array(0),
        b: new Uint32Array(0),
        rest: new Float32Array(0),
        k: new Float32Array(0),
      };
      return;
    }

    // ---- Per-vertex weights from nearest particles (needed for mesh edges) --
    for (const seed of partSeeds) {
      const nVerts = seed.verts.length;
      const vParticle = new Uint32Array(nVerts * 4);
      const vWeight = new Float32Array(nVerts * 4);
      assignWeights(seed.vertRest, nVerts, this.rest, seed.pIndices, vParticle, vWeight);
      seed.vParticle = vParticle;
      seed.vWeight = vWeight;
    }

    // ---- Distance constraints between neighbouring particles --------------
    this.edges = buildNeighborEdges(
      this.rest,
      this.pinned,
      this.pArmDriven,
      this.particleCount,
      partSeeds.map((s) => ({
        start: s.pIndices[0],
        len: s.pIndices.length,
        structK: s.physics.structK,
        bendK: s.physics.bendK,
      })),
    );

    // ---- Per-vertex weights from nearest particles + material patches ------
    for (const seed of partSeeds) {
      const nVerts = seed.verts.length;
      const vParticle = seed.vParticle!;
      const vWeight = seed.vWeight!;

      // Patch all materials on this mesh (base + MToon outline etc.).
      const mats = Array.isArray(seed.mesh.material) ? seed.mesh.material : [seed.mesh.material];
      for (const m of mats) {
        if (m) patchMaterialForCloth(m);
      }
      const invMatrix = new THREE.Matrix3().setFromMatrix4(seed.mesh.matrixWorld).invert();
      const partVertSet = new Set<number>();
      for (let k = 0; k < seed.verts.length; k++) partVertSet.add(seed.verts[k]);
      const initialTris = Math.max(1, countPartTriangles(seed.geometry, partVertSet));
      this.parts.push({
        role: seed.part.role,
        pin: seed.part.pin,
        meshIndex: seed.meshLocalIndex,
        vertexIndices: seed.verts,
        vParticle,
        vWeight,
        offsetAttr: seed.offsetAttr,
        invMatrix,
        key: String(this.parts.length),
        label: '',
        fabric: String(seed.part.fabric || 'other'),
        initialTris,
        remainingTris: initialTris,
      });
    }

    // Human-readable garment labels (duplicate roles get numbered: 飘带1/飘带2).
    const roleCounts = new Map<string, number>();
    for (const part of this.parts) roleCounts.set(part.role, (roleCounts.get(part.role) || 0) + 1);
    const roleSeen = new Map<string, number>();
    for (let i = 0; i < this.parts.length; i++) {
      const part = this.parts[i];
      const base = CLOTH_ROLE_LABELS[part.role] || '布料';
      let label = base;
      if ((roleCounts.get(part.role) || 0) > 1) {
        const n = (roleSeen.get(part.role) || 0) + 1;
        roleSeen.set(part.role, n);
        label = `${base}${n}`;
      }
      part.key = String(i);
      part.label = label;
    }

    // ---- Settle the cloth before the first visible frame -------------------
    for (let i = 0; i < WARMUP_STEPS; i++) {
      this.simulateStep(1 / 60, null);
    }
    for (let i = 0; i < this.particleCount * 3; i++) this.prev[i] = this.pos[i];
    this.writeOffsets();
  }

  get active(): boolean {
    return this.particleCount > 0 && this.parts.length > 0 && !this.disposed;
  }

  get grabbing(): boolean {
    return this.grabActive && !this.tearPending;
  }

  /** Copy the current pinch center (world space) into `out`. */
  getGrabCenter(out: THREE.Vector3): THREE.Vector3 {
    return out.copy(this.grabCenter);
  }

  /**
   * Pinch the soft cloth nearest to a world-space point (used by the mouse
   * press probe). Returns false when no free cloth particle is close enough.
   */
  beginGrab(point: THREE.Vector3, radius = 0.15): boolean {
    if (!this.active) return false;
    if (this.grabActive) this.endGrab();
    const pos = this.pos;
    const N = this.particleCount;
    const r2 = radius * radius;
    let nearest = -1;
    let bestD2 = r2;
    for (let i = 0; i < N; i++) {
      if (this.pinned[i]) continue;
      const dx = pos[i * 3] - point.x;
      const dy = pos[i * 3 + 1] - point.y;
      const dz = pos[i * 3 + 2] - point.z;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < bestD2) {
        bestD2 = d2;
        nearest = i;
      }
    }
    if (nearest < 0) return false;
    this.tmpV.set(pos[nearest * 3], pos[nearest * 3 + 1], pos[nearest * 3 + 2]);
    return this.startGrabAt(this.tmpV);
  }

  /**
   * Pinch the first free cloth particle hit by a camera ray (closest to the
   * camera along the ray, within a small screen-space tube). `maxT` can limit
   * how far behind a body-proxy hit the grab may look.
   */
  beginGrabRay(origin: THREE.Vector3, dir: THREE.Vector3, maxT = Infinity): boolean {
    if (!this.active) return false;
    if (this.grabActive) this.endGrab();
    const pos = this.pos;
    const N = this.particleCount;
    const RAY_R2 = 0.045 * 0.045;
    let best = -1;
    let bestT = Infinity;
    for (let i = 0; i < N; i++) {
      if (this.pinned[i]) continue;
      const px = pos[i * 3] - origin.x;
      const py = pos[i * 3 + 1] - origin.y;
      const pz = pos[i * 3 + 2] - origin.z;
      const t = px * dir.x + py * dir.y + pz * dir.z;
      if (t <= 0 || t > maxT || t >= bestT) continue;
      const d2 = px * px + py * py + pz * pz - t * t;
      if (d2 <= RAY_R2) {
        best = i;
        bestT = t;
      }
    }
    if (best < 0) return false;
    this.tmpV.set(pos[best * 3], pos[best * 3 + 1], pos[best * 3 + 2]);
    return this.startGrabAt(this.tmpV);
  }

  /** Move the pinch target (world space, clamped near the grab origin). */
  moveGrab(target: THREE.Vector3): void {
    if (!this.grabActive) return;
    const MAX_GRAB_MOVE = 0.55;
    const dx = target.x - this.grabOrigin.x;
    const dy = target.y - this.grabOrigin.y;
    const dz = target.z - this.grabOrigin.z;
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (d >= this.grabTearDist) {
      // Pulled past the fabric's tear limit: shred the pinched patch next tick.
      this.tearPending = true;
      this.tearTarget.copy(target);
      return;
    }
    if (d > MAX_GRAB_MOVE) {
      const s = MAX_GRAB_MOVE / d;
      this.grabCenter.set(this.grabOrigin.x + dx * s, this.grabOrigin.y + dy * s, this.grabOrigin.z + dz * s);
    } else {
      this.grabCenter.copy(target);
    }
  }

  endGrab(): void {
    this.grabActive = false;
    this.tearPending = false;
  }

  private startGrabAt(center: THREE.Vector3): boolean {
    const GRAB_R = 0.075;
    const MAX_GRAB = 18;
    const pos = this.pos;
    const N = this.particleCount;
    const found: Array<{ i: number; d: number }> = [];
    for (let i = 0; i < N; i++) {
      if (this.pinned[i]) continue;
      const dx = pos[i * 3] - center.x;
      const dy = pos[i * 3 + 1] - center.y;
      const dz = pos[i * 3 + 2] - center.z;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 <= GRAB_R * GRAB_R) found.push({ i, d: Math.sqrt(d2) });
    }
    if (found.length === 0) return false;
    found.sort((a, b) => a.d - b.d);
    const take = Math.min(MAX_GRAB, found.length);
    this.grabParticles = new Int32Array(take);
    this.grabOffsets = new Float32Array(take * 3);
    this.grabWeights = new Float32Array(take);
    for (let k = 0; k < take; k++) {
      const i = found[k].i;
      this.grabParticles[k] = i;
      this.grabOffsets[k * 3] = pos[i * 3] - center.x;
      this.grabOffsets[k * 3 + 1] = pos[i * 3 + 1] - center.y;
      this.grabOffsets[k * 3 + 2] = pos[i * 3 + 2] - center.z;
      this.grabWeights[k] = 1 - 0.45 * Math.min(1, found[k].d / GRAB_R);
    }
    this.grabCenter.copy(center);
    this.grabOrigin.copy(center);
    this.grabTearDist = this.pTearDist[found[0].i] || 0.2;
    this.tearPending = false;
    this.grabActive = true;
    return true;
  }

  /** Advance the simulation and push the resulting offsets to the meshes. */
  update(dt: number, probes: ClothProbe[] | null): void {
    if (!this.active) return;
    const step = Math.max(1 / 240, Math.min(0.05, dt));
    this.time += step;
    this.simulateStep(step, probes && probes.length ? probes : null);
    if (this.tearPending) {
      this.tearPending = false;
      this.tearGrab();
    }
    this.writeOffsets();
    this.updateShards(step);
  }

  /** Current integrity (0..1) of every garment part, keyed/labelled for context. */
  getClothIntegrity(): ClothPartInfo[] {
    return this.parts.map((p) => ({
      key: p.key,
      label: p.label,
      role: p.role,
      fabric: p.fabric,
      integrity:
        p.initialTris > 0 ? Math.max(0, Math.min(1, p.remainingTris / p.initialTris)) : 1,
    }));
  }

  stats(): { particles: number; parts: number; maxOffset: number } {
    let maxOffset = 0;
    for (let i = 0; i < this.particleCount; i++) {
      if (this.dead[i]) continue;
      const dx = this.pos[i * 3] - this.skinned[i * 3];
      const dy = this.pos[i * 3 + 1] - this.skinned[i * 3 + 1];
      const dz = this.pos[i * 3 + 2] - this.skinned[i * 3 + 2];
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (d > maxOffset) maxOffset = d;
    }
    return { particles: this.particleCount, parts: this.parts.length, maxOffset };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    // Zero the offsets so a disposed simulation leaves the mesh untouched.
    for (const part of this.parts) {
      const arr = part.offsetAttr.array as Float32Array;
      arr.fill(0);
      part.offsetAttr.needsUpdate = true;
    }
    this.parts = [];
    this.particleCount = 0;
    this.grabActive = false;
    this.tearPending = false;
    for (const shard of this.shards) {
      shard.mesh.removeFromParent();
      shard.mesh.geometry.dispose();
    }
    this.shards = [];
  }

  // -------------------------------------------------------------------------
  private particleWorldPositions(): void {
    const v = this.tmpV;
    const sk = this.skinned;
    for (let i = 0; i < this.particleCount; i++) {
      if (this.dead[i]) continue;
      const mesh = this.meshList[this.particleMesh[i]];
      mesh.getVertexPosition(this.particleVert[i], v);
      v.applyMatrix4(mesh.matrixWorld);
      sk[i * 3] = v.x;
      sk[i * 3 + 1] = v.y;
      sk[i * 3 + 2] = v.z;
    }
  }

  private updateColliders(): void {
    const tmp = new THREE.Vector3();
    const c = this.colliders;
    let n = 0;
    const add = (boneA: BodyBoneName, boneB: BodyBoneName | null, radius: number) => {
      const a = this.rawBones.get(boneA);
      if (!a) return;
      a.getWorldPosition(tmp);
      const b = boneB ? this.rawBones.get(boneB) : null;
      if (n >= c.r.length) return;
      c.ax[n] = tmp.x;
      c.ay[n] = tmp.y;
      c.az[n] = tmp.z;
      if (b) {
        b.getWorldPosition(tmp);
        c.bx[n] = tmp.x;
        c.by[n] = tmp.y;
        c.bz[n] = tmp.z;
      } else {
        c.bx[n] = c.ax[n];
        c.by[n] = c.ay[n];
        c.bz[n] = c.az[n];
      }
      c.r[n] = radius * this.scale;
      n++;
    };
    add('hips', null, 0.112);
    // When sampled body skin is available the radial body profile guards the
    // torso more accurately than fat capsules (which inflated fitted tops and
    // pushed collars upward). Keep torso capsules only as a fallback.
    if (this.bodySamples.length === 0) {
      add('spine', 'chest', 0.1);
      add('chest', 'neck', 0.095);
    }
    add('leftUpperLeg', 'leftLowerLeg', 0.068);
    add('leftLowerLeg', 'leftFoot', 0.05);
    add('rightUpperLeg', 'rightLowerLeg', 0.068);
    add('rightLowerLeg', 'rightFoot', 0.05);
    c.bodyN = n;
    // Arm capsules: collided with by sleeve/arm-driven cloth only, so hanging
    // arms resting against the torso never eject body cloth (or vice versa).
    add('leftUpperArm', 'leftLowerArm', 0.046);
    add('leftLowerArm', 'leftHand', 0.036);
    add('rightUpperArm', 'rightLowerArm', 0.046);
    add('rightLowerArm', 'rightHand', 0.036);
    c.n = n;
  }

  /** Rebuild the radial body profile (max body radius per y/angle bin). */
  private updateBodyGrid(): void {
    const c = this.colliders;
    const grid = this.bodyGrid;
    grid.fill(0);
    if (this.bodySamples.length === 0 || c.n === 0) return;
    const axisX = c.ax[0];
    const axisZ = c.az[0];
    const v = this.tmpV;
    const samplePos = this.bodySamplePos;
    for (let i = 0; i < this.bodySamples.length; i++) {
      const s = this.bodySamples[i];
      s.mesh.getVertexPosition(s.vertex, v);
      v.applyMatrix4(s.mesh.matrixWorld);
      const i3 = i * 3;
      samplePos[i3] = v.x;
      samplePos[i3 + 1] = v.y;
      samplePos[i3 + 2] = v.z;
    }
    fillBodyProfile(axisX, axisZ, samplePos, grid);
  }

  private simulateStep(dt: number, probes: ClothProbe[] | null): void {
    if (this.particleCount === 0) return;
    this.particleWorldPositions();
    this.updateColliders();
    this.updateBodyGrid();

    const h = dt / SUBSTEPS;
    const h2 = h * h;
    const N = this.particleCount;
    const pos = this.pos;
    const prev = this.prev;
    const sk = this.skinned;
    const rest = this.rest;
    const pinned = this.pinned;
    const dead = this.dead;
    const gravArr = this.pGravity;
    const dampArr = this.pDamping;
    const anchorArr = this.pAnchor;
    const armArr = this.pArmDriven;
    const outClampArr = this.pOutClamp;

    for (let sub = 0; sub < SUBSTEPS; sub++) {
      // Verlet integration.
      for (let i = 0; i < N; i++) {
        if (dead[i]) continue;
        const i3 = i * 3;
        if (pinned[i]) {
          pos[i3] = sk[i3];
          pos[i3 + 1] = sk[i3 + 1];
          pos[i3 + 2] = sk[i3 + 2];
          prev[i3] = sk[i3];
          prev[i3 + 1] = sk[i3 + 1];
          prev[i3 + 2] = sk[i3 + 2];
          continue;
        }
        const damp = dampArr[i];
        let vx = (pos[i3] - prev[i3]) * damp;
        let vy = (pos[i3 + 1] - prev[i3 + 1]) * damp;
        let vz = (pos[i3 + 2] - prev[i3 + 2]) * damp;
        // Cap velocity (~3.5 m/s) so releasing a fast drag can never fling the cloth.
        const maxStep = MAX_VELOCITY * h;
        const sp2 = vx * vx + vy * vy + vz * vz;
        if (sp2 > maxStep * maxStep) {
          const sc = maxStep / Math.sqrt(sp2);
          vx *= sc;
          vy *= sc;
          vz *= sc;
        }
        // Sleep tiny residual velocities so idle cloth settles instead of
        // trembling forever (the pinch grab is position-driven and unaffected).
        const sp = Math.sqrt(sp2);
        if (sp < 0.00012) {
          vx = 0;
          vy = 0;
          vz = 0;
        }
        prev[i3] = pos[i3];
        prev[i3 + 1] = pos[i3 + 1];
        prev[i3 + 2] = pos[i3 + 2];
        pos[i3] += vx;
        pos[i3 + 1] += vy + gravArr[i] * h2;
        pos[i3 + 2] += vz;
      }

      for (let iter = 0; iter < ITERATIONS; iter++) {
        // Soft spring toward the skinned pose (keeps cloth riding the body).
        for (let i = 0; i < N; i++) {
          if (dead[i]) continue;
          const i3 = i * 3;
          if (pinned[i]) continue;
          const dx = sk[i3] - pos[i3];
          const dy = sk[i3 + 1] - pos[i3 + 1];
          const dz = sk[i3 + 2] - pos[i3 + 2];
          // Shape-memory anchor that yields under large deformation for loose
          // cloth (skirts, capes, ribbons): it holds the drape near the body
          // while a pinch/pull relaxes it so cloth lifts and falls back
          // naturally instead of snapping like rubber. Fitted bodices and
          // sleeve cloth (stronger base anchors >= 0.02) keep full stiffness
          // so they track the torso / moving arms without lagging or bouncing.
          const d2 = dx * dx + dy * dy + dz * dz;
          const baseAnchor = anchorArr[i];
          // Loose cloth keeps full shape memory near rest (< 2.5 cm) but yields
          // strongly once pulled further, so it drapes and settles back under
          // gravity instead of snapping back like an elastic sheet.
          const falloff =
            baseAnchor >= 0.02 || d2 <= 0.0009 ? 1 : Math.max(0.12, 0.03 / Math.sqrt(d2));
          const anchor = baseAnchor * falloff;
          pos[i3] += dx * anchor;
          pos[i3 + 1] += dy * anchor;
          pos[i3 + 2] += dz * anchor;
        }

        // Mouse pinch: the grabbed cluster follows the cursor target while
        // distance constraints pull the rest of the cloth along with it.
        if (this.grabActive) {
          const gp = this.grabParticles;
          const go = this.grabOffsets;
          const gw = this.grabWeights;
          const cx = this.grabCenter.x;
          const cy = this.grabCenter.y;
          const cz = this.grabCenter.z;
          for (let k = 0; k < gp.length; k++) {
            const i3 = gp[k] * 3;
            const k3 = k * 3;
            const w = 0.6 * gw[k];
            pos[i3] += (cx + go[k3] - pos[i3]) * w;
            pos[i3 + 1] += (cy + go[k3 + 1] - pos[i3 + 1]) * w;
            pos[i3 + 2] += (cz + go[k3 + 2] - pos[i3 + 2]) * w;
          }
        }

        // Distance constraints.
        const { a, b, rest: eRest, k } = this.edges;
        for (let e = 0; e < a.length; e++) {
          const ia = a[e];
          const ib = b[e];
          if (dead[ia] || dead[ib]) continue;
          const iwA = pinned[ia] ? 0 : 1;
          const iwB = pinned[ib] ? 0 : 1;
          const wSum = iwA + iwB;
          if (wSum === 0) continue;
          const ia3 = ia * 3;
          const ib3 = ib * 3;
          let dx = pos[ib3] - pos[ia3];
          let dy = pos[ib3 + 1] - pos[ia3 + 1];
          let dz = pos[ib3 + 2] - pos[ia3 + 2];
          const d2 = dx * dx + dy * dy + dz * dz;
          if (d2 < 1e-10) continue;
          const d = Math.sqrt(d2);
          const diff = ((d - eRest[e]) / d) * k[e];
          if (iwA) {
            const wa = diff * (iwA / wSum);
            pos[ia3] += dx * wa;
            pos[ia3 + 1] += dy * wa;
            pos[ia3 + 2] += dz * wa;
          }
          if (iwB) {
            const wb = diff * (iwB / wSum);
            pos[ib3] -= dx * wb;
            pos[ib3 + 1] -= dy * wb;
            pos[ib3 + 2] -= dz * wb;
          }
        }

        // Body capsule collisions.
        const c = this.colliders;
        for (let i = 0; i < N; i++) {
          if (pinned[i] || dead[i]) continue;
          // Sleeve/arm cloth hugs the arm surface (it is anchored to the arm
          // skin itself), so capsule collision is skipped to avoid fighting
          // the anchor; body cloth collides with the body colliders only.
          if (armArr[i]) continue;
          const i3 = i * 3;
          let px = pos[i3];
          let py = pos[i3 + 1];
          let pz = pos[i3 + 2];
          let hit = false;
          for (let ci = 0; ci < c.bodyN; ci++) {
            const abx = c.bx[ci] - c.ax[ci];
            const aby = c.by[ci] - c.ay[ci];
            const abz = c.bz[ci] - c.az[ci];
            const apx = px - c.ax[ci];
            const apy = py - c.ay[ci];
            const apz = pz - c.az[ci];
            const ab2 = abx * abx + aby * aby + abz * abz;
            let t = ab2 > 1e-9 ? (apx * abx + apy * aby + apz * abz) / ab2 : 0;
            if (t < 0) t = 0;
            else if (t > 1) t = 1;
            const cx = c.ax[ci] + abx * t;
            const cy = c.ay[ci] + aby * t;
            const cz = c.az[ci] + abz * t;
            let dx = px - cx;
            let dy = py - cy;
            let dz = pz - cz;
            const r = c.r[ci];
            const d2 = dx * dx + dy * dy + dz * dz;
            if (d2 < r * r) {
              let d = Math.sqrt(d2);
              if (d < 1e-5) {
                dx = 0;
                dy = 0;
                dz = 1;
                d = 1e-5;
              }
              const push = (r - d) / d;
              px += dx * push;
              py += dy * push;
              pz += dz * push;
              hit = true;
            }
          }
          if (hit) {
            pos[i3] = px;
            pos[i3 + 1] = py;
            pos[i3 + 2] = pz;
            // Inelastic contact: kill the bounce velocity completely. With a
            // soft anchor, cloth resting on the legs would otherwise pump
            // energy every frame (gravity in, collision out) and jitter on its
            // own; absorbing the impulse leaves only friction/sliding.
            prev[i3] = px;
            prev[i3 + 1] = py;
            prev[i3 + 2] = pz;
          }
        }

        // Body-skin guard. When sampled body skin is available, keep outer
        // garment particles outside the actual body radial profile (+ small
        // clearance) around the hips axis: loose garments can then drape/hang
        // inward instead of being frozen to their flared skinned shape, while
        // skin can never poke through fitted cloth. Guarded particles (near
        // accessories) also clamp to at most the skinned garment radius so
        // they never bulge over bows. If no skin samples exist, fall back to
        // the old skinned-surface clamp.
        if (c.n > 0) {
          const axisX = c.ax[0];
          const axisZ = c.az[0];
          const hasBodyGrid = this.bodySamples.length > 0;
          const grid = this.bodyGrid;
          const bodyActive = this.pBodyActive;
          for (let i = 0; i < N; i++) {
            if (dead[i] || pinned[i]) continue;
            const i3 = i * 3;
            const sx = sk[i3];
            const sz = sk[i3 + 2];
            const ax = sx - axisX;
            const az = sz - axisZ;
            const rr = Math.sqrt(ax * ax + az * az);
            if (rr > 1e-4) {
              const dirx = ax / rr;
              const dirz = az / rr;
              let rel = (pos[i3] - sx) * dirx + (pos[i3 + 2] - sz) * dirz;
              const maxOut = outClampArr[i];
              if (Number.isFinite(maxOut) && rel > maxOut) {
                const back = rel - maxOut;
                pos[i3] -= dirx * back;
                pos[i3 + 2] -= dirz * back;
                prev[i3] -= dirx * back;
                prev[i3 + 2] -= dirz * back;
                rel = maxOut;
              }
              if (!hasBodyGrid && rel < OUTWARD_SKIN_MARGIN) {
                const push = OUTWARD_SKIN_MARGIN - rel;
                pos[i3] += dirx * push;
                pos[i3 + 2] += dirz * push;
                prev[i3] += dirx * push;
                prev[i3 + 2] += dirz * push;
              }
            }
            if (hasBodyGrid && !armArr[i] && bodyActive[i]) {
              const px = pos[i3];
              const py = pos[i3 + 1];
              const pz = pos[i3 + 2];
              const dx = px - axisX;
              const dz = pz - axisZ;
              const rp = Math.sqrt(dx * dx + dz * dz);
              if (rp < 1e-4) continue;
              const bodyR = sampleBodyProfile(grid, axisX, axisZ, px, py, pz);
              const minR = bodyR + BODY_CLEARANCE;
              if (bodyR > 0 && rp < minR) {
                const push = minR - rp;
                const dirx = dx / rp;
                const dirz = dz / rp;
                pos[i3] += dirx * push;
                pos[i3 + 2] += dirz * push;
                prev[i3] += dirx * push;
                prev[i3 + 2] += dirz * push;
              }
            }
          }
        }

        // Interaction probes: virtual hands / mouse push the cloth.
        if (probes) {
          for (const probe of probes) {
            const pts = probe.points;
            const vx = probe.vel.x * h * PROBE_DRAG;
            const vy = probe.vel.y * h * PROBE_DRAG;
            const vz = probe.vel.z * h * PROBE_DRAG;
            for (let i = 0; i < N; i++) {
              if (pinned[i] || dead[i]) continue;
              const i3 = i * 3;
              let px = pos[i3];
              let py = pos[i3 + 1];
              let pz = pos[i3 + 2];
              let hit = false;
              for (const pt of pts) {
                const dx = px - pt.x;
                const dy = py - pt.y;
                const dz = pz - pt.z;
                const d2 = dx * dx + dy * dy + dz * dz;
                if (d2 < PROBE_RADIUS * PROBE_RADIUS) {
                  let d = Math.sqrt(d2);
                  if (d < 1e-5) {
                    d = 1e-5;
                    px += PROBE_RADIUS;
                  } else {
                    const push = (PROBE_RADIUS - d) / d;
                    px += dx * push;
                    py += dy * push;
                    pz += dz * push;
                  }
                  px += vx;
                  py += vy;
                  pz += vz;
                  hit = true;
                }
              }
              if (hit) {
                pos[i3] = px;
                pos[i3 + 1] = py;
                pos[i3 + 2] = pz;
                // Let the hand impart momentum without injecting noise.
                prev[i3] += (px - prev[i3]) * 0.25;
                prev[i3 + 1] += (py - prev[i3 + 1]) * 0.25;
                prev[i3 + 2] += (pz - prev[i3 + 2]) * 0.25;
              }
            }
          }
        }
      }

      // Clamp runaway particles to a sane distance from their rest pose so a
      // bad collision/timing hiccup can never explode the mesh.
      for (let i = 0; i < N; i++) {
        if (dead[i]) continue;
        const i3 = i * 3;
        const dx = pos[i3] - rest[i3];
        const dy = pos[i3 + 1] - rest[i3 + 1];
        const dz = pos[i3 + 2] - rest[i3 + 2];
        const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
        if (d > 1.2) {
          const s = 1.2 / d;
          pos[i3] = rest[i3] + dx * s;
          pos[i3 + 1] = rest[i3 + 1] + dy * s;
          pos[i3 + 2] = rest[i3 + 2] + dz * s;
        }
      }
    }
  }

  /**
   * Rip the pinched patch off the garment: remove every triangle touching the
   * grabbed area from the original geometry (leaving a hole), spawn a few
   * tumbling cloth shards that fly out with the pull direction, and retire the
   * torn particles from the simulation.
   */
  private tearGrab(): void {
    if (this.grabParticles.length === 0) {
      this.endGrab();
      return;
    }
    const seedParticle = this.grabParticles[0];
    const partIdx = this.particlePart[seedParticle];
    const part = this.parts[partIdx];
    if (!part) {
      this.endGrab();
      return;
    }
    const meshIdx = this.particleMesh[seedParticle];
    const mesh = this.meshList[meshIdx];
    if (!mesh) {
      this.endGrab();
      return;
    }
    const geometry = mesh.geometry as THREE.BufferGeometry;
    const posAttr = geometry.attributes.position as THREE.BufferAttribute | undefined;
    if (!geometry || !posAttr) {
      this.endGrab();
      return;
    }
    const vertexCount = posAttr.count;
    const nPartVerts = part.vertexIndices.length;
    const center = this.tmpV.copy(this.grabCenter);

    // Current world positions of the part's vertices (skinned + cloth offset).
    const worldPos = new Float32Array(vertexCount * 3);
    const tv = new THREE.Vector3();
    const pos = this.pos;
    const sk = this.skinned;
    for (let j = 0; j < nPartVerts; j++) {
      const vi = part.vertexIndices[j];
      mesh.getVertexPosition(vi, tv);
      tv.applyMatrix4(mesh.matrixWorld);
      let ox = 0;
      let oy = 0;
      let oz = 0;
      let wsum = 0;
      const j4 = j * 4;
      for (let k = 0; k < 4; k++) {
        const p = part.vParticle[j4 + k];
        const w = part.vWeight[j4 + k];
        if (w <= 0 || this.dead[p]) continue;
        const p3 = p * 3;
        ox += (pos[p3] - sk[p3]) * w;
        oy += (pos[p3 + 1] - sk[p3 + 1]) * w;
        oz += (pos[p3 + 2] - sk[p3 + 2]) * w;
        wsum += w;
      }
      if (wsum > 1e-4) {
        ox /= wsum;
        oy /= wsum;
        oz /= wsum;
      }
      worldPos[vi * 3] = tv.x + ox;
      worldPos[vi * 3 + 1] = tv.y + oy;
      worldPos[vi * 3 + 2] = tv.z + oz;
    }

    // Torn vertex set: all part vertices close to the pinch centre.
    const torn = new Set<number>();
    const r2 = TEAR_RADIUS * TEAR_RADIUS;
    for (let j = 0; j < nPartVerts; j++) {
      const vi = part.vertexIndices[j];
      const dx = worldPos[vi * 3] - center.x;
      const dy = worldPos[vi * 3 + 1] - center.y;
      const dz = worldPos[vi * 3 + 2] - center.z;
      if (dx * dx + dy * dy + dz * dz <= r2) torn.add(vi);
    }
    if (torn.size === 0) {
      for (let k = 0; k < this.grabParticles.length; k++) torn.add(this.particleVert[this.grabParticles[k]]);
    }

    // Collect unique geometry triangles (material groups may reference the
    // same index range several times, e.g. base + outline MToon materials).
    const idxAttr = geometry.index;
    const rawTriCount = Math.floor((idxAttr ? idxAttr.count : vertexCount) / 3);
    const getIdx = (k: number): number => (idxAttr ? idxAttr.getX(k) : k);
    const seenTri = new Set<string>();
    const uniqueTris: number[] = [];
    for (let t = 0; t < rawTriCount; t++) {
      const a = getIdx(t * 3);
      const b = getIdx(t * 3 + 1);
      const c = getIdx(t * 3 + 2);
      const key = triKey(a, b, c);
      if (seenTri.has(key)) continue;
      seenTri.add(key);
      uniqueTris.push(a, b, c);
    }
    const uniqueCount = uniqueTris.length / 3;
    const tornTris: number[] = [];
    const keptTris: number[] = [];
    for (let t = 0; t < uniqueCount; t++) {
      const a = uniqueTris[t * 3];
      const b = uniqueTris[t * 3 + 1];
      const c = uniqueTris[t * 3 + 2];
      if (torn.has(a) || torn.has(b) || torn.has(c)) tornTris.push(a, b, c);
      else keptTris.push(a, b, c);
    }
    if (tornTris.length === 0) {
      this.endGrab();
      return;
    }

    // Rebuild the index as unique kept triangles; keep every material slot
    // (base + MToon outline etc.) rendering the full kept range.
    const hadGroups = geometry.groups.length > 0;
    const matSlots: number[] = [];
    for (const g of geometry.groups) {
      const mi = g.materialIndex ?? 0;
      if (!matSlots.includes(mi)) matSlots.push(mi);
    }
    geometry.setIndex(new THREE.BufferAttribute(Uint32Array.from(keptTris), 1));
    geometry.index!.needsUpdate = true;
    geometry.clearGroups();
    if (hadGroups && keptTris.length > 0) {
      for (const mi of matSlots) geometry.addGroup(0, keptTris.length, mi);
    }

    // Build flying shards from the removed triangles.
    const mats = (Array.isArray(mesh.material) ? mesh.material : [mesh.material]).filter(Boolean) as THREE.Material[];
    let baseMat = mats[0];
    for (const m of mats) {
      if (m.name && !/outline/i.test(m.name)) {
        baseMat = m;
        break;
      }
    }
    const uvAttr = geometry.attributes.uv as THREE.BufferAttribute | undefined;
    const normalAttr = geometry.attributes.normal as THREE.BufferAttribute | undefined;
    const nTris = tornTris.length / 3;
    const shardCount = Math.max(1, Math.min(3, Math.floor(nTris / 8) + 1));
    const groups: number[][] = Array.from({ length: shardCount }, () => []);
    for (let t = 0; t < nTris; t++) {
      groups[Math.floor(Math.random() * shardCount)].push(t);
    }
    let root: THREE.Object3D = mesh;
    while (root.parent) root = root.parent;
    const pullX = center.x - this.grabOrigin.x;
    const pullY = center.y - this.grabOrigin.y;
    const pullZ = center.z - this.grabOrigin.z;
    const pullLen = Math.hypot(pullX, pullY, pullZ) || 1;
    // Torn scraps fly out, then drop promptly under gravity instead of hanging
    // in mid-air (with a short shrink-out before removal).
    const gravity = Math.max(-11, (this.pGravity[seedParticle] || -5) * 1.3);
    for (const g of groups) {
      if (g.length === 0) continue;
      const posArr: number[] = [];
      const uvArr: number[] = [];
      const normArr: number[] = [];
      let cx = 0;
      let cy = 0;
      let cz = 0;
      let vCount = 0;
      for (const t of g) {
        const a = tornTris[t * 3];
        const b = tornTris[t * 3 + 1];
        const c = tornTris[t * 3 + 2];
        const tri = [a, b, c];
        // Face normal fallback when the geometry has no normal attribute.
        const ax = worldPos[a * 3];
        const ay = worldPos[a * 3 + 1];
        const az = worldPos[a * 3 + 2];
        const e1x = worldPos[b * 3] - ax;
        const e1y = worldPos[b * 3 + 1] - ay;
        const e1z = worldPos[b * 3 + 2] - az;
        const e2x = worldPos[c * 3] - ax;
        const e2y = worldPos[c * 3 + 1] - ay;
        const e2z = worldPos[c * 3 + 2] - az;
        let fnx = e1y * e2z - e1z * e2y;
        let fny = e1z * e2x - e1x * e2z;
        let fnz = e1x * e2y - e1y * e2x;
        const fl = Math.hypot(fnx, fny, fnz) || 1;
        fnx /= fl;
        fny /= fl;
        fnz /= fl;
        for (const vi of tri) {
          const x = worldPos[vi * 3];
          const y = worldPos[vi * 3 + 1];
          const z = worldPos[vi * 3 + 2];
          posArr.push(x, y, z);
          cx += x;
          cy += y;
          cz += z;
          vCount++;
          if (uvAttr) uvArr.push(uvAttr.getX(vi), uvAttr.getY(vi));
          if (normalAttr) normArr.push(normalAttr.getX(vi), normalAttr.getY(vi), normalAttr.getZ(vi));
          else normArr.push(fnx, fny, fnz);
        }
      }
      cx /= vCount;
      cy /= vCount;
      cz /= vCount;
      for (let k = 0; k < posArr.length; k += 3) {
        posArr[k] -= cx;
        posArr[k + 1] -= cy;
        posArr[k + 2] -= cz;
      }
      const sg = new THREE.BufferGeometry();
      sg.setAttribute('position', new THREE.Float32BufferAttribute(posArr, 3));
      sg.setAttribute('normal', new THREE.Float32BufferAttribute(normArr, 3));
      if (uvAttr && uvArr.length > 0) sg.setAttribute('uv', new THREE.Float32BufferAttribute(uvArr, 2));
      sg.setAttribute('clothOffset', new THREE.Float32BufferAttribute(new Float32Array(posArr.length), 3));
      const shardMesh = new THREE.Mesh(sg, baseMat);
      shardMesh.frustumCulled = false;
      shardMesh.position.set(cx, cy, cz);
      root.add(shardMesh);
      const speed = 0.95 + Math.random() * 0.45;
      this.shards.push({
        mesh: shardMesh,
        vel: new THREE.Vector3(
          (pullX / pullLen) * speed + (Math.random() - 0.5) * 0.5,
          (pullY / pullLen) * speed + 0.26 + (Math.random() - 0.5) * 0.3,
          (pullZ / pullLen) * speed + (Math.random() - 0.5) * 0.5,
        ),
        angVel: new THREE.Vector3(
          (Math.random() - 0.5) * 7,
          (Math.random() - 0.5) * 7,
          (Math.random() - 0.5) * 7,
        ),
        gravity,
        age: 0,
        life: 1.3 + Math.random() * 0.5,
      });
    }
    while (this.shards.length > TEAR_MAX_SHARDS) {
      const old = this.shards.shift()!;
      old.mesh.removeFromParent();
      old.mesh.geometry.dispose();
    }

    // Retire torn particles (and any edges touching them).
    for (let i = 0; i < this.particleCount; i++) {
      if (this.particleMesh[i] === meshIdx && torn.has(this.particleVert[i])) {
        this.dead[i] = 1;
      }
    }
    part.remainingTris = Math.max(0, part.remainingTris - nTris);
    const integrity =
      part.initialTris > 0 ? Math.max(0, Math.min(1, part.remainingTris / part.initialTris)) : 1;
    this.endGrab();
    try {
      this.onTear?.([
        {
          key: part.key,
          label: part.label,
          role: part.role,
          fabric: part.fabric,
          integrity: Math.round(integrity * 10000) / 10000,
        },
      ]);
    } catch {
      /* notification callback must never break the simulation */
    }
  }

  private updateShards(dt: number): void {
    for (let i = this.shards.length - 1; i >= 0; i--) {
      const s = this.shards[i];
      s.age += dt;
      s.vel.y += s.gravity * dt;
      s.mesh.position.addScaledVector(s.vel, dt);
      this.tmpE.set(s.angVel.x * dt, s.angVel.y * dt, s.angVel.z * dt);
      this.tmpQ.setFromEuler(this.tmpE);
      s.mesh.quaternion.multiply(this.tmpQ);
      const remain = s.life - s.age;
      if (remain < 0.25) {
        const sc = Math.max(0.05, remain / 0.25);
        s.mesh.scale.setScalar(sc);
      }
      if (remain <= 0 || s.mesh.position.y < -0.25) {
        s.mesh.removeFromParent();
        s.mesh.geometry.dispose();
        this.shards.splice(i, 1);
      }
    }
  }

  private writeOffsets(): void {
    const pos = this.pos;
    const sk = this.skinned;
    for (const part of this.parts) {
      const attr = part.offsetAttr;
      const arr = attr.array as Float32Array;
      const verts = part.vertexIndices;
      const vp = part.vParticle;
      const vw = part.vWeight;
      const inv = part.invMatrix.elements;
      const dead = this.dead;
      for (let j = 0; j < verts.length; j++) {
        let ox = 0;
        let oy = 0;
        let oz = 0;
        let wsum = 0;
        const j4 = j * 4;
        for (let k = 0; k < 4; k++) {
          const p = vp[j4 + k];
          const w = vw[j4 + k];
          if (w <= 0 || dead[p]) continue;
          const p3 = p * 3;
          ox += (pos[p3] - sk[p3]) * w;
          oy += (pos[p3 + 1] - sk[p3 + 1]) * w;
          oz += (pos[p3 + 2] - sk[p3 + 2]) * w;
          wsum += w;
        }
        if (wsum > 1e-4 && Math.abs(wsum - 1) > 0.01) {
          ox /= wsum;
          oy /= wsum;
          oz /= wsum;
        }
        const len = Math.sqrt(ox * ox + oy * oy + oz * oz);
        if (len > MAX_OFFSET) {
          const s = MAX_OFFSET / len;
          ox *= s;
          oy *= s;
          oz *= s;
        }
        // World-space offset -> mesh-local offset for `transformed += clothOffset`.
        const lx = inv[0] * ox + inv[3] * oy + inv[6] * oz;
        const ly = inv[1] * ox + inv[4] * oy + inv[7] * oz;
        const lz = inv[2] * ox + inv[5] * oy + inv[8] * oz;
        const v3 = verts[j] * 3;
        arr[v3] = lx;
        arr[v3 + 1] = ly;
        arr[v3 + 2] = lz;
      }
      attr.needsUpdate = true;
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function triKey(a: number, b: number, c: number): string {
  if (a > b) {
    const t = a;
    a = b;
    b = t;
  }
  if (b > c) {
    const t = b;
    b = c;
    c = t;
  }
  if (a > b) {
    const t = a;
    a = b;
    b = t;
  }
  return `${a},${b},${c}`;
}

/** Count the unique triangles of a geometry that belong to a part's vertex set. */
function countPartTriangles(geometry: THREE.BufferGeometry, vertSet: Set<number>): number {
  const posAttr = geometry.attributes.position;
  if (!posAttr) return 0;
  const idxAttr = geometry.index;
  const rawTriCount = Math.floor((idxAttr ? idxAttr.count : posAttr.count) / 3);
  const getIdx = (k: number): number => (idxAttr ? idxAttr.getX(k) : k);
  const seen = new Set<string>();
  let n = 0;
  for (let t = 0; t < rawTriCount; t++) {
    const a = getIdx(t * 3);
    const b = getIdx(t * 3 + 1);
    const c = getIdx(t * 3 + 2);
    if (!vertSet.has(a) || !vertSet.has(b) || !vertSet.has(c)) continue;
    const key = triKey(a, b, c);
    if (seen.has(key)) continue;
    seen.add(key);
    n++;
  }
  return n > 0 ? n : rawTriCount > 0 ? 1 : 0;
}

function ensureOffsetAttribute(geometry: THREE.BufferGeometry, vertexCount: number): THREE.BufferAttribute {
  const existing = geometry.getAttribute('clothOffset') as THREE.BufferAttribute | undefined;
  if (existing && existing.count === vertexCount) return existing;
  const attr = new THREE.BufferAttribute(new Float32Array(vertexCount * 3), 3);
  attr.setUsage(THREE.DynamicDrawUsage);
  geometry.setAttribute('clothOffset', attr);
  return attr;
}

function hashCell(ix: number, iy: number, iz: number): number {
  // Pack three cell coordinates (each within ±512) into one number key.
  return ((ix + 512) * 1024 + (iy + 512)) * 1024 + (iz + 512);
}

/** Pick one vertex per spatial cell, iterating the cell size toward `target`. */
function sampleParticles(rest: Float32Array, count: number, target: number): number[] {
  if (count <= target) {
    const all: number[] = [];
    for (let i = 0; i < count; i++) all.push(i);
    return all;
  }
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < count; i++) {
    const x = rest[i * 3];
    const y = rest[i * 3 + 1];
    const z = rest[i * 3 + 2];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const maxDim = Math.max(0.05, maxX - minX, maxY - minY, maxZ - minZ);
  let cell = Math.max(0.012, (maxDim / Math.sqrt(target)) * 0.95);
  let best: number[] = [];
  let bestDiff = Infinity;
  for (let attempt = 0; attempt < 12; attempt++) {
    const seen = new Set<number>();
    const picked: number[] = [];
    for (let i = 0; i < count; i++) {
      const key = hashCell(
        Math.floor(rest[i * 3] / cell),
        Math.floor(rest[i * 3 + 1] / cell),
        Math.floor(rest[i * 3 + 2] / cell),
      );
      if (seen.has(key)) continue;
      seen.add(key);
      picked.push(i);
    }
    const diff = Math.abs(picked.length - target);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = picked;
    }
    if (diff <= Math.max(4, target * 0.12)) break;
    if (picked.length > target) cell *= 1.18;
    else cell *= 0.86;
  }
  if (best.length > MAX_PARTICLES_PER_PART) {
    // Deterministically thin out evenly across the picked list.
    const out: number[] = [];
    const stride = best.length / MAX_PARTICLES_PER_PART;
    for (let i = 0; i < MAX_PARTICLES_PER_PART; i++) out.push(best[Math.floor(i * stride)]);
    return out;
  }
  return best;
}

/**
 * Build distance constraints between nearby particles within each part's
 * particle range. Rest lengths come from the rest-pose positions.
 */
function buildNeighborEdges(
  rest: Float32Array,
  pinned: Uint8Array,
  armDriven: Uint8Array,
  count: number,
  partRanges: Array<{ start: number; len: number; structK: number; bendK: number }>,
): EdgeSet {
  interface PartInfo {
    start: number;
    end: number;
    cell: number;
    structK: number;
    bendK: number;
  }
  const parts: PartInfo[] = partRanges.map(({ start, len, structK, bendK }) => ({
    start,
    end: start + len,
    cell: estimateCell(rest, start, len),
    structK,
    bendK,
  }));
  if (parts.length === 0) {
    const def = FABRIC_PHYSICS.cotton;
    parts.push({ start: 0, end: count, cell: estimateCell(rest, 0, count), structK: def.structK, bendK: def.bendK });
  }
  const partOf = new Int32Array(count);
  for (let pi = 0; pi < parts.length; pi++) {
    for (let i = parts[pi].start; i < parts[pi].end; i++) partOf[i] = pi;
  }

  const ea: number[] = [];
  const eb: number[] = [];
  const er: number[] = [];
  const ek: number[] = [];
  const pairSeen = new Set<number>();

  for (const p of parts) {
    if (p.end <= p.start) continue;
    const radius = Math.max(p.cell * STRUCT_RADIUS_FACTOR, 0.03);
    // Spatial grid of this part's particles.
    const grid = new Map<number, number[]>();
    for (let i = p.start; i < p.end; i++) {
      const key = hashCell(
        Math.floor(rest[i * 3] / radius),
        Math.floor(rest[i * 3 + 1] / radius),
        Math.floor(rest[i * 3 + 2] / radius),
      );
      let arr = grid.get(key);
      if (!arr) {
        arr = [];
        grid.set(key, arr);
      }
      arr.push(i);
    }
    for (let i = p.start; i < p.end; i++) {
      const ix = Math.floor(rest[i * 3] / radius);
      const iy = Math.floor(rest[i * 3 + 1] / radius);
      const iz = Math.floor(rest[i * 3 + 2] / radius);
      const cand: Array<{ j: number; d: number }> = [];
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          for (let dz = -1; dz <= 1; dz++) {
            const arr = grid.get(hashCell(ix + dx, iy + dy, iz + dz));
            if (!arr) continue;
            for (const j of arr) {
              if (j === i) continue;
              // Free cloth is suspended from the pinned waistband / collar /
              // shoulder band through normal distance constraints. Edges never
              // cross between the body limb group and the arm/sleeve group, so
              // waving an arm can never drag the torso or skirt (and vice versa).
              if (pinned[i] && pinned[j]) continue;
              if (armDriven[i] !== armDriven[j]) continue;
              const jx = rest[j * 3] - rest[i * 3];
              const jy = rest[j * 3 + 1] - rest[i * 3 + 1];
              const jz = rest[j * 3 + 2] - rest[i * 3 + 2];
              const d2 = jx * jx + jy * jy + jz * jz;
              if (d2 > 1e-10 && d2 <= radius * radius) cand.push({ j, d: Math.sqrt(d2) });
            }
          }
        }
      }
      if (cand.length < 4) {
        // Sparse sampling / pleats: fall back to a slightly wider search so
        // every particle gets enough cross-bracing to hold the garment shape.
        const minR = Math.max(radius * 2.4, 0.12);
        for (let j = p.start; j < p.end; j++) {
          if (j === i) continue;
          if (armDriven[j] !== armDriven[i]) continue;
          if (pinned[i] && pinned[j]) continue;
          if (cand.some((c) => c.j === j)) continue;
          const dx = rest[j * 3] - rest[i * 3];
          const dy = rest[j * 3 + 1] - rest[i * 3 + 1];
          const dz = rest[j * 3 + 2] - rest[i * 3 + 2];
          const d2 = dx * dx + dy * dy + dz * dz;
          if (d2 > 1e-10 && d2 <= minR * minR) cand.push({ j, d: Math.sqrt(d2) });
        }
        cand.sort((x, y) => x.d - y.d);
      }
      const take = Math.min(NEIGHBORS_PER_PARTICLE, cand.length);
      for (let c = 0; c < take; c++) {
        const j = cand[c].j;
        if (partOf[j] !== partOf[i]) continue;
        const a = Math.min(i, j);
        const b = Math.max(i, j);
        const key = a * count + b;
        if (pairSeen.has(key)) continue;
        pairSeen.add(key);
        ea.push(a);
        eb.push(b);
        er.push(cand[c].d);
        // The 3 nearest neighbours act as structural (inextensible) threads;
        // wider neighbours are very soft bending/shear springs so cloth can
        // drape, fold and stay deformed instead of snapping back elastically.
        const rankT = c < 3 ? 0 : 1;
        ek.push(p.structK + (p.bendK - p.structK) * rankT);
      }
      if (cand.length === 0 && i === p.start) {
        // Degenerate single-particle part: no constraints needed.
      }
    }
  }
  // ---- Guarantee every free particle is suspended from a pinned particle ---
  // Local neighbourhood constraints can leave disconnected clusters (pleats /
  // sparse sampling). Bridge each cluster to the reachable (pinned) body of
  // its part + limb group with its nearest edge, so no piece of cloth can fall
  // back to only the weak shape anchor and sag off the body (e.g. a skirt
  // sliding down and exposing the hips).
  const parent = new Int32Array(count);
  for (let i = 0; i < count; i++) parent[i] = i;
  const findRoot = (i: number): number => {
    let r = i;
    while (parent[r] !== r) r = parent[r];
    while (parent[i] !== r) {
      const nx = parent[i];
      parent[i] = r;
      i = nx;
    }
    return r;
  };
  const unionRoot = (a: number, b: number): void => {
    const ra = findRoot(a);
    const rb = findRoot(b);
    if (ra !== rb) parent[rb] = ra;
  };
  for (let k = 0; k < ea.length; k++) unionRoot(ea[k], eb[k]);
  const groupsByKey = new Map<string, number[]>();
  for (let i = 0; i < count; i++) {
    const key = `${partOf[i]}:${armDriven[i]}`;
    let arr = groupsByKey.get(key);
    if (!arr) {
      arr = [];
      groupsByKey.set(key, arr);
    }
    arr.push(i);
  }
  for (const members of groupsByKey.values()) {
    if (members.length < 2) continue;
    const comps = new Map<number, number[]>();
    for (const i of members) {
      const r = findRoot(i);
      let arr = comps.get(r);
      if (!arr) {
        arr = [];
        comps.set(r, arr);
      }
      arr.push(i);
    }
    if (comps.size <= 1) continue;
    const pinnedRoots = new Set<number>();
    for (const i of members) if (pinned[i]) pinnedRoots.add(findRoot(i));
    let suspendRoots = pinnedRoots;
    if (suspendRoots.size === 0) {
      let bestR = -1;
      let bestLen = -1;
      for (const [r, arr] of comps) {
        if (arr.length > bestLen) {
          bestLen = arr.length;
          bestR = r;
        }
      }
      suspendRoots = new Set([bestR]);
    }
    const reached: number[] = [];
    for (const [r, arr] of comps) if (suspendRoots.has(r)) reached.push(...arr);
    for (const [r, arr] of comps) {
      if (suspendRoots.has(r)) continue;
      let bi = -1;
      let bj = -1;
      let bd2 = Infinity;
      for (const i of arr) {
        for (const j of reached) {
          const dx = rest[i * 3] - rest[j * 3];
          const dy = rest[i * 3 + 1] - rest[j * 3 + 1];
          const dz = rest[i * 3 + 2] - rest[j * 3 + 2];
          const d2 = dx * dx + dy * dy + dz * dz;
          if (d2 < bd2) {
            bd2 = d2;
            bi = i;
            bj = j;
          }
        }
      }
      if (bi >= 0 && bj >= 0) {
        const a = Math.min(bi, bj);
        const b = Math.max(bi, bj);
        const info = parts[partOf[bi]];
        ea.push(a);
        eb.push(b);
        er.push(Math.sqrt(bd2));
        // Bridge links are suspension struts (must stay stiff): they keep
        // separately sampled clusters hanging from the pinned band instead of
        // sliding off and collapsing.
        ek.push(info ? info.structK : 0.85);
        unionRoot(a, b);
      }
      reached.push(...arr);
    }
  }

  return {
    a: Uint32Array.from(ea),
    b: Uint32Array.from(eb),
    rest: Float32Array.from(er),
    k: Float32Array.from(ek),
  };
}

function estimateCell(rest: Float32Array, start: number, len: number): number {
  if (len <= 1) return 0.05;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (let i = start; i < start + len; i++) {
    const x = rest[i * 3];
    const y = rest[i * 3 + 1];
    const z = rest[i * 3 + 2];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const maxDim = Math.max(0.05, maxX - minX, maxY - minY, maxZ - minZ);
  return Math.max(0.02, (maxDim / Math.sqrt(Math.max(1, len))) * 1.2);
}

/**
 * For each cloth vertex, find the 4 nearest particles (in the rest pose) and
 * store inverse-distance weights for smooth interpolation of particle offsets.
 */
function assignWeights(
  vertRest: Float32Array,
  nVerts: number,
  particleRest: Float32Array,
  partParticles: number[],
  outParticle: Uint32Array,
  outWeight: Float32Array,
): void {
  if (partParticles.length === 0) return;
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const p of partParticles) {
    const x = particleRest[p * 3];
    const y = particleRest[p * 3 + 1];
    const z = particleRest[p * 3 + 2];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const maxDim = Math.max(0.05, maxX - minX, maxY - minY, maxZ - minZ);
  const cell = Math.max(0.025, (maxDim / Math.sqrt(partParticles.length)) * 2.2);
  const grid = new Map<number, number[]>();
  for (const p of partParticles) {
    const key = hashCell(
      Math.floor(particleRest[p * 3] / cell),
      Math.floor(particleRest[p * 3 + 1] / cell),
      Math.floor(particleRest[p * 3 + 2] / cell),
    );
    let arr = grid.get(key);
    if (!arr) {
      arr = [];
      grid.set(key, arr);
    }
    arr.push(p);
  }
  const found: Array<{ p: number; d: number }> = [];
  const K = 4;
  for (let v = 0; v < nVerts; v++) {
    const x = vertRest[v * 3];
    const y = vertRest[v * 3 + 1];
    const z = vertRest[v * 3 + 2];
    found.length = 0;
    const ix = Math.floor(x / cell);
    const iy = Math.floor(y / cell);
    const iz = Math.floor(z / cell);
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        for (let dz = -1; dz <= 1; dz++) {
          const arr = grid.get(hashCell(ix + dx, iy + dy, iz + dz));
          if (!arr) continue;
          for (const p of arr) {
            const px = particleRest[p * 3] - x;
            const py = particleRest[p * 3 + 1] - y;
            const pz = particleRest[p * 3 + 2] - z;
            found.push({ p, d: px * px + py * py + pz * pz });
          }
        }
      }
    }
    if (found.length === 0) {
      // Brute-force fallback (rare: vertex far from every particle cell).
      for (const p of partParticles) {
        const px = particleRest[p * 3] - x;
        const py = particleRest[p * 3 + 1] - y;
        const pz = particleRest[p * 3 + 2] - z;
        found.push({ p, d: px * px + py * py + pz * pz });
      }
    }
    found.sort((a, b) => a.d - b.d);
    const take = Math.min(K, found.length);
    let wSum = 0;
    for (let k = 0; k < take; k++) {
      const w = 1 / (Math.sqrt(found[k].d) + 0.015);
      outParticle[v * 4 + k] = found[k].p;
      outWeight[v * 4 + k] = w;
      wSum += w;
    }
    if (wSum > 0) {
      for (let k = 0; k < take; k++) outWeight[v * 4 + k] /= wSum;
    }
  }
}
