/**
 * Per-Frame Metric Depth Map Exporter for NoDRONE Capture Bundles.
 *
 * Reads Cesium's resolved WebGL2 scene depth directly (with zero external
 * dependencies), converts raw logarithmic or hyperbolic depth to metric
 * eye-space Z-depth (meters along the camera optical axis), quantizes to
 * 16-bit unsigned integer grayscale (`0` = sky / invalid sentinel), and
 * encodes standard RFC 1950 zlib-compressed 16-bit grayscale PNG files
 * compatible with Nerfstudio (`depth_file_path`, `depth_unit_scale_factor`),
 * `gsplat`, `depth-nerfacto`, and Open3D.
 */

import {
  computeCesiumEyeDepthMeters,
  extractCesiumDepthInfo,
  unpackCesiumRgbaDepth,
} from './splatOverlay';

export type MetricDepthSource =
  | 'cesium-pick-depth'
  | 'cesium-globe-depth-texture'
  | 'cesium-hardware-depth-blit';

export interface MetricDepthDecodeParams {
  useLogDepth: boolean;
  near: number;
  far: number;
  log2FarDepthFromNearPlusOne?: number;
  /** WebGL readPixels returns rows bottom-to-top; PNG scanlines are top-to-bottom (default true). */
  flipY?: boolean;
}

export interface DecodedMetricDepthBuffer {
  depthUint16: Uint16Array;
  validPixelCount: number;
  totalPixels: number;
  minDepthMeters: number | null;
  maxDepthMeters: number | null;
  clippedPixelCount: number;
}

export interface CapturedMetricDepthMap {
  pngBytes: Uint8Array;
  width: number;
  height: number;
  depthUnitScaleFactor: number;
  validPixelCount: number;
  totalPixels: number;
  minDepthMeters: number | null;
  maxDepthMeters: number | null;
  clippedPixelCount: number;
  depthSource: MetricDepthSource;
  useLogDepth: boolean;
}

export interface DepthMapBundleSummary {
  format: 'png16-grayscale';
  depth_unit_scale_factor: number;
  encoding: string;
  max_representable_meters: number;
  captured_count: number;
  depth_sources: MetricDepthSource[];
  min_depth_meters: number | null;
  max_depth_meters: number | null;
  clipped_pixel_count: number;
}

/**
 * Selects the finest clean decimal `depth_unit_scale_factor` (meters per uint16
 * unit) so that aerial scene depths up to `maxExpectedMeters` fit comfortably
 * within `[1, 65535]` (`0` is reserved for sky / invalid pixels).
 */
export function selectMetricDepthUnitScale(maxExpectedMeters: number): number {
  if (!Number.isFinite(maxExpectedMeters) || maxExpectedMeters <= 0) {
    return 0.01;
  }
  if (maxExpectedMeters <= 60) return 0.001; // 1 mm precision, max 65.535 m
  if (maxExpectedMeters <= 600) return 0.01; // 1 cm precision, max 655.35 m
  if (maxExpectedMeters <= 3000) return 0.05; // 5 cm precision, max 3,276.75 m
  if (maxExpectedMeters <= 6000) return 0.1; // 10 cm precision, max 6,553.5 m
  return 1.0; // 1 m precision, max 65,535 m
}

/**
 * Maps a Capture Bundle RGB frame path to its matching 16-bit metric depth PNG
 * path (`frames/view_001.png` -> `depth/view_001.png`,
 * `heldout/view_001.png` -> `heldout/depth/view_001.png`).
 */
export function depthFilePathForFrame(frameFileName: string): string {
  const normalized = frameFileName.replace(/\\/g, '/').replace(/^\/+/, '');
  const lastSlash = normalized.lastIndexOf('/');
  const dir = lastSlash >= 0 ? normalized.slice(0, lastSlash) : '';
  const baseName = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
  const stem = baseName.replace(/\.[^.]+$/, '') || 'frame';
  const pngName = `${stem}.png`;

  if (!dir || dir === 'frames') {
    return `depth/${pngName}`;
  }
  if (dir.endsWith('/frames')) {
    return `${dir.slice(0, -'/frames'.length)}/depth/${pngName}`;
  }
  return `${dir}/depth/${pngName}`;
}

/**
 * Packs a normalized scalar depth `[0, 1)` into Cesium's `czm_packDepth` RGBA8
 * bytes (`[0, 255]`). Values `>= 1.0` or `<= 0` pack to `[0, 0, 0, 0]` (sky).
 */
