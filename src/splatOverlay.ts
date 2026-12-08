/**
 * Cesium-Depth-Aware SparkJS Gaussian Splat Overlay for NoDRONE.
 *
 * - Draws directly into Cesium's own WebGL2 context (`viewer.scene.context._gl`)
 *   on `viewer.scene.canvas` — no separate stacked canvas.
 * - Samples Cesium's resolved terrain + 3D Tiles depth buffer (`globeDepthTexture`
 *   with `depthStencilTexture` fallback) in SparkJS's fragment shader so terrain,
 *   buildings, and 3D Tiles properly occlude splats behind them.
 * - Tracks Cesium's camera every frame in a local East-North-Up (ENU) frame
 *   centered on the active survey's Geo-Box / splat anchor to avoid float jitter.
 * - Enables SparkJS LoD (`enableLod: true`) and streams remote `.rad` archives
 *   by URL with `paged: true` via HTTP Range requests instead of downloading the
 *   entire file up front.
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

export type SplatOverlayBackend = 'spark-cesium-webgl2' | 'spark-webgl2' | 'webgpu' | 'webgl2';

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
  isPaged?: boolean;
}

export interface ActiveSplatStats {
  hasVisibleSplat: boolean;
  splatCount: number;
  originalSplatCount: number;
  surveyId: string | null;
  sourceKey: string | null;
  backend: SplatOverlayBackend | 'uninitialized';
  depthOcclusionActive: boolean;
}

export interface CesiumDepthInfo {
  glTexture: WebGLTexture | null;
  width: number;
  height: number;
  isPackedRgba: boolean;
  useLogDepth: boolean;
  near: number;
  far: number;
  log2FarDepthFromNearPlusOne: number;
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
// Pure ENU Anchor, Format Detection, Depth Math & Camera Sync (Node/Vitest safe)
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
 * Converts a Three.js clip-space `ndcZ` in `[-1, 1]` to positive eye-space distance
 * in meters along the camera forward axis, given perspective `[near, far]`.
 */
export function computeThreeEyeDepthMeters(ndcZ: number, near: number, far: number): number {
  const depth01 = Math.max(0, Math.min(1, ndcZ * 0.5 + 0.5));
  const denom = Math.max(1e-6, far - depth01 * (far - near));
  return (near * far) / denom;
}

/**
 * Unpacks Cesium's `czm_packDepth` RGBA8 value (each channel normalized in `[0, 1]`)
 * back into scalar depth in `[0, 1)`. Returns `0` for packed sky (`1.0`).
 */
export function unpackCesiumRgbaDepth(r: number, g: number, b: number, a: number): number {
  return r + g / 255 + b / 65025 + a / 16581375;
}

/**
 * Converts a raw Cesium depth buffer value (`[0, 1]`) to positive eye-space distance
 * in meters, supporting both Cesium's logarithmic depth buffer (`czm_reverseLogDepth`)
 * and standard hyperbolic perspective depth.
 * Returns `Infinity` for sky/background depth (`>= 0.99999`, or `<= 0` when packed RGBA).
 */
export function computeCesiumEyeDepthMeters(
  rawDepth: number,
  near: number,
  far: number,
  useLogDepth: boolean,
  log2FarDepthFromNearPlusOne?: number,
  isPackedRgba = false
): number {
  if ((isPackedRgba && rawDepth <= 0) || rawDepth >= 0.99999) {
    return Number.POSITIVE_INFINITY;
  }
  if (useLogDepth) {
    const log2Span =
      typeof log2FarDepthFromNearPlusOne === 'number' &&
      Number.isFinite(log2FarDepthFromNearPlusOne) &&
      log2FarDepthFromNearPlusOne > 0
        ? log2FarDepthFromNearPlusOne
        : Math.log2(Math.max(2, far - near + 1));
    const depthFromNear = Math.pow(2, rawDepth * log2Span) - 1;
    return depthFromNear + near;
  }
  const denom = Math.max(1e-6, far - rawDepth * (far - near));
  return (near * far) / denom;
}

