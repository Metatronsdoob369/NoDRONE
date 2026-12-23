/**
 * Real 3D Surface Point Cloud Accumulation, Binary PLY Encoding,
 * Live Cesium Camera Read-Back Basis Construction, and Pose Verification.
 *
 * Pure TypeScript (zero DOM / Cesium runtime dependencies) so every coordinate
 * transform, binary PLY byte layout, voxel filter, and pose verification check
 * is directly verified under Vitest.
 */

import {
  clamp,
  cross3,
  dot3,
  norm3,
  normalize3,
  radToDeg,
  roundTo,
  sub3,
  wgs84ToEnuEllipsoidal,
  type GeodeticPoint,
  type Vec3,
} from './geodesy';

export interface SurfacePoint {
  x: number;
  y: number;
  z: number;
  r: number;
  g: number;
  b: number;
}

export interface SurfacePointAccumulatorOptions {
  /** Radius (m) around ENU origin that uses fine voxel resolution (target Geo-Box + immediate surroundings) */
  innerRadiusMeters: number;
  /** Maximum radius (m) from ENU origin to accept surface hits (keeps background city/terrain, rejects horizon/sky outliers) */
  maxRadiusMeters: number;
  /** Voxel size (m) inside innerRadiusMeters (default 0.35 m) */
  innerVoxelMeters?: number;
  /** Voxel size (m) between innerRadiusMeters and maxRadiusMeters (default 1.5 m) */
  outerVoxelMeters?: number;
  /** Minimum allowed ENU Z (m) relative to box base (default -500 m) */
  minZ?: number;
  /** Maximum allowed ENU Z (m) relative to box base (default 2000 m) */
  maxZ?: number;
}

interface VoxelBucket {
  sumX: number;
  sumY: number;
  sumZ: number;
  sumR: number;
  sumG: number;
  sumB: number;
  count: number;
}

/**
 * Two-tier 3D voxel accumulator that merges real sampled Cesium surface hits
 * (position in local ENU meters + sRGB pixel color) into a clean, deduplicated
 * colored point cloud.
 */
export class SurfacePointAccumulator {
  private readonly innerRadiusSq: number;
  private readonly maxRadiusSq: number;
  private readonly innerVoxel: number;
  private readonly outerVoxel: number;
  private readonly minZ: number;
  private readonly maxZ: number;
  private readonly innerBuckets = new Map<string, VoxelBucket>();
  private readonly outerBuckets = new Map<string, VoxelBucket>();
  private rawAcceptedCount = 0;
  private rawRejectedCount = 0;

  constructor(options: SurfacePointAccumulatorOptions) {
    const innerR = Math.max(5, options.innerRadiusMeters);
    const maxR = Math.max(innerR + 50, options.maxRadiusMeters);
    this.innerRadiusSq = innerR * innerR;
    this.maxRadiusSq = maxR * maxR;
    this.innerVoxel = Math.max(0.05, options.innerVoxelMeters ?? 0.35);
    this.outerVoxel = Math.max(this.innerVoxel, options.outerVoxelMeters ?? 1.5);
    this.minZ = options.minZ ?? -500;
    this.maxZ = options.maxZ ?? 2000;
  }

  addSample(x: number, y: number, z: number, r: number, g: number, b: number): boolean {
    if (
      !Number.isFinite(x) ||
      !Number.isFinite(y) ||
      !Number.isFinite(z) ||
      !Number.isFinite(r) ||
      !Number.isFinite(g) ||
      !Number.isFinite(b)
    ) {
      this.rawRejectedCount += 1;
      return false;
    }

    if (z < this.minZ || z > this.maxZ) {
      this.rawRejectedCount += 1;
      return false;
    }

    const distSq = x * x + y * y + z * z;
    if (distSq > this.maxRadiusSq) {
      this.rawRejectedCount += 1;
      return false;
    }

    const isInner = distSq <= this.innerRadiusSq;
    const voxelSize = isInner ? this.innerVoxel : this.outerVoxel;
    const buckets = isInner ? this.innerBuckets : this.outerBuckets;

    const ix = Math.floor(x / voxelSize);
    const iy = Math.floor(y / voxelSize);
    const iz = Math.floor(z / voxelSize);
    const key = `${ix},${iy},${iz}`;

    const cr = clamp(Math.round(r), 0, 255);
    const cg = clamp(Math.round(g), 0, 255);
    const cb = clamp(Math.round(b), 0, 255);

    const existing = buckets.get(key);
    if (existing) {
      existing.sumX += x;
      existing.sumY += y;
      existing.sumZ += z;
      existing.sumR += cr;
      existing.sumG += cg;
      existing.sumB += cb;
      existing.count += 1;
    } else {
      buckets.set(key, {
        sumX: x,
        sumY: y,
        sumZ: z,
        sumR: cr,
        sumG: cg,
        sumB: cb,
        count: 1,
      });
    }

    this.rawAcceptedCount += 1;
    return true;
  }

