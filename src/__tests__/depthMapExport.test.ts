import { describe, expect, it } from 'vitest';
import { inflateSync } from 'node:zlib';
import {
  computePngCrc32,
  decodeCesiumPackedDepthBufferToUint16,
  depthFilePathForFrame,
  encodeGrayscale16Png,
  extractPickDepthCandidates,
  packDepthToCesiumRgbaBytes,
  selectMetricDepthUnitScale,
} from '../depthMapExport';
import { buildNerfstudioTransformsJson, type OrbitPoseForTrainer } from '../orbitRig';
import { computePinholeK } from '../geodesy';

/** Encodes a positive eye-space Z distance in meters into Cesium's normalized log depth `[0, 1)`. */
function metersToCesiumLogDepth01(meters: number, near: number, far: number): number {
  const log2Span = Math.log2(far - near + 1);
  return Math.log2(meters - near + 1) / log2Span;
}

/** Encodes a positive eye-space Z distance in meters into standard hyperbolic perspective depth `[0, 1)`. */
function metersToLinearDepth01(meters: number, near: number, far: number): number {
  return (far - (near * far) / meters) / (far - near);
}

describe('selectMetricDepthUnitScale & depthFilePathForFrame', () => {
  it('chooses the finest decimal scale that covers the expected scene depth', () => {
    expect(selectMetricDepthUnitScale(45)).toBe(0.001);
    expect(selectMetricDepthUnitScale(350)).toBe(0.01);
    expect(selectMetricDepthUnitScale(1800)).toBe(0.05);
    expect(selectMetricDepthUnitScale(4800)).toBe(0.1);
    expect(selectMetricDepthUnitScale(15000)).toBe(1.0);
    expect(selectMetricDepthUnitScale(0)).toBe(0.01);
    expect(selectMetricDepthUnitScale(Number.NaN)).toBe(0.01);
  });

  it('maps RGB frame paths to matching sibling depth PNG paths', () => {
    expect(depthFilePathForFrame('frames/view_001.png')).toBe('depth/view_001.png');
    expect(depthFilePathForFrame('heldout/view_012.png')).toBe('heldout/depth/view_012.png');
    expect(depthFilePathForFrame('view_004.jpg')).toBe('depth/view_004.png');
    expect(depthFilePathForFrame('site_a/frames/shot_009.png')).toBe('site_a/depth/shot_009.png');
  });
});