/**
 * Extracts Cesium's live resolved terrain + 3D Tiles depth texture and frustum
 * depth parameters from a CesiumJS Viewer after `scene.render()`.
 *
 * Prefers `context.uniformState.globeDepthTexture` (RGBA8 packed depth that Cesium
 * populates for globe terrain and merges with 3D Tiles via `executeUpdateDepth`,
 * even when `globe.depthTestAgainstTerrain === false`), falling back to the raw
 * hardware `depthStencilTexture` on `view.globeDepth` or `view.sceneFramebuffer`.
 */
export function extractCesiumDepthInfo(viewer: any): CesiumDepthInfo {
  const scene = viewer?.scene;
  const context = scene?.context;
  const uniformState = context?.uniformState;
  const view = scene?._view ?? scene?.view;
  const frustum = viewer?.camera?.frustum;

  const useLogDepth = Boolean(scene?.frameState?.useLogDepth ?? scene?.logarithmicDepthBuffer);

  const curFrustum = uniformState?.currentFrustum;
  const firstFrustumCmd = view?.frustumCommandsList?.[0];
  const nearCandidate =
    typeof curFrustum?.x === 'number' && Number.isFinite(curFrustum.x) && curFrustum.x > 0
      ? curFrustum.x
      : typeof firstFrustumCmd?.near === 'number' &&
          Number.isFinite(firstFrustumCmd.near) &&
          firstFrustumCmd.near > 0
        ? firstFrustumCmd.near
        : typeof frustum?.near === 'number' && Number.isFinite(frustum.near) && frustum.near > 0
          ? frustum.near
          : 0.1;

  const farCandidate =
    typeof curFrustum?.y === 'number' &&
    Number.isFinite(curFrustum.y) &&
    curFrustum.y > nearCandidate
      ? curFrustum.y
      : typeof firstFrustumCmd?.far === 'number' &&
          Number.isFinite(firstFrustumCmd.far) &&
          firstFrustumCmd.far > nearCandidate
        ? firstFrustumCmd.far
        : typeof frustum?.far === 'number' &&
            Number.isFinite(frustum.far) &&
            frustum.far > nearCandidate
          ? frustum.far
          : Math.max(nearCandidate + 1000, 1e7);

  const log2SpanCandidate = uniformState?.log2FarDepthFromNearPlusOne;
  const log2FarDepthFromNearPlusOne =
    typeof log2SpanCandidate === 'number' &&
    Number.isFinite(log2SpanCandidate) &&
    log2SpanCandidate > 0
      ? log2SpanCandidate
      : Math.log2(Math.max(2, farCandidate - nearCandidate + 1));

  // 1. Primary: Cesium's packed RGBA globe+3DTiles depth texture (`czm_globeDepthTexture`)
  const defaultTex = context?.defaultTexture;
  const globeDepthTex = uniformState?.globeDepthTexture;
  if (
    globeDepthTex &&
    globeDepthTex !== defaultTex &&
    globeDepthTex._texture &&
    typeof globeDepthTex.width === 'number' &&
    globeDepthTex.width > 0 &&
    typeof globeDepthTex.height === 'number' &&
    globeDepthTex.height > 0
  ) {
    return {
      glTexture: globeDepthTex._texture as WebGLTexture,
      width: globeDepthTex.width,
      height: globeDepthTex.height,
      isPackedRgba: true,
      useLogDepth,
      near: nearCandidate,
      far: farCandidate,
      log2FarDepthFromNearPlusOne,
    };
  }

  // 2. Fallback: raw hardware DEPTH24_STENCIL8 texture on globeDepth or sceneFramebuffer
  const rawDepthTex =
    view?.globeDepth?.depthStencilTexture ??
    view?.globeDepth?.colorFramebufferManager?.getDepthStencilTexture?.() ??
    view?.sceneFramebuffer?.depthStencilTexture ??
    view?.sceneFramebuffer?._colorFramebuffer?.getDepthStencilTexture?.();

  if (
    rawDepthTex &&
    rawDepthTex !== defaultTex &&
    rawDepthTex._texture &&
    typeof rawDepthTex.width === 'number' &&
    rawDepthTex.width > 0 &&
    typeof rawDepthTex.height === 'number' &&
    rawDepthTex.height > 0
  ) {
    return {
      glTexture: rawDepthTex._texture as WebGLTexture,
      width: rawDepthTex.width,
      height: rawDepthTex.height,
      isPackedRgba: false,
      useLogDepth,
      near: nearCandidate,
      far: farCandidate,
      log2FarDepthFromNearPlusOne,
    };
  }

  return {
    glTexture: null,
    width: 1,
    height: 1,
    isPackedRgba: false,
    useLogDepth,
    near: nearCandidate,
    far: farCandidate,
    log2FarDepthFromNearPlusOne,
  };
}

