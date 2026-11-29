import { describe, expect, it } from 'vitest';
import { buildLookAtC2W } from '../geodesy';
import {
  comparePlannedVsCesium,
  resolveCapturedPoses,
  rollAboutViewDiffDeg,
  type CapturedPose,
} from '../poseReadback';

type P = { fileName: string; c2w_enu_zup_rowmajor: number[] };

const pose = (fileName: string, cam: [number, number, number], target: [number, number, number] = [0, 0, 15], up?: [number, number, number]): P => ({
  fileName,
  c2w_enu_zup_rowmajor: buildLookAtC2W(cam, target, 'opencv', up),
});

/** Rotate an OpenCV c2w 180 deg about its own view axis (right -> -right, down -> -down). */
const roll180 = (m: number[]): number[] => {
  const r = m.slice();
  for (const row of [0, 4, 8]) {
    r[row] = -m[row];
    r[row + 1] = -m[row + 1];
  }
  return r;
};

const live = (p: P): CapturedPose<P> => ({ pose: p, source: 'cesium-live-readback' });

describe('resolveCapturedPoses', () => {
  const a = pose('view_001.png', [0, 200, 100]);
  const b = pose('view_002.png', [200, 0, 100]);

  it('returns poses when every frame has a live Cesium pose', () => {
    expect(resolveCapturedPoses(['view_001.png', 'view_002.png'], [live(a), live(b)])).toEqual([a, b]);
  });

  it('throws when any frame fell back to its planned pose', () => {
    expect(() =>
      resolveCapturedPoses(
        ['view_001.png', 'view_002.png'],
        [live(a), { pose: b, source: 'planned-fallback', reason: 'Cesium camera vectors missing' }]
      )
    ).toThrow(/view_002\.png \(Cesium camera vectors missing\)/);
  });

  it('throws on count mismatch instead of slicing planned poses', () => {
    expect(() => resolveCapturedPoses(['view_001.png', 'view_002.png'], [live(a)])).toThrow(/2 frames written but 1 poses/);
  });

  it('throws when poses and frames are out of order', () => {
    expect(() => resolveCapturedPoses(['view_001.png', 'view_002.png'], [live(b), live(a)])).toThrow(/order mismatch/);
  });
});

describe('comparePlannedVsCesium', () => {
  it('reports zero when Cesium rendered exactly the plan', () => {
    const planned = [pose('v1.png', [0, 200, 100]), pose('v2.png', [150, -150, 300])];
    const r = comparePlannedVsCesium(planned, planned);
    expect(r.max_position_diff_m).toBe(0);
    expect(r.max_aim_diff_deg).toBeLessThan(1e-3);
    expect(r.max_roll_about_view_diff_deg).toBeLessThan(1e-3);
  });

  it('catches a straight-down frame rolled 180 deg (the old nadir bug)', () => {
    // 89.9 deg elevation: effectively straight down, horizon roll is undefined here
    const el = (89.9 * Math.PI) / 180;
    const cam: [number, number, number] = [0, Math.cos(el) * 400, 15 + Math.sin(el) * 400];
    const planned = pose('nadir.png', cam, [0, 0, 15], [0, -1, 0]);
    const rendered = { fileName: 'nadir.png', c2w_enu_zup_rowmajor: roll180(planned.c2w_enu_zup_rowmajor) };
    const r = comparePlannedVsCesium([planned], [rendered]);
    expect(r.max_roll_about_view_diff_deg).toBeGreaterThan(179);
    expect(r.worst_roll_frame).toBe('nadir.png');
    expect(r.max_aim_diff_deg).toBeLessThan(1e-3); // roll does not change aim
  });

  it('catches a 1 deg aim error and a position offset', () => {
    const planned = pose('v1.png', [0, 300, 120]);
    const aimed = pose('v1.png', [0, 300, 120], [300 * Math.tan((1 * Math.PI) / 180), 0, 15]);
    const moved = { fileName: 'v1.png', c2w_enu_zup_rowmajor: aimed.c2w_enu_zup_rowmajor.slice() };
    moved.c2w_enu_zup_rowmajor[3] += 2.5;
    const r = comparePlannedVsCesium([planned], [moved]);
    expect(r.max_aim_diff_deg).toBeGreaterThan(0.5);
    expect(r.max_position_diff_m).toBeCloseTo(2.5, 3);
  });

  it('throws when a captured frame has no planned pose', () => {
    expect(() => comparePlannedVsCesium([pose('a.png', [0, 200, 100])], [pose('b.png', [0, 200, 100])])).toThrow(/No planned pose/);
  });

  it('measures small roll at nadir', () => {
    const el = (89.9 * Math.PI) / 180;
    const cam: [number, number, number] = [0, Math.cos(el) * 400, 15 + Math.sin(el) * 400];
    const a = buildLookAtC2W(cam, [0, 0, 15], 'opencv', [0, -1, 0]);
    const t = (10 * Math.PI) / 180;
    const b = buildLookAtC2W(cam, [0, 0, 15], 'opencv', [-Math.sin(t), -Math.cos(t), 0]);
    expect(rollAboutViewDiffDeg(a, b)).toBeCloseTo(10, 0);
  });
});

describe('cesiumApp capture wiring (tripwire)', () => {
  // cesiumApp.ts needs a live Cesium viewer, so it cannot be unit-tested directly.
  // These checks fail if the live read-back or the no-fallback rule is removed from the capture loop.
  it('exports live read-back poses and never slices planned poses as a fallback', async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const src = readFileSync(fileURLToPath(new URL('../cesiumApp.ts', import.meta.url)), 'utf8');
    expect(src).toMatch(/const exactPose = readBackLiveCesiumPose\(p\);/);
    expect(src).toMatch(/resolveCapturedPoses\(\s*trainingStats\.frameFileNames,\s*trainingStats\.capturedPoses/);
    expect(src).toMatch(/resolveCapturedPoses\(\s*heldOutStats\.frameFileNames,\s*heldOutStats\.capturedPoses/);
    expect(src).not.toMatch(/poses\.slice\(0,\s*(trainingStats|heldOutStats)\.frameFileNames\.length\)/);
    expect(src).toMatch(/buildGeoBoxCameraMatricesJson\(boxSnapshot, capturedTrainingPoses, poses\)/);
  });
});