describe('decodeCesiumPackedDepthBufferToUint16', () => {
  it('round-trips Cesium logarithmic depth with WebGL bottom-to-top Y-flip and sky sentinel 0', () => {
    const near = 0.1;
    const far = 1e7;
    const log2Span = Math.log2(far - near + 1);
    const scale = 0.01; // 1 cm per uint16 unit

    // 2x2 buffer in WebGL readPixels order:
    // WebGL row 0 (bottom of screen): [12.50 m, 145.32 m]
    // WebGL row 1 (top of screen):    [sky,     480.00 m]
    const rgba = new Uint8Array(2 * 2 * 4);
    const setPx = (x: number, yWebgl: number, bytes: [number, number, number, number]) => {
      const o = (yWebgl * 2 + x) * 4;
      rgba[o] = bytes[0];
      rgba[o + 1] = bytes[1];
      rgba[o + 2] = bytes[2];
      rgba[o + 3] = bytes[3];
    };

    setPx(0, 0, packDepthToCesiumRgbaBytes(metersToCesiumLogDepth01(12.5, near, far)));
    setPx(1, 0, packDepthToCesiumRgbaBytes(metersToCesiumLogDepth01(145.32, near, far)));
    setPx(0, 1, [0, 0, 0, 0]); // sky
    setPx(1, 1, packDepthToCesiumRgbaBytes(metersToCesiumLogDepth01(480.0, near, far)));

    const res = decodeCesiumPackedDepthBufferToUint16(
      rgba,
      2,
      2,
      2,
      2,
      { useLogDepth: true, near, far, log2FarDepthFromNearPlusOne: log2Span, flipY: true },
      scale
    );

    expect(res.validPixelCount).toBe(3);
    expect(res.totalPixels).toBe(4);
    expect(res.clippedPixelCount).toBe(0);

    // PNG top row (dstY = 0) comes from WebGL row 1: [sky -> 0, 480.00 m]
    expect(res.depthUint16[0]).toBe(0);
    expect(Math.abs(res.depthUint16[1] * scale - 480.0)).toBeLessThan(0.05);

    // PNG bottom row (dstY = 1) comes from WebGL row 0: [12.50 m, 145.32 m]
    expect(Math.abs(res.depthUint16[2] * scale - 12.5)).toBeLessThan(0.02);
    expect(Math.abs(res.depthUint16[3] * scale - 145.32)).toBeLessThan(0.02);

    expect(res.minDepthMeters).not.toBeNull();
    expect(res.maxDepthMeters).not.toBeNull();
    expect(Math.abs((res.minDepthMeters ?? 0) - 12.5)).toBeLessThan(0.02);
    expect(Math.abs((res.maxDepthMeters ?? 0) - 480.0)).toBeLessThan(0.05);
  });

  it('round-trips hyperbolic perspective depth, tracks clipping, and supports multi-frustum merge', () => {
    const near0 = 1.0;
    const far0 = 500.0;
    const near1 = 500.0;
    const far1 = 5000.0;
    const scale = 0.01; // max representable = 655.35 m

    // Frustum 0 (near): pixel 0 hit at 85 m, pixel 1 sky
    const rgba0 = new Uint8Array(2 * 1 * 4);
    rgba0.set(packDepthToCesiumRgbaBytes(metersToLinearDepth01(85.0, near0, far0)), 0);
    rgba0.set([0, 0, 0, 0], 4);

    // Frustum 1 (far): pixel 0 has farther 1200 m (should NOT overwrite near hit), pixel 1 has 900 m (clips at 655.35 m)
    const rgba1 = new Uint8Array(2 * 1 * 4);
    rgba1.set(packDepthToCesiumRgbaBytes(metersToLinearDepth01(1200.0, near1, far1)), 0);
    rgba1.set(packDepthToCesiumRgbaBytes(metersToLinearDepth01(900.0, near1, far1)), 4);

    const pass0 = decodeCesiumPackedDepthBufferToUint16(
      rgba0,
      2,
      1,
      2,
      1,
      { useLogDepth: false, near: near0, far: far0, flipY: false },
      scale
    );
    expect(pass0.validPixelCount).toBe(1);
    expect(Math.abs(pass0.depthUint16[0] * scale - 85.0)).toBeLessThan(0.02);
    expect(pass0.depthUint16[1]).toBe(0);

    const pass1 = decodeCesiumPackedDepthBufferToUint16(
      rgba1,
      2,
      1,
      2,
      1,
      { useLogDepth: false, near: near1, far: far1, flipY: false },
      scale,
      pass0.depthUint16
    );
    expect(pass1.validPixelCount).toBe(2);
    expect(Math.abs(pass1.depthUint16[0] * scale - 85.0)).toBeLessThan(0.02);
    expect(pass1.depthUint16[1]).toBe(65535);
    expect(pass1.clippedPixelCount).toBe(1);
  });

  it('resamples cleanly when source GPU depth texture dimensions differ from target frame', () => {
    const near = 0.1;
    const far = 1e6;
    const scale = 0.05;
    const rgba = new Uint8Array(4 * 4 * 4);
    const bytes = packDepthToCesiumRgbaBytes(metersToCesiumLogDepth01(250.0, near, far));
    for (let i = 0; i < 16; i++) {
      rgba.set(bytes, i * 4);
    }

    const res = decodeCesiumPackedDepthBufferToUint16(
      rgba,
      4,
      4,
      2,
      2,
      { useLogDepth: true, near, far, flipY: true },
      scale
    );
    expect(res.depthUint16.length).toBe(4);
    expect(res.validPixelCount).toBe(4);
    for (let i = 0; i < 4; i++) {
      expect(Math.abs(res.depthUint16[i] * scale - 250.0)).toBeLessThan(0.1);
    }
  });
});