/**
 * SparkJS GLSL3 fragment shader extended with metric Cesium depth-buffer occlusion
 * against Cesium's terrain + 3D Tiles depth texture (`uCesiumDepthTex`).
 */
export const CESIUM_DEPTH_SPLAT_FRAGMENT_SHADER = `precision highp float;
precision highp int;

#include <splatDefines>

uniform float near;
uniform float far;
uniform vec2 renderSize;
uniform bool encodeLinear;
uniform float time;
uniform bool debugFlag;
uniform float maxStdDev;
uniform float minAlpha;
uniform bool disableFalloff;
uniform float falloff;

uniform sampler2D uCesiumDepthTex;
uniform float uCesiumDepthEnabled;
uniform float uCesiumDepthIsPacked;
uniform float uCesiumUseLogDepth;
uniform float uCesiumNear;
uniform float uCesiumFar;
uniform float uCesiumLog2FarDepthFromNearPlusOne;
uniform vec2 uCesiumDepthSize;

out vec4 fragColor;

in vec4 vRgba;
in vec2 vSplatUv;
in vec3 vNdc;
flat in uint vSplatIndex;
flat in float adjustedStdDev;

#include <logdepthbuf_pars_fragment>

void main() {
    vec4 rgba = vRgba;

    float z2 = dot(vSplatUv, vSplatUv);
    if (z2 > (adjustedStdDev * adjustedStdDev)) {
        discard;
    }

    if (rgba.a <= 1.0) {
        rgba.a = mix(rgba.a, rgba.a * exp(-0.5 * z2), falloff);
    } else {
        float a = exp((rgba.a * rgba.a - 1.0) / 2.718281828459045);
        float alpha = 1.0 - pow(1.0 - exp(-0.5 * z2), a);
        rgba.a = mix(1.0, alpha, falloff);
    }

    if (rgba.a < minAlpha) {
        discard;
    }

    if (uCesiumDepthEnabled > 0.5) {
        vec2 depthUv = clamp(gl_FragCoord.xy / max(vec2(1.0), renderSize), vec2(0.0), vec2(1.0));
        ivec2 maxCoord = max(ivec2(0), ivec2(uCesiumDepthSize) - ivec2(1));
        ivec2 depthCoord = clamp(ivec2(depthUv * uCesiumDepthSize), ivec2(0), maxCoord);
        vec4 depthSample = texelFetch(uCesiumDepthTex, depthCoord, 0);
        float cesiumRawDepth = uCesiumDepthIsPacked > 0.5
            ? dot(depthSample, vec4(1.0, 1.0 / 255.0, 1.0 / 65025.0, 1.0 / 16581375.0))
            : depthSample.r;
        bool isSky = (uCesiumDepthIsPacked > 0.5 && cesiumRawDepth <= 0.0) || cesiumRawDepth >= 0.99999;
        if (!isSky) {
            float cesiumEyeDepth;
            if (uCesiumUseLogDepth > 0.5) {
                float log2Depth = cesiumRawDepth * uCesiumLog2FarDepthFromNearPlusOne;
                cesiumEyeDepth = (exp2(log2Depth) - 1.0) + uCesiumNear;
            } else {
                cesiumEyeDepth = (uCesiumNear * uCesiumFar) /
                    max(1e-6, uCesiumFar - cesiumRawDepth * (uCesiumFar - uCesiumNear));
            }
            // gl_Position.w in Spark's splatVertex is clipCenter.w (exact linear eye-space distance in meters),
            // so 1.0 / gl_FragCoord.w avoids hyperbolic near/far precision loss at large Cesium far planes.
            float splatEyeDepth = 1.0 / max(1e-7, gl_FragCoord.w);
            if (splatEyeDepth > cesiumEyeDepth) {
                discard;
            }
        }
    }

    if (encodeLinear) {
        rgba.rgb = srgbToLinear(rgba.rgb);
    }

    #ifdef PREMULTIPLIED_ALPHA
        fragColor = vec4(rgba.rgb * rgba.a, rgba.a);
    #else
        fragColor = rgba;
    #endif

    #include <logdepthbuf_fragment>
}`;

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
// (Note: SparkJS renders splats natively with LoD; `downsampleGaussianSplatGeometry`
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

