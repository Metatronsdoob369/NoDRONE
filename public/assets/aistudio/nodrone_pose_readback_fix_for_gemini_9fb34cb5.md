# NoDRONE fix: live camera read-back can't silently fall back + real planned-vs-Cesium camera check

**Instructions for Gemini — apply EXACTLY as written. Do not rewrite, rename, "improve", or weaken any test. Do not change any other file.**

What this does:
1. If any frame has no live Cesium camera pose, the Capture Bundle now stops with an error instead of quietly exporting the planned camera.
2. `camera_matrices.json` → `verification.planned_vs_cesium` compares the planned camera with the camera Cesium actually rendered — position, aim, and roll about the view axis (works for straight-down frames).
3. New tests, including a tripwire that fails if the live read-back or the no-fallback rule is removed from `cesiumApp.ts`.

## Step 1 — Create `src/poseReadback.ts` (new file, exact content)

```ts
/**
 * Live Cesium pose read-back bookkeeping + planned-vs-Cesium camera check.
 *
 * Pure TypeScript (no DOM / Cesium) so it runs under Vitest.
 *
 * Rules enforced here:
 *  1. Every exported training frame must carry the pose Cesium actually rendered.
 *     A frame that fell back to the planned pose is an error, never a silent default.
 *  2. The camera check compares two independent sources: the pose we planned
 *     (our own math) vs the pose Cesium reports after rendering. It works for
 *     straight-down frames because it measures roll about the view axis, not
 *     against the horizon.
 */

import { cross3, dot3, norm3, normalize3, radToDeg, roundTo, sub3, type Vec3 } from './geodesy';

export type PoseSource = 'cesium-live-readback' | 'planned-fallback';

export interface CapturedPose<P> {
  pose: P;
  source: PoseSource;
  /** Why the live read-back failed (only for 'planned-fallback'). */
  reason?: string;
}

interface NamedPose {
  fileName: string;
}

/**
 * Returns the exported poses for a capture pass, or throws.
 * Throws when the pose list and frame list differ in length, are out of order,
 * or when any frame fell back to its planned pose.
 */
export function resolveCapturedPoses<P extends NamedPose>(
  frameFileNames: readonly string[],
  captured: readonly CapturedPose<P>[],
  passLabel = 'training'
): P[] {
  if (captured.length !== frameFileNames.length) {
    throw new Error(
      `Pose read-back mismatch (${passLabel}): ${frameFileNames.length} frames written but ${captured.length} poses captured. Bundle not exported.`
    );
  }
  const misordered = captured.findIndex((c, i) => c.pose.fileName !== frameFileNames[i]);
  if (misordered >= 0) {
    throw new Error(
      `Pose read-back order mismatch (${passLabel}) at index ${misordered}: frame "${frameFileNames[misordered]}" vs pose "${captured[misordered].pose.fileName}". Bundle not exported.`
    );
  }
  const fallbacks = captured.filter((c) => c.source !== 'cesium-live-readback');
  if (fallbacks.length > 0) {
    const list = fallbacks
      .slice(0, 10)
      .map((c) => `${c.pose.fileName} (${c.reason ?? 'no reason given'})`)
      .join(', ');
    throw new Error(
      `${fallbacks.length} ${passLabel} frame(s) have no live Cesium pose and would export planned cameras that may not match the pixels: ${list}${fallbacks.length > 10 ? ', …' : ''}. Bundle not exported.`
    );
  }
  return captured.map((c) => c.pose);
}

interface MatrixPose extends NamedPose {
  /** OpenCV camera-to-world, row-major 4x4 (x=right, y=down, z=forward), ENU metres. */
  c2w_enu_zup_rowmajor: readonly number[];
}

export interface PlannedVsCesiumFrame {
  fileName: string;
  position_diff_m: number;
  aim_diff_deg: number;
  /** Signed-free roll difference about the live view axis; valid at nadir. */
  roll_about_view_diff_deg: number;
}

export interface PlannedVsCesiumReport {
  method: string;
  frames_compared: number;
  max_position_diff_m: number;
  max_aim_diff_deg: number;
  max_roll_about_view_diff_deg: number;
  worst_roll_frame: string | null;
  frames: PlannedVsCesiumFrame[];
}

const axis = (m: readonly number[], col: 0 | 1 | 2): Vec3 => [m[col], m[4 + col], m[8 + col]];
const position = (m: readonly number[]): Vec3 => [m[3], m[7], m[11]];

/** Absolute roll angle (deg) between two cameras about the live camera's view axis. */
export function rollAboutViewDiffDeg(plannedC2W: readonly number[], liveC2W: readonly number[]): number {
  const f = normalize3(axis(liveC2W, 2));
  const rl = axis(liveC2W, 0);
  const rpRaw = axis(plannedC2W, 0);
  const k = dot3(rpRaw, f);
  const rpProj: Vec3 = [rpRaw[0] - k * f[0], rpRaw[1] - k * f[1], rpRaw[2] - k * f[2]];
  if (norm3(rpProj) < 1e-9) return 180; // planned right axis along live view axis: unusable, treat as worst case
  const rp = normalize3(rpProj);
  const rlProjK = dot3(rl, f);
  const rlN = normalize3([rl[0] - rlProjK * f[0], rl[1] - rlProjK * f[1], rl[2] - rlProjK * f[2]]);
  const sin = dot3(cross3(rp, rlN), f);
  const cos = dot3(rp, rlN);
  return Math.abs(radToDeg(Math.atan2(sin, cos)));
}

/**
 * Compares the planned camera for each frame with the camera Cesium rendered.
 * Frames are matched by fileName; a missing match throws.
 */
export function comparePlannedVsCesium(
  planned: readonly MatrixPose[],
  live: readonly MatrixPose[]
): PlannedVsCesiumReport {
  const byName = new Map(planned.map((p) => [p.fileName, p]));
  let maxPos = 0;
  let maxAim = 0;
  let maxRoll = 0;
  let worstRoll: string | null = null;
  const frames: PlannedVsCesiumFrame[] = live.map((l) => {
    const p = byName.get(l.fileName);
    if (!p) throw new Error(`No planned pose for captured frame "${l.fileName}"`);
    const pos = norm3(sub3(position(l.c2w_enu_zup_rowmajor), position(p.c2w_enu_zup_rowmajor)));
    const fl = normalize3(axis(l.c2w_enu_zup_rowmajor, 2));
    const fp = normalize3(axis(p.c2w_enu_zup_rowmajor, 2));
    const aim = radToDeg(Math.acos(Math.max(-1, Math.min(1, dot3(fl, fp)))));
    const roll = rollAboutViewDiffDeg(p.c2w_enu_zup_rowmajor, l.c2w_enu_zup_rowmajor);
    if (pos > maxPos) maxPos = pos;
    if (aim > maxAim) maxAim = aim;
    if (roll > maxRoll) {
      maxRoll = roll;
      worstRoll = l.fileName;
    }
    return {
      fileName: l.fileName,
      position_diff_m: roundTo(pos, 4),
      aim_diff_deg: roundTo(aim, 4),
      roll_about_view_diff_deg: roundTo(roll, 4),
    };
  });
  return {
    method:
      'planned pose (NoDRONE math) vs pose read back from the live Cesium camera after render; roll measured about the view axis so straight-down frames are included',
    frames_compared: frames.length,
    max_position_diff_m: roundTo(maxPos, 4),
    max_aim_diff_deg: roundTo(maxAim, 4),
    max_roll_about_view_diff_deg: roundTo(maxRoll, 4),
    worst_roll_frame: worstRoll,
    frames,
  };
}
```