export function packDepthToCesiumRgbaBytes(depth01: number): [number, number, number, number] {
  if (!Number.isFinite(depth01) || depth01 <= 0 || depth01 >= 1) {
    return [0, 0, 0, 0];
  }
  const fract = (x: number) => x - Math.floor(x);
  const e0 = fract(depth01);
  const e1 = fract(depth01 * 255);
  const e2 = fract(depth01 * 65025);
  const e3 = fract(depth01 * 16581375);

  const r = Math.max(0, Math.min(255, Math.round((e0 - e1 / 255) * 255)));
  const g = Math.max(0, Math.min(255, Math.round((e1 - e2 / 255) * 255)));
  const b = Math.max(0, Math.min(255, Math.round((e2 - e3 / 255) * 255)));
  const a = Math.max(0, Math.min(255, Math.round(e3 * 255)));
  return [r, g, b, a];
}

/**
 * Decodes a Cesium `czm_packDepth`-encoded RGBA8 pixel buffer into a top-down
 * 16-bit unsigned integer metric Z-depth array (`meters = uint16 * scale`;
 * `0` = sky / invalid). Supports nearest-neighbor resizing when the GPU depth
 * texture dimensions differ from `(targetW, targetH)`, and optional front-to-back
 * compositing into an existing `mergeInto` buffer for multi-frustum scenes.
 */
export function decodeCesiumPackedDepthBufferToUint16(
  rgbaPixels: Uint8Array,
  srcW: number,
  srcH: number,
  targetW: number,
  targetH: number,
  params: MetricDepthDecodeParams,
  depthUnitScaleFactor: number,
  mergeInto?: Uint16Array
): DecodedMetricDepthBuffer {
  const w = Math.max(1, Math.round(targetW));
  const h = Math.max(1, Math.round(targetH));
  const totalPixels = w * h;
  const depthUint16 =
    mergeInto && mergeInto.length === totalPixels ? mergeInto : new Uint16Array(totalPixels);

  const scale =
    Number.isFinite(depthUnitScaleFactor) && depthUnitScaleFactor > 0
      ? depthUnitScaleFactor
      : 0.01;
  const invScale = 1 / scale;
  const flipY = params.flipY !== false;
  const sameDims = srcW === w && srcH === h;

  let validPixelCount = 0;
  let clippedPixelCount = 0;
  let minDepthMeters = Number.POSITIVE_INFINITY;
  let maxDepthMeters = 0;

  if (mergeInto) {
    // Re-accumulate stats for pixels already populated by an earlier (nearer) frustum
    for (let idx = 0; idx < totalPixels; idx++) {
      const existing = depthUint16[idx];
      if (existing > 0) {
        validPixelCount++;
        const meters = existing * scale;
        if (meters < minDepthMeters) minDepthMeters = meters;
        if (meters > maxDepthMeters) maxDepthMeters = meters;
        if (existing === 65535) clippedPixelCount++;
      }
    }
  }

  for (let dstY = 0; dstY < h; dstY++) {
    const srcYTopDown = sameDims
      ? dstY
      : Math.min(srcH - 1, Math.floor(((dstY + 0.5) * srcH) / h));
    const srcRow = flipY ? srcH - 1 - srcYTopDown : srcYTopDown;
    const srcRowOffset = srcRow * srcW;
    const dstRowOffset = dstY * w;

    for (let dstX = 0; dstX < w; dstX++) {
      const dstIdx = dstRowOffset + dstX;
      if (mergeInto && depthUint16[dstIdx] > 0) {
        continue;
      }

      const srcX = sameDims
        ? dstX
        : Math.min(srcW - 1, Math.floor(((dstX + 0.5) * srcW) / w));
      const off = (srcRowOffset + srcX) * 4;
      const rByte = rgbaPixels[off];
      const gByte = rgbaPixels[off + 1];
      const bByte = rgbaPixels[off + 2];
      const aByte = rgbaPixels[off + 3];

      // Fast-path sky sentinel: czm_packDepth(1.0) === vec4(0)
      if (rByte === 0 && gByte === 0 && bByte === 0 && aByte === 0) {
        depthUint16[dstIdx] = 0;
        continue;
      }

      const rawDepth = unpackCesiumRgbaDepth(
        rByte / 255,
        gByte / 255,
        bByte / 255,
        aByte / 255
      );
      const eyeDepthMeters = computeCesiumEyeDepthMeters(
        rawDepth,
        params.near,
        params.far,
        params.useLogDepth,
        params.log2FarDepthFromNearPlusOne,
        true
      );

      if (!Number.isFinite(eyeDepthMeters) || eyeDepthMeters <= 0) {
        depthUint16[dstIdx] = 0;
        continue;
      }

      const quantized = Math.round(eyeDepthMeters * invScale);
      let u16: number;
      if (quantized > 65535) {
        u16 = 65535;
        clippedPixelCount++;
      } else if (quantized < 1) {
        u16 = 1;
      } else {
        u16 = quantized;
      }

      depthUint16[dstIdx] = u16;
      validPixelCount++;
      if (eyeDepthMeters < minDepthMeters) minDepthMeters = eyeDepthMeters;
      if (eyeDepthMeters > maxDepthMeters) maxDepthMeters = eyeDepthMeters;
    }
  }

  return {
    depthUint16,
    validPixelCount,
    totalPixels,
    minDepthMeters: validPixelCount > 0 ? Number(minDepthMeters.toFixed(4)) : null,
    maxDepthMeters: validPixelCount > 0 ? Number(maxDepthMeters.toFixed(4)) : null,
    clippedPixelCount,
  };
}

