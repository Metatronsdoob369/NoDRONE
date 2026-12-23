import { describe, expect, it } from 'vitest';
import {
  buildLookAtC2W,
  computePinholeK,
  openCvToOpenGlC2W,
  wgs84ToEnuEllipsoidal,
} from '../geodesy';
import {
  buildColmapSparseTextFiles,
  buildNerfstudioTransformsJson,
  type OrbitPoseForTrainer,
} from '../orbitRig';
import {
  buildEnuOpenCvC2WFromBasis,
  buildSampleGridCoordinates,
  computePoseVerificationStats,
  computeSampleGridDimensions,
  encodeBinaryPlyPointCloud,
  parseBinaryPlyPointCloud,
  SurfacePointAccumulator,
  toCesiumPickPixelCenter,
  type SurfacePoint,
} from '../surfacePointCloud';

function det3(m: readonly number[]): number {
  const a = m[0], b = m[1], c = m[2];
  const d = m[4], e = m[5], f = m[6];
  const g = m[8], h = m[9], i = m[10];
  return a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
}

describe('Real Cesium surface point cloud accumulation & binary PLY export', () => {
  it('deduplicates inner/outer voxels, averages real RGB colors, and rejects outliers', () => {
    const acc = new SurfacePointAccumulator({
      innerRadiusMeters: 50,
      maxRadiusMeters: 500,
      innerVoxelMeters: 0.5,
      outerVoxelMeters: 2.0,
    });

    // Two samples inside the same inner 0.5 m voxel -> averaged position & RGB
    expect(acc.addSample(10.1, 20.1, 5.1, 200, 100, 50)).toBe(true);
    expect(acc.addSample(10.3, 20.3, 5.3, 240, 120, 70)).toBe(true);

    // Distinct inner voxel
    expect(acc.addSample(-12.0, 4.0, 15.0, 30, 180, 90)).toBe(true);

    // Outer background voxel (radius = 120 m)
    expect(acc.addSample(120.0, 0.0, 2.0, 80, 90, 100)).toBe(true);

    // Outliers rejected: beyond maxRadiusMeters, below minZ, NaN
    expect(acc.addSample(800.0, 0.0, 0.0, 255, 255, 255)).toBe(false);
    expect(acc.addSample(0.0, 0.0, -600.0, 255, 255, 255)).toBe(false);
    expect(acc.addSample(Number.NaN, 1, 2, 100, 100, 100)).toBe(false);

    const stats = acc.getStats();
    expect(stats.rawAccepted).toBe(4);
    expect(stats.rawRejected).toBe(3);
    expect(stats.innerVoxels).toBe(2);
    expect(stats.outerVoxels).toBe(1);

    const pts = acc.toPoints(100);
    expect(pts).toHaveLength(3);

    const merged = pts.find((p) => p.x > 9 && p.x < 11);
    expect(merged).toBeDefined();
    expect(merged!.x).toBeCloseTo(10.2, 3);
    expect(merged!.y).toBeCloseTo(20.2, 3);
    expect(merged!.z).toBeCloseTo(5.2, 3);
    expect(merged!.r).toBe(220);
    expect(merged!.g).toBe(110);
    expect(merged!.b).toBe(60);
  });

  it('prioritizes inner Geo-Box voxels over outer background voxels when capped by maxPoints', () => {
    const acc = new SurfacePointAccumulator({
      innerRadiusMeters: 30,
      maxRadiusMeters: 500,
      innerVoxelMeters: 1.0,
      outerVoxelMeters: 2.0,
    });
    for (let i = 0; i < 10; i++) {
      acc.addSample(i * 1.5, 0, 5, 255, 0, 0); // inner (radius <= 15)
    }
    for (let i = 0; i < 50; i++) {
      acc.addSample(100 + i * 3, 0, 0, 0, 0, 255); // outer (radius >= 100)
    }

    const capped = acc.toPoints(15);
    expect(capped).toHaveLength(15);
    const innerRedCount = capped.filter((p) => p.r === 255 && p.b === 0).length;
    expect(innerRedCount).toBe(10);
  });

  it('encodes and round-trips standard binary_little_endian 1.0 PLY with float xyz and uchar rgb', () => {
    const input: SurfacePoint[] = [
      { x: 12.345, y: -45.678, z: 18.25, r: 241, g: 192, b: 128 },
      { x: -120.5, y: 88.125, z: 0.0, r: 34, g: 112, b: 67 },
      { x: 0.0, y: 0.0, z: 32.75, r: 255, g: 255, b: 255 },
    ];

    const bytes = encodeBinaryPlyPointCloud(input);
    const headerText = new TextDecoder().decode(bytes.subarray(0, 220));
    expect(headerText).toContain('format binary_little_endian 1.0');
    expect(headerText).toContain('element vertex 3');
    expect(headerText).toContain('property float x');
    expect(headerText).toContain('property uchar red');

    const parsed = parseBinaryPlyPointCloud(bytes);
    expect(parsed).toHaveLength(3);
    for (let i = 0; i < input.length; i++) {
      expect(parsed[i].x).toBeCloseTo(input[i].x, 3);
      expect(parsed[i].y).toBeCloseTo(input[i].y, 3);
      expect(parsed[i].z).toBeCloseTo(input[i].z, 3);
      expect(parsed[i].r).toBe(input[i].r);
      expect(parsed[i].g).toBe(input[i].g);
      expect(parsed[i].b).toBe(input[i].b);
    }
  });

  it('writes empty COLMAP points3D.txt honestly instead of faking a grey cube grid when 0 points exist', () => {
    const K = computePinholeK(1920, 1080, 39.6);
    const c2w = buildLookAtC2W([0, 200, 100], [0, 0, 15], 'opencv');
    const poses: OrbitPoseForTrainer[] = [
      {
        index: 1,
        fileName: 'frames/view_001.png',
        c2w_enu_zup_rowmajor: c2w,
        c2w_enu_zup_opengl_rowmajor: openCvToOpenGlC2W(c2w),
        K,
      },
    ];

    const colmap = buildColmapSparseTextFiles(poses, []);
    expect(colmap.pointCount).toBe(0);
    expect(colmap.points3DTxt).toContain('# Number of points: 0');
    expect(colmap.points3DTxt).not.toContain('156 156 156');
    expect(colmap.points3DTxt).not.toContain('172 172 172');

    const transforms = buildNerfstudioTransformsJson(poses, {
      siteName: 'Empty Test',
      anchor: { lat: 43.74, lon: 7.42, baseHeightMeters: 30 },
    });
    expect(transforms.ply_file_path).toBeUndefined();
    expect(transforms.nodrone_meta.point_cloud_source).toBe('none');
    expect(transforms.nodrone_meta.point_cloud_count).toBe(0);
  });

  it('excludes the bottom attribution strip when building stratified pixel sample coordinates', () => {
    const dims = computeSampleGridDimensions(72, 1920, 1080, 36000);
    expect(dims.cols * dims.rows).toBeGreaterThanOrEqual(400);

    const excludeBottomPx = 60;
    const coords = buildSampleGridCoordinates(1920, 1080, dims.cols, dims.rows, excludeBottomPx, 3);
    expect(coords).toHaveLength(dims.cols * dims.rows);
    for (const c of coords) {
      expect(c.x).toBeGreaterThanOrEqual(0);
      expect(c.x).toBeLessThan(1920);
      expect(c.y).toBeGreaterThanOrEqual(0);
      expect(c.y).toBeLessThan(1080 - excludeBottomPx);
    }

    // Even the first 25% of samples (simulating early time-budget exit) span the whole frame
    const quarter = coords.slice(0, Math.floor(coords.length / 4));
    const minY = Math.min(...quarter.map((c) => c.y));
    const maxY = Math.max(...quarter.map((c) => c.y));
    expect(minY).toBeLessThan(200);
    expect(maxY).toBeGreaterThan(800);
  });

  it('maps integer pixel indices to Cesium pickPosition pixel centers without 1-px Y shift', () => {
    const W = 1920;
    const H = 1080;
    for (const [x, y] of [
      [0, 0],
      [922, 617],
      [1919, 1079],
    ]) {
      const pt = toCesiumPickPixelCenter(x, y);
      expect(pt.x).toBe(x + 0.5);
      expect(pt.y).toBe(y + 0.5);

      // Cesium Picking.js: drawingBufferY = H - windowY; gl.readPixels floors to integer row
      const dbX = pt.x;
      const dbY = H - pt.y;
      expect(Math.floor(dbX)).toBe(x);
      expect(Math.floor(dbY)).toBe(H - 1 - y); // exact WebGL row for top-down row y

      // Cesium SceneTransforms: NDC unprojection passes through exact pixel center (x+0.5, y+0.5)
      const ndcX = (dbX / W) * 2 - 1;
      const ndcY = (dbY / H) * 2 - 1;
      expect(ndcX).toBeCloseTo(((x + 0.5) / W) * 2 - 1, 12);
      expect(ndcY).toBeCloseTo(1 - ((y + 0.5) / H) * 2, 12);
    }
  });
});