  getStats(): {
    rawAccepted: number;
    rawRejected: number;
    innerVoxels: number;
    outerVoxels: number;
    totalVoxels: number;
  } {
    return {
      rawAccepted: this.rawAcceptedCount,
      rawRejected: this.rawRejectedCount,
      innerVoxels: this.innerBuckets.size,
      outerVoxels: this.outerBuckets.size,
      totalVoxels: this.innerBuckets.size + this.outerBuckets.size,
    };
  }

  /**
   * Emits deduplicated surface points prioritizing inner target voxels first,
   * then uniformly stratified outer background voxels up to `maxPoints`.
   */
  toPoints(maxPoints = 65000): SurfacePoint[] {
    const cap = Math.max(1, Math.round(maxPoints));
    const bucketToPoint = (bucket: VoxelBucket): SurfacePoint => ({
      x: roundTo(bucket.sumX / bucket.count, 4),
      y: roundTo(bucket.sumY / bucket.count, 4),
      z: roundTo(bucket.sumZ / bucket.count, 4),
      r: clamp(Math.round(bucket.sumR / bucket.count), 0, 255),
      g: clamp(Math.round(bucket.sumG / bucket.count), 0, 255),
      b: clamp(Math.round(bucket.sumB / bucket.count), 0, 255),
    });

    const innerArr = Array.from(this.innerBuckets.values());
    const outerArr = Array.from(this.outerBuckets.values());

    const out: SurfacePoint[] = [];

    if (innerArr.length <= cap) {
      for (const b of innerArr) {
        out.push(bucketToPoint(b));
      }
      const remaining = cap - out.length;
      if (remaining > 0 && outerArr.length > 0) {
        if (outerArr.length <= remaining) {
          for (const b of outerArr) {
            out.push(bucketToPoint(b));
          }
        } else {
          const step = outerArr.length / remaining;
          for (let i = 0; i < remaining; i++) {
            out.push(bucketToPoint(outerArr[Math.floor(i * step)]));
          }
        }
      }
    } else {
      // Uniformly stride inner points if inner count alone exceeds cap
      const step = innerArr.length / cap;
      for (let i = 0; i < cap; i++) {
        out.push(bucketToPoint(innerArr[Math.floor(i * step)]));
      }
    }

    return out;
  }
}

/**
 * Chooses per-view stratified grid dimensions `(cols, rows)` so the full capture
 * rig samples roughly `targetTotalRawSamples` surface points while staying bounded
 * per view for responsive browser performance.
 */
export function computeSampleGridDimensions(
  viewCount: number,
  width: number,
  height: number,
  targetTotalRawSamples = 36000
): { cols: number; rows: number } {
  const safeViews = Math.max(1, Math.round(viewCount));
  const perViewTarget = clamp(Math.round(targetTotalRawSamples / safeViews), 180, 880);
  const aspect = Math.max(0.5, Math.min(3.0, width / Math.max(1, height)));
  const rows = Math.max(8, Math.round(Math.sqrt(perViewTarget / aspect)));
  const cols = Math.max(12, Math.round(rows * aspect));
  return { cols, rows };
}

/**
 * Converts integer top-down pixel indices `(x, y)` to the exact pixel-center
 * window coordinates `(x + 0.5, y + 0.5)` for CesiumJS `scene.pickPosition`.
 *
 * CesiumJS computes `drawingBufferY = drawingBufferHeight - windowY` and passes
 * it both to `gl.readPixels` (truncating to integer) and to NDC unprojection.
 * Passing integer `(x, y)` reads top-down row `y - 1` (`H - y`) while
 * unprojecting through corner `(x, y)` — a 1-px vertical shift and ~0.25 m Z bias.
 * Passing `(x + 0.5, y + 0.5)` lands on `floor(H - y - 0.5) === H - 1 - y`
 * (exact top-down row `y`) and unprojects through the exact pixel center.
 */
export function toCesiumPickPixelCenter(x: number, y: number): { x: number; y: number } {
  return { x: x + 0.5, y: y + 0.5 };
}

function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x || 1;
}

/**
 * Builds deterministic jittered stratified pixel sample coordinates across the
 * clean portion of a frame (excluding the bottom attribution strip) and orders
 * them with a coprime stride so early exit under a time budget still covers the
 * entire frame evenly.
 */