// ============================================================================
// Pure Zero-Dependency 16-bit Grayscale PNG Encoder (RFC 2083 + RFC 1950 zlib)
// ============================================================================

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

let crc32Table: Uint32Array | null = null;

function getCrc32Table(): Uint32Array {
  if (crc32Table) return crc32Table;
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  crc32Table = table;
  return table;
}

export function computePngCrc32(bytes: Uint8Array, start = 0, length = bytes.length - start): number {
  const table = getCrc32Table();
  let c = 0xffffffff;
  const end = start + length;
  for (let i = start; i < end; i++) {
    c = table[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function computeAdler32(bytes: Uint8Array): number {
  const MOD_ADLER = 65521;
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; i++) {
    a = (a + bytes[i]) % MOD_ADLER;
    b = (b + a) % MOD_ADLER;
  }
  return ((b << 16) | a) >>> 0;
}

/**
 * Pure-JS RFC 1950 uncompressed stored-block zlib fallback (used only if
 * `CompressionStream('deflate')` is unavailable in the host runtime).
 */
function encodeUncompressedZlib(raw: Uint8Array): Uint8Array {
  const MAX_BLOCK = 65535;
  const blockCount = Math.max(1, Math.ceil(raw.length / MAX_BLOCK));
  const out = new Uint8Array(2 + raw.length + blockCount * 5 + 4);
  let pos = 0;

  // Zlib header: CMF=0x78 (deflate, 32K window), FLG=0x01 (check bits valid)
  out[pos++] = 0x78;
  out[pos++] = 0x01;

  let offset = 0;
  for (let b = 0; b < blockCount; b++) {
    const len = Math.min(MAX_BLOCK, raw.length - offset);
    const isFinal = b === blockCount - 1 ? 1 : 0;
    const nlen = (~len) & 0xffff;
    out[pos++] = isFinal; // BFINAL=isFinal, BTYPE=00 (stored)
    out[pos++] = len & 0xff;
    out[pos++] = (len >>> 8) & 0xff;
    out[pos++] = nlen & 0xff;
    out[pos++] = (nlen >>> 8) & 0xff;
    if (len > 0) {
      out.set(raw.subarray(offset, offset + len), pos);
      pos += len;
      offset += len;
    }
  }

  const adler = computeAdler32(raw);
  out[pos++] = (adler >>> 24) & 0xff;
  out[pos++] = (adler >>> 16) & 0xff;
  out[pos++] = (adler >>> 8) & 0xff;
  out[pos++] = adler & 0xff;
  return out;
}

async function compressZlibDeflate(raw: Uint8Array): Promise<Uint8Array> {
  if (typeof CompressionStream === 'function') {
    try {
      const cs = new CompressionStream('deflate');
      const writer = cs.writable.getWriter();
      const writePromise = writer
        .write(raw as Uint8Array<ArrayBuffer>)
        .then(() => writer.close());

      const reader = cs.readable.getReader();
      const chunks: Uint8Array[] = [];
      let totalLength = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        totalLength += value.byteLength;
      }
      await writePromise;

      const compressed = new Uint8Array(totalLength);
      let offset = 0;
      for (const chunk of chunks) {
        compressed.set(chunk, offset);
        offset += chunk.byteLength;
      }
      // Sanity check RFC 1950 zlib header (CMF low nibble = 8 deflate, (CMF*256+FLG) % 31 === 0)
      if (
        compressed.length >= 6 &&
        (compressed[0] & 0x0f) === 8 &&
        ((compressed[0] << 8) | compressed[1]) % 31 === 0
      ) {
        return compressed;
      }
    } catch {
      // Fall back to uncompressed stored zlib stream
    }
  }
  return encodeUncompressedZlib(raw);
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length, false);
  chunk[4] = type.charCodeAt(0);
  chunk[5] = type.charCodeAt(1);
  chunk[6] = type.charCodeAt(2);
  chunk[7] = type.charCodeAt(3);
  if (data.length > 0) {
    chunk.set(data, 8);
  }
  const crc = computePngCrc32(chunk, 4, 4 + data.length);
  view.setUint32(8 + data.length, crc, false);
  return chunk;
}

