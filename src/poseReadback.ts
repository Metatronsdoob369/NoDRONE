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
