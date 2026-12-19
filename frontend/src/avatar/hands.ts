import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import type { HandTrackingFrame, TrackedHand } from '../types';

/**
 * Virtual hands for camera-driven touch interaction.
 *
 * MediaPipe gives 21 landmarks per hand (normalized image coords + metric
 * world coords). Instead of building blobs from primitives, each hand now
 * uses the WebXR Input Profiles "generic-hand" skinned mesh (MIT, 25 finger
 * bones, left.glb / right.glb served from /hand/). The 21 landmarks are mapped
 * onto the 25 bones and the skeleton is posed every frame, mirrored to match
 * the selfie preview and pushed toward the avatar's touch plane as the real
 * hand moves closer to the webcam.
 */

export type HandSlot = 'left' | 'right';
type RigSlot = HandSlot | 'mouse';

export interface ActiveVirtualHand {
  slot: HandSlot;
  /** World position of the smoothed palm centre. */
  palm: THREE.Vector3;
  /** World positions of the five fingertips: thumb, index, middle, ring, pinky. */
  fingertips: THREE.Vector3[];
  /** 0..1 how present the hand is (fades on loss). */
  presence: number;
}

// ---------------------------------------------------------------- tuning
/** Virtual hands are drawn slightly larger than life so they read on stage. */
const HAND_APPEAR_SCALE = 1.38;
const REAL_PALM_LENGTH = 0.092; // wrist -> middle MCP, meters
const CANONICAL_PALM = REAL_PALM_LENGTH * HAND_APPEAR_SCALE;

/** Estimated webcam distance (m) at which the virtual hand hovers in front of her. */
const REST_HAND_DIST = 0.75;
/** Estimated webcam distance (m) at which the virtual hand reaches her surface. */
const TOUCH_HAND_DIST = 0.38;

// Typical webcam optics used to turn hand size in the frame into a distance
// estimate (the stage camera's narrow FOV is unrelated to the webcam's).
const WEBCAM_TAN_H = Math.tan((65 * Math.PI) / 360);
const WEBCAM_TAN_V = WEBCAM_TAN_H * (9 / 16);

/** World z (avatar at origin, facing +Z) for the hover plane and the touch plane. */
const VIRTUAL_Z_FAR = 0.68;
const VIRTUAL_Z_TOUCH = 0.14;

const PALM_INDICES = [0, 5, 9, 13, 17];
const DEPTH_PAIRS: [number, number][] = [
  [0, 9],
  [0, 5],
  [0, 13],
  [0, 17],
  [5, 17],
];
/** MediaPipe fingertip landmark indices: thumb, index, middle, ring, pinky. */
const TIP_INDICES = [4, 8, 12, 16, 20];

// ------------------------------------------------- WebXR generic-hand rig
// The camera image is mirrored for the selfie view, which also mirrors the
// hand geometry: the user's right hand (slot 'right') has the shape of a left
// hand, so it is drawn with left.glb, and the user's left hand with right.glb.
const MODEL_FILE_FOR_SLOT: Record<RigSlot, 'left.glb' | 'right.glb'> = {
  left: 'right.glb',
  right: 'left.glb',
  mouse: 'right.glb',
};
const THUMB_JOINT_NAMES = ['thumb-metacarpal', 'thumb-phalanx-proximal', 'thumb-phalanx-distal', 'thumb-tip'];
const THUMB_LM = [1, 2, 3, 4];
const FINGER_PREFIXES = ['index-finger', 'middle-finger', 'ring-finger', 'pinky-finger'];
const FINGER_LM: [number, number, number, number][] = [
  [5, 6, 7, 8],
  [9, 10, 11, 12],
  [13, 14, 15, 16],
  [17, 18, 19, 20],
];