/**
 * Encodes a top-down `Uint16Array` (`width * height`) into a standards-compliant
 * 16-bit grayscale PNG (`bitDepth = 16`, `colorType = 0`, big-endian pixels).
 */
export async function encodeGrayscale16Png(
  width: number,
  height: number,
  pixelsUint16: Uint16Array
): Promise<Uint8Array> {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  if (pixelsUint16.length < w * h) {
    throw new Error(
      `encodeGrayscale16Png: expected at least ${w * h} pixels, received ${pixelsUint16.length}`
    );
  }

  // Build PNG scanlines: [filterByte = 0 (None), w * 2 big-endian bytes] per row
  const rowStride = 1 + w * 2;
  const rawScanlines = new Uint8Array(h * rowStride);
  for (let y = 0; y < h; y++) {
    let outIdx = y * rowStride;
    rawScanlines[outIdx++] = 0; // PNG filter type 0 (None)
    const srcRow = y * w;
    for (let x = 0; x < w; x++) {
      const val = pixelsUint16[srcRow + x];
      rawScanlines[outIdx++] = (val >>> 8) & 0xff;
      rawScanlines[outIdx++] = val & 0xff;
    }
  }

  const ihdrData = new Uint8Array(13);
  const ihdrView = new DataView(ihdrData.buffer);
  ihdrView.setUint32(0, w, false);
  ihdrView.setUint32(4, h, false);
  ihdrData[8] = 16; // bit depth: 16-bit unsigned integer
  ihdrData[9] = 0; // color type: 0 = Grayscale
  ihdrData[10] = 0; // compression: 0 = deflate/inflate
  ihdrData[11] = 0; // filter: 0 = adaptive
  ihdrData[12] = 0; // interlace: 0 = none

  const idatPayload = await compressZlibDeflate(rawScanlines);
  const ihdrChunk = makePngChunk('IHDR', ihdrData);
  const idatChunk = makePngChunk('IDAT', idatPayload);
  const iendChunk = makePngChunk('IEND', new Uint8Array(0));

  const png = new Uint8Array(
    PNG_SIGNATURE.length + ihdrChunk.length + idatChunk.length + iendChunk.length
  );
  let pos = 0;
  png.set(PNG_SIGNATURE, pos);
  pos += PNG_SIGNATURE.length;
  png.set(ihdrChunk, pos);
  pos += ihdrChunk.length;
  png.set(idatChunk, pos);
  pos += idatChunk.length;
  png.set(iendChunk, pos);
  return png;
}

// ============================================================================
// Live Cesium WebGL2 Depth Readback Session
// ============================================================================

const HARDWARE_DEPTH_BLIT_VERT = `#version 300 es
precision highp float;
out vec2 vUv;
void main() {
  vec2 pos = vec2(
    (gl_VertexID == 1) ? 3.0 : -1.0,
    (gl_VertexID == 2) ? 3.0 : -1.0
  );
  vUv = pos * 0.5 + 0.5;
  gl_Position = vec4(pos, 0.0, 1.0);
}
`;

const HARDWARE_DEPTH_BLIT_FRAG = `#version 300 es
precision highp float;
uniform sampler2D uDepthTex;
in vec2 vUv;
out vec4 fragColor;

vec4 packDepth(float depth) {
  if (depth >= 0.99999 || depth <= 0.0) {
    return vec4(0.0);
  }
  vec4 enc = vec4(1.0, 255.0, 65025.0, 16581375.0) * depth;
  enc = fract(enc);
  enc -= enc.yzww * vec4(1.0 / 255.0, 1.0 / 255.0, 1.0 / 255.0, 0.0);
  return enc;
}

void main() {
  float d = texture(uDepthTex, vUv).r;
  fragColor = packDepth(d);
}
`;

export interface PickDepthCandidate {
  glTexture: WebGLTexture;
  width: number;
  height: number;
  near: number;
  far: number;
  log2FarDepthFromNearPlusOne: number;
}

/**
 * Extracts active per-frustum Cesium `view.pickDepths` candidates matching
 * CesiumJS `Picking.prototype.pickPositionWorldCoordinates` / `Scene.js`:
 *
 * 1. Iterates strictly `0 <= i < frustumCommandsList.length` (Cesium never
 *    shrinks `view.pickDepths` when frustum count drops between frames, so
 *    higher indices can hold stale depth textures from an earlier view).
 * 2. Applies `scene.opaqueFrustumNearOffset` to frustums `i !== 0`.
 * 3. Computes `log2(far - near + 1)` directly from each active frustum's own
 *    `(near, far)` rather than reading `uniformState.log2FarDepthFromNearPlusOne`,
 *    which may reflect a different frustum or `scene.pickPosition` side-effect.
 */