function computeLocalSplatBounds(splatMesh: SplatMesh): { box: THREE.Box3; isFallback: boolean } {
  try {
    const rawBox = splatMesh.getBoundingBox(true);
    if (isFiniteBox(rawBox)) {
      return { box: rawBox.clone(), isFallback: false };
    }
  } catch {
    // Fall back to unit bounding box if splat centers are empty/streaming
  }
  return {
    box: new THREE.Box3(new THREE.Vector3(-1, 0, -1), new THREE.Vector3(1, 2, 1)),
    isFallback: true,
  };
}

// ============================================================================
// WebGL2 State Snapshot & Restore for Shared Cesium Context Isolation
// ============================================================================

interface SavedWebGL2State {
  framebuffer: WebGLFramebuffer | null;
  readFramebuffer: WebGLFramebuffer | null;
  vao: WebGLVertexArrayObject | null;
  program: WebGLProgram | null;
  arrayBuffer: WebGLBuffer | null;
  viewport: Int32Array;
  scissorTest: boolean;
  scissorBox: Int32Array;
  blend: boolean;
  blendSrcRgb: number;
  blendDstRgb: number;
  blendSrcAlpha: number;
  blendDstAlpha: number;
  blendEqRgb: number;
  blendEqAlpha: number;
  depthTest: boolean;
  depthFunc: number;
  depthMask: boolean;
  stencilTest: boolean;
  colorMask: boolean[];
  cullFace: boolean;
  cullFaceMode: number;
  frontFace: number;
  activeTexture: number;
  unpackFlipY: boolean;
  unpackPremultiplyAlpha: boolean;
  unpackAlignment: number;
}

function captureWebGL2State(gl: WebGL2RenderingContext): SavedWebGL2State {
  return {
    framebuffer: gl.getParameter(gl.FRAMEBUFFER_BINDING),
    readFramebuffer: gl.getParameter(gl.READ_FRAMEBUFFER_BINDING),
    vao: gl.getParameter(gl.VERTEX_ARRAY_BINDING),
    program: gl.getParameter(gl.CURRENT_PROGRAM),
    arrayBuffer: gl.getParameter(gl.ARRAY_BUFFER_BINDING),
    viewport: gl.getParameter(gl.VIEWPORT),
    scissorTest: gl.isEnabled(gl.SCISSOR_TEST),
    scissorBox: gl.getParameter(gl.SCISSOR_BOX),
    blend: gl.isEnabled(gl.BLEND),
    blendSrcRgb: gl.getParameter(gl.BLEND_SRC_RGB),
    blendDstRgb: gl.getParameter(gl.BLEND_DST_RGB),
    blendSrcAlpha: gl.getParameter(gl.BLEND_SRC_ALPHA),
    blendDstAlpha: gl.getParameter(gl.BLEND_DST_ALPHA),
    blendEqRgb: gl.getParameter(gl.BLEND_EQUATION_RGB),
    blendEqAlpha: gl.getParameter(gl.BLEND_EQUATION_ALPHA),
    depthTest: gl.isEnabled(gl.DEPTH_TEST),
    depthFunc: gl.getParameter(gl.DEPTH_FUNC),
    depthMask: gl.getParameter(gl.DEPTH_WRITEMASK),
    stencilTest: gl.isEnabled(gl.STENCIL_TEST),
    colorMask: gl.getParameter(gl.COLOR_WRITEMASK),
    cullFace: gl.isEnabled(gl.CULL_FACE),
    cullFaceMode: gl.getParameter(gl.CULL_FACE_MODE),
    frontFace: gl.getParameter(gl.FRONT_FACE),
    activeTexture: gl.getParameter(gl.ACTIVE_TEXTURE),
    unpackFlipY: gl.getParameter(gl.UNPACK_FLIP_Y_WEBGL),
    unpackPremultiplyAlpha: gl.getParameter(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL),
    unpackAlignment: gl.getParameter(gl.UNPACK_ALIGNMENT),
  };
}