export function buildSampleGridCoordinates(
  width: number,
  height: number,
  cols: number,
  rows: number,
  excludeBottomPx = 56,
  viewSeed = 0
): Array<{ x: number; y: number }> {
  const safeW = Math.max(2, Math.round(width));
  const safeH = Math.max(2, Math.round(height));
  const usableH = Math.max(2, safeH - Math.max(0, Math.round(excludeBottomPx)));
  const safeCols = Math.max(1, Math.round(cols));
  const safeRows = Math.max(1, Math.round(rows));

  const cellW = safeW / safeCols;
  const cellH = usableH / safeRows;

  // Golden-ratio quasi-random sub-cell jitter per view so adjacent views sample distinct surface pixels
  const jitterU = ((viewSeed * 0.61803398875) % 1 + 1) % 1;
  const jitterV = ((viewSeed * 0.38196601125) % 1 + 1) % 1;

  const raw: Array<{ x: number; y: number }> = [];
  for (let r = 0; r < safeRows; r++) {
    for (let c = 0; c < safeCols; c++) {
      const localU = 0.15 + 0.7 * (((c * 0.7548776662 + r * 0.569840291 + jitterU) % 1 + 1) % 1);
      const localV = 0.15 + 0.7 * (((c * 0.569840291 + r * 0.7548776662 + jitterV) % 1 + 1) % 1);
      const px = clamp(Math.floor((c + localU) * cellW), 0, safeW - 1);
      const py = clamp(Math.floor((r + localV) * cellH), 0, usableH - 1);
      raw.push({ x: px, y: py });
    }
  }

  const total = raw.length;
  if (total <= 2) return raw;

  // Pick a coprime stride near 0.618 * total so iterating 0..k spans the whole frame uniformly
  let stride = Math.max(1, Math.floor(total * 0.61803398875));
  while (gcd(stride, total) !== 1) {
    stride += 1;
  }

  const ordered: Array<{ x: number; y: number }> = new Array(total);
  for (let i = 0; i < total; i++) {
    ordered[i] = raw[(i * stride) % total];
  }
  return ordered;
}

/**
 * Encodes colored 3D surface points into standard `binary_little_endian 1.0` PLY
 * (`float x, y, z` + `uchar red, green, blue`), directly compatible with
 * Nerfstudio (`ply_file_path`), Brush, Open3D, CloudCompare, MeshLab, and Blender.
 */
export function encodeBinaryPlyPointCloud(points: readonly SurfacePoint[]): Uint8Array {
  const headerStr = [
    'ply',
    'format binary_little_endian 1.0',
    `element vertex ${points.length}`,
    'property float x',
    'property float y',
    'property float z',
    'property uchar red',
    'property uchar green',
    'property uchar blue',
    'end_header',
    '',
  ].join('\n');

  const encoder = new TextEncoder();
  const headerBytes = encoder.encode(headerStr);
  const strideBytes = 15; // 3 * float32 (12) + 3 * uint8 (3)
  const out = new Uint8Array(headerBytes.byteLength + points.length * strideBytes);
  out.set(headerBytes, 0);

  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  let offset = headerBytes.byteLength;
  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    view.setFloat32(offset, pt.x, true);
    view.setFloat32(offset + 4, pt.y, true);
    view.setFloat32(offset + 8, pt.z, true);
    out[offset + 12] = clamp(Math.round(pt.r), 0, 255);
    out[offset + 13] = clamp(Math.round(pt.g), 0, 255);
    out[offset + 14] = clamp(Math.round(pt.b), 0, 255);
    offset += strideBytes;
  }

  return out;
}

/**
 * Parses a `binary_little_endian 1.0` PLY generated by `encodeBinaryPlyPointCloud`
 * back into `SurfacePoint[]` for validation and testing.
 */
