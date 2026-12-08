/**
 * Transparent Three.js WebGL2 + SparkJS Gaussian Splat Overlay for NoDRONE.
 *
 * - Stacked directly on top of `#cesium-container` (`pointer-events: none`)
 * - Tracks Cesium's camera every frame in a local East-North-Up (ENU) frame
 *   centered on the active survey's Geo-Box / splat anchor to avoid float jitter
 * - Renders `.spz`, `.sog`, `.ply` (standard & compressed), `.splat`, `.ksplat`,
 *   and `.rad` via `@sparkjsdev/spark` at full native resolution with zero
 *   destructive downsampling or covariance inflation.
 */

import * as THREE from 'three';
import { SparkRenderer, SplatFileType, SplatMesh } from '@sparkjsdev/spark';
import { createGaussianSplatGeometry } from 'three/examples/jsm/utils/GaussianSplatUtils.js';
import {
  degToRad,
  dot3,
  enuBasisAtOrigin,
  enuToWgs84,
  normalize3,
  sub3,
  wgs84ToEcef,
  wgs84ToEnuEllipsoidal,
  type Vec3,
} from './geodesy';
import type { LogLevel, SplatOriginMode, SplatUpAxis, SurveySplatAnchor } from './types';

export type OverlaySplatFormat = 'spz' | 'sog' | 'ply' | 'splat' | 'ksplat' | 'rad';

export type SplatOverlayBackend = 'spark-webgl2' | 'webgpu' | 'webgl2';

export interface CesiumCameraPose {
  positionWC: Vec3;
  rightWC: Vec3;
  upWC: Vec3;
  directionWC: Vec3;
  fovyDeg: number;
  near: number;
  far: number;
  aspect: number;
}

export interface LocalThreeCameraPose {
  position: Vec3;
  right: Vec3;
  up: Vec3;
  back: Vec3;
  fovyDeg: number;
  near: number;
  far: number;
  aspect: number;
}

export interface SplatPlacement {
  anchor: SurveySplatAnchor;
  verticalOffsetMeters: number;
  headingDeg: number;
  scale: number;
  offsetMeters: number;
  originMode?: SplatOriginMode;
  upAxis?: SplatUpAxis;
}

export interface LoadedSplatResult {
  surveyId: string;
  sourceKey: string;
  format: OverlaySplatFormat;
  splatCount: number;
  originalSplatCount: number;
  wasDownsampled: boolean;
  boundsSizeMeters: Vec3;
  anchor: SurveySplatAnchor;
  backend: SplatOverlayBackend;
}

export interface ActiveSplatStats {
  hasVisibleSplat: boolean;
  splatCount: number;
  originalSplatCount: number;
  surveyId: string | null;
  sourceKey: string | null;
  backend: SplatOverlayBackend | 'uninitialized';
}

export interface SplatOverlayManager {
  getCanvas: () => HTMLCanvasElement | null;
  loadSurveySplatFromUrl: (
    surveyId: string,
    url: string,
    placement: SplatPlacement
  ) => Promise<LoadedSplatResult>;
  loadSurveySplatFromFile: (
    surveyId: string,
    file: File,
    placement: SplatPlacement
  ) => Promise<LoadedSplatResult>;
  setActiveSurvey: (surveyId: string | null) => void;
  hasCachedSplat: (surveyId: string, sourceKey?: string) => boolean;
  updatePlacement: (surveyId: string, placement: Partial<SplatPlacement>) => void;
  renameSurveyId: (oldSurveyId: string, newSurveyId: string) => void;
  removeSurveySplat: (surveyId: string) => void;
  renderFrame: (viewer: any) => void;
  renderForCapture: (viewer: any, targetW: number, targetH: number) => HTMLCanvasElement | null;
  getActiveSplatStats: () => ActiveSplatStats;
  dispose: () => void;
}

// ============================================================================
// Pure ENU Anchor, Format Detection & Camera Sync Math (Node/Vitest safe)
// ============================================================================

/**
 * Checks whether a filename or URL ends with a supported Gaussian Splat extension.
 */