function restoreWebGL2State(gl: WebGL2RenderingContext, s: SavedWebGL2State, cesiumContext?: any): void {
  gl.bindVertexArray(s.vao);
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, s.framebuffer);
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, s.readFramebuffer);
  gl.useProgram(s.program);
  gl.bindBuffer(gl.ARRAY_BUFFER, s.arrayBuffer);

  gl.viewport(s.viewport[0], s.viewport[1], s.viewport[2], s.viewport[3]);
  if (s.scissorTest) gl.enable(gl.SCISSOR_TEST);
  else gl.disable(gl.SCISSOR_TEST);
  gl.scissor(s.scissorBox[0], s.scissorBox[1], s.scissorBox[2], s.scissorBox[3]);

  if (s.blend) gl.enable(gl.BLEND);
  else gl.disable(gl.BLEND);
  gl.blendFuncSeparate(s.blendSrcRgb, s.blendDstRgb, s.blendSrcAlpha, s.blendDstAlpha);
  gl.blendEquationSeparate(s.blendEqRgb, s.blendEqAlpha);

  if (s.depthTest) gl.enable(gl.DEPTH_TEST);
  else gl.disable(gl.DEPTH_TEST);
  gl.depthFunc(s.depthFunc);
  gl.depthMask(s.depthMask);

  if (s.stencilTest) gl.enable(gl.STENCIL_TEST);
  else gl.disable(gl.STENCIL_TEST);

  gl.colorMask(s.colorMask[0], s.colorMask[1], s.colorMask[2], s.colorMask[3]);

  if (s.cullFace) gl.enable(gl.CULL_FACE);
  else gl.disable(gl.CULL_FACE);
  gl.cullFace(s.cullFaceMode);
  gl.frontFace(s.frontFace);

  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, s.unpackFlipY);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, s.unpackPremultiplyAlpha);
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, s.unpackAlignment);
  gl.activeTexture(s.activeTexture);

  if (cesiumContext && typeof cesiumContext === 'object') {
    cesiumContext._currentFramebuffer = undefined;
  }
}

interface CachedSurveySplat {
  surveyId: string;
  sourceKey: string;
  format: OverlaySplatFormat;
  pivot: THREE.Group;
  holder: THREE.Group;
  splat: SplatMesh;
  localBounds: THREE.Box3;
  boundsResolvedFromSplats: boolean;
  isPaged: boolean;
  splatCount: number;
  originalSplatCount: number;
  wasDownsampled: boolean;
  boundsSizeMeters: Vec3;
  placement: SplatPlacement;
}

// ============================================================================
// Shared-WebGL2 Cesium-Depth SparkJS Splat Overlay Manager
// ============================================================================

