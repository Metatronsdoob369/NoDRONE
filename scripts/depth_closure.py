#!/usr/bin/env python3
"""NoDRONE two-view metric-depth closure proof. Standard library only."""
from __future__ import annotations
import argparse, json, math, struct, sys, zlib
from pathlib import Path

PASS_M = 0.15
INLIER_M = 2.0
SMOOTH_EDGE_M = 2.0


def png(path: Path):
    b = path.read_bytes()
    if b[:8] != b'\x89PNG\r\n\x1a\n':
        raise ValueError(f'not PNG: {path}')
    off = 8
    ids = []
    w = h = bd = ct = inter = 0
    while off + 12 <= len(b):
        n = struct.unpack('>I', b[off:off + 4])[0]
        typ = b[off + 4:off + 8]
        d = b[off + 8:off + 8 + n]
        off += 12 + n
        if typ == b'IHDR':
            w, h, bd, ct, _, _, inter = struct.unpack('>IIBBBBB', d)
        elif typ == b'IDAT':
            ids.append(d)
        elif typ == b'IEND':
            break
    chans = {0: 1, 2: 3, 4: 2, 6: 4}.get(ct)
    if not chans or bd not in (8, 16) or inter:
        raise ValueError(f'unsupported PNG bd={bd} ct={ct} interlace={inter}: {path}')
    if bd == 16 and ct != 0:
        raise ValueError(f'16-bit PNG must be grayscale: {path}')
    bps = bd // 8
    bpp = chans * bps
    rowb = w * bpp
    src = zlib.decompress(b''.join(ids))
    if len(src) != h * (rowb + 1):
        raise ValueError(f'bad PNG payload: {path}')
    raw = bytearray(h * rowb)
    s = 0

    def paeth(a, b, c):
        p = a + b - c
        ds = (abs(p - a), abs(p - b), abs(p - c))
        return (a, b, c)[ds.index(min(ds))]

    for y in range(h):
        f = src[s]
        s += 1
        ro = y * rowb
        for x in range(rowb):
            v = src[s]
            s += 1
            left = raw[ro + x - bpp] if x >= bpp else 0
            up = raw[ro - rowb + x] if y else 0
            ul = raw[ro - rowb + x - bpp] if y and x >= bpp else 0
            if f == 1:
                v = (v + left) & 255
            elif f == 2:
                v = (v + up) & 255
            elif f == 3:
                v = (v + (left + up) // 2) & 255
            elif f == 4:
                v = (v + paeth(left, up, ul)) & 255
            elif f != 0:
                raise ValueError(f'bad PNG filter {f}: {path}')
            raw[ro + x] = v
    return dict(w=w, h=h, bd=bd, ct=ct, ch=chans, raw=raw)


def gray(im, x, y):
    i = y * im['w'] + x
    if im['ct'] != 0:
        return im['raw'][i * im['ch']]
    if im['bd'] == 16:
        return (im['raw'][i * 2] << 8) | im['raw'][i * 2 + 1]
    return im['raw'][i]


def rgb(im, x, y):
    i = y * im['w'] + x
    o = i * im['ch']
    r = im['raw']
    if im['bd'] != 8:
        return (255, 255, 255)
    if im['ct'] in (2, 6):
        return (r[o], r[o + 1], r[o + 2])
    g = r[o]
    return (g, g, g)


def write_ply(path: Path, pts):
    hdr = (
        'ply\nformat binary_little_endian 1.0\nelement vertex %d\n'
        'property float x\nproperty float y\nproperty float z\n'
        'property uchar red\nproperty uchar green\nproperty uchar blue\n'
        'end_header\n' % len(pts)
    ).encode()
    with path.open('wb') as f:
        f.write(hdr)
        for p in pts:
            f.write(struct.pack('<fffBBB', p[0], p[1], p[2], p[3], p[4], p[5]))


def read_ply(path: Path):
    b = path.read_bytes()
    end = b.find(b'end_header\n')
    if end < 0 or b'format binary_little_endian 1.0' not in b[:end]:
        raise ValueError(f'unsupported PLY: {path}')
    end += len(b'end_header\n')
    head = b[:end].decode()
    n = int([x for x in head.splitlines() if x.startswith('element vertex ')][0].split()[-1])
    pts = []
    for i in range(n):
        o = end + i * 15
        pts.append(struct.unpack('<fffBBB', b[o:o + 15]))
    return pts


def pct(vals, q):
    if not vals:
        return None
    pos = (len(vals) - 1) * q
    lo = int(pos)
    hi = math.ceil(pos)
    return vals[lo] if lo == hi else vals[lo] * (hi - pos) + vals[hi] * (pos - lo)


def depth_scale(t):
    scale = float(
        t.get('depth_unit_scale_factor')
        or t.get('nodrone_meta', {}).get('depth_map', {}).get('depth_unit_scale_factor', 0)
    )
    if scale <= 0:
        raise ValueError('invalid depth_unit_scale_factor')
    return scale


def manifest_frame(t, stem):
    for i, f in enumerate(t['frames']):
        if Path(f['file_path']).stem == stem:
            return i, f
    raise ValueError(f'{stem} missing from transforms.json')


def sample_depth_bilinear(di, scale, u_px, v_px):
    """Samples 16-bit depth at pixel-center coordinates (u_px, v_px), returning
    (depth_m, is_smooth) where bilinear interpolation is used on smooth 2x2 patches
    (span < SMOOTH_EDGE_M) and nearest-neighbor on depth discontinuities."""
    w, h = di['w'], di['h']
    fx = u_px - 0.5
    fy = v_px - 0.5
    x0 = int(math.floor(fx))
    y0 = int(math.floor(fy))
    if x0 < 0 or y0 < 0 or x0 + 1 >= w or y0 + 1 >= h:
        ix = int(round(fx))
        iy = int(round(fy))
        if 0 <= ix < w and 0 <= iy < h:
            raw = gray(di, ix, iy)
            return (raw * scale, False) if raw else (None, False)
        return None, False
    d00 = gray(di, x0, y0)
    d10 = gray(di, x0 + 1, y0)
    d01 = gray(di, x0, y0 + 1)
    d11 = gray(di, x0 + 1, y0 + 1)
    if d00 and d10 and d01 and d11:
        m00, m10, m01, m11 = d00 * scale, d10 * scale, d01 * scale, d11 * scale
        if max(m00, m10, m01, m11) - min(m00, m10, m01, m11) < SMOOTH_EDGE_M:
            tx = fx - x0
            ty = fy - y0
            val = (
                m00 * (1 - tx) * (1 - ty)
                + m10 * tx * (1 - ty)
                + m01 * (1 - tx) * ty
                + m11 * tx * ty
            )
            return val, True
    ix = min(w - 1, max(0, int(round(fx))))
    iy = min(h - 1, max(0, int(round(fy))))
    raw = gray(di, ix, iy)
    return (raw * scale, False) if raw else (None, False)


def backproject(root, t, cams, stem, stride):
    idx, f = manifest_frame(t, stem)
    c = cams['frames'][idx]
    scale = depth_scale(t)
    ri = png(root / f['file_path'])
    di = png(root / f['depth_file_path'])
    mi = png(root / f['mask_path']) if f.get('mask_path') and (root / f['mask_path']).exists() else None
    if di['bd'] != 16 or di['ct'] != 0 or (ri['w'], ri['h']) != (di['w'], di['h']):
        raise ValueError(f'{stem}: RGB/depth contract mismatch')
    K = c['K']
    m = c['c2w_enu_zup_rowmajor']
    pts = []
    valid = masked = 0
    for v in range(0, di['h'], stride):
        for u in range(0, di['w'], stride):
            d = gray(di, u, v)
            if not d:
                continue
            valid += 1
            if mi and gray(mi, u, v) == 0:
                masked += 1
                continue
            z = d * scale
            x = (u + 0.5 - K['cx']) * z / K['fx']
            y = (v + 0.5 - K['cy']) * z / K['fy']
            X = m[0] * x + m[1] * y + m[2] * z + m[3]
            Y = m[4] * x + m[5] * y + m[6] * z + m[7]
            Z = m[8] * x + m[9] * y + m[10] * z + m[11]
            pts.append((X, Y, Z, *rgb(ri, u, v)))
    cam_dist = math.sqrt(m[3] * m[3] + m[7] * m[7] + m[11] * m[11])
    gsd_m = round(cam_dist / K['fx'], 4) if K['fx'] > 0 else None
    meta = dict(
        width=di['w'],
        height=di['h'],
        depth_unit_scale_factor=scale,
        camera_distance_m=round(cam_dist, 2),
        gsd_m_at_origin=gsd_m,
        valid_depth_pixels_sampled=valid,
        attribution_masked_pixels_sampled=masked,
        output_points=len(pts),
    )
    return pts, meta, di, c


def inside(p, r):
    return p[0] * p[0] + p[1] * p[1] <= r * r


def reproject_points_to_depth(pts, di, cam, scale, radius=None, cap=60000):
    """Projects 3D ENU points into a view's 16-bit depth map (range-independent closure metric)."""
    K = cam['K']
    m = cam['c2w_enu_zup_rowmajor']
    R = ((m[0], m[1], m[2]), (m[4], m[5], m[6]), (m[8], m[9], m[10]))
    tv = (m[3], m[7], m[11])
    w, h = di['w'], di['h']
    subset = [p for p in pts if inside(p, radius)] if radius is not None else pts
    step = max(1, math.ceil(len(subset) / cap)) if subset else 1
    signed = []
    smooth_signed = []
    for p in subset[::step]:
        dx, dy, dz = p[0] - tv[0], p[1] - tv[1], p[2] - tv[2]
        xc = R[0][0] * dx + R[1][0] * dy + R[2][0] * dz
        yc = R[0][1] * dx + R[1][1] * dy + R[2][1] * dz
        zc = R[0][2] * dx + R[1][2] * dy + R[2][2] * dz
        if zc <= 1.0:
            continue
        u_px = K['fx'] * xc / zc + K['cx']
        v_px = K['fy'] * yc / zc + K['cy']
        if 0.5 <= u_px <= w - 0.5 and 0.5 <= v_px <= h - 0.5:
            dm, is_smooth = sample_depth_bilinear(di, scale, u_px, v_px)
            if dm is not None:
                err = dm - zc
                signed.append(err)
                if is_smooth:
                    smooth_signed.append(err)

    signed.sort()
    abs_all = sorted(abs(e) for e in signed)
    inliers = sorted(e for e in signed if abs(e) <= INLIER_M)
    inliers_abs = sorted(abs(e) for e in inliers)
    smooth_inliers = sorted(e for e in smooth_signed if abs(e) <= INLIER_M)
    smooth_inliers_abs = sorted(abs(e) for e in smooth_inliers)
    n = len(signed)
    return dict(
        tested_points=n,
        inlier_threshold_m=INLIER_M,
        inlier_count=len(inliers),
        inlier_fraction=round(len(inliers) / n, 4) if n else 0,
        median_abs_m=pct(abs_all, 0.5),
        signed_median_m=pct(signed, 0.5),
        inlier_median_abs_m=pct(inliers_abs, 0.5),
        inlier_signed_median_m=pct(inliers, 0.5),
        smooth_inlier_count=len(smooth_inliers),
        smooth_inlier_median_abs_m=pct(smooth_inliers_abs, 0.5),
        smooth_inlier_signed_median_m=pct(smooth_inliers, 0.5),
        fraction_under_0_15m=round(sum(x <= PASS_M for x in abs_all) / n, 4) if n else 0,
    )


def stats(src, dst, r, maxd=0.75, cap=50000):
    cell = 0.25
    grid = {}
    for q in dst:
        if inside(q, r):
            grid.setdefault((math.floor(q[0] / cell), math.floor(q[1] / cell), math.floor(q[2] / cell)), []).append(q)
    ss = [p for p in src if inside(p, r)]
    step = max(1, math.ceil(len(ss) / cap))
    ds = []
    dxs = []
    dys = []
    dzs = []
    miss = 0
    reach = math.ceil(maxd / cell)
    for p in ss[::step]:
        ix, iy, iz = (math.floor(p[0] / cell), math.floor(p[1] / cell), math.floor(p[2] / cell))
        best = maxd * maxd
        bq = None
        for dz in range(-reach, reach + 1):
            for dy in range(-reach, reach + 1):
                for dx in range(-reach, reach + 1):
                    for q in grid.get((ix + dx, iy + dy, iz + dz), ()):
                        d = (p[0] - q[0]) ** 2 + (p[1] - q[1]) ** 2 + (p[2] - q[2]) ** 2
                        if d <= best:
                            best = d
                            bq = q
        if bq is not None:
            ds.append(math.sqrt(best))
            dxs.append(bq[0] - p[0])
            dys.append(bq[1] - p[1])
            dzs.append(bq[2] - p[2])
        else:
            miss += 1
    ds.sort()
    dxs.sort()
    dys.sort()
    dzs.sort()
    tested = len(ds) + miss
    return dict(
        tested_points=tested,
        matched_points_within_search_radius=len(ds),
        unmatched_points=miss,
        matched_fraction=round(len(ds) / tested, 4) if tested else 0,
        median_m=pct(ds, 0.5),
        p90_m=pct(ds, 0.9),
        p95_m=pct(ds, 0.95),
        signed_median_dx_m=pct(dxs, 0.5),
        signed_median_dy_m=pct(dys, 0.5),
        signed_median_dz_m=pct(dzs, 0.5),
        fraction_of_matched_under_0_15m=round(sum(x <= PASS_M for x in ds) / len(ds), 4) if ds else 0,
    )


def audit_all_views(root, t, cams, sparse, radius):
    scale = depth_scale(t)
    rows = []
    for idx, f in enumerate(t['frames']):
        dfp = f.get('depth_file_path')
        if not dfp or not (root / dfp).exists():
            continue
        stem = Path(f['file_path']).stem
        di = png(root / dfp)
        rep = reproject_points_to_depth(sparse, di, cams['frames'][idx], scale, radius=None)
        med = rep['smooth_inlier_median_abs_m'] if rep['smooth_inlier_median_abs_m'] is not None else rep['inlier_median_abs_m']
        status = 'PASS' if (med is not None and med < PASS_M and rep['inlier_fraction'] >= 0.5) else 'FLAG'
        rows.append(dict(
            view=stem,
            status=status,
            tested_points=rep['tested_points'],
            inlier_fraction=rep['inlier_fraction'],
            median_abs_m=rep['median_abs_m'],
            signed_median_m=rep['signed_median_m'],
            smooth_inlier_median_abs_m=rep['smooth_inlier_median_abs_m'],
        ))
    return rows


def tint(pts, col, cap=120000):
    step = max(1, math.ceil(len(pts) / cap))
    return [(p[0], p[1], p[2], *col) for p in pts[::step]]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('bundle')
    ap.add_argument('view_a')
    ap.add_argument('view_b')
    ap.add_argument('--stride', type=int, default=1)
    ap.add_argument('--radius', type=float, default=120)
    ap.add_argument('--out')
    ap.add_argument(
        '--check-all-views',
        action='store_true',
        help='Also run sparse-to-depth reprojection audit across every view in transforms.json to catch per-view frustum anomalies.',
    )
    a = ap.parse_args()
    root = Path(a.bundle).resolve()
    out = Path(a.out).resolve() if a.out else root / 'qa-depth-closure'
    out.mkdir(parents=True, exist_ok=True)
    t = json.loads((root / 'transforms.json').read_text())
    cams = json.loads((root / 'camera_matrices.json').read_text())
    sparse = read_ply(root / 'points3d.ply')
    scale = depth_scale(t)

    va = a.view_a.removesuffix('.png')
    vb = a.view_b.removesuffix('.png')
    pa, sa, dia, cama = backproject(root, t, cams, va, max(1, a.stride))
    pb, sb, dib, camb = backproject(root, t, cams, vb, max(1, a.stride))
    fa = out / f'{va}_depth.ply'
    fb = out / f'{vb}_depth.ply'
    write_ply(fa, pa)
    write_ply(fb, pb)

    # 1. Range-independent image-space depth reprojection metrics (bilinear on smooth surfaces)
    rep_sparse_a = reproject_points_to_depth(sparse, dia, cama, scale, radius=None)
    rep_sparse_b = reproject_points_to_depth(sparse, dib, camb, scale, radius=None)
    rep_ab = reproject_points_to_depth(pa, dib, camb, scale, radius=a.radius)
    rep_ba = reproject_points_to_depth(pb, dia, cama, scale, radius=a.radius)

    # 2. 3D point-to-point nearest-neighbor metrics (bounded below by ~0.5 * GSD)
    sA = stats(sparse, pa, a.radius)
    sB = stats(sparse, pb, a.radius)
    ab = stats(pa, pb, a.radius, cap=60000)
    ba = stats(pb, pa, a.radius, cap=60000)

    ov = out / 'closure_overlay_rgb.ply'
    write_ply(
        ov,
        tint([p for p in pa if inside(p, a.radius)], (255, 64, 64))
        + tint([p for p in pb if inside(p, a.radius)], (64, 220, 255))
        + tint([p for p in sparse if inside(p, a.radius)], (96, 255, 96), 50000),
    )

    def reproj_pass(m):
        val = m['smooth_inlier_median_abs_m'] if m['smooth_inlier_median_abs_m'] is not None else m['inlier_median_abs_m']
        return val is not None and val < PASS_M and m['inlier_fraction'] >= 0.25

    sparse_reproj_gate = reproj_pass(rep_sparse_a) and reproj_pass(rep_sparse_b)
    two_view_reproj_gate = reproj_pass(rep_ab) and reproj_pass(rep_ba)
    nn_gate = (
        sA['median_m'] is not None
        and sA['median_m'] < PASS_M
        and sB['median_m'] is not None
        and sB['median_m'] < PASS_M
    )
    hard = sparse_reproj_gate and two_view_reproj_gate

    rep = dict(
        test='NoDRONE two-view metric-depth closure',
        views=[va, vb],
        stride=max(1, a.stride),
        target_radius_m=a.radius,
        hard_gate_median_error_m=PASS_M,
        depth_vs_pickposition_gate='PASS' if sparse_reproj_gate else 'FAIL',
        two_view_reprojection_gate='PASS' if two_view_reproj_gate else 'FAIL',
        point_to_point_nn_gate='PASS' if nn_gate else 'GSD_FLOORED_OR_FAIL',
        multi_view_gate='VISUAL_REVIEW_REQUIRED',
        view_stats={va: {**sa, 'ply': str(fa)}, vb: {**sb, 'ply': str(fb)}},
        reprojection_metrics=dict(
            pickposition_to_view_a=rep_sparse_a,
            pickposition_to_view_b=rep_sparse_b,
            view_a_to_view_b=rep_ab,
            view_b_to_view_a=rep_ba,
        ),
        closure_metrics=dict(
            pickposition_to_view_a=sA,
            pickposition_to_view_b=sB,
            view_a_to_view_b=ab,
            view_b_to_view_a=ba,
        ),
        visual_overlay=dict(
            ply=str(ov),
            colors=dict(view_a='red', view_b='cyan', pickposition_sparse='green'),
            pass_condition='roof/walls coincide without systematic double-ghosting, inversion, or axis split',
        ),
    )

    if a.check_all_views:
        rep['all_views_audit'] = audit_all_views(root, t, cams, sparse, a.radius)

    rp = out / 'closure-report.json'
    rp.write_text(json.dumps(rep, indent=2) + '\n')
    print(json.dumps(rep, indent=2))
    print(f'\nPLY A: {fa}\nPLY B: {fb}\nOverlay: {ov}\nReport: {rp}', file=sys.stderr)
    return 0 if hard else 1


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except Exception as e:
        print(f'depth-closure: {e}', file=sys.stderr)
        raise