export function extractPickDepthCandidates(viewer: any): {
  candidates: PickDepthCandidate[];
  useLogDepth: boolean;
} {
  const scene = viewer?.scene;
  const context = scene?.context;
  const uniformState = context?.uniformState;
  const view = scene?._view ?? scene?.view;
  const defaultTex = context?.defaultTexture;
  const useLogDepth = Boolean(scene?.frameState?.useLogDepth ?? scene?.logarithmicDepthBuffer);

  const pickDepths: any[] = Array.isArray(view?.pickDepths) ? view.pickDepths : [];
  const frustumCommandsList: any[] = Array.isArray(view?.frustumCommandsList)
    ? view.frustumCommandsList
    : [];

  const opaqueNearOffset =
    typeof scene?.opaqueFrustumNearOffset === 'number' &&
    Number.isFinite(scene.opaqueFrustumNearOffset) &&
    scene.opaqueFrustumNearOffset > 0
      ? scene.opaqueFrustumNearOffset
      : 1.0;

  const curFrustum = uniformState?.currentFrustum;
  const fallbackNear =
    typeof curFrustum?.x === 'number' && Number.isFinite(curFrustum.x) && curFrustum.x > 0
      ? curFrustum.x
      : typeof viewer?.camera?.frustum?.near === 'number' && viewer.camera.frustum.near > 0
        ? viewer.camera.frustum.near
        : 0.1;
  const fallbackFar =
    typeof curFrustum?.y === 'number' && Number.isFinite(curFrustum.y) && curFrustum.y > fallbackNear
      ? curFrustum.y
      : typeof viewer?.camera?.frustum?.far === 'number' &&
          viewer.camera.frustum.far > fallbackNear
        ? viewer.camera.frustum.far
        : Math.max(fallbackNear + 1000, 1e7);
  const uniformLog2Span = uniformState?.log2FarDepthFromNearPlusOne;

  // Match Cesium Picking.js: only frustums present in the current frame's frustumCommandsList are active.
  const activeCount =
    frustumCommandsList.length > 0
      ? Math.min(pickDepths.length, frustumCommandsList.length)
      : Math.min(pickDepths.length, 1);

  const candidates: PickDepthCandidate[] = [];
  for (let i = 0; i < activeCount; i++) {
    const pd = pickDepths[i];
    if (!pd) continue;
    const tex =
      pd.depthTexture ??
      pd._depthTexture ??
      pd._framebuffer?.getColorTexture?.(0) ??
      null;
    if (
      !tex ||
      tex === defaultTex ||
      !tex._texture ||
      typeof tex.width !== 'number' ||
      tex.width <= 0 ||
      typeof tex.height !== 'number' ||
      tex.height <= 0
    ) {
      continue;
    }

    const fc = frustumCommandsList[i];
    const hasFrustumNear =
      typeof fc?.near === 'number' && Number.isFinite(fc.near) && fc.near > 0;
    const hasFrustumFar =
      typeof fc?.far === 'number' && Number.isFinite(fc.far) && fc.far > (hasFrustumNear ? fc.near : fallbackNear);

    const near = hasFrustumNear
      ? fc.near * (i !== 0 ? opaqueNearOffset : 1.0)
      : fallbackNear;
    const far = hasFrustumFar ? fc.far : fallbackFar;

    // Derive log2 span directly from this frustum's (near, far) (matching UniformState.updateFrustum).
    // Only fall back to uniformState.log2FarDepthFromNearPlusOne when frustumCommandsList[i] is absent.
    const log2Span =
      hasFrustumNear && hasFrustumFar
        ? Math.log2(Math.max(2, far - near + 1))
        : typeof uniformLog2Span === 'number' &&
            Number.isFinite(uniformLog2Span) &&
            uniformLog2Span > 0
          ? uniformLog2Span
          : Math.log2(Math.max(2, far - near + 1));

    candidates.push({
      glTexture: tex._texture as WebGLTexture,
      width: tex.width,
      height: tex.height,
      near,
      far,
      log2FarDepthFromNearPlusOne: log2Span,
    });
  }

  return { candidates, useLogDepth };
}

/**
 * Reusable WebGL2 session that reads Cesium's resolved depth buffer across all
 * frames in a Capture Bundle without reallocating FBOs, shaders, or pixel
 * scratch buffers on every frame. Always call `dispose()` in a `finally` block.
 */
export class CesiumDepthCaptureSession {
  private gl: WebGL2RenderingContext | null = null;
  private readFbo: WebGLFramebuffer | null = null;
  private scratchRgba: Uint8Array | null = null;