describe('encodeGrayscale16Png', () => {
  it('writes a standards-compliant 16-bit grayscale PNG with valid CRCs and lossless big-endian pixels', async () => {
    const width = 3;
    const height = 2;
    const pixels = new Uint16Array([0, 1250, 65535, 42, 32768, 9999]);

    const png = await encodeGrayscale16Png(width, height, pixels);

    // 1. Verify PNG signature
    expect(Array.from(png.slice(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);

    // 2. Parse chunks & verify every CRC-32
    const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
    let offset = 8;
    const chunks: Array<{ type: string; data: Uint8Array }> = [];
    while (offset < png.length) {
      const len = view.getUint32(offset, false);
      const type = String.fromCharCode(
        png[offset + 4],
        png[offset + 5],
        png[offset + 6],
        png[offset + 7]
      );
      const data = png.subarray(offset + 8, offset + 8 + len);
      const storedCrc = view.getUint32(offset + 8 + len, false);
      const computedCrc = computePngCrc32(png, offset + 4, 4 + len);
      expect(storedCrc).toBe(computedCrc);
      chunks.push({ type, data });
      offset += 12 + len;
    }

    expect(chunks.map((c) => c.type)).toEqual(['IHDR', 'IDAT', 'IEND']);

    // 3. Verify IHDR fields (16-bit grayscale)
    const ihdr = new DataView(
      chunks[0].data.buffer,
      chunks[0].data.byteOffset,
      chunks[0].data.byteLength
    );
    expect(ihdr.getUint32(0, false)).toBe(width);
    expect(ihdr.getUint32(4, false)).toBe(height);
    expect(chunks[0].data[8]).toBe(16); // bitDepth
    expect(chunks[0].data[9]).toBe(0); // colorType = grayscale
    expect(chunks[0].data[10]).toBe(0); // compression
    expect(chunks[0].data[11]).toBe(0); // filter
    expect(chunks[0].data[12]).toBe(0); // interlace

    // 4. Inflate IDAT zlib stream with Node zlib and verify every big-endian uint16 pixel
    const inflated = inflateSync(chunks[1].data);
    const rowStride = 1 + width * 2;
    expect(inflated.length).toBe(height * rowStride);

    const decodedPixels = new Uint16Array(width * height);
    for (let y = 0; y < height; y++) {
      const rowStart = y * rowStride;
      expect(inflated[rowStart]).toBe(0); // filter byte None
      for (let x = 0; x < width; x++) {
        const hi = inflated[rowStart + 1 + x * 2];
        const lo = inflated[rowStart + 1 + x * 2 + 1];
        decodedPixels[y * width + x] = (hi << 8) | lo;
      }
    }
    expect(Array.from(decodedPixels)).toEqual(Array.from(pixels));
  });
});

describe('buildNerfstudioTransformsJson depth wiring', () => {
  const samplePose: OrbitPoseForTrainer = {
    index: 0,
    fileName: 'frames/view_001.png',
    depthFileName: 'depth/view_001.png',
    c2w_enu_zup_rowmajor: [1, 0, 0, 10, 0, 1, 0, 20, 0, 0, 1, 50, 0, 0, 0, 1],
    c2w_enu_zup_opengl_rowmajor: [1, 0, 0, 10, 0, -1, 0, 20, 0, 0, -1, 50, 0, 0, 0, 1],
    K: computePinholeK(1280, 720, 45),
  };

  it('emits depth_unit_scale_factor, nodrone_meta.depth_map, and per-frame depth_file_path when enabled', () => {
    const doc = buildNerfstudioTransformsJson([samplePose], {
      siteName: 'Test Site',
      anchor: { lat: 37.79, lon: -122.4, baseHeightMeters: 15 },
      depthUnitScaleFactor: 0.05,
      depthMapMeta: {
        format: 'png16-grayscale',
        depth_unit_scale_factor: 0.05,
        encoding: 'eye_z_meters = uint16 * 0.05; 0 = sky/invalid',
        max_representable_meters: 3276.75,
        captured_count: 1,
        depth_sources: ['cesium-pick-depth'],
      },
    });

    expect(doc.depth_unit_scale_factor).toBe(0.05);
    expect(doc.nodrone_meta.depth_map?.format).toBe('png16-grayscale');
    expect(doc.nodrone_meta.depth_map?.captured_count).toBe(1);
    expect(doc.frames[0].file_path).toBe('frames/view_001.png');
    expect(doc.frames[0].depth_file_path).toBe('depth/view_001.png');
  });

  it('omits depth fields cleanly when depth maps are absent', () => {
    const poseWithoutDepth: OrbitPoseForTrainer = {
      ...samplePose,
      depthFileName: undefined,
    };
    const doc = buildNerfstudioTransformsJson([poseWithoutDepth], {
      siteName: 'Test Site',
      anchor: { lat: 37.79, lon: -122.4, baseHeightMeters: 15 },
    });

    expect(doc.depth_unit_scale_factor).toBeUndefined();
    expect(doc.nodrone_meta.depth_map).toBeUndefined();
    expect(doc.frames[0].depth_file_path).toBeUndefined();
  });
});

describe('extractPickDepthCandidates (multi-frustum & log-depth span hygiene)', () => {
  const makePickDepth = (id: string, width = 1920, height = 1080) => ({
    depthTexture: { _texture: { id }, width, height },
  });

  it('ignores stale view.pickDepths slots beyond frustumCommandsList.length when frustum count shrinks', () => {
    const viewer = {
      scene: {
        opaqueFrustumNearOffset: 0.9999,
        frameState: { useLogDepth: true },
        context: {
          defaultTexture: {},
          uniformState: {
            currentFrustum: { x: 0.1, y: 5e8 },
            // Stale uniformState from an earlier frame / pickPosition call must NOT override frustumCommandsList[0]
            log2FarDepthFromNearPlusOne: Math.log2(9.34e6 - 1.0 + 1.0),
          },
        },
        _view: {
          // Cesium never shrinks pickDepths: slot 1 & 2 are leftovers from an earlier low-oblique frame
          pickDepths: [makePickDepth('f0'), makePickDepth('stale_f1'), makePickDepth('stale_f2')],
          frustumCommandsList: [{ near: 2.5, far: 9.85e6 }],
        },
      },
    };

    const { candidates, useLogDepth } = extractPickDepthCandidates(viewer);
    expect(useLogDepth).toBe(true);
    expect(candidates).toHaveLength(1);
    expect((candidates[0].glTexture as unknown as { id: string }).id).toBe('f0');
    expect(candidates[0].near).toBe(2.5);
    expect(candidates[0].far).toBe(9.85e6);
    // Derived strictly from frustumCommandsList[0], NOT stale uniformState.log2FarDepthFromNearPlusOne
    expect(candidates[0].log2FarDepthFromNearPlusOne).toBeCloseTo(
      Math.log2(9.85e6 - 2.5 + 1),
      10
    );
  });

  it('applies scene.opaqueFrustumNearOffset to frustums i > 0 matching Cesium Picking.js', () => {
    const viewer = {
      scene: {
        opaqueFrustumNearOffset: 0.9999,
        frameState: { useLogDepth: true },
        context: {
          defaultTexture: {},
          uniformState: {
            currentFrustum: { x: 0.1, y: 1e7 },
            log2FarDepthFromNearPlusOne: 99,
          },
        },
        _view: {
          pickDepths: [makePickDepth('f0'), makePickDepth('f1')],
          frustumCommandsList: [
            { near: 1.0, far: 1000.0 },
            { near: 1000.0, far: 1e6 },
          ],
        },
      },
    };

    const { candidates } = extractPickDepthCandidates(viewer);
    expect(candidates).toHaveLength(2);
    expect(candidates[0].near).toBe(1.0);
    expect(candidates[0].far).toBe(1000.0);
    expect(candidates[0].log2FarDepthFromNearPlusOne).toBeCloseTo(Math.log2(1000.0 - 1.0 + 1), 10);

    const expectedNear1 = 1000.0 * 0.9999;
    expect(candidates[1].near).toBeCloseTo(expectedNear1, 10);
    expect(candidates[1].far).toBe(1e6);
    expect(candidates[1].log2FarDepthFromNearPlusOne).toBeCloseTo(
      Math.log2(1e6 - expectedNear1 + 1),
      10
    );
  });
});