export function parseBinaryPlyPointCloud(bytes: Uint8Array): SurfacePoint[] {
  const decoder = new TextDecoder();
  const marker = 'end_header\n';
  // Header is ASCII and short (< 4 KB)
  const probeLen = Math.min(bytes.byteLength, 4096);
  const headerProbe = decoder.decode(bytes.subarray(0, probeLen));
  const markerIdx = headerProbe.indexOf(marker);
  if (markerIdx < 0) {
    throw new Error('Invalid PLY: missing end_header newline');
  }

  const headerText = headerProbe.slice(0, markerIdx + marker.length);
  const vertexMatch = headerText.match(/element\s+vertex\s+(\d+)/);
  if (!vertexMatch) {
    throw new Error('Invalid PLY: missing element vertex count');
  }
  const vertexCount = Number(vertexMatch[1]);
  const dataOffset = new TextEncoder().encode(headerText).byteLength;
  const strideBytes = 15;
  if (dataOffset + vertexCount * strideBytes > bytes.byteLength) {
    throw new Error('Invalid PLY: truncated binary vertex payload');
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const points: SurfacePoint[] = new Array(vertexCount);
  let offset = dataOffset;
  for (let i = 0; i < vertexCount; i++) {
    points[i] = {
      x: view.getFloat32(offset, true),
      y: view.getFloat32(offset + 4, true),
      z: view.getFloat32(offset + 8, true),
      r: bytes[offset + 12],
      g: bytes[offset + 13],
      b: bytes[offset + 14],
    };
    offset += strideBytes;
  }
  return points;
}

/**
 * Builds an exact orthonormal 4x4 row-major OpenCV camera-to-world matrix
 * (`+X right, +Y down, +Z forward`) in local ENU meters directly from a live
 * Cesium camera's `(position, right, up, direction)` transformed into box-base ENU.
 *
 * Guarantees `R^T R = I` and `det(R) = +1` (right-handed OpenCV basis) so the
 * exported pose matches the rendered WebGL pixels to machine precision,
 * including straight-down nadir views.
 */
export function buildEnuOpenCvC2WFromBasis(
  posEnu: Vec3,
  rightEnu: Vec3,
  upEnu: Vec3,
  dirEnu: Vec3
): number[] {
  const fwd = normalize3(dirEnu);
  // Gram-Schmidt orthogonalize right against fwd
  const rDotF = dot3(rightEnu, fwd);
  let right = normalize3([
    rightEnu[0] - rDotF * fwd[0],
    rightEnu[1] - rDotF * fwd[1],
    rightEnu[2] - rDotF * fwd[2],
  ]);

  // Fallback if rightEnu was degenerate
  if (norm3(right) < 1e-6) {
    const upNorm = normalize3(upEnu);
    right = normalize3(cross3(fwd, upNorm));
  }

  // Right-handed OpenCV: down = fwd x right (since right x down = fwd)
  let down = normalize3(cross3(fwd, right));

  // Verify down points opposite camera up (-upEnu); if inverted, flip right and recompute down
  if (dot3(down, upEnu) > 0) {
    right = [-right[0], -right[1], -right[2]];
    down = normalize3(cross3(fwd, right));
  }

  return [
    right[0], down[0], fwd[0], posEnu[0],
    right[1], down[1], fwd[1], posEnu[1],
    right[2], down[2], fwd[2], posEnu[2],
    0, 0, 0, 1,
  ];
}

export interface PoseVerificationInput {
  c2w_enu_zup_rowmajor: readonly number[];
  lat: number;
  lon: number;
  height: number;
}

export interface PoseVerificationMetrics {
  max_forward_error_deg_vs_camera_target: number;
  max_roll_deg: number;
  max_position_diff_m_es_vs_latlon: number;
}

/**
 * Computes real measured pose verification metrics across captured poses
 * (replaces hardcoded `0.0` placeholder stats in `camera_matrices.json`).
 */
export function computePoseVerificationStats(
  poses: readonly PoseVerificationInput[],
  targetEnu: Vec3,
  origin: GeodeticPoint
): PoseVerificationMetrics {
  let maxFwdErrDeg = 0;
  let maxRollDeg = 0;
  let maxPosDiffM = 0;

  for (const p of poses) {
    const m = p.c2w_enu_zup_rowmajor;
    const right: Vec3 = [m[0], m[4], m[8]];
    const fwd: Vec3 = normalize3([m[2], m[6], m[10]]);
    const camPos: Vec3 = [m[3], m[7], m[11]];

    const toTarget = normalize3(sub3(targetEnu, camPos));
    if (norm3(toTarget) > 0) {
      const fwdErr = radToDeg(Math.acos(clamp(dot3(fwd, toTarget), -1, 1)));
      if (fwdErr > maxFwdErrDeg) maxFwdErrDeg = fwdErr;
    }

    // Horizon roll is only meaningful away from straight-down nadir
    if (Math.abs(fwd[2]) < 0.995) {
      const rollErr = radToDeg(Math.asin(clamp(Math.abs(right[2]), 0, 1)));
      if (rollErr > maxRollDeg) maxRollDeg = rollErr;
    }

    const fromGeodetic = wgs84ToEnuEllipsoidal(p.lat, p.lon, p.height, origin);
    const posDiff = norm3(sub3(camPos, fromGeodetic));
    if (posDiff > maxPosDiffM) maxPosDiffM = posDiff;
  }

  return {
    max_forward_error_deg_vs_camera_target: roundTo(maxFwdErrDeg, 4),
    max_roll_deg: roundTo(maxRollDeg, 4),
    max_position_diff_m_es_vs_latlon: roundTo(maxPosDiffM, 4),
  };
}