  // Lazy resources for Tier-3 raw hardware DEPTH24_STENCIL8 pack-blit fallback
  private blitProgram: WebGLProgram | null = null;
  private blitTexUniform: WebGLUniformLocation | null = null;
  private blitVao: WebGLVertexArrayObject | null = null;
  private blitTargetTex: WebGLTexture | null = null;
  private blitTargetW = 0;
  private blitTargetH = 0;

  private ensureScratchBuffer(width: number, height: number): Uint8Array {
    const needed = width * height * 4;
    if (!this.scratchRgba || this.scratchRgba.byteLength < needed) {
      this.scratchRgba = new Uint8Array(needed);
    }
    return this.scratchRgba;
  }

  private readPackedRgbaTexture(
    gl: WebGL2RenderingContext,
    cesiumContext: any,
    tex: WebGLTexture,
    width: number,
    height: number
  ): Uint8Array | null {
    if (!this.readFbo) {
      this.readFbo = gl.createFramebuffer();
    }
    if (!this.readFbo) return null;

    const prevFbo = gl.getParameter(gl.FRAMEBUFFER_BINDING);
    const prevPackAlign = gl.getParameter(gl.PACK_ALIGNMENT);
    const buf = this.ensureScratchBuffer(width, height);

    try {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.readFbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      if (status !== gl.FRAMEBUFFER_COMPLETE) {
        return null;
      }
      gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, buf);
      return buf;
    } catch {
      return null;
    } finally {
      try {
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
      } catch {
        // Ignore cleanup errors
      }
      gl.pixelStorei(gl.PACK_ALIGNMENT, prevPackAlign);
      gl.bindFramebuffer(gl.FRAMEBUFFER, prevFbo);
      if (cesiumContext) {
        cesiumContext._currentFramebuffer = undefined;
      }
    }
  }

  private ensureBlitResources(
    gl: WebGL2RenderingContext,
    width: number,
    height: number
  ): boolean {
    if (!this.blitProgram) {
      const vs = gl.createShader(gl.VERTEX_SHADER);
      const fs = gl.createShader(gl.FRAGMENT_SHADER);
      if (!vs || !fs) return false;
      gl.shaderSource(vs, HARDWARE_DEPTH_BLIT_VERT);
      gl.compileShader(vs);
      if (!gl.getShaderParameter(vs, gl.COMPILE_STATUS)) {
        gl.deleteShader(vs);
        gl.deleteShader(fs);
        return false;
      }
      gl.shaderSource(fs, HARDWARE_DEPTH_BLIT_FRAG);
      gl.compileShader(fs);
      if (!gl.getShaderParameter(fs, gl.COMPILE_STATUS)) {
        gl.deleteShader(vs);
        gl.deleteShader(fs);
        return false;
      }
      const prog = gl.createProgram();
      if (!prog) {
        gl.deleteShader(vs);
        gl.deleteShader(fs);
        return false;
      }
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        gl.deleteProgram(prog);
        return false;
      }
      this.blitProgram = prog;
      this.blitTexUniform = gl.getUniformLocation(prog, 'uDepthTex');
      this.blitVao = gl.createVertexArray();
    }

    if (!this.blitTargetTex || this.blitTargetW !== width || this.blitTargetH !== height) {
      if (this.blitTargetTex) {
        gl.deleteTexture(this.blitTargetTex);
      }
      const tex = gl.createTexture();
      if (!tex) return false;
      const prevTex = gl.getParameter(gl.TEXTURE_BINDING_2D);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindTexture(gl.TEXTURE_2D, prevTex);
      this.blitTargetTex = tex;
      this.blitTargetW = width;
      this.blitTargetH = height;
    }

    return Boolean(this.blitProgram && this.blitTargetTex);
  }

  private readHardwareDepthTextureViaBlit(
    gl: WebGL2RenderingContext,
    cesiumContext: any,
    depthTex: WebGLTexture,
    width: number,
    height: number
  ): Uint8Array | null {
    if (!this.readFbo) {
      this.readFbo = gl.createFramebuffer();
    }
    if (!this.readFbo || !this.ensureBlitResources(gl, width, height) || !this.blitTargetTex) {
      return null;
    }

    const prevFbo = gl.getParameter(gl.FRAMEBUFFER_BINDING);
    const prevProgram = gl.getParameter(gl.CURRENT_PROGRAM);
    const prevVao = gl.getParameter(gl.VERTEX_ARRAY_BINDING);
    const prevActiveTex = gl.getParameter(gl.ACTIVE_TEXTURE);
    const prevViewport = gl.getParameter(gl.VIEWPORT) as Int32Array;
    const prevPackAlign = gl.getParameter(gl.PACK_ALIGNMENT);
    const prevDepthTest = gl.isEnabled(gl.DEPTH_TEST);
    const prevBlend = gl.isEnabled(gl.BLEND);
    const prevCullFace = gl.isEnabled(gl.CULL_FACE);
    const prevScissor = gl.isEnabled(gl.SCISSOR_TEST);
    const prevColorMask = gl.getParameter(gl.COLOR_WRITEMASK) as boolean[];

    gl.activeTexture(gl.TEXTURE0);
    const prevTex0 = gl.getParameter(gl.TEXTURE_BINDING_2D);

    let prevCompareMode: number | null = null;
    const buf = this.ensureScratchBuffer(width, height);

    try {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.readFbo);
      gl.framebufferTexture2D(
        gl.FRAMEBUFFER,
        gl.COLOR_ATTACHMENT0,
        gl.TEXTURE_2D,
        this.blitTargetTex,
        0
      );
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        return null;
      }

      gl.bindTexture(gl.TEXTURE_2D, depthTex);
      prevCompareMode = gl.getTexParameter(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE);
      if (prevCompareMode !== gl.NONE) {
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, gl.NONE);
      }

      gl.viewport(0, 0, width, height);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.BLEND);
      gl.disable(gl.CULL_FACE);
      gl.disable(gl.SCISSOR_TEST);
      gl.colorMask(true, true, true, true);

      gl.useProgram(this.blitProgram);
      if (this.blitVao) gl.bindVertexArray(this.blitVao);
      if (this.blitTexUniform) gl.uniform1i(this.blitTexUniform, 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      gl.pixelStorei(gl.PACK_ALIGNMENT, 1);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, buf);
      return buf;
    } catch {
      return null;
    } finally {
      try {
        if (prevCompareMode !== null && prevCompareMode !== gl.NONE) {
          gl.activeTexture(gl.TEXTURE0);
          gl.bindTexture(gl.TEXTURE_2D, depthTex);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_COMPARE_MODE, prevCompareMode);
        }
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, null, 0);
      } catch {
        // Ignore cleanup errors
      }
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, prevTex0);
      gl.activeTexture(prevActiveTex);
      gl.bindVertexArray(prevVao);
      gl.useProgram(prevProgram);
      gl.viewport(prevViewport[0], prevViewport[1], prevViewport[2], prevViewport[3]);
      gl.colorMask(prevColorMask[0], prevColorMask[1], prevColorMask[2], prevColorMask[3]);
      if (prevDepthTest) gl.enable(gl.DEPTH_TEST);
      else gl.disable(gl.DEPTH_TEST);
      if (prevBlend) gl.enable(gl.BLEND);
      else gl.disable(gl.BLEND);
      if (prevCullFace) gl.enable(gl.CULL_FACE);
      else gl.disable(gl.CULL_FACE);
      if (prevScissor) gl.enable(gl.SCISSOR_TEST);
      else gl.disable(gl.SCISSOR_TEST);
      gl.pixelStorei(gl.PACK_ALIGNMENT, prevPackAlign);
      gl.bindFramebuffer(gl.FRAMEBUFFER, prevFbo);
      if (cesiumContext) {
        cesiumContext._currentFramebuffer = undefined;
      }
    }
  }

  /**
   * Captures the currently rendered Cesium frame's metric Z-depth buffer and
   * encodes it as a 16-bit grayscale PNG (`depth_unit_scale_factor` meters/unit).
   */
  async captureFrame(
    viewer: any,
    targetW: number,
    targetH: number,
    depthUnitScaleFactor: number,
    options?: {
      /** Trigger a single center `pickPosition` probe first so Cesium populates MSAA-resolved `pickDepths`. */
      triggerPickResolve?: boolean;
      cesiumCartesian2Ctor?: new (x: number, y: number) => any;
    }
  ): Promise<CapturedMetricDepthMap | null> {
    const scene = viewer?.scene;
    const cesiumContext = scene?.context;
    const rawGl = cesiumContext?._gl;
    if (!rawGl || typeof WebGL2RenderingContext === 'undefined' || !(rawGl instanceof WebGL2RenderingContext)) {
      return null;
    }

    if (this.gl && this.gl !== rawGl) {
      this.dispose();
    }
    this.gl = rawGl;

    let decoded: DecodedMetricDepthBuffer | null = null;
    let depthSource: MetricDepthSource | null = null;
    let useLogDepth = Boolean(scene?.frameState?.useLogDepth ?? scene?.logarithmicDepthBuffer);

    // Tier 1: Cesium's MSAA-resolved `view.pickDepths` (already populated by `scene.render()` when `useDepthPicking` is enabled).
    // Only issue a fallback center `pickPosition` probe if no active `pickDepths` textures exist yet so we avoid perturbing uniformState.
    let pickInfo = extractPickDepthCandidates(viewer);
    if (
      pickInfo.candidates.length === 0 &&
      options?.triggerPickResolve &&
      scene?.pickPositionSupported &&
      typeof scene.pickPosition === 'function'
    ) {
      try {
        const clientW =
          typeof scene?.canvas?.clientWidth === 'number' && scene.canvas.clientWidth > 0
            ? scene.canvas.clientWidth
            : targetW;
        const clientH =
          typeof scene?.canvas?.clientHeight === 'number' && scene.canvas.clientHeight > 0
            ? scene.canvas.clientHeight
            : targetH;
        const cx = Math.floor(clientW * 0.5) + 0.5;
        const cy = Math.floor(clientH * 0.5) + 0.5;
        const pt = options.cesiumCartesian2Ctor
          ? new options.cesiumCartesian2Ctor(cx, cy)
          : { x: cx, y: cy };
        scene.pickPosition(pt);
        pickInfo = extractPickDepthCandidates(viewer);
      } catch {
        // Ignore; fall through to available depth textures
      }
    }
    useLogDepth = pickInfo.useLogDepth;
    if (pickInfo.candidates.length > 0) {
      let merged: DecodedMetricDepthBuffer | null = null;
      for (const cand of pickInfo.candidates) {
        const rgba = this.readPackedRgbaTexture(
          rawGl,
          cesiumContext,
          cand.glTexture,
          cand.width,
          cand.height
        );
        if (!rgba) continue;
        merged = decodeCesiumPackedDepthBufferToUint16(
          rgba,
          cand.width,
          cand.height,
          targetW,
          targetH,
          {
            useLogDepth: pickInfo.useLogDepth,
            near: cand.near,
            far: cand.far,
            log2FarDepthFromNearPlusOne: cand.log2FarDepthFromNearPlusOne,
            flipY: true,
          },
          depthUnitScaleFactor,
          merged?.depthUint16
        );
      }
      if (merged && merged.validPixelCount > 0) {
        decoded = merged;
        depthSource = 'cesium-pick-depth';
      }
    }

    // Tier 2 & Tier 3: Fallback to Cesium's `globeDepthTexture` (RGBA8) or raw `depthStencilTexture` (WebGL2 pack blit)
    if (!decoded) {
      const depthInfo = extractCesiumDepthInfo(viewer);
      useLogDepth = depthInfo.useLogDepth;
      if (depthInfo.glTexture && depthInfo.width > 0 && depthInfo.height > 0) {
        const rgba = depthInfo.isPackedRgba
          ? this.readPackedRgbaTexture(
              rawGl,
              cesiumContext,
              depthInfo.glTexture,
              depthInfo.width,
              depthInfo.height
            )
          : this.readHardwareDepthTextureViaBlit(
              rawGl,
              cesiumContext,
              depthInfo.glTexture,
              depthInfo.width,
              depthInfo.height
            );

        if (rgba) {
          decoded = decodeCesiumPackedDepthBufferToUint16(
            rgba,
            depthInfo.width,
            depthInfo.height,
            targetW,
            targetH,
            {
              useLogDepth: depthInfo.useLogDepth,
              near: depthInfo.near,
              far: depthInfo.far,
              log2FarDepthFromNearPlusOne: depthInfo.log2FarDepthFromNearPlusOne,
              flipY: true,
            },
            depthUnitScaleFactor
          );
          depthSource = depthInfo.isPackedRgba
            ? 'cesium-globe-depth-texture'
            : 'cesium-hardware-depth-blit';
        }
      }
    }

    if (!decoded || !depthSource) {
      return null;
    }

    const pngBytes = await encodeGrayscale16Png(targetW, targetH, decoded.depthUint16);
    return {
      pngBytes,
      width: targetW,
      height: targetH,
      depthUnitScaleFactor,
      validPixelCount: decoded.validPixelCount,
      totalPixels: decoded.totalPixels,
      minDepthMeters: decoded.minDepthMeters,
      maxDepthMeters: decoded.maxDepthMeters,
      clippedPixelCount: decoded.clippedPixelCount,
      depthSource,
      useLogDepth,
    };
  }

  dispose(): void {
    const gl = this.gl;
    if (gl) {
      try {
        if (this.readFbo) gl.deleteFramebuffer(this.readFbo);
        if (this.blitTargetTex) gl.deleteTexture(this.blitTargetTex);
        if (this.blitVao) gl.deleteVertexArray(this.blitVao);
        if (this.blitProgram) gl.deleteProgram(this.blitProgram);
      } catch {
        // Ignore teardown errors if WebGL context was already lost
      }
    }
    this.readFbo = null;
    this.blitTargetTex = null;
    this.blitTargetW = 0;
    this.blitTargetH = 0;
    this.blitVao = null;
    this.blitProgram = null;
    this.blitTexUniform = null;
    this.scratchRgba = null;
    this.gl = null;
  }
}