describe('Live Cesium camera read-back & near-nadir roll alignment', () => {
  it('constructs exact right-handed OpenCV & OpenGL matrices from Cesium basis including 89.5 deg nadir (no 180 deg flip)', () => {
    // Cesium nadir camera at az=0 deg -> heading=180 deg (camera UP points South [0, -1, 0], RIGHT points West [-1, 0, 0], DIR points Down [0, 0, -1])
    const elRad = (89.5 * Math.PI) / 180;
    const posEnu: [number, number, number] = [0, Math.cos(elRad) * 200, 15 + Math.sin(elRad) * 200];
    const dirEnu: [number, number, number] = [0, -Math.cos(elRad), -Math.sin(elRad)];
    const rightEnu: [number, number, number] = [-1, 0, 0];
    const upEnu: [number, number, number] = [0, -Math.sin(elRad), Math.cos(elRad)];

    const c2wLive = buildEnuOpenCvC2WFromBasis(posEnu, rightEnu, upEnu, dirEnu);
    expect(det3(c2wLive)).toBeCloseTo(1, 6);

    // OpenCV right column is [-1, 0, 0] (West); down column is -upEnu (~[0, +1, 0] North)
    expect(c2wLive[0]).toBeCloseTo(-1, 5);
    expect(c2wLive[5]).toBeCloseTo(Math.sin(elRad), 5);

    // OpenGL up column (-down) matches Cesium upEnu (~[0, -1, 0] South) — ZERO 180 deg flip!
    const c2wGl = openCvToOpenGlC2W(c2wLive);
    expect(det3(c2wGl)).toBeCloseTo(1, 6);
    expect(c2wGl[5]).toBeCloseTo(-Math.sin(elRad), 5);

    // Analytic buildLookAtC2W with azimuth upHintEnu = [-sin(0), -cos(0), 0] = [0, -1, 0] also matches!
    const c2wAnalytic = buildLookAtC2W(posEnu, [0, 0, 15], 'opencv', [0, -1, 0]);
    for (let i = 0; i < 16; i++) {
      expect(c2wAnalytic[i]).toBeCloseTo(c2wLive[i], 4);
    }
  });

  it('computes real measured pose verification stats instead of hardcoded zeros', () => {
    const origin = { lat: 43.7407, lon: 7.4272, alt: 40 };
    const target: [number, number, number] = [0, 0, 15];
    const camPos: [number, number, number] = [0, 200, 100];
    // Slightly perturbed forward direction (look at [5, 0, 15] instead of [0, 0, 15]) -> ~1.3 deg error
    const c2wPerturbed = buildLookAtC2W(camPos, [5, 0, 15], 'opencv');
    const exactEnuFromOrigin = wgs84ToEnuEllipsoidal(origin.lat, origin.lon, origin.alt, origin);
    expect(exactEnuFromOrigin[0]).toBeCloseTo(0, 5);

    const stats = computePoseVerificationStats(
      [
        {
          c2w_enu_zup_rowmajor: c2wPerturbed,
          lat: origin.lat + 0.0018,
          lon: origin.lon,
          height: origin.alt + 100,
        },
      ],
      target,
      origin
    );

    expect(stats.max_forward_error_deg_vs_camera_target).toBeGreaterThan(1.0);
    expect(stats.max_forward_error_deg_vs_camera_target).toBeLessThan(2.0);
    expect(stats.max_roll_deg).toBeLessThan(0.01);
    expect(stats.max_position_diff_m_es_vs_latlon).toBeGreaterThan(0);
  });
});