const DEG = Math.PI / 180;

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function dist3(a: { x: number; y: number; z: number }, b: { x: number; y: number; z: number }): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function makeGlowTexture(): THREE.Texture {
  const size = 64;
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const ctx = c.getContext('2d') as CanvasRenderingContext2D;
  const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.3, 'rgba(255,255,255,0.6)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

interface BoneInfo {
  bone: THREE.Bone;
  restPos: THREE.Vector3;
  restQuat: THREE.Quaternion;
  /** Armature-space direction from this joint to the next one in rest pose. */
  restDir: THREE.Vector3;
  targetPos: THREE.Vector3;
}

interface ChainDrive {
  /** Metacarpal/proximal → intermediate → distal → tip (4 bones). */
  bones: BoneInfo[];
  lm: number[];
}

interface FingerMetaDrive {
  info: BoneInfo;
  /** Where the metacarpal joint sits along wrist → MCP in the rest pose. */
  ratio: number;
  mcpLm: number;
}

interface HandSkeleton {
  model: THREE.Group;
  skinned: THREE.SkinnedMesh;
  wrist: BoneInfo;
  fingerMetas: FingerMetaDrive[];
  chains: ChainDrive[];
  /** Transpose of the rest palm basis (F_rest, S_rest, F_rest × S_rest). */
  palmRestTranspose: THREE.Matrix4;
  /** Scratch: 21 canonical landmarks mapped into the solver's working space. */
  lmTarget: THREE.Vector3[];
  // Forearm fit: the hand mesh's own wrist stub axis (rest space), its
  // direction after posing (canonical axes), and elliptical cross-section.
  armAxisRest: THREE.Vector3;
  armDir: THREE.Vector3;
  armRadiusSide: number;
  armRadiusThick: number;
  /** How far the wrist stub extends past the wrist joint (canonical meters). */
  stubLen: number;
}

interface SlotRig {
  slot: RigSlot;
  root: THREE.Group;
  skin: THREE.MeshStandardMaterial;
  cuff: THREE.MeshStandardMaterial;
  arm: THREE.Mesh;
  cuffMesh: THREE.Mesh;
  glows: THREE.Sprite[];
  nails: THREE.Mesh[];
  nailMat: THREE.MeshStandardMaterial | null;
  skeleton: HandSkeleton | null;
  // tracked state
  seen: boolean;
  lastSeen: number;
  presence: number;
  local: THREE.Vector3[];
  palmWorld: THREE.Vector3;
  reach: number;
}

export class VirtualHands {
  private group = new THREE.Group();
  private rigs: Record<HandSlot, SlotRig>;
  private mouseRig: SlotRig;
  private mouseTarget = new THREE.Vector3();
  private mouseWanted = false;
  // Static presentation tilt for the mouse-touch hand: fingers lean up-left
  // (hand comes in from the lower right), palm faces the avatar.
  private mouseRootQuat = new THREE.Quaternion().setFromEuler(new THREE.Euler(0.1, -0.2, 0.42, 'XYZ'));
  // Smooth, gently tapered forearm (bottom = wrist side, top = elbow side)
  // and an open elliptical band for the glowing cuff.
  private unitArm = new THREE.CylinderGeometry(1.28, 1, 1, 32, 6);
  private unitNail = new THREE.SphereGeometry(1, 16, 12);
  private unitBand = new THREE.CylinderGeometry(1, 1, 1, 32, 1, true);
  private glowTexture = makeGlowTexture();
  private time = 0;
  private disposed = false;
  // World-z planes; the engine adapts them per model so hands meet the face
  // (the avatar's front z differs between VRM models after framing offsets).
  private zTouch = VIRTUAL_Z_TOUCH;
  private zFar = VIRTUAL_Z_FAR;

  // scratch
  private tmpTarget = new THREE.Vector3();
  private tmpDir = new THREE.Vector3();
  private tmpA = new THREE.Vector3();
  private tmpB = new THREE.Vector3();
  private tmpRay = new THREE.Vector3();
  private tmpF = new THREE.Vector3();
  private tmpS = new THREE.Vector3();
  private tmpN = new THREE.Vector3();
  private tmpMat = new THREE.Matrix4();
  private tmpMat2 = new THREE.Matrix4();
  private tmpQuat = new THREE.Quaternion();
  private tmpQuat2 = new THREE.Quaternion();

  constructor(scene: THREE.Scene) {
    // White vertex colors so the shared skin material (vertexColors: true)
    // can also render the wrist cap / nail meshes.
    {
      const count = this.unitNail.getAttribute('position').count;
      const col = new Float32Array(count * 3).fill(1);
      this.unitNail.setAttribute('color', new THREE.BufferAttribute(col, 3));
    }
    this.group.name = 'miru-virtual-hands';
    scene.add(this.group);
    this.rigs = {
      left: this.createRig('left'),
      right: this.createRig('right'),
    };
    this.mouseRig = this.createRig('mouse');
    this.loadModel('left');
    this.loadModel('right');
    this.loadModel('mouse');
  }

  private rigFor(slot: RigSlot): SlotRig {
    return slot === 'mouse' ? this.mouseRig : this.rigs[slot];
  }

  /** Show a 3D palm pressing at the mouse contact point (null hides it). */
  setMouseHand(point: THREE.Vector3 | null): void {
    if (point) {
      this.mouseWanted = true;
      this.mouseTarget.copy(point);
    } else {
      this.mouseWanted = false;
    }
  }

  private createRig(slot: RigSlot): SlotRig {
    const root = new THREE.Group();
    root.visible = false;
    this.group.add(root);

    const skin = new THREE.MeshStandardMaterial({
      color: 0xffece2,
      roughness: 0.58,
      metalness: 0.0,
      emissive: 0xb97283,
      emissiveIntensity: 0.42,
      transparent: true,
      opacity: 0.97,
      depthWrite: true,
    });
    const cuff = new THREE.MeshStandardMaterial({
      color: 0xffb3c8,
      emissive: 0xff6f9c,
      emissiveIntensity: 0.95,
      roughness: 0.35,
      metalness: 0.1,
      transparent: true,
      opacity: 0.95,
      depthWrite: true,
      side: THREE.DoubleSide,
    });

    const arm = new THREE.Mesh(this.unitArm, skin);
    root.add(arm);
    const cuffMesh = new THREE.Mesh(this.unitBand, cuff);
    root.add(cuffMesh);

    const glows: THREE.Sprite[] = [];
    for (let i = 0; i < TIP_INDICES.length; i++) {
      const mat = new THREE.SpriteMaterial({
        map: this.glowTexture,
        color: 0xffc4d8,
        transparent: true,
        opacity: 0,
        depthWrite: false,
        depthTest: false,
        blending: THREE.AdditiveBlending,
        toneMapped: false,
      });
      const sp = new THREE.Sprite(mat);
      sp.scale.setScalar(0.06);
      sp.renderOrder = 20;
      root.add(sp);
      glows.push(sp);
    }

    const local: THREE.Vector3[] = [];
    for (let i = 0; i < 21; i++) local.push(new THREE.Vector3());

    return {
      slot,
      root,
      skin,
      cuff,
      arm,
      cuffMesh,
      glows,
      nails: [],
      nailMat: null,
      skeleton: null,
      seen: false,
      lastSeen: -Infinity,
      presence: 0,
      local,
      palmWorld: new THREE.Vector3(),
      reach: 0,
    };
  }

  private loadModel(slot: RigSlot): void {
    const base = import.meta.env.BASE_URL || '/';
    const file = MODEL_FILE_FOR_SLOT[slot];
    const loader = new GLTFLoader();
    loader.load(
      `${base}hand/${file}`,
      (gltf) => {
        if (this.disposed) {
          disposeObject(gltf.scene);
          return;
        }
        try {
          this.attachModel(this.rigFor(slot), gltf.scene, slot);
        } catch (e) {
          console.warn('[hands] 手部模型解析失败', e);
          disposeObject(gltf.scene);
        }
      },
      undefined,
      (err) => console.warn('[hands] 手部模型加载失败', err),
    );
  }

  /** Bind the WebXR generic-hand rig and precompute its rest-pose hints. */
  private attachModel(rig: SlotRig, scene: THREE.Group, slot: RigSlot): void {
    let foundMesh: THREE.SkinnedMesh | null = null;
    scene.traverse((obj) => {
      const m = obj as THREE.SkinnedMesh;
      if (m.isSkinnedMesh && !foundMesh) foundMesh = m;
    });
    const skinned = foundMesh as THREE.SkinnedMesh | null;
    if (!skinned) throw new Error('no SkinnedMesh in hand model');

    const bones: Record<string, THREE.Bone> = {};
    scene.traverse((obj) => {
      const b = obj as THREE.Bone;
      if (b.isBone && b.name) bones[b.name] = b;
    });

    const wristBone = bones['wrist'];
    if (!wristBone) throw new Error('no wrist bone in hand model');
    const armature = wristBone.parent;
    if (!armature) throw new Error('hand bones have no parent');

    // Rest transforms in armature-local space (usually identity parent).
    scene.updateMatrixWorld(true);
    const invArm = new THREE.Matrix4().copy(armature.matrixWorld).invert();
    const m4 = new THREE.Matrix4();
    const makeInfo = (name: string): BoneInfo => {
      const bone = bones[name];
      if (!bone) throw new Error(`missing bone ${name}`);
      m4.multiplyMatrices(invArm, bone.matrixWorld);
      const restPos = new THREE.Vector3();
      const restQuat = new THREE.Quaternion();
      const scl = new THREE.Vector3();
      m4.decompose(restPos, restQuat, scl);
      return {
        bone,
        restPos,
        restQuat,
        restDir: new THREE.Vector3(0, -1, 0),
        targetPos: new THREE.Vector3(),
      };
    };

    const wrist = makeInfo('wrist');

    // Thumb chain: metacarpal -> proximal -> distal -> tip.
    const thumbBones = THUMB_JOINT_NAMES.map(makeInfo);
    // Finger chains: proximal -> intermediate -> distal -> tip.
    const fingerChains: BoneInfo[][] = FINGER_PREFIXES.map((prefix) => [
      makeInfo(`${prefix}-phalanx-proximal`),
      makeInfo(`${prefix}-phalanx-intermediate`),
      makeInfo(`${prefix}-phalanx-distal`),
      makeInfo(`${prefix}-tip`),
    ]);
    const fingerMetaBones = FINGER_PREFIXES.map((prefix) => makeInfo(`${prefix}-metacarpal`));

    const setRestDir = (info: BoneInfo, next: BoneInfo | undefined, prev?: BoneInfo) => {
      if (next) {
        info.restDir.subVectors(next.restPos, info.restPos);
      } else if (prev) {
        // Tip bone: continue the distal phalanx's direction.
        info.restDir.subVectors(info.restPos, prev.restPos);
      }
      if (info.restDir.lengthSq() < 1e-10) info.restDir.set(0, -1, 0);
      info.restDir.normalize();
    };
    setRestDir(thumbBones[0], thumbBones[1]);
    setRestDir(thumbBones[1], thumbBones[2]);
    setRestDir(thumbBones[2], thumbBones[3]);
    setRestDir(thumbBones[3], undefined, thumbBones[2]);
    fingerChains.forEach((chain) => {
      setRestDir(chain[0], chain[1]);
      setRestDir(chain[1], chain[2]);
      setRestDir(chain[2], chain[3]);
      setRestDir(chain[3], undefined, chain[2]);
    });

    // Metacarpal joints sit partway between the wrist and each knuckle.
    const fingerMetas: FingerMetaDrive[] = fingerChains.map((chain, i) => {
      const info = fingerMetaBones[i];
      const mcp = chain[0];
      const dir = this.tmpA.subVectors(mcp.restPos, wrist.restPos);
      const len2 = Math.max(1e-8, dir.lengthSq());
      const ratio = clamp(
        this.tmpB.subVectors(info.restPos, wrist.restPos).dot(dir) / len2,
        0.08,
        0.85,
      );
      return { info, ratio, mcpLm: FINGER_LM[i][0] };
    });

    // Rest palm frame from wrist + knuckles: F (wrist -> middle MCP),
    // S (index -> pinky orthogonalised), N = F × S.
    const indexMcp = fingerChains[0][0];
    const middleMcp = fingerChains[1][0];
    const pinkyMcp = fingerChains[3][0];
    const F_r = new THREE.Vector3().subVectors(middleMcp.restPos, wrist.restPos).normalize();
    const S_r = new THREE.Vector3().subVectors(indexMcp.restPos, pinkyMcp.restPos);
    S_r.addScaledVector(F_r, -S_r.dot(F_r)).normalize();
    const N_r = new THREE.Vector3().crossVectors(F_r, S_r).normalize();
    const restBasis = new THREE.Matrix4().makeBasis(F_r, S_r, N_r);
    const palmRestTranspose = restBasis.clone().transpose();

    const restLm: THREE.Vector3[] = new Array(21);
    restLm[0] = wrist.restPos.clone();
    THUMB_LM.forEach((lm, i) => {
      restLm[lm] = thumbBones[i].restPos.clone();
    });
    fingerChains.forEach((chain, fi) => {
      FINGER_LM[fi].forEach((lm, i) => {
        restLm[lm] = chain[i].restPos.clone();
      });
    });

    // The mouse-touch hand is a static presentational pose derived from the
    // model's own rest skeleton: fingers pointing up (+Y), palm facing the
    // avatar (-Z), back of the hand toward the camera (+Z). Fingers get a
    // gentle natural curl; stored directly in rig.local so driveSkeleton poses
    // it like any tracked hand.
    if (slot === 'mouse') {
      const centroid = new THREE.Vector3();
      for (const i of PALM_INDICES) centroid.add(restLm[i]);
      centroid.multiplyScalar(1 / PALM_INDICES.length);
      const Fd = new THREE.Vector3(0, 1, 0);
      const Sd = new THREE.Vector3(-1, 0, 0);
      const Nd = new THREE.Vector3(0, 0, 1);
      const desBasis = new THREE.Matrix4().makeBasis(Fd, Sd, Nd);
      const rot = desBasis.multiply(restBasis.clone().invert());
      const q = new THREE.Quaternion().setFromRotationMatrix(rot);
      for (let i = 0; i < 21; i++) {
        rig.local[i]
          .copy(restLm[i])
          .sub(centroid)
          .multiplyScalar(HAND_APPEAR_SCALE)
          .applyQuaternion(q);
      }
      // Slight relaxed curl toward the palm (-Z): rotate each phalanx around X.
      const xAxis = new THREE.Vector3(1, 0, 0);
      const curlDeg = [12, 13, 13, 17];
      FINGER_LM.forEach((seq, fi) => {
        const pts = seq.map((lm) => rig.local[lm].clone());
        const out: THREE.Vector3[] = [pts[0].clone()];
        let cur = pts[0].clone();
        for (let i = 1; i < pts.length; i++) {
          const seg = pts[i].clone().sub(pts[i - 1]);
          seg.applyAxisAngle(xAxis, -curlDeg[fi] * i * DEG);
          cur = cur.clone().add(seg);
          out.push(cur.clone());
        }
        seq.forEach((lm, i) => rig.local[lm].copy(out[i]));
      });
    }

    const lmTarget: THREE.Vector3[] = [];
    for (let i = 0; i < 21; i++) lmTarget.push(new THREE.Vector3());

    // Measure the hand mesh's wrist stub so the forearm continues it exactly:
    // direction, length and elliptical cross-section (side / thickness).
    const armAxisRest = new THREE.Vector3().copy(F_r).negate();
    let armRadiusSide = 0.026 * HAND_APPEAR_SCALE;
    let armRadiusThick = 0.019 * HAND_APPEAR_SCALE;
    let stubLen = 0.03;
    try {
      const posAttr = skinned.geometry.getAttribute('position') as THREE.BufferAttribute;
      const relMat = new THREE.Matrix4().multiplyMatrices(invArm, skinned.matrixWorld);
      const backTmp = F_r.clone().negate();
      const stubPts: THREE.Vector3[] = [];
      const vtx = new THREE.Vector3();
      for (let i = 0; i < posAttr.count; i++) {
        vtx.fromBufferAttribute(posAttr, i).applyMatrix4(relMat);
        const proj = this.tmpA.subVectors(vtx, wrist.restPos).dot(backTmp);
        if (proj > 0.006) stubPts.push(vtx.clone());
      }
      if (stubPts.length > 4) {
        const centroid = new THREE.Vector3();
        for (const p of stubPts) centroid.add(p);
        centroid.multiplyScalar(1 / stubPts.length);
        armAxisRest.subVectors(centroid, wrist.restPos);
        if (armAxisRest.lengthSq() < 1e-8) armAxisRest.copy(F_r).negate();
        armAxisRest.normalize();
        let maxSide = 0;
        let maxThick = 0;
        let maxLen = 0;
        for (const p of stubPts) {
          this.tmpA.subVectors(p, wrist.restPos);
          maxLen = Math.max(maxLen, this.tmpA.dot(armAxisRest));
          this.tmpA.addScaledVector(armAxisRest, -this.tmpA.dot(armAxisRest));
          maxSide = Math.max(maxSide, Math.abs(this.tmpA.dot(S_r)));
          maxThick = Math.max(maxThick, Math.abs(this.tmpA.dot(N_r)));
        }
        if (maxSide > 0.005) armRadiusSide = maxSide * HAND_APPEAR_SCALE * 1.12;
        if (maxThick > 0.005) armRadiusThick = maxThick * HAND_APPEAR_SCALE * 1.16;
        if (maxLen > 0.008) stubLen = maxLen * HAND_APPEAR_SCALE;
      }
    } catch {
      /* keep fallback forearm dimensions */
    }

    // Mouse-touch hand: hide the forearm stub (the GLB ends with a ~2 cm
    // wrist opening) so only the 5-finger palm remains, closed by a rounded cap.
    if (slot === 'mouse') {
      try {
        const posAttr = skinned.geometry.getAttribute('position') as THREE.BufferAttribute;
        const relMat = new THREE.Matrix4().multiplyMatrices(invArm, skinned.matrixWorld);
        const invRel = relMat.clone().invert();
        const v = new THREE.Vector3();
        for (let i = 0; i < posAttr.count; i++) {
          v.fromBufferAttribute(posAttr, i).applyMatrix4(relMat);
          const d = v.clone().sub(wrist.restPos);
          const proj = d.dot(armAxisRest);
          if (proj > 0) {
            d.addScaledVector(armAxisRest, proj * 0.08 - proj);
            v.copy(wrist.restPos).add(d).applyMatrix4(invRel);
            posAttr.setXYZ(i, v.x, v.y, v.z);
          }
        }
        posAttr.needsUpdate = true;
        skinned.geometry.computeVertexNormals();
      } catch {
        /* keep original wrist geometry */
      }
      const cap = new THREE.Mesh(this.unitNail, rig.skin);
      cap.position.copy(rig.local[0]).add(new THREE.Vector3(0, -0.006, 0));
      cap.scale.set(armRadiusSide * 1.03, armRadiusSide * 0.62, armRadiusThick * 1.06);
      rig.root.add(cap);
    }

    const skeleton: HandSkeleton = {
      model: scene,
      skinned,
      wrist,
      fingerMetas,
      chains: [
        { bones: thumbBones, lm: THUMB_LM },
        ...fingerChains.map((bones, i) => ({ bones, lm: [...FINGER_LM[i]] })),
      ],
      palmRestTranspose,
      lmTarget,
      armAxisRest,
      armDir: new THREE.Vector3().copy(armAxisRest),
      armRadiusSide,
      armRadiusThick,
      stubLen,
    };

    // Subtle per-vertex skin variation (rosier fingertips / knuckles) so the
    // hand reads less like a flat plastic mannequin.
    try {
      const posAttr = skinned.geometry.getAttribute('position') as THREE.BufferAttribute;
      const relMat = new THREE.Matrix4().multiplyMatrices(invArm, skinned.matrixWorld);
      const colors = new Float32Array(posAttr.count * 3);
      const tipRest = TIP_INDICES.map((i) => restLm[i]);
      const knuckleRest = FINGER_LM.map((seq) => restLm[seq[0]]);
      const v = new THREE.Vector3();
      for (let i = 0; i < posAttr.count; i++) {
        v.fromBufferAttribute(posAttr, i).applyMatrix4(relMat);
        let dTip = Infinity;
        for (const p of tipRest) dTip = Math.min(dTip, v.distanceTo(p));
        let dKn = Infinity;
        for (const p of knuckleRest) dKn = Math.min(dKn, v.distanceTo(p));
        const tTip = clamp(1 - dTip / 0.03, 0, 1);
        const tKn = clamp(1 - dKn / 0.022, 0, 1);
        colors[i * 3] = 1;
        colors[i * 3 + 1] = clamp(1 - 0.14 * tTip - 0.06 * tKn, 0, 1);
        colors[i * 3 + 2] = clamp(1 - 0.1 * tTip - 0.04 * tKn, 0, 1);
      }
      skinned.geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
      rig.skin.vertexColors = true;
      rig.skin.needsUpdate = true;
    } catch {
      /* vertex colors are a cosmetic enhancement */
    }

    // Reuse our skin material; scale the whole mesh into canonical hand size.
    const oldMat = skinned.material;
    skinned.material = rig.skin;
    skinned.frustumCulled = false;
    if (Array.isArray(oldMat)) oldMat.forEach((m) => m.dispose());
    else oldMat?.dispose();

    // Mouse-hand fingernails (small glossy ovals on the back side of each tip).
    if (slot === 'mouse') {
      const nailMat = new THREE.MeshStandardMaterial({
        color: 0xffd7cc,
        roughness: 0.28,
        metalness: 0.0,
        emissive: 0x6b3644,
        emissiveIntensity: 0.18,
        transparent: true,
        opacity: 0.95,
        depthWrite: true,
      });
      rig.nailMat = nailMat;
      const back = new THREE.Vector3(0, 0, 1);
      const chainsForNails: { seq: number[]; tip: number }[] = [
        { seq: [1, 2, 3, 4], tip: 4 },
        { seq: [5, 6, 7, 8], tip: 8 },
        { seq: [9, 10, 11, 12], tip: 12 },
        { seq: [13, 14, 15, 16], tip: 16 },
        { seq: [17, 18, 19, 20], tip: 20 },
      ];
      for (const { seq, tip } of chainsForNails) {
        const dir = rig.local[tip].clone().sub(rig.local[seq[seq.length - 2]]).normalize();
        const side = new THREE.Vector3().crossVectors(dir, back);
        if (side.lengthSq() < 1e-6) side.set(1, 0, 0);
        side.normalize();
        const nb = new THREE.Vector3().crossVectors(side, dir).normalize();
        const mesh = new THREE.Mesh(this.unitNail, nailMat);
        mesh.position.copy(rig.local[tip]).addScaledVector(dir, 0.0045).addScaledVector(nb, 0.0062);
        this.tmpMat.makeBasis(side, dir, nb);
        mesh.quaternion.setFromRotationMatrix(this.tmpMat);
        const isThumb = tip === 4;
        mesh.scale.set(isThumb ? 0.0072 : 0.0062, isThumb ? 0.0092 : 0.0084, 0.002);
        rig.root.add(mesh);
        rig.nails.push(mesh);
      }
      // No forearm or cuff for the mouse-touch palm — just the 5-finger hand.
      rig.arm.visible = false;
      rig.cuffMesh.visible = false;
    }
    scene.traverse((obj) => {
      obj.frustumCulled = false;
    });
    scene.scale.setScalar(HAND_APPEAR_SCALE);
    scene.position.set(0, 0, 0);
    rig.root.add(scene);
    rig.skeleton = skeleton;
  }

  /** Hide both hands immediately (character swap / disable). */
  reset(): void {
    for (const rig of [this.rigs.left, this.rigs.right, this.mouseRig]) {
      rig.seen = false;
      rig.lastSeen = -Infinity;
      rig.presence = 0;
      rig.root.visible = false;
      rig.root.quaternion.identity();
    }
    this.mouseWanted = false;
  }

  update(
    dt: number,
    frame: HandTrackingFrame | null,
    camera: THREE.PerspectiveCamera,
    nowMs: number,
    zTouch = VIRTUAL_Z_TOUCH,
    zFar = VIRTUAL_Z_FAR,
  ): void {
    const safeDt = clamp(dt, 0.001, 0.05);
    this.time += safeDt;
    this.zTouch = zTouch;
    this.zFar = zFar;
    camera.updateMatrixWorld();
    const tanY = Math.tan((camera.fov * Math.PI) / 360);
    const tanX = tanY * camera.aspect;

    const bySlot = new Map<HandSlot, TrackedHand>();
    if (frame) {
      for (const h of frame.hands) bySlot.set(h.slot, h);
    }

    for (const slot of ['left', 'right'] as const) {
      const rig = this.rigs[slot];
      const hand = bySlot.get(slot);
      const valid = !!hand && hand.landmarks.length >= 21 && hand.world.length >= 21;
      if (valid && hand) {
        rig.lastSeen = nowMs;
        if (!rig.seen) {
          rig.seen = true;
          rig.presence = Math.max(rig.presence, 0.3);
          this.updateRigPose(rig, hand, camera, tanX, tanY, safeDt, true);
        } else {
          this.updateRigPose(rig, hand, camera, tanX, tanY, safeDt, false);
        }
        rig.presence += (1 - rig.presence) * (1 - Math.exp(-safeDt * 18));
      } else {
        if (!rig.seen || nowMs - rig.lastSeen > 160) {
          rig.seen = false;
          rig.presence += (0 - rig.presence) * (1 - Math.exp(-safeDt * 9));
        }
      }

      this.applyRigVisuals(rig);
    }

    this.updateMouseRig(safeDt);
  }

  private updateMouseRig(dt: number): void {
    const rig = this.mouseRig;
    if (!rig.skeleton) {
      rig.root.visible = false;
      return;
    }
    if (this.mouseWanted) {
      if (!rig.seen) rig.palmWorld.copy(this.mouseTarget);
      else rig.palmWorld.lerp(this.mouseTarget, 1 - Math.exp(-dt * 24));
      rig.seen = true;
    }
    const targetPresence = this.mouseWanted ? 1 : 0;
    rig.presence += (targetPresence - rig.presence) * (1 - Math.exp(-dt * (this.mouseWanted ? 22 : 10)));
    if (rig.presence < 0.01) {
      rig.seen = false;
      rig.root.visible = false;
      return;
    }
    rig.root.quaternion.copy(this.mouseRootQuat);
    this.applyRigVisuals(rig);
  }

  /** World-space palm + fingertips of hands that are actually visible. */
  getActiveHands(): ActiveVirtualHand[] {
    const out: ActiveVirtualHand[] = [];
    for (const slot of ['left', 'right'] as const) {
      const rig = this.rigs[slot];
      if (rig.presence < 0.3) continue;
      const palm = rig.palmWorld.clone();
      const fingertips = TIP_INDICES.map((i) => palm.clone().add(rig.local[i]));
      out.push({ slot, palm, fingertips, presence: rig.presence });
    }
    return out;
  }

  private updateRigPose(
    rig: SlotRig,
    hand: TrackedHand,
    camera: THREE.PerspectiveCamera,
    tanX: number,
    tanY: number,
    dt: number,
    snap: boolean,
  ): void {
    const w = hand.world;
    const lm = hand.landmarks;

    // Palm centre in MediaPipe's camera-aligned world frame.
    let cx = 0;
    let cy = 0;
    let cz = 0;
    for (const i of PALM_INDICES) {
      cx += w[i].x;
      cy += w[i].y;
      cz += w[i].z;
    }
    cx /= PALM_INDICES.length;
    cy /= PALM_INDICES.length;
    cz /= PALM_INDICES.length;

    // Normalize the hand geometry to a canonical size (meters), mirrored to
    // match the selfie preview: raw x -> -x (mirror), y down -> -y (up) and
    // MediaPipe's z (positive = closer to the camera) already points toward
    // the viewer, matching the canonical +Z axis.
    const palmReal = Math.max(0.045, dist3(w[0], w[9]));
    const k = CANONICAL_PALM / clamp(palmReal, 0.045, 0.15);
    const jointAlpha = snap ? 1 : 1 - Math.exp(-dt * 36);
    for (let i = 0; i < 21; i++) {
      const tx = -(w[i].x - cx) * k;
      const ty = -(w[i].y - cy) * k;
      const tz = (w[i].z - cz) * k;
      if (snap) rig.local[i].set(tx, ty, tz);
      else rig.local[i].lerp(this.tmpTarget.set(tx, ty, tz), jointAlpha);
    }

    // Screen anchor from the normalized landmarks (mirrored NDC).
    let nx = 0;
    let ny = 0;
    for (const i of PALM_INDICES) {
      nx += lm[i].x;
      ny += lm[i].y;
    }
    nx /= PALM_INDICES.length;
    ny /= PALM_INDICES.length;
    const ndcX = clamp(1 - 2 * nx, -1.3, 1.3);
    const ndcY = clamp(1 - 2 * ny, -1.3, 1.3);

    // Physical distance from the webcam: compare real-world span of the hand
    // against its angular span in the image (using typical webcam optics). The
    // closest (largest) estimate wins so a tilted hand doesn't fake distance.
    let dPhys = Infinity;
    for (const [a, b] of DEPTH_PAIRS) {
      const dxN = (lm[a].x - lm[b].x) * 2 * WEBCAM_TAN_H;
      const dyN = (lm[a].y - lm[b].y) * 2 * WEBCAM_TAN_V;
      const ang = Math.hypot(dxN, dyN);
      if (ang < 1e-4) continue;
      const wl = dist3(w[a], w[b]);
      if (wl < 0.02) continue;
      dPhys = Math.min(dPhys, wl / ang);
    }
    if (!Number.isFinite(dPhys)) dPhys = 0.55;
    dPhys = clamp(dPhys, 0.16, 1.3);
    const reachTarget = clamp((REST_HAND_DIST - dPhys) / (REST_HAND_DIST - TOUCH_HAND_DIST), 0, 1);
    if (snap) rig.reach = reachTarget;
    else rig.reach += (reachTarget - rig.reach) * (1 - Math.exp(-dt * 11));

    // Place the hand on the camera ray through the hand's screen position, at
    // a world depth that slides from the hover plane to the avatar surface.
    const virtualZ = this.zFar + (this.zTouch - this.zFar) * rig.reach;
    this.tmpRay.set(ndcX * tanX, ndcY * tanY, -1).applyQuaternion(camera.quaternion).normalize();
    const camPos = camera.position;
    const t = this.tmpRay.z < -1e-4 ? (virtualZ - camPos.z) / this.tmpRay.z : 2.2;
    if (t > 0.2) {
      this.tmpTarget.copy(camPos).addScaledVector(this.tmpRay, t);
    } else {
      this.tmpTarget.copy(camPos).addScaledVector(this.tmpRay, clamp(camPos.z - virtualZ, 0.6, 4.5));
    }
    if (snap) rig.palmWorld.copy(this.tmpTarget);
    else rig.palmWorld.lerp(this.tmpTarget, 1 - Math.exp(-dt * 26));
  }

  /** Pose the skinned hand skeleton from the canonical landmark cloud. */
  private driveSkeleton(rig: SlotRig, sk: HandSkeleton): void {
    // Canonical mirrored landmark points are already in world-aligned axes
    // (X right, Y up, Z toward camera); keep the hand's real orientation and
    // only bring it down to the skeleton's native (unscaled) size. The palm
    // centroid stays at the origin so bones, glows, forearm and touch zones
    // all share the same palm-centred coordinate space.
    const invScale = 1 / HAND_APPEAR_SCALE;
    for (let i = 0; i < 21; i++) {
      sk.lmTarget[i].copy(rig.local[i]).multiplyScalar(invScale);
    }

    // Wrist and finger metacarpals follow the palm frame as one rigid palm.
    const t0 = sk.lmTarget[0];
    const t5 = sk.lmTarget[5];
    const t9 = sk.lmTarget[9];
    const t17 = sk.lmTarget[17];
    this.tmpF.subVectors(t9, t0);
    if (this.tmpF.lengthSq() < 1e-10) this.tmpF.copy(this.tmpDir.set(0, 1, 0));
    this.tmpF.normalize();
    this.tmpS.subVectors(t5, t17);
    this.tmpS.addScaledVector(this.tmpF, -this.tmpS.dot(this.tmpF));
    if (this.tmpS.lengthSq() < 1e-10) this.tmpS.set(1, 0, 0);
    this.tmpS.normalize();
    this.tmpN.crossVectors(this.tmpF, this.tmpS).normalize();
    this.tmpMat.makeBasis(this.tmpF, this.tmpS, this.tmpN).multiply(sk.palmRestTranspose);
    const qFrame = this.tmpQuat.setFromRotationMatrix(this.tmpMat);
    sk.armDir.copy(sk.armAxisRest).applyQuaternion(qFrame).normalize();

    sk.wrist.bone.position.copy(t0);
    sk.wrist.bone.quaternion.copy(sk.wrist.restQuat).premultiply(qFrame);
    for (const meta of sk.fingerMetas) {
      meta.info.bone.position.lerpVectors(t0, sk.lmTarget[meta.mcpLm], meta.ratio);
      meta.info.bone.quaternion.copy(meta.info.restQuat).premultiply(qFrame);
    }

    // Finger & thumb chains: align each joint's rest direction with the
    // direction between consecutive landmarks.
    for (const chain of sk.chains) {
      const n = chain.bones.length;
      for (let i = 0; i < n; i++) {
        const info = chain.bones[i];
        info.bone.position.copy(sk.lmTarget[chain.lm[i]]);
        const a = sk.lmTarget[chain.lm[i]];
        const b = sk.lmTarget[chain.lm[Math.min(i + 1, n - 1)]];
        const prev = sk.lmTarget[chain.lm[Math.max(i - 1, 0)]];
        if (i < n - 1) this.tmpDir.subVectors(b, a);
        else this.tmpDir.subVectors(a, prev);
        if (this.tmpDir.lengthSq() < 1e-10) this.tmpDir.copy(info.restDir);
        this.tmpDir.normalize();
        this.tmpQuat2.setFromUnitVectors(info.restDir, this.tmpDir);
        info.bone.quaternion.copy(info.restQuat).premultiply(this.tmpQuat2);
      }
    }
  }

  private applyRigVisuals(rig: SlotRig): void {
    if (rig.presence < 0.01 || !rig.seen || !rig.skeleton) {
      rig.root.visible = false;
      return;
    }
    rig.root.visible = true;
    rig.root.position.copy(rig.palmWorld);
    rig.root.scale.setScalar(rig.slot === 'mouse' ? 0.82 : 1);

    const alpha = Math.min(1, rig.presence * 1.15);
    rig.skin.opacity = 0.97 * alpha;
    rig.cuff.opacity = 0.9 * alpha;
    rig.skin.emissiveIntensity = 0.42;

    this.driveSkeleton(rig, rig.skeleton);

    if (rig.slot === 'mouse') {
      rig.arm.visible = false;
      rig.cuffMesh.visible = false;
    } else {
      // Forearm + glowing cuff, continuing the hand mesh's own wrist stub so
      // the elliptical cross-section and direction line up without a seam.
      const sk = rig.skeleton;
      const wrist = rig.local[0];
      this.tmpDir.copy(sk.armDir);
      if (this.tmpDir.lengthSq() < 0.5) this.tmpDir.subVectors(wrist, rig.local[9]);
      if (this.tmpDir.lengthSq() < 1e-8) this.tmpDir.set(0, -1, 0);
      this.tmpDir.normalize();
      this.tmpN.subVectors(rig.local[5], rig.local[17]);
      this.tmpN.addScaledVector(this.tmpDir, -this.tmpN.dot(this.tmpDir));
      if (this.tmpN.lengthSq() < 1e-8) this.tmpN.set(1, 0, 0);
      this.tmpN.normalize();
      this.tmpS.crossVectors(this.tmpN, this.tmpDir).normalize();
      this.tmpMat.makeBasis(this.tmpN, this.tmpDir, this.tmpS);
      const qArm = this.tmpQuat.setFromRotationMatrix(this.tmpMat);
      const armLen = 0.85;
      rig.arm.position.copy(wrist).addScaledVector(this.tmpDir, armLen * 0.5 - 0.014);
      rig.arm.quaternion.copy(qArm);
      rig.arm.scale.set(sk.armRadiusSide, armLen, sk.armRadiusThick);
      rig.cuffMesh.position.copy(wrist).addScaledVector(this.tmpDir, Math.max(0.022, sk.stubLen - 0.004));
      rig.cuffMesh.quaternion.copy(qArm);
      rig.cuffMesh.scale.set(sk.armRadiusSide * 1.1, 0.02, sk.armRadiusThick * 1.12);
    }
    if (rig.nailMat) rig.nailMat.opacity = 0.95 * alpha;

    // Fingertip glows (subtle pulse).
    for (let i = 0; i < rig.glows.length; i++) {
      const sp = rig.glows[i];
      sp.position.copy(rig.local[TIP_INDICES[i]]);
      const pulse = 0.5 + 0.5 * Math.sin(this.time * 5 + i * 1.3);
      const mat = sp.material as THREE.SpriteMaterial;
      mat.opacity = (0.1 + 0.08 * pulse) * rig.presence;
      const sc = 0.055 + 0.012 * pulse;
      sp.scale.set(sc, sc, 1);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.group.removeFromParent();
    for (const rig of [this.rigs.left, this.rigs.right, this.mouseRig]) {
      if (rig.skeleton) disposeObject(rig.skeleton.model);
      rig.skin.dispose();
      rig.cuff.dispose();
      if (rig.nailMat) rig.nailMat.dispose();
      for (const sp of rig.glows) (sp.material as THREE.SpriteMaterial).dispose();
    }
    this.unitArm.dispose();
    this.unitBand.dispose();
    this.unitNail.dispose();
    this.glowTexture.dispose();
  }
}

function disposeObject(root: THREE.Object3D): void {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (mesh.isMesh) {
      mesh.geometry?.dispose();
      const mats = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
      for (const m of mats) m?.dispose();
    }
  });
}
