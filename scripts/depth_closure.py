#!/usr/bin/env python3
"""NoDRONE two-view metric-depth closure proof. Standard library only."""
from __future__ import annotations
import argparse, json, math, struct, sys, zlib
from pathlib import Path

PASS_M = 0.15

def png(path: Path):
    b = path.read_bytes()
    if b[:8] != b'\x89PNG\r\n\x1a\n': raise ValueError(f'not PNG: {path}')
    off=8; ids=[]; w=h=bd=ct=inter=0
    while off+12 <= len(b):
        n=struct.unpack('>I',b[off:off+4])[0]; typ=b[off+4:off+8]; d=b[off+8:off+8+n]; off += 12+n
        if typ==b'IHDR': w,h,bd,ct,_,_,inter=struct.unpack('>IIBBBBB',d)
        elif typ==b'IDAT': ids.append(d)
        elif typ==b'IEND': break
    chans={0:1,2:3,4:2,6:4}.get(ct)
    if not chans or bd not in (8,16) or inter: raise ValueError(f'unsupported PNG bd={bd} ct={ct} interlace={inter}: {path}')
    if bd==16 and ct!=0: raise ValueError(f'16-bit PNG must be grayscale: {path}')
    bps=bd//8; bpp=chans*bps; rowb=w*bpp; src=zlib.decompress(b''.join(ids))
    if len(src)!=h*(rowb+1): raise ValueError(f'bad PNG payload: {path}')
    raw=bytearray(h*rowb); s=0
    def paeth(a,b,c):
        p=a+b-c; ds=(abs(p-a),abs(p-b),abs(p-c)); return (a,b,c)[ds.index(min(ds))]
    for y in range(h):
        f=src[s]; s+=1; ro=y*rowb
        for x in range(rowb):
            v=src[s]; s+=1; left=raw[ro+x-bpp] if x>=bpp else 0; up=raw[ro-rowb+x] if y else 0; ul=raw[ro-rowb+x-bpp] if y and x>=bpp else 0
            if f==1: v=(v+left)&255
            elif f==2: v=(v+up)&255
            elif f==3: v=(v+(left+up)//2)&255
            elif f==4: v=(v+paeth(left,up,ul))&255
            elif f!=0: raise ValueError(f'bad PNG filter {f}: {path}')
            raw[ro+x]=v
    return dict(w=w,h=h,bd=bd,ct=ct,ch=chans,raw=raw)

def gray(im,x,y):
    i=y*im['w']+x
    if im['ct']!=0: return im['raw'][i*im['ch']]
    if im['bd']==16: return (im['raw'][i*2]<<8)|im['raw'][i*2+1]
    return im['raw'][i]

def rgb(im,x,y):
    i=y*im['w']+x; o=i*im['ch']; r=im['raw']
    if im['bd']!=8: return (255,255,255)
    if im['ct'] in (2,6): return (r[o],r[o+1],r[o+2])
    g=r[o]; return (g,g,g)

def write_ply(path:Path, pts):
    hdr=('ply\nformat binary_little_endian 1.0\nelement vertex %d\nproperty float x\nproperty float y\nproperty float z\nproperty uchar red\nproperty uchar green\nproperty uchar blue\nend_header\n'%len(pts)).encode()
    with path.open('wb') as f:
        f.write(hdr)
        for p in pts: f.write(struct.pack('<fffBBB',p[0],p[1],p[2],p[3],p[4],p[5]))

def read_ply(path:Path):
    b=path.read_bytes(); end=b.find(b'end_header\n')
    if end<0 or b'format binary_little_endian 1.0' not in b[:end]: raise ValueError(f'unsupported PLY: {path}')
    end+=len(b'end_header\n'); head=b[:end].decode(); n=int([x for x in head.splitlines() if x.startswith('element vertex ')][0].split()[-1]); pts=[]
    for i in range(n):
        o=end+i*15; pts.append(struct.unpack('<fffBBB',b[o:o+15]))
    return pts

def manifest_frame(t, stem):
    for i,f in enumerate(t['frames']):
        if Path(f['file_path']).stem==stem: return i,f
    raise ValueError(f'{stem} missing from transforms.json')

def backproject(root,t,cams,stem,stride):
    idx,f=manifest_frame(t,stem); c=cams['frames'][idx]; scale=float(t.get('depth_unit_scale_factor') or t.get('nodrone_meta',{}).get('depth_map',{}).get('depth_unit_scale_factor',0))
    if scale<=0: raise ValueError('invalid depth_unit_scale_factor')
    ri=png(root/f['file_path']); di=png(root/f['depth_file_path']); mi=png(root/f['mask_path']) if f.get('mask_path') and (root/f['mask_path']).exists() else None
    if di['bd']!=16 or di['ct']!=0 or (ri['w'],ri['h'])!=(di['w'],di['h']): raise ValueError(f'{stem}: RGB/depth contract mismatch')
    K=c['K']; m=c['c2w_enu_zup_rowmajor']; pts=[]; valid=masked=0
    for v in range(0,di['h'],stride):
        for u in range(0,di['w'],stride):
            d=gray(di,u,v)
            if not d: continue
            valid+=1
            if mi and gray(mi,u,v)==0: masked+=1; continue
            z=d*scale; x=(u+.5-K['cx'])*z/K['fx']; y=(v+.5-K['cy'])*z/K['fy']
            X=m[0]*x+m[1]*y+m[2]*z+m[3]; Y=m[4]*x+m[5]*y+m[6]*z+m[7]; Z=m[8]*x+m[9]*y+m[10]*z+m[11]
            pts.append((X,Y,Z,*rgb(ri,u,v)))
    return pts,dict(width=di['w'],height=di['h'],depth_unit_scale_factor=scale,valid_depth_pixels_sampled=valid,attribution_masked_pixels_sampled=masked,output_points=len(pts))

def inside(p,r): return p[0]*p[0]+p[1]*p[1] <= r*r

def stats(src,dst,r,maxd=.75,cap=50000):
    cell=.25; grid={}
    for q in dst:
        if inside(q,r): grid.setdefault((math.floor(q[0]/cell),math.floor(q[1]/cell),math.floor(q[2]/cell)),[]).append(q)
    ss=[p for p in src if inside(p,r)]; step=max(1,math.ceil(len(ss)/cap)); ds=[]; miss=0; reach=math.ceil(maxd/cell)
    for p in ss[::step]:
        ix,iy,iz=(math.floor(p[0]/cell),math.floor(p[1]/cell),math.floor(p[2]/cell)); best=maxd*maxd; found=False
        for dz in range(-reach,reach+1):
            for dy in range(-reach,reach+1):
                for dx in range(-reach,reach+1):
                    for q in grid.get((ix+dx,iy+dy,iz+dz),()):
                        d=(p[0]-q[0])**2+(p[1]-q[1])**2+(p[2]-q[2])**2
                        if d<=best: best=d; found=True
        if found: ds.append(math.sqrt(best))
        else: miss+=1
    ds.sort(); tested=len(ds)+miss
    def pct(q):
        if not ds:return None
        pos=(len(ds)-1)*q; lo=int(pos); hi=math.ceil(pos); return ds[lo] if lo==hi else ds[lo]*(hi-pos)+ds[hi]*(pos-lo)
    return dict(tested_points=tested,matched_points_within_search_radius=len(ds),unmatched_points=miss,matched_fraction=round(len(ds)/tested,4) if tested else 0,median_m=pct(.5),p90_m=pct(.9),p95_m=pct(.95),fraction_of_matched_under_0_15m=round(sum(x<=PASS_M for x in ds)/len(ds),4) if ds else 0)

def tint(pts,col,cap=120000):
    step=max(1,math.ceil(len(pts)/cap)); return [(p[0],p[1],p[2],*col) for p in pts[::step]]

def main():
    ap=argparse.ArgumentParser(); ap.add_argument('bundle'); ap.add_argument('view_a'); ap.add_argument('view_b'); ap.add_argument('--stride',type=int,default=1); ap.add_argument('--radius',type=float,default=120); ap.add_argument('--out')
    a=ap.parse_args(); root=Path(a.bundle).resolve(); out=Path(a.out).resolve() if a.out else root/'qa-depth-closure'; out.mkdir(parents=True,exist_ok=True)
    t=json.loads((root/'transforms.json').read_text()); cams=json.loads((root/'camera_matrices.json').read_text()); sparse=read_ply(root/'points3d.ply')
    pa,sa=backproject(root,t,cams,a.view_a.removesuffix('.png'),max(1,a.stride)); pb,sb=backproject(root,t,cams,a.view_b.removesuffix('.png'),max(1,a.stride))
    va=a.view_a.removesuffix('.png'); vb=a.view_b.removesuffix('.png'); fa=out/f'{va}_depth.ply'; fb=out/f'{vb}_depth.ply'; write_ply(fa,pa); write_ply(fb,pb)
    sA=stats(sparse,pa,a.radius); sB=stats(sparse,pb,a.radius); ab=stats(pa,pb,a.radius,cap=60000); ba=stats(pb,pa,a.radius,cap=60000)
    ov=out/'closure_overlay_rgb.ply'; write_ply(ov,tint([p for p in pa if inside(p,a.radius)],(255,64,64))+tint([p for p in pb if inside(p,a.radius)],(64,220,255))+tint([p for p in sparse if inside(p,a.radius)],(96,255,96),50000))
    hard=(sA['median_m'] is not None and sA['median_m']<PASS_M and sB['median_m'] is not None and sB['median_m']<PASS_M)
    rep=dict(test='NoDRONE two-view metric-depth closure',views=[va,vb],stride=max(1,a.stride),target_radius_m=a.radius,hard_gate_median_error_m=PASS_M,depth_vs_pickposition_gate='PASS' if hard else 'FAIL',multi_view_gate='VISUAL_REVIEW_REQUIRED',view_stats={va:{**sa,'ply':str(fa)},vb:{**sb,'ply':str(fb)}},closure_metrics=dict(pickposition_to_view_a=sA,pickposition_to_view_b=sB,view_a_to_view_b=ab,view_b_to_view_a=ba),visual_overlay=dict(ply=str(ov),colors=dict(view_a='red',view_b='cyan',pickposition_sparse='green'),pass_condition='roof/walls coincide without systematic double-ghosting, inversion, or axis split'))
    rp=out/'closure-report.json'; rp.write_text(json.dumps(rep,indent=2)+'\n'); print(json.dumps(rep,indent=2)); print(f'\nPLY A: {fa}\nPLY B: {fb}\nOverlay: {ov}\nReport: {rp}',file=sys.stderr); return 0 if hard else 1

if __name__=='__main__':
    try: raise SystemExit(main())
    except Exception as e: print(f'depth-closure: {e}',file=sys.stderr); raise