export function inferOverlaySplatFormat(nameOrUrl: string): OverlaySplatFormat | null {
  const clean = String(nameOrUrl || '').trim().split(/[?#]/)[0].toLowerCase();
  if (clean.endsWith('.spz')) return 'spz';
  if (clean.endsWith('.sog')) return 'sog';
  if (clean.endsWith('.ksplat')) return 'ksplat';
  if (clean.endsWith('.splat')) return 'splat';
  if (clean.endsWith('.ply')) return 'ply';
  if (clean.endsWith('.rad')) return 'rad';
  return null;
}

export function isSupportedSplatFileName(nameOrUrl: string): boolean {
  return inferOverlaySplatFormat(nameOrUrl) !== null;
}

/**
 * Maps NoDRONE's normalized splat format string to SparkJS's `SplatFileType`.
 */
export function overlayFormatToSparkFileType(format: OverlaySplatFormat): SplatFileType {
  switch (format) {
    case 'spz':
      return SplatFileType.SPZ;
    case 'sog':
      return SplatFileType.PCSOGSZIP;
    case 'ply':
      return SplatFileType.PLY;
    case 'splat':
      return SplatFileType.SPLAT;
    case 'ksplat':
      return SplatFileType.KSPLAT;
    case 'rad':
      return SplatFileType.RAD;
  }
}

/**
 * Converts a WGS84 geodetic point (lat deg, lon deg, ellipsoidal height m)
 * into a local Three.js right-handed Y-up ENU frame centered on `anchor`:
 *   +X = East, +Y = Up, +Z = South (-North)
 *
 * Determinant of [Ev; Uv; -Nv] is +1 (right-handed, orthonormal).
 */
export function wgs84ToLocalThreeEnu(
  lat: number,
  lon: number,
  alt: number,
  anchor: SurveySplatAnchor
): Vec3 {
  const [east, north, up] = wgs84ToEnuEllipsoidal(lat, lon, alt, {
    lat: anchor.lat,
    lon: anchor.lon,
    alt: anchor.baseHeightMeters,
  });
  return [east, up, -north];
}

/**
 * Inverse of `wgs84ToLocalThreeEnu`: converts local Three.js ENU coordinates
 * (+X = East, +Y = Up, +Z = South) back to WGS84 (lat, lon, ellipsoidal height).
 */
export function localThreeEnuToWgs84(
  x: number,
  y: number,
  z: number,
  anchor: SurveySplatAnchor
): SurveySplatAnchor {
  const pt = enuToWgs84(x, -z, y, {
    lat: anchor.lat,
    lon: anchor.lon,
    alt: anchor.baseHeightMeters,
  });
  return {
    lat: pt.lat,
    lon: pt.lon,
    baseHeightMeters: pt.alt,
  };
}

/**
 * Projects a Cesium ECEF camera pose into the active splat's local Three.js ENU frame
 * (+X = East, +Y = Up, +Z = South) so Three.js operates near (0, 0, 0) with zero
 * single-precision float jitter.
 */
export function cesiumCameraToLocalThree(
  pose: CesiumCameraPose,
  anchor: SurveySplatAnchor
): LocalThreeCameraPose {
  const originEcef = wgs84ToEcef(anchor.lat, anchor.lon, anchor.baseHeightMeters);
  const { Ev, Nv, Uv } = enuBasisAtOrigin(anchor.lat, anchor.lon);

  const projectVec = (v: Vec3): Vec3 => [
    dot3(v, Ev),
    dot3(v, Uv),
    -dot3(v, Nv),
  ];

  const deltaEcef = sub3(pose.positionWC, originEcef);
  const position = projectVec(deltaEcef);
  const right = normalize3(projectVec(pose.rightWC));
  const up = normalize3(projectVec(pose.upWC));
  // Three.js camera looks down -Z, so +Z axis is -directionWC
  const back = normalize3(
    projectVec([-pose.directionWC[0], -pose.directionWC[1], -pose.directionWC[2]])
  );

  return {
    position,
    right,
    up,
    back,
    fovyDeg: pose.fovyDeg,
    near: Math.max(0.05, pose.near),
    far: Math.max(pose.far, pose.near + 1000),
    aspect: pose.aspect > 0 ? pose.aspect : 16 / 9,
  };
}

// ============================================================================
// Geometry Helpers & Bounds Computation
// (Note: SparkJS renders splats at full resolution; `downsampleGaussianSplatGeometry`
//  is retained as an exported utility for offline tools and test compatibility.)
// ============================================================================

export function downsampleGaussianSplatGeometry(
  srcGeo: THREE.BufferGeometry,
  maxSplats: number
): { geometry: THREE.BufferGeometry; originalCount: number; finalCount: number; wasDownsampled: boolean } {
  const centerAttr = srcGeo.getAttribute('position') as THREE.BufferAttribute | undefined;
  const covAttr = srcGeo.getAttribute('covariance') as THREE.BufferAttribute | undefined;
  const colorAttr = srcGeo.getAttribute('color') as THREE.BufferAttribute | undefined;

  if (!centerAttr || !covAttr || !colorAttr) {
    return {
      geometry: srcGeo,
      originalCount: centerAttr?.count ?? 0,
      finalCount: centerAttr?.count ?? 0,
      wasDownsampled: false,
    };
  }

  const originalCount = centerAttr.count;
  if (originalCount <= maxSplats || maxSplats <= 0) {
    return {
      geometry: srcGeo,
      originalCount,
      finalCount: originalCount,
      wasDownsampled: false,
    };
  }

  const targetCount = maxSplats;
  const stride = originalCount / targetCount;
  const varianceScale = Math.min(2.25, Math.pow(originalCount / targetCount, 0.45));

  const srcCenters = centerAttr.array as Float32Array;
  const srcCovs = covAttr.array as Float32Array;
  const srcColors = colorAttr.array as Uint8Array | Uint8ClampedArray;

  const newCenters = new Float32Array(targetCount * 3);
  const newCovs = new Float32Array(targetCount * 6);
  const newColors = new Uint8Array(targetCount * 4);

  const sh1Attr = srcGeo.getAttribute('sphericalHarmonics1') as THREE.BufferAttribute | undefined;
  const sh2Attr = srcGeo.getAttribute('sphericalHarmonics2') as THREE.BufferAttribute | undefined;
  const sh3Attr = srcGeo.getAttribute('sphericalHarmonics3') as THREE.BufferAttribute | undefined;

  const newSh1 = sh1Attr ? new Uint32Array(targetCount * sh1Attr.itemSize) : undefined;
  const newSh2 = sh2Attr ? new Uint32Array(targetCount * sh2Attr.itemSize) : undefined;
  const newSh3 = sh3Attr ? new Uint32Array(targetCount * sh3Attr.itemSize) : undefined;

  const srcSh1 = sh1Attr?.array as Uint32Array | undefined;
  const srcSh2 = sh2Attr?.array as Uint32Array | undefined;
  const srcSh3 = sh3Attr?.array as Uint32Array | undefined;

  for (let i = 0; i < targetCount; i++) {
    const srcIdx = Math.min(originalCount - 1, Math.floor(i * stride));

    const c3 = i * 3;
    const sc3 = srcIdx * 3;
    newCenters[c3] = srcCenters[sc3];
    newCenters[c3 + 1] = srcCenters[sc3 + 1];
    newCenters[c3 + 2] = srcCenters[sc3 + 2];

    const v6 = i * 6;
    const sv6 = srcIdx * 6;
    newCovs[v6] = srcCovs[sv6] * varianceScale;
    newCovs[v6 + 1] = srcCovs[sv6 + 1] * varianceScale;
    newCovs[v6 + 2] = srcCovs[sv6 + 2] * varianceScale;
    newCovs[v6 + 3] = srcCovs[sv6 + 3] * varianceScale;
    newCovs[v6 + 4] = srcCovs[sv6 + 4] * varianceScale;
    newCovs[v6 + 5] = srcCovs[sv6 + 5] * varianceScale;

    const k4 = i * 4;
    const sk4 = srcIdx * 4;
    newColors[k4] = srcColors[sk4];
    newColors[k4 + 1] = srcColors[sk4 + 1];
    newColors[k4 + 2] = srcColors[sk4 + 2];
    newColors[k4 + 3] = srcColors[sk4 + 3];

    if (newSh1 && srcSh1 && sh1Attr) {
      const sz = sh1Attr.itemSize;
      for (let k = 0; k < sz; k++) newSh1[i * sz + k] = srcSh1[srcIdx * sz + k];
    }
    if (newSh2 && srcSh2 && sh2Attr) {
      const sz = sh2Attr.itemSize;
      for (let k = 0; k < sz; k++) newSh2[i * sz + k] = srcSh2[srcIdx * sz + k];
    }
    if (newSh3 && srcSh3 && sh3Attr) {
      const sz = sh3Attr.itemSize;
      for (let k = 0; k < sz; k++) newSh3[i * sz + k] = srcSh3[srcIdx * sz + k];
    }
  }

  const downsampled = createGaussianSplatGeometry(newCenters, newCovs, newColors, {
    sphericalHarmonics1: newSh1,
    sphericalHarmonics2: newSh2,
    sphericalHarmonics3: newSh3,
  });

  srcGeo.dispose();

  return {
    geometry: downsampled,
    originalCount,
    finalCount: targetCount,
    wasDownsampled: true,
  };
}

function isFiniteBox(box: THREE.Box3 | null | undefined): boolean {
  if (!box || box.isEmpty()) return false;
  const { min, max } = box;
  return (
    Number.isFinite(min.x) &&
    Number.isFinite(min.y) &&
    Number.isFinite(min.z) &&
    Number.isFinite(max.x) &&
    Number.isFinite(max.y) &&
    Number.isFinite(max.z)
  );
}

function expandBoxByTransformedBox(
  target: THREE.Box3,
  localBox: THREE.Box3,
  matrix: THREE.Matrix4,
  cornerScratch: THREE.Vector3
): void {
  const { min, max } = localBox;
  const xs = [min.x, max.x];
  const ys = [min.y, max.y];
  const zs = [min.z, max.z];
  for (let ix = 0; ix < 2; ix++) {
    for (let iy = 0; iy < 2; iy++) {
      for (let iz = 0; iz < 2; iz++) {
        cornerScratch.set(xs[ix], ys[iy], zs[iz]).applyMatrix4(matrix);
        target.expandByPoint(cornerScratch);
      }
    }
  }
}

/**
 * Computes world-space bounding box & size for an Object3D containing SparkJS `SplatMesh`
 * or standard Three.js splat/mesh children.
 */
export function computeObjectBounds(object: THREE.Object3D): {
  box: THREE.Box3;
  center: THREE.Vector3;
  size: THREE.Vector3;
} {
  object.updateMatrixWorld(true);
  const box = new THREE.Box3();
  const cornerScratch = new THREE.Vector3();
  let foundSplat = false;

  object.traverse((child) => {
    const maybeSplat = child as unknown as {
      isGaussianSplat?: boolean;
      boundingBox?: THREE.Box3 | null;
      computeBoundingBox?: () => void;
      getBoundingBox?: (centersOnly?: boolean) => THREE.Box3;
      matrixWorld: THREE.Matrix4;
    };

    if (typeof maybeSplat.getBoundingBox === 'function') {
      try {
        const localBox = maybeSplat.getBoundingBox(true);
        if (isFiniteBox(localBox)) {
          expandBoxByTransformedBox(box, localBox, maybeSplat.matrixWorld, cornerScratch);
          foundSplat = true;
          return;
        }
      } catch {
        // Fallback below if SplatMesh isn't initialized yet
      }
    }

    if (maybeSplat.isGaussianSplat) {
      if (!maybeSplat.boundingBox && typeof maybeSplat.computeBoundingBox === 'function') {
        maybeSplat.computeBoundingBox();
      }
      if (maybeSplat.boundingBox && isFiniteBox(maybeSplat.boundingBox)) {
        expandBoxByTransformedBox(box, maybeSplat.boundingBox, maybeSplat.matrixWorld, cornerScratch);
        foundSplat = true;
      }
    }
  });

  if (!foundSplat || !isFiniteBox(box)) {
    box.makeEmpty();
    box.setFromObject(object);
  }

  if (!isFiniteBox(box)) {
    box.set(new THREE.Vector3(-1, 0, -1), new THREE.Vector3(1, 2, 1));
  }

  const center = box.getCenter(new THREE.Vector3());
  const size = box.getSize(new THREE.Vector3());
  return { box, center, size };
}

function detectSoftwareWebGL(): boolean {
  try {
    const probe = document.createElement('canvas');
    const gl = probe.getContext('webgl2') || probe.getContext('webgl');
    if (!gl) return true;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    if (!ext) return false;
    const rendererStr = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || '');
    return /swiftshader|llvmpipe|software|mesa offscreen|basic render/i.test(rendererStr);
  } catch {
    return false;
  }
}

function extractCesiumCameraPose(
  viewer: any,
  overrideAspect?: number
): CesiumCameraPose | null {
  const cam = viewer?.camera;
  const canvas = viewer?.scene?.canvas as HTMLCanvasElement | undefined;
  if (!cam?.positionWC || !cam?.rightWC || !cam?.upWC || !cam?.directionWC || !canvas) {
    return null;
  }

  const frustum = cam.frustum;
  const aspect =
    typeof overrideAspect === 'number' && Number.isFinite(overrideAspect) && overrideAspect > 0
      ? overrideAspect
      : canvas.clientWidth > 0 && canvas.clientHeight > 0
        ? canvas.clientWidth / canvas.clientHeight
        : canvas.width > 0 && canvas.height > 0
          ? canvas.width / canvas.height
          : 16 / 9;

  let fovyRad: number | null = null;
  if (frustum && typeof frustum.fovy === 'number' && Number.isFinite(frustum.fovy) && frustum.fovy > 0) {
    fovyRad = frustum.fovy;
  } else if (frustum && typeof frustum.fov === 'number' && Number.isFinite(frustum.fov) && frustum.fov > 0) {
    // Cesium PerspectiveFrustum.fov is the wider-axis FOV; convert when aspect >= 1
    if (aspect >= 1) {
      fovyRad = 2 * Math.atan(Math.tan(frustum.fov / 2) / aspect);
    } else {
      fovyRad = frustum.fov;
    }
  }

  const fovyDeg = fovyRad ? (fovyRad * 180) / Math.PI : 53.13;
  const near =
    frustum && typeof frustum.near === 'number' && Number.isFinite(frustum.near)
      ? Math.max(0.05, frustum.near)
      : 0.1;
  const far =
    frustum && typeof frustum.far === 'number' && Number.isFinite(frustum.far)
      ? Math.min(Math.max(frustum.far, near + 1000), 1e8)
      : 1e7;

  return {
    positionWC: [cam.positionWC.x, cam.positionWC.y, cam.positionWC.z],
    rightWC: [cam.rightWC.x, cam.rightWC.y, cam.rightWC.z],
    upWC: [cam.upWC.x, cam.upWC.y, cam.upWC.z],
    directionWC: [cam.directionWC.x, cam.directionWC.y, cam.directionWC.z],
    fovyDeg,
    near,
    far,
    aspect,
  };
}

function readSplatMeshCount(splatMesh: SplatMesh): number {
  const fromSource = splatMesh.splats?.getNumSplats?.();
  if (typeof fromSource === 'number' && Number.isFinite(fromSource) && fromSource > 0) {
    return fromSource;
  }
  const fromPacked = splatMesh.packedSplats?.numSplats;
  if (typeof fromPacked === 'number' && Number.isFinite(fromPacked) && fromPacked > 0) {
    return fromPacked;
  }
  const fromExt = splatMesh.extSplats?.numSplats;
  if (typeof fromExt === 'number' && Number.isFinite(fromExt) && fromExt > 0) {
    return fromExt;
  }
  return 0;
}

function computeLocalSplatBounds(splatMesh: SplatMesh): THREE.Box3 {
  try {
    const rawBox = splatMesh.getBoundingBox(true);
    if (isFiniteBox(rawBox)) {
      return rawBox.clone();
    }
  } catch {
    // Fall back to unit bounding box if splat centers are degenerate
  }
  return new THREE.Box3(new THREE.Vector3(-1, 0, -1), new THREE.Vector3(1, 2, 1));
}

interface CachedSurveySplat {
  surveyId: string;
  sourceKey: string;
  format: OverlaySplatFormat;
  pivot: THREE.Group;
  holder: THREE.Group;
  splat: SplatMesh;
  localBounds: THREE.Box3;
  splatCount: number;
  originalSplatCount: number;
  wasDownsampled: boolean;
  boundsSizeMeters: Vec3;
  placement: SplatPlacement;
}

// ============================================================================
// SparkJS Splat Overlay Manager
// ============================================================================

export function createSplatOverlayManager(
  containerEl: HTMLElement,
  options?: { onLog?: (message: string, level?: LogLevel) => void }
): SplatOverlayManager {
  const log = (msg: string, level: LogLevel = 'info') => {
    options?.onLog?.(msg, level);
  };

  let canvas: HTMLCanvasElement | null = null;
  let renderer: THREE.WebGLRenderer | null = null;
  let sparkRenderer: SparkRenderer | null = null;
  let rendererReady = false;
  let rendererInitPromise: Promise<SplatOverlayBackend> | null = null;
  let activeBackend: SplatOverlayBackend | 'uninitialized' = 'uninitialized';
  let isSoftwareGl = false;

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(53.13, 16 / 9, 0.1, 1e7);
  camera.matrixAutoUpdate = true;

  const entries = new Map<string, CachedSurveySplat>();
  let activeSurveyId: string | null = null;
  let lastViewportWidth = 0;
  let lastViewportHeight = 0;
  let lastPixelRatio = 0;

  // Reusable math scratch objects (zero per-frame allocations)
  const tmpMat4 = new THREE.Matrix4();
  const tmpRight = new THREE.Vector3();
  const tmpUp = new THREE.Vector3();
  const tmpBack = new THREE.Vector3();
  const tmpPos = new THREE.Vector3();
  const tmpBox = new THREE.Box3();
  const tmpCenter = new THREE.Vector3();
  const tmpCorner = new THREE.Vector3();

  function ensureCanvas(): HTMLCanvasElement {
    if (canvas) return canvas;
    const c = document.createElement('canvas');
    c.id = 'splat-overlay-canvas';
    c.setAttribute('aria-hidden', 'true');
    c.style.position = 'absolute';
    c.style.inset = '0';
    c.style.width = '100%';
    c.style.height = '100%';
    c.style.pointerEvents = 'none';
    c.style.zIndex = '2';
    c.style.background = 'transparent';
    containerEl.appendChild(c);
    canvas = c;
    return c;
  }

  async function ensureRenderer(): Promise<SplatOverlayBackend> {
    if (renderer && sparkRenderer && rendererReady && activeBackend !== 'uninitialized') {
      return activeBackend;
    }
    if (rendererInitPromise) {
      return rendererInitPromise;
    }

    rendererInitPromise = Promise.resolve().then(() => {
      const overlayCanvas = ensureCanvas();
      isSoftwareGl = detectSoftwareWebGL();

      // SparkJS explicitly recommends antialias: false on WebGLRenderer for performance
      // and accurate Gaussian alpha accumulation; preserveDrawingBuffer enables crisp
      // synchronous canvas compositing onto Cesium captures/snapshots.
      const candidate = new THREE.WebGLRenderer({
        canvas: overlayCanvas,
        alpha: true,
        antialias: false,
        premultipliedAlpha: true,
        preserveDrawingBuffer: true,
        powerPreference: 'high-performance',
      });
      candidate.setClearColor(0x000000, 0);
      candidate.outputColorSpace = THREE.SRGBColorSpace;
      candidate.toneMapping = THREE.NoToneMapping;

      const spark = new SparkRenderer({
        renderer: candidate,
        premultipliedAlpha: true,
        autoUpdate: true,
        preUpdate: true,
        sortRadial: true,
        preBlurAmount: 0.0,
        blurAmount: 0.3,
        enableLod: false,
      });
      scene.add(spark);

      renderer = candidate;
      sparkRenderer = spark;
      rendererReady = true;
      activeBackend = 'spark-webgl2';

      log(
        `Splat overlay renderer initialized (SparkJS WebGL2 · full resolution${isSoftwareGl ? ' · software GL' : ''}).`,
        'ok'
      );
      return activeBackend;
    });

    try {
      return await rendererInitPromise;
    } catch (err) {
      rendererInitPromise = null;
      throw err;
    }
  }

  function applyPivotTransform(entry: CachedSurveySplat): void {
    const p = entry.placement;
    const totalVerticalOffset = (p.verticalOffsetMeters || 0) + (p.offsetMeters || 0);
    const scale = Number.isFinite(p.scale) && p.scale > 0 ? p.scale : 1;
    const headingRad = -degToRad(Number.isFinite(p.headingDeg) ? p.headingDeg : 0);
    const upAxis: SplatUpAxis = p.upAxis === 'z-up' ? 'z-up' : 'y-up';
    const originMode: SplatOriginMode = p.originMode === 'enu-origin' ? 'enu-origin' : 'auto-ground';

    // Apply source up-axis conversion on the inner SplatMesh before grounding/origin offset:
    // - 'y-up' (glTF / render_views.py --yup): identity
    // - 'z-up' (Blender / COLMAP / ENU Z-up): rotate -90 deg around X so +Z becomes +Y (Up) and +Y (North) becomes -Z
    entry.splat.rotation.set(upAxis === 'z-up' ? -Math.PI * 0.5 : 0, 0, 0);
    entry.splat.position.set(0, 0, 0);
    entry.splat.updateMatrix();
    entry.holder.position.set(0, 0, 0);

    if (originMode === 'auto-ground') {
      tmpBox.makeEmpty();
      expandBoxByTransformedBox(tmpBox, entry.localBounds, entry.splat.matrix, tmpCorner);
      if (isFiniteBox(tmpBox)) {
        tmpBox.getCenter(tmpCenter);
        entry.holder.position.set(-tmpCenter.x, -tmpBox.min.y, -tmpCenter.z);
      }
    }

    entry.pivot.position.set(0, totalVerticalOffset, 0);
    entry.pivot.rotation.set(0, headingRad, 0);
    entry.pivot.scale.setScalar(scale);
    entry.pivot.updateMatrixWorld(true);
    sparkRenderer?.setDirty();
  }

  function disposeEntry(entry: CachedSurveySplat): void {
    scene.remove(entry.pivot);
    try {
      entry.splat.dispose();
    } catch {
      // ignore
    }
  }

  function syncVisibility(): void {
    for (const [id, entry] of entries) {
      entry.pivot.visible = id === activeSurveyId;
    }
    const hasVisible = Boolean(activeSurveyId && entries.has(activeSurveyId));
    if (canvas) {
      canvas.style.opacity = hasVisible ? '1' : '0';
    }
    if (hasVisible) {
      sparkRenderer?.setDirty();
    } else {
      sparkRenderer?.clearSplats();
    }
  }

  function syncRendererSize(targetCssW: number, targetCssH: number, dpr: number): void {
    if (!renderer || !rendererReady) return;
    const w = Math.max(1, Math.round(targetCssW));
    const h = Math.max(1, Math.round(targetCssH));
    const maxDpr = isSoftwareGl ? 1 : 2;
    const clampedDpr = Math.max(1, Math.min(maxDpr, dpr));
    if (w !== lastViewportWidth || h !== lastViewportHeight || clampedDpr !== lastPixelRatio) {
      renderer.setPixelRatio(clampedDpr);
      renderer.setSize(w, h, false);
      lastViewportWidth = w;
      lastViewportHeight = h;
      lastPixelRatio = clampedDpr;
    }
  }

  function syncThreeCameraFromCesium(
    viewer: any,
    anchor: SurveySplatAnchor,
    overrideAspect?: number
  ): boolean {
    const pose = extractCesiumCameraPose(viewer, overrideAspect);
    if (!pose) return false;

    const local = cesiumCameraToLocalThree(pose, anchor);
    tmpRight.set(local.right[0], local.right[1], local.right[2]);
    tmpUp.set(local.up[0], local.up[1], local.up[2]);
    tmpBack.set(local.back[0], local.back[1], local.back[2]);
    tmpPos.set(local.position[0], local.position[1], local.position[2]);

    tmpMat4.makeBasis(tmpRight, tmpUp, tmpBack);
    tmpMat4.setPosition(tmpPos);

    camera.position.copy(tmpPos);
    camera.quaternion.setFromRotationMatrix(tmpMat4);
    camera.fov = local.fovyDeg;
    camera.aspect = local.aspect;
    camera.near = local.near;
    camera.far = local.far;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld(true);
    return true;
  }

  async function installParsedSplat(
    surveyId: string,
    sourceKey: string,
    format: OverlaySplatFormat,
    buffer: ArrayBuffer,
    placement: SplatPlacement,
    fileName?: string
  ): Promise<LoadedSplatResult> {
    if (buffer.byteLength === 0) {
      throw new Error('Splat file is empty (0 bytes).');
    }

    const backend = await ensureRenderer();
    const fileType = overlayFormatToSparkFileType(format);

    const splatMesh = new SplatMesh({
      fileBytes: new Uint8Array(buffer),
      fileType,
      fileName: fileName || sourceKey,
    });

    try {
      await splatMesh.initialized;
    } catch (initErr: any) {
      try {
        splatMesh.dispose();
      } catch {
        // ignore
      }
      throw new Error(
        initErr?.message
          ? `Failed to decode ${format.toUpperCase()} splat: ${initErr.message}`
          : `Failed to decode ${format.toUpperCase()} splat.`
      );
    }

    const splatCount = readSplatMeshCount(splatMesh);
    if (splatCount <= 0) {
      splatMesh.dispose();
      throw new Error(`Parsed 0 splats from ${format.toUpperCase()} asset.`);
    }

    log(
      `Loaded ${splatCount.toLocaleString()} Gaussian splats at full resolution (${format.toUpperCase()} · ${backend.toUpperCase()}).`,
      'ok'
    );

    splatMesh.frustumCulled = false;
    const localBounds = computeLocalSplatBounds(splatMesh);
    const localSize = localBounds.getSize(new THREE.Vector3());

    const splatHolder = new THREE.Group();
    splatHolder.add(splatMesh);

    const pivot = new THREE.Group();
    pivot.name = `survey-splat-${surveyId}`;
    pivot.add(splatHolder);

    // Replace any existing splat for this survey
    const prev = entries.get(surveyId);
    if (prev) {
      disposeEntry(prev);
      entries.delete(surveyId);
    }

    const entry: CachedSurveySplat = {
      surveyId,
      sourceKey,
      format,
      pivot,
      holder: splatHolder,
      splat: splatMesh,
      localBounds,
      splatCount,
      originalSplatCount: splatCount,
      wasDownsampled: false,
      boundsSizeMeters: [
        Number(localSize.x.toFixed(2)),
        Number(localSize.y.toFixed(2)),
        Number(localSize.z.toFixed(2)),
      ],
      placement: {
        anchor: { ...placement.anchor },
        verticalOffsetMeters: placement.verticalOffsetMeters || 0,
        headingDeg: placement.headingDeg || 0,
        scale: placement.scale > 0 ? placement.scale : 1,
        offsetMeters: placement.offsetMeters || 0,
        originMode: placement.originMode === 'enu-origin' ? 'enu-origin' : 'auto-ground',
        upAxis: placement.upAxis === 'z-up' ? 'z-up' : 'y-up',
      },
    };

    applyPivotTransform(entry);
    scene.add(pivot);
    entries.set(surveyId, entry);
    activeSurveyId = surveyId;
    syncVisibility();

    return {
      surveyId,
      sourceKey,
      format,
      splatCount,
      originalSplatCount: splatCount,
      wasDownsampled: false,
      boundsSizeMeters: entry.boundsSizeMeters,
      anchor: { ...entry.placement.anchor },
      backend,
    };
  }

  async function loadSurveySplatFromUrl(
    surveyId: string,
    url: string,
    placement: SplatPlacement
  ): Promise<LoadedSplatResult> {
    const trimmed = String(url || '').trim();
    if (!trimmed) {
      throw new Error('Empty splat URL.');
    }
    const format = inferOverlaySplatFormat(trimmed);
    if (!format) {
      throw new Error('Unsupported splat URL format. Expected .spz, .sog, .ply, .splat, .ksplat, or .rad.');
    }

    // Reuse cached SplatMesh if this exact survey+URL is already loaded
    const existing = entries.get(surveyId);
    if (existing && existing.sourceKey === trimmed) {
      existing.placement = {
        anchor: { ...placement.anchor },
        verticalOffsetMeters: placement.verticalOffsetMeters || 0,
        headingDeg: placement.headingDeg || 0,
        scale: placement.scale > 0 ? placement.scale : 1,
        offsetMeters: placement.offsetMeters || 0,
        originMode: placement.originMode === 'enu-origin' ? 'enu-origin' : 'auto-ground',
        upAxis: placement.upAxis === 'z-up' ? 'z-up' : 'y-up',
      };
      applyPivotTransform(existing);
      activeSurveyId = surveyId;
      syncVisibility();
      return {
        surveyId,
        sourceKey: trimmed,
        format: existing.format,
        splatCount: existing.splatCount,
        originalSplatCount: existing.originalSplatCount,
        wasDownsampled: existing.wasDownsampled,
        boundsSizeMeters: existing.boundsSizeMeters,
        anchor: { ...existing.placement.anchor },
        backend: activeBackend === 'uninitialized' ? 'spark-webgl2' : activeBackend,
      };
    }

    let response: Response;
    try {
      response = await fetch(trimmed, { mode: 'cors' });
    } catch (netErr: any) {
      throw new Error(
        `Network or CORS error fetching splat URL: ${netErr?.message || 'request blocked'}`
      );
    }

    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText || 'Error'} fetching splat URL.`);
    }

    const buffer = await response.arrayBuffer();
    const cleanFileName = trimmed.split(/[?#]/)[0].split('/').pop() || trimmed;
    return installParsedSplat(surveyId, trimmed, format, buffer, placement, cleanFileName);
  }

  async function loadSurveySplatFromFile(
    surveyId: string,
    file: File,
    placement: SplatPlacement
  ): Promise<LoadedSplatResult> {
    const format = inferOverlaySplatFormat(file.name);
    if (!format) {
      throw new Error(
        `Unsupported file "${file.name}". Drop a .spz, .sog, .ply, .splat, .ksplat, or .rad file.`
      );
    }
    const buffer = await file.arrayBuffer();
    return installParsedSplat(surveyId, `file:${file.name}`, format, buffer, placement, file.name);
  }

  function setActiveSurvey(surveyId: string | null): void {
    activeSurveyId = surveyId;
    syncVisibility();
    if (!activeSurveyId || !entries.has(activeSurveyId)) {
      if (renderer && rendererReady) {
        renderer.clear();
      }
    }
  }

  function hasCachedSplat(surveyId: string, sourceKey?: string): boolean {
    const entry = entries.get(surveyId);
    if (!entry) return false;
    if (sourceKey !== undefined) {
      return entry.sourceKey === sourceKey;
    }
    return true;
  }

  function updatePlacement(surveyId: string, partial: Partial<SplatPlacement>): void {
    const entry = entries.get(surveyId);
    if (!entry) return;
    if (partial.anchor) {
      entry.placement.anchor = { ...partial.anchor };
    }
    if (typeof partial.verticalOffsetMeters === 'number' && Number.isFinite(partial.verticalOffsetMeters)) {
      entry.placement.verticalOffsetMeters = partial.verticalOffsetMeters;
    }
    if (typeof partial.headingDeg === 'number' && Number.isFinite(partial.headingDeg)) {
      entry.placement.headingDeg = partial.headingDeg;
    }
    if (typeof partial.scale === 'number' && Number.isFinite(partial.scale) && partial.scale > 0) {
      entry.placement.scale = partial.scale;
    }
    if (typeof partial.offsetMeters === 'number' && Number.isFinite(partial.offsetMeters)) {
      entry.placement.offsetMeters = partial.offsetMeters;
    }
    if (partial.originMode === 'auto-ground' || partial.originMode === 'enu-origin') {
      entry.placement.originMode = partial.originMode;
    }
    if (partial.upAxis === 'y-up' || partial.upAxis === 'z-up') {
      entry.placement.upAxis = partial.upAxis;
    }
    applyPivotTransform(entry);
  }

  function renameSurveyId(oldSurveyId: string, newSurveyId: string): void {
    if (!oldSurveyId || !newSurveyId || oldSurveyId === newSurveyId) return;
    const entry = entries.get(oldSurveyId);
    if (entry) {
      entries.delete(oldSurveyId);
      entry.surveyId = newSurveyId;
      entry.pivot.name = `survey-splat-${newSurveyId}`;
      entries.set(newSurveyId, entry);
    }
    if (activeSurveyId === oldSurveyId) {
      activeSurveyId = newSurveyId;
    }
    syncVisibility();
  }

  function removeSurveySplat(surveyId: string): void {
    const existing = entries.get(surveyId);
    if (existing) {
      disposeEntry(existing);
      entries.delete(surveyId);
    }
    syncVisibility();
    if ((!activeSurveyId || !entries.has(activeSurveyId)) && renderer && rendererReady) {
      renderer.clear();
    }
  }

  function renderFrame(viewer: any): void {
    if (!renderer || !rendererReady) return;
    const entry = activeSurveyId ? entries.get(activeSurveyId) : undefined;
    if (!entry || !entry.pivot.visible) {
      return;
    }
    const cesiumCanvas = viewer?.scene?.canvas as HTMLCanvasElement | undefined;
    if (!cesiumCanvas) return;

    const cssW = cesiumCanvas.clientWidth || cesiumCanvas.width;
    const cssH = cesiumCanvas.clientHeight || cesiumCanvas.height;
    if (cssW <= 0 || cssH <= 0) return;

    const dpr = cesiumCanvas.clientWidth > 0 ? cesiumCanvas.width / cesiumCanvas.clientWidth : 1;
    syncRendererSize(cssW, cssH, dpr);

    if (!syncThreeCameraFromCesium(viewer, entry.placement.anchor)) return;
    renderer.render(scene, camera);
  }

  function renderForCapture(
    viewer: any,
    targetW: number,
    targetH: number
  ): HTMLCanvasElement | null {
    if (!renderer || !rendererReady || !canvas) return null;
    const entry = activeSurveyId ? entries.get(activeSurveyId) : undefined;
    if (!entry || !entry.pivot.visible || entry.splatCount <= 0) {
      return null;
    }

    const w = Math.max(1, Math.round(targetW));
    const h = Math.max(1, Math.round(targetH));
    // Match exact pixel resolution with pixelRatio = 1 for crisp 1:1 compositing
    syncRendererSize(w, h, 1);

    if (!syncThreeCameraFromCesium(viewer, entry.placement.anchor, w / h)) {
      return null;
    }
    renderer.render(scene, camera);
    return canvas;
  }

  function getActiveSplatStats(): ActiveSplatStats {
    const entry = activeSurveyId ? entries.get(activeSurveyId) : undefined;
    const visible = Boolean(entry && entry.pivot.visible && entry.splatCount > 0 && rendererReady);
    return {
      hasVisibleSplat: visible,
      splatCount: visible && entry ? entry.splatCount : 0,
      originalSplatCount: visible && entry ? entry.originalSplatCount : 0,
      surveyId: activeSurveyId,
      sourceKey: entry?.sourceKey ?? null,
      backend: activeBackend,
    };
  }

  function dispose(): void {
    for (const entry of entries.values()) {
      disposeEntry(entry);
    }
    entries.clear();
    if (sparkRenderer) {
      try {
        scene.remove(sparkRenderer);
        sparkRenderer.dispose();
      } catch {
        // ignore
      }
      sparkRenderer = null;
    }
    if (renderer) {
      try {
        renderer.dispose();
      } catch {
        // ignore
      }
      renderer = null;
      rendererReady = false;
      activeBackend = 'uninitialized';
    }
    if (canvas) {
      canvas.remove();
      canvas = null;
    }
  }

  return {
    getCanvas: () => canvas,
    loadSurveySplatFromUrl,
    loadSurveySplatFromFile,
    setActiveSurvey,
    hasCachedSplat,
    updatePlacement,
    renameSurveyId,
    removeSurveySplat,
    renderFrame,
    renderForCapture,
    getActiveSplatStats,
    dispose,
  };
}