## Step 2 — Create `src/__tests__/poseReadback.test.ts` (new file, exact content)

```ts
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
```

## Step 3 — `src/geodesy.ts` edit 1

FIND (exact, appears once):

```ts
 * Not for quotable measurements (quotable: false).
 */

export const WGS84_A = 6378137.0; // Semi-major axis (meters)
```

REPLACE WITH:

```ts
 * Not for quotable measurements (quotable: false).
 */

import type { PlannedVsCesiumReport } from './poseReadback';

export const WGS84_A = 6378137.0; // Semi-major axis (meters)
```

## Step 4 — `src/geodesy.ts` edit 2

FIND (exact, appears once):

```ts
    max_position_diff_m_es_vs_latlon: number;
  };
```

REPLACE WITH:

```ts
    max_position_diff_m_es_vs_latlon: number;
    /** Independent check: planned pose vs pose read back from the live Cesium camera (Geo-Box bundles only). */
    planned_vs_cesium?: PlannedVsCesiumReport;
  };
```

## Step 5 — `src/cesiumApp.ts` edit 1

FIND (exact, appears once):

```ts
} from './surfacePointCloud';
import {
```

REPLACE WITH:

```ts
} from './surfacePointCloud';
import { comparePlannedVsCesium, resolveCapturedPoses, type CapturedPose } from './poseReadback';
import {
```

## Step 6 — `src/cesiumApp.ts` edit 2

FIND (exact, appears once):

```ts
    box: GeoDrawBoxState,
    poses: GeoBoxRigPose[]
  ): CameraMatricesDocument {
```

REPLACE WITH:

```ts
    box: GeoDrawBoxState,
    poses: GeoBoxRigPose[],
    plannedPoses?: GeoBoxRigPose[]
  ): CameraMatricesDocument {
```