export function createSplatOverlayManager(
  _containerEl: HTMLElement,
  options?: { viewer?: any; onLog?: (message: string, level?: LogLevel) => void }
): SplatOverlayManager {
  const log = (msg: string, level: LogLevel = 'info') => {
    options?.onLog?.(msg, level);
  };

  let boundViewer: any = options?.viewer ?? null;
  let cesiumCanvas: HTMLCanvasElement | null = null;
  let sharedGl: WebGL2RenderingContext | null = null;
  let renderer: THREE.WebGLRenderer | null = null;
  let sparkRenderer: SparkRenderer | null = null;
  let rendererReady = false;
  let rendererInitPromise: Promise<SplatOverlayBackend> | null = null;
  let activeBackend: SplatOverlayBackend | 'uninitialized' = 'uninitialized';
  let lastDepthOcclusionActive = false;
  let lastRenderedCesiumFrame = -1;

  // Persistent ExternalTexture wrapper pointing directly at Cesium's resolved depth WebGLTexture
  const cesiumDepthExternalTex = new THREE.ExternalTexture(null);
  const cesiumDepthUniforms = {
    uCesiumDepthTex: { value: cesiumDepthExternalTex },
    uCesiumDepthEnabled: { value: 0.0 },
    uCesiumDepthIsPacked: { value: 1.0 },
    uCesiumUseLogDepth: { value: 1.0 },
    uCesiumNear: { value: 0.1 },
    uCesiumFar: { value: 1e7 },
    uCesiumLog2FarDepthFromNearPlusOne: { value: Math.log2(1e7 + 1) },
    uCesiumDepthSize: { value: new THREE.Vector2(1, 1) },
  };

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(53.13, 16 / 9, 0.1, 1e7);
  camera.matrixAutoUpdate = true;

  const entries = new Map<string, CachedSurveySplat>();
  let activeSurveyId: string | null = null;

  // Reusable math scratch objects (zero per-frame allocations)
  const tmpMat4 = new THREE.Matrix4();
  const tmpRight = new THREE.Vector3();
  const tmpUp = new THREE.Vector3();
  const tmpBack = new THREE.Vector3();
  const tmpPos = new THREE.Vector3();
  const tmpBox = new THREE.Box3();
  const tmpCenter = new THREE.Vector3();
  const tmpCorner = new THREE.Vector3();

  function resolveCesiumContext(viewerOverride?: any): {
    viewer: any;
    canvas: HTMLCanvasElement;
    gl: WebGL2RenderingContext;
  } {
    const v = viewerOverride ?? boundViewer;
    const c = v?.scene?.canvas as HTMLCanvasElement | undefined;
    const gl = v?.scene?.context?._gl as WebGL2RenderingContext | undefined;
    if (!v || !c || !gl) {
      throw new Error('Cesium WebGL2 context is not initialized yet.');
    }
    if (typeof WebGL2RenderingContext !== 'undefined' && !(gl instanceof WebGL2RenderingContext)) {
      throw new Error('Cesium is not running on WebGL2; SparkJS shared-context rendering requires WebGL2.');
    }
    boundViewer = v;
    return { viewer: v, canvas: c, gl };
  }

  async function ensureRenderer(viewerOverride?: any): Promise<SplatOverlayBackend> {
    if (renderer && sparkRenderer && rendererReady && activeBackend !== 'uninitialized') {
      return activeBackend;
    }
    if (rendererInitPromise) {
      return rendererInitPromise;
    }

    rendererInitPromise = Promise.resolve().then(() => {
      const { viewer, canvas, gl } = resolveCesiumContext(viewerOverride);
      cesiumCanvas = canvas;
      sharedGl = gl;

      const savedState = captureWebGL2State(gl);
      try {
        // Attach Three.js directly to Cesium's own WebGL2 context and canvas
        // (no stacked overlay canvas; autoClear=false preserves Cesium's rendered frame).
        const candidate = new THREE.WebGLRenderer({
          canvas,
          context: gl,
          alpha: true,
          antialias: false,
          premultipliedAlpha: true,
          preserveDrawingBuffer: true,
        });
        candidate.autoClear = false;
        candidate.setPixelRatio(1);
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
          enableLod: true,
          depthTest: false,
          depthWrite: false,
          fragmentShader: CESIUM_DEPTH_SPLAT_FRAGMENT_SHADER,
          extraUniforms: cesiumDepthUniforms,
          onDirty: () => {
            boundViewer?.scene?.requestRender?.();
          },
        });
        scene.add(spark);

        renderer = candidate;
        sparkRenderer = spark;
        rendererReady = true;
        activeBackend = 'spark-cesium-webgl2';
      } finally {
        restoreWebGL2State(gl, savedState, viewer?.scene?.context);
      }

      log(
        'Splat overlay renderer initialized (SparkJS on shared Cesium WebGL2 context · depth occlusion + LoD enabled).',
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
    if (hasVisible) {
      sparkRenderer?.setDirty();
    } else {
      sparkRenderer?.clearSplats();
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

  function registerSplatMeshEntry(params: {
    surveyId: string;
    sourceKey: string;
    format: OverlaySplatFormat;
    splatMesh: SplatMesh;
    splatCount: number;
    isPaged: boolean;
    placement: SplatPlacement;
    backend: SplatOverlayBackend;
  }): LoadedSplatResult {
    const { surveyId, sourceKey, format, splatMesh, splatCount, isPaged, placement, backend } = params;

    splatMesh.frustumCulled = false;
    const { box: localBounds, isFallback } = computeLocalSplatBounds(splatMesh);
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
      boundsResolvedFromSplats: !isFallback,
      isPaged,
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
      isPaged,
    };
  }

  async function installPagedRadSplatFromUrl(
    surveyId: string,
    url: string,
    placement: SplatPlacement
  ): Promise<LoadedSplatResult> {
    const backend = await ensureRenderer();

    // Pass URL directly with `paged: true` so SparkJS streams `.rad` chunks via
    // HTTP Range requests on demand rather than downloading the entire archive first.
    const splatMesh = new SplatMesh({
      url,
      fileType: SplatFileType.RAD,
      paged: true,
    });

    let radSplatCount = 0;
    try {
      await splatMesh.initialized;
      const radHeader = await splatMesh.paged?.getRadMeta();
      radSplatCount =
        typeof radHeader?.meta?.count === 'number' &&
        Number.isFinite(radHeader.meta.count) &&
        radHeader.meta.count > 0
          ? radHeader.meta.count
          : readSplatMeshCount(splatMesh);
    } catch (initErr: any) {
      try {
        splatMesh.dispose();
      } catch {
        // ignore
      }
      throw new Error(
        initErr?.message
          ? `Failed to stream paged RAD splat: ${initErr.message}`
          : 'Failed to stream paged RAD splat.'
      );
    }

    if (radSplatCount <= 0) {
      splatMesh.dispose();
      throw new Error('RAD header reported 0 valid Gaussian splats.');
    }

    log(
      `Streaming paged RAD splat (${radSplatCount.toLocaleString()} total splats · LoD enabled · ${backend.toUpperCase()}).`,
      'ok'
    );

    return registerSplatMeshEntry({
      surveyId,
      sourceKey: url,
      format: 'rad',
      splatMesh,
      splatCount: radSplatCount,
      isPaged: true,
      placement,
      backend,
    });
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
      `Loaded ${splatCount.toLocaleString()} Gaussian splats (${format.toUpperCase()} · ${backend.toUpperCase()}).`,
      'ok'
    );

    return registerSplatMeshEntry({
      surveyId,
      sourceKey,
      format,
      splatMesh,
      splatCount,
      isPaged: false,
      placement,
      backend,
    });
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
        backend: activeBackend === 'uninitialized' ? 'spark-cesium-webgl2' : activeBackend,
        isPaged: existing.isPaged,
      };
    }

    // Stream `.rad` archives by URL with `paged: true` (HTTP Range requests, no full download)
    if (format === 'rad') {
      return installPagedRadSplatFromUrl(surveyId, trimmed, placement);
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
    boundViewer?.scene?.requestRender?.();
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
    boundViewer?.scene?.requestRender?.();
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
    boundViewer?.scene?.requestRender?.();
  }

  function renderFrame(viewer: any): void {
    if (viewer) boundViewer = viewer;
    if (!renderer || !sparkRenderer || !rendererReady || !sharedGl) return;
    const entry = activeSurveyId ? entries.get(activeSurveyId) : undefined;
    if (!entry || !entry.pivot.visible) {
      lastDepthOcclusionActive = false;
      return;
    }

    const gl = sharedGl;
    const drawW = gl.drawingBufferWidth;
    const drawH = gl.drawingBufferHeight;
    if (drawW <= 0 || drawH <= 0) return;

    // For paged `.rad` streams, resolve real bounds once the initial root page arrives
    if (entry.isPaged && !entry.boundsResolvedFromSplats && readSplatMeshCount(entry.splat) > 0) {
      const resolved = computeLocalSplatBounds(entry.splat);
      if (!resolved.isFallback) {
        entry.localBounds.copy(resolved.box);
        entry.boundsResolvedFromSplats = true;
        const sz = entry.localBounds.getSize(new THREE.Vector3());
        entry.boundsSizeMeters = [
          Number(sz.x.toFixed(2)),
          Number(sz.y.toFixed(2)),
          Number(sz.z.toFixed(2)),
        ];
        applyPivotTransform(entry);
      }
    }

    if (!syncThreeCameraFromCesium(viewer, entry.placement.anchor)) return;

    // Bind Cesium's resolved terrain + 3D Tiles depth texture into Spark's fragment shader
    const depthInfo = extractCesiumDepthInfo(viewer);
    cesiumDepthExternalTex.sourceTexture = depthInfo.glTexture;
    const hasCesiumDepth = depthInfo.glTexture !== null;
    cesiumDepthUniforms.uCesiumDepthEnabled.value = hasCesiumDepth ? 1.0 : 0.0;
    cesiumDepthUniforms.uCesiumDepthIsPacked.value = depthInfo.isPackedRgba ? 1.0 : 0.0;
    cesiumDepthUniforms.uCesiumUseLogDepth.value = depthInfo.useLogDepth ? 1.0 : 0.0;
    cesiumDepthUniforms.uCesiumNear.value = depthInfo.near;
    cesiumDepthUniforms.uCesiumFar.value = depthInfo.far;
    cesiumDepthUniforms.uCesiumLog2FarDepthFromNearPlusOne.value =
      depthInfo.log2FarDepthFromNearPlusOne;
    cesiumDepthUniforms.uCesiumDepthSize.value.set(depthInfo.width, depthInfo.height);
    lastDepthOcclusionActive = hasCesiumDepth;

    // Isolate WebGL2 state around Three.js/SparkJS so Cesium's cached state stays intact
    const savedState = captureWebGL2State(gl);
    try {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindVertexArray(null);
      gl.disable(gl.SCISSOR_TEST);
      renderer.resetState();
      // Never call renderer.setSize() on Cesium's canvas (it clears canvas.width/height);
      // update viewport directly to match Cesium's drawing buffer pixels.
      renderer.setViewport(0, 0, drawW, drawH);
      renderer.render(scene, camera);

      const frameNum = viewer?.scene?.frameState?.frameNumber;
      if (typeof frameNum === 'number') {
        lastRenderedCesiumFrame = frameNum;
      }
    } finally {
      // Unbind Three's VAO before restoring Cesium's state so instanced divisors don't leak
      gl.bindVertexArray(null);
      restoreWebGL2State(gl, savedState, viewer?.scene?.context);
    }
  }

  function renderForCapture(
    viewer: any,
    _targetW: number,
    _targetH: number
  ): HTMLCanvasElement | null {
    if (viewer) boundViewer = viewer;
    if (!renderer || !rendererReady || !cesiumCanvas) return null;
    const entry = activeSurveyId ? entries.get(activeSurveyId) : undefined;
    if (!entry || !entry.pivot.visible || entry.splatCount <= 0) {
      return null;
    }

    // Avoid double-blending if `postRender` already drew the splat for this exact Cesium frame
    const frameNum = viewer?.scene?.frameState?.frameNumber;
    if (typeof frameNum !== 'number' || frameNum !== lastRenderedCesiumFrame) {
      renderFrame(viewer);
    }
    return cesiumCanvas;
  }

  function getActiveSplatStats(): ActiveSplatStats {
    const entry = activeSurveyId ? entries.get(activeSurveyId) : undefined;
    const visible = Boolean(entry && entry.pivot.visible && entry.splatCount > 0 && rendererReady);
    const activeCount = visible && entry ? Math.max(entry.splatCount, readSplatMeshCount(entry.splat)) : 0;
    return {
      hasVisibleSplat: visible,
      splatCount: activeCount,
      originalSplatCount: visible && entry ? entry.originalSplatCount : 0,
      surveyId: activeSurveyId,
      sourceKey: entry?.sourceKey ?? null,
      backend: activeBackend,
      depthOcclusionActive: visible && lastDepthOcclusionActive,
    };
  }

  function dispose(): void {
    for (const entry of entries.values()) {
      disposeEntry(entry);
    }
    entries.clear();
    cesiumDepthExternalTex.sourceTexture = null;
    cesiumDepthExternalTex.dispose();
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
        // Dispose Three.js/SparkJS GPU resources without removing Cesium's canvas or losing its context
        renderer.dispose();
      } catch {
        // ignore
      }
      renderer = null;
      rendererReady = false;
      activeBackend = 'uninitialized';
    }
    cesiumCanvas = null;
    sharedGl = null;
    boundViewer = null;
  }

  return {
    getCanvas: () => cesiumCanvas,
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