## Step 7 — `src/cesiumApp.ts` edit 3

FIND (exact, appears once):

```ts
      verification: computePoseVerificationStats(
        poses,
        [0, 0, roundTo(m.heightMeters * 0.5, 4)],
        origin
      ),
```

REPLACE WITH:

```ts
      verification: {
        ...computePoseVerificationStats(poses, [0, 0, roundTo(m.heightMeters * 0.5, 4)], origin),
        ...(plannedPoses ? { planned_vs_cesium: comparePlannedVsCesium(plannedPoses, poses) } : {}),
      },
```

## Step 8 — `src/cesiumApp.ts` edit 4

FIND (exact, appears once):

```ts
      frameFileNames: string[];
      capturedPoses: GeoBoxRigPose[];
      anyOverlaySplats: boolean;
```

REPLACE WITH:

```ts
      frameFileNames: string[];
      capturedPoses: CapturedPose<GeoBoxRigPose>[];
      anyOverlaySplats: boolean;
```

## Step 9 — `src/cesiumApp.ts` edit 5

FIND (exact, appears once):

```ts

    const readBackLiveCesiumPose = (basePose: GeoBoxRigPose): GeoBoxRigPose => {
      const cam = viewer.camera;
```

REPLACE WITH:

```ts

    const readBackLiveCesiumPose = (basePose: GeoBoxRigPose): CapturedPose<GeoBoxRigPose> => {
      const cam = viewer.camera;
```

## Step 10 — `src/cesiumApp.ts` edit 6

FIND (exact, appears once):

```ts
      if (!cam?.positionWC || !cam?.rightWC || !cam?.upWC || !cam?.directionWC) {
        return basePose;
      }
```

REPLACE WITH:

```ts
      if (!cam?.positionWC || !cam?.rightWC || !cam?.upWC || !cam?.directionWC) {
        return {
          pose: basePose,
          source: 'planned-fallback',
          reason: 'Cesium camera position/right/up/direction vectors missing after render',
        };
      }
```

## Step 11 — `src/cesiumApp.ts` edit 7

FIND (exact, appears once):

```ts

      return {
        ...basePose,
```

REPLACE WITH:

```ts

      const livePose: GeoBoxRigPose = {
        ...basePose,
```

## Step 12 — `src/cesiumApp.ts` edit 8

FIND (exact, appears once):

```ts
      };
    };
```

REPLACE WITH:

```ts
      };
      return { pose: livePose, source: 'cesium-live-readback' };
    };
```

## Step 13 — `src/cesiumApp.ts` edit 9

FIND (exact, appears once):

```ts
        const capturedTrainingPoses =
          trainingStats.capturedPoses.length === trainingStats.frameFileNames.length
            ? trainingStats.capturedPoses
            : poses.slice(0, trainingStats.frameFileNames.length);
        const capturedHeldOutPoses =
          heldOutStats.capturedPoses.length === heldOutStats.frameFileNames.length
            ? heldOutStats.capturedPoses
            : heldOutPoses.slice(0, heldOutStats.frameFileNames.length);
```

REPLACE WITH:

```ts
        // Throws (aborting the bundle) if any frame lacks a live Cesium pose — never export planned cameras silently
        const capturedTrainingPoses = resolveCapturedPoses(
          trainingStats.frameFileNames,
          trainingStats.capturedPoses,
          'training'
        );
        const capturedHeldOutPoses = resolveCapturedPoses(
          heldOutStats.frameFileNames,
          heldOutStats.capturedPoses,
          'held-out'
        );
```

## Step 14 — `src/cesiumApp.ts` edit 10

FIND (exact, appears once):

```ts
        const anchorsJson = buildGeoBoxAnchorsJson(boxSnapshot);
        const cameraMatricesJson = buildGeoBoxCameraMatricesJson(boxSnapshot, capturedTrainingPoses);
        const trajectoryJson = buildGeoBoxTrajectoryJson(
```

REPLACE WITH:

```ts
        const anchorsJson = buildGeoBoxAnchorsJson(boxSnapshot);
        const cameraMatricesJson = buildGeoBoxCameraMatricesJson(boxSnapshot, capturedTrainingPoses, poses);
        const trajectoryJson = buildGeoBoxTrajectoryJson(
```

## Step 15 — Prove it

Run both. Both must pass (73 tests):

```bash
npm run lint && npm test
```

Then break it on purpose and confirm it FAILS, then undo:
- In `src/cesiumApp.ts` change `const exactPose = readBackLiveCesiumPose(p);` to `const exactPose = p;` → `npm run lint` and `npm test` must both fail.
- In `src/poseReadback.ts` change `if (fallbacks.length > 0) {` to `if (false) {` → `npm test` must fail.

Report the actual command output. Do not report success without it.
