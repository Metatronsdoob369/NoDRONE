import type {
  ActiveCard,
  CameraBookmark,
  CameraState,
  CopilotContextSnapshot,
  CopilotToolResult,
  FlightMode,
  GeoDrawBoxSnapshot,
  HealthState,
  HudMode,
  LogLevel,
  MeasureMode,
  NoDroneController,
  RecordedClip,
  SiteManifest,
  SiteWeatherData,
  SurveyRecord,
  SurveySplatAnchor,
  SurveyStatus,
  SurveyTilesetRef,
  TilesetEntry,
  UiControlEntry,
  UiStateSnapshot,
  WeatherTileLayer,
  WeatherUnitSystem,
} from './types';
import {
  blenderFocalLengthMm,
  buildLookAtC2W,
  c2wOpenCvToCesiumHPR,
  computePinholeK,
  convertGesTrackingJson,
  extractRotation3x3,
  formatDms,
  isGesTrackingJson,
  openCvToOpenGlC2W,
  rotationMatrixToQuaternion,
  round7,
  roundTo,
  sha256Hex,
  wgs84ToEnuEllipsoidal,
  type BlenderTrajectoryDocument,
  type CameraMatricesDocument,
  type FlyoverAnchor,
  type PinholeIntrinsics,
  type UnitQuaternion,
} from './geodesy';
import { MAJOR_CITIES, US_STATES, WORLD_COUNTRIES } from './placesDataset';
import {
  extractPathJsonRenderResolution,
  formatResolutionValue,
  parseResolutionPresetValue,
  resolveEffectiveRenderResolution,
  type RenderResolution,
} from './renderPathResolution';
import {
  applySurveySplatRef,
  classifyTilesetRefs,
  createDefaultSurveyRecord,
  createSurveyId,
  inferSplatFormatFromUrl,
  markSurveySplatLoadError,
  markSurveySplatLoaded,
  normalizeSiteManifest,
  normalizeSurveyStatus,
  resolveSurveySelection,
  sortSurveysNewestFirst,
  toIsoDateOnly,
} from './surveyCatalog';
import {
  createSplatOverlayManager,
  isSupportedSplatFileName,
  type SplatOverlayManager,
} from './splatOverlay';
import {
  CesiumDepthCaptureSession,
  depthFilePathForFrame,
  selectMetricDepthUnitScale,
  type MetricDepthSource,
} from './depthMapExport';
import {
  buildRoofTargetQueueGeoJson,
  clampRoofQueryBBox,
  classifyHailSeverity,
  classifyRoofsAgainstHail,
  computeAutoSnappedGeoBoxForRoof,
  haversineDistanceMeters,
  isStrictIsoDate,
  MRMS_PRODUCT_SPECS,
  resolveMrmsTimestampForProduct,
  selectRoofsForBatchQueue,
  type AutoSnappedGeoBoxSpec,
  type BuildingHeightSource,
  type ClassifiedRoofFootprint,
  type HailGeoBBox,
  type HailSwathPayload,
  type MrmsOverlayMode,
  type MrmsProductKey,
  type OsmRoofFootprint,
  type StormHazardMode,
  type WarningOverlayMode,
} from './hailSwath';
import {
  buildInspectionPlanGeoJson,
  buildInspectionWaypointsCsv,
  computeBBoxTileGrid,
  computeBeforeAfterRoofDelta,
  computeRoofGsd,
  DRONE_SENSOR_PRESETS,
  generateRoofInspectionPlan,
  type DroneSensorId,
  type InspectionPattern,
  type LocalWaybackReleaseClient,
  type RoofInspectionPlan,
  type WaybackCatalogClientResponse,
} from './roofCapturePlanner';
import {
  buildFlightExport,
  isFlightCameraPathDocument,
  isFlightTrajectoryDocument,
  parseFlightCameraPathDocument,
  parseFlightTrajectoryDocument,
  sampleFlightSpline,
  verticalFovDegForLens,
} from './flightSpline';
import {
  buildColmapSparseTextFiles,
  buildNerfstudioTransformsJson,
  DEFAULT_HELDOUT_VIEW_COUNT,
  getHeldOutOrbitViews,
  getOrbitPresetSummary,
  getOrbitRingSpecs,
  type OrbitRingRole,
} from './orbitRig';
import {
  buildEnuOpenCvC2WFromBasis,
  buildSampleGridCoordinates,
  computePoseVerificationStats,
  computeSampleGridDimensions,
  encodeBinaryPlyPointCloud,
  SurfacePointAccumulator,
  toCesiumPickPixelCenter,
} from './surfacePointCloud';
import { comparePlannedVsCesium, resolveCapturedPoses, type CapturedPose } from './poseReadback';
import {
  applyCaptureGoogleTilesetCache,
  applyTrainingModeSceneSettings,
  buildCaptureRenderSettingsJson,
  CAPTURE_NETWORK_IDLE_MS,
  CAPTURE_SETTLE_TIMEOUT_MS,
  collectUniqueTilesets,
  formatTimeoutWarningToast,
  parseTrainingModeSSE,
  readCaptureTilesetStats,
  restoreCaptureGoogleTilesetCache,
  restoreTrainingModeSceneSettings,
  settleViewWithRetry,
  TRAINING_MODE_SSE,
  waitForSceneSettle,
  type CaptureSettleResult,
  type CaptureTilesetCacheSnapshot,
  type SettleReason,
  type TrainingModeSceneSnapshot,
  type TrainingModeSSE,
  type ViewTileStatsSnapshot,
} from './captureBundleTraining';

// Optional: Paste a read-only public Cesium ion token here if embedding publicly
const DEFAULT_ION_TOKEN = '';
const STORAGE_KEY = 'cesium_splatmap_ion_token';
const REDMOND_SPLAT_ASSET_ID = 4547222;

interface RenderPathSample {
  t?: number;
  lat: number;
  lon: number;
  height: number;
  heading: number;
  pitch: number;
  roll: number;
  fovyDeg?: number | null;
}

interface LoadedRenderPath {
  fileName: string;
  site: string;
  fps: number;
  resolution: [number, number];
  samples: RenderPathSample[];
}

interface ZipEntryInput {
  name: string;
  data: Uint8Array<ArrayBuffer>;
}

interface RenderZipPart {
  url: string;
  name: string;
  frameStart: number;
  frameEnd: number;
  sizeBytes: number;
}

const RENDER_ZIP_PART_FRAMES = 300;

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function computeCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildStoreZipBlob(entries: ZipEntryInput[]): Blob {
  const encoder = new TextEncoder();
  const now = new Date();
  const dosTime =
    ((now.getHours() & 0x1f) << 11) |
    ((now.getMinutes() & 0x3f) << 5) |
    ((now.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((Math.max(1980, now.getFullYear()) - 1980) & 0x7f) << 9) |
    (((now.getMonth() + 1) & 0x0f) << 5) |
    (now.getDate() & 0x1f);

  const localParts: BlobPart[] = [];
  const centralParts: Uint8Array<ArrayBuffer>[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const data = entry.data;
    const crc = computeCrc32(data);
    const size = data.byteLength;

    // Local File Header (30 bytes + filename)
    const localHeader = new Uint8Array(new ArrayBuffer(30 + nameBytes.length));
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true); // Local file header signature
    lv.setUint16(4, 20, true); // Version needed (2.0)
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, 0, true); // Compression method 0 (store-only)
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    localHeader.set(nameBytes, 30);

    localParts.push(localHeader, data);

    // Central Directory File Header (46 bytes + filename)
    const centralHeader = new Uint8Array(new ArrayBuffer(46 + nameBytes.length));
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true); // Central directory signature
    cv.setUint16(4, 20, true); // Version made by
    cv.setUint16(6, 20, true); // Version needed
    cv.setUint16(8, 0x0800, true); // UTF-8 filename flag
    cv.setUint16(10, 0, true); // Compression method 0 (store-only)
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true); // Extra field length
    cv.setUint16(32, 0, true); // Comment length
    cv.setUint16(34, 0, true); // Disk number start
    cv.setUint16(36, 0, true); // Internal file attributes
    cv.setUint32(38, 0, true); // External file attributes
    cv.setUint32(42, offset, true); // Relative offset of local header
    centralHeader.set(nameBytes, 46);
    centralParts.push(centralHeader);

    offset += localHeader.byteLength + size;
  }

  let centralDirSize = 0;
  for (const ch of centralParts) {
    centralDirSize += ch.byteLength;
  }

  // End of Central Directory Record (22 bytes)
  const eocd = new Uint8Array(new ArrayBuffer(22));
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralDirSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  return new Blob([...localParts, ...centralParts, eocd], { type: 'application/zip' });
}

let cleanRenderActive = false;

export function isCleanRenderActive(): boolean {
  return cleanRenderActive;
}

export function setCleanRenderActive(active: boolean): void {
  cleanRenderActive = active;
}

export function renderGeoBoxVolume(
  viewerRef: any,
  CesiumLib: any,
  south: number,
  north: number,
  west: number,
  east: number,
  baseAlt: number,
  ceilingAlt: number,
  targetList: any[],
  options: { interactive: boolean; show: boolean; labelText?: string }
): void {
  if (viewerRef?.entities) {
    targetList.forEach((ent) => viewerRef.entities.remove(ent));
  }
  targetList.length = 0;
  if (!viewerRef?.entities || !options.show || cleanRenderActive) return;

  const goldBright = CesiumLib.Color.fromCssColorString('#f3dc9f');
  const goldMid = CesiumLib.Color.fromCssColorString('#d4af63');
  const fillAlpha = options.interactive ? 0.14 : 0.1;

  const baseCorners = [
    CesiumLib.Cartesian3.fromDegrees(west, south, baseAlt),
    CesiumLib.Cartesian3.fromDegrees(east, south, baseAlt),
    CesiumLib.Cartesian3.fromDegrees(east, north, baseAlt),
    CesiumLib.Cartesian3.fromDegrees(west, north, baseAlt),
  ];
  const topCorners = [
    CesiumLib.Cartesian3.fromDegrees(west, south, ceilingAlt),
    CesiumLib.Cartesian3.fromDegrees(east, south, ceilingAlt),
    CesiumLib.Cartesian3.fromDegrees(east, north, ceilingAlt),
    CesiumLib.Cartesian3.fromDegrees(west, north, ceilingAlt),
  ];

  // Translucent 3D extruded bounding volume
  targetList.push(
    viewerRef.entities.add({
      polygon: {
        hierarchy: new CesiumLib.PolygonHierarchy(baseCorners),
        height: baseAlt,
        extrudedHeight: ceilingAlt,
        material: goldMid.withAlpha(fillAlpha),
        outline: true,
        outlineColor: goldBright.withAlpha(0.82),
        outlineWidth: 1.5,
      },
    })
  );

  // Crisp top perimeter ring
  targetList.push(
    viewerRef.entities.add({
      polyline: {
        positions: [...topCorners, topCorners[0]],
        width: 2.2,
        material: goldBright,
        depthFailMaterial: goldBright.withAlpha(0.35),
      },
    })
  );

  // Crisp base perimeter ring
  targetList.push(
    viewerRef.entities.add({
      polyline: {
        positions: [...baseCorners, baseCorners[0]],
        width: 1.8,
        material: goldMid.withAlpha(0.85),
        depthFailMaterial: goldMid.withAlpha(0.3),
      },
    })
  );

  // 4 vertical corner pillars
  for (let i = 0; i < 4; i++) {
    targetList.push(
      viewerRef.entities.add({
        polyline: {
          positions: [baseCorners[i], topCorners[i]],
          width: 1.6,
          material: goldBright.withAlpha(0.75),
          depthFailMaterial: goldMid.withAlpha(0.28),
        },
      })
    );
  }

  // Interactive corner drag handles (SW, SE, NE, NW) + vertical pull handles (TOP, BASE)
  if (options.interactive) {
    const centerLat = (south + north) * 0.5;
    const centerLon = (west + east) * 0.5;
    const baseCenterPos = CesiumLib.Cartesian3.fromDegrees(centerLon, centerLat, baseAlt);
    const topCenterPos = CesiumLib.Cartesian3.fromDegrees(centerLon, centerLat, ceilingAlt);
    const skyCyan = CesiumLib.Color.fromCssColorString('#7dd3fc');
    const warmAmber = CesiumLib.Color.fromCssColorString('#fbbf24');

    // Subtle vertical elevation spine connecting BASE and TOP handles
    targetList.push(
      viewerRef.entities.add({
        polyline: {
          positions: [baseCenterPos, topCenterPos],
          width: 1.5,
          material: new CesiumLib.PolylineDashMaterialProperty({
            color: skyCyan.withAlpha(0.75),
            dashLength: 10,
          }),
          depthFailMaterial: skyCyan.withAlpha(0.25),
        },
      })
    );

    // Vertical Ceiling pull handle (↕ TOP)
    targetList.push(
      viewerRef.entities.add({
        position: topCenterPos,
        properties: { geoBoxCorner: 'top' },
        point: {
          pixelSize: 13,
          color: skyCyan,
          outlineColor: CesiumLib.Color.fromCssColorString('#0b0f17'),
          outlineWidth: 2.5,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
        label: {
          text: options.labelText ? `↕ TOP · ${options.labelText}` : '↕ TOP',
          font: '600 11px "JetBrains Mono", monospace',
          fillColor: CesiumLib.Color.fromCssColorString('#e0f2fe'),
          showBackground: true,
          backgroundColor: CesiumLib.Color.fromCssColorString('#0b0f17').withAlpha(0.84),
          backgroundPadding: new CesiumLib.Cartesian2(8, 4),
          pixelOffset: new CesiumLib.Cartesian2(0, -18),
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      })
    );

    // Vertical Base Offset pull handle (↕ BASE)
    targetList.push(
      viewerRef.entities.add({
        position: baseCenterPos,
        properties: { geoBoxCorner: 'base' },
        point: {
          pixelSize: 11,
          color: warmAmber,
          outlineColor: CesiumLib.Color.fromCssColorString('#0b0f17'),
          outlineWidth: 2,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
        label: {
          text: '↕ BASE',
          font: '600 10px "JetBrains Mono", monospace',
          fillColor: warmAmber,
          outlineColor: CesiumLib.Color.BLACK,
          outlineWidth: 2,
          style: CesiumLib.LabelStyle.FILL_AND_OUTLINE,
          pixelOffset: new CesiumLib.Cartesian2(0, 16),
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      })
    );

    const cornerDefs: Array<{ key: 'sw' | 'se' | 'ne' | 'nw'; label: string; pos: any }> = [
      { key: 'sw', label: 'SW', pos: topCorners[0] },
      { key: 'se', label: 'SE', pos: topCorners[1] },
      { key: 'ne', label: 'NE', pos: topCorners[2] },
      { key: 'nw', label: 'NW', pos: topCorners[3] },
    ];
    for (const c of cornerDefs) {
      targetList.push(
        viewerRef.entities.add({
          position: c.pos,
          properties: { geoBoxCorner: c.key },
          point: {
            pixelSize: 11,
            color: goldBright,
            outlineColor: CesiumLib.Color.fromCssColorString('#0b0f17'),
            outlineWidth: 2,
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          },
          label: {
            text: c.label,
            font: '600 10px "JetBrains Mono", monospace',
            fillColor: goldBright,
            outlineColor: CesiumLib.Color.BLACK,
            outlineWidth: 2,
            style: CesiumLib.LabelStyle.FILL_AND_OUTLINE,
            pixelOffset: new CesiumLib.Cartesian2(0, -14),
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          },
        })
      );
    }
  }
}

export function initNoDroneCesiumApp(): NoDroneController | null {
  const Cesium = window.Cesium;
  if (!Cesium) {
    console.error('CesiumJS failed to load from CDN.');
    const fallback = document.getElementById('webgl-fallback');
    if (fallback) fallback.classList.remove('hidden');
    return null;
  }

  // Core Viewer & Geospatial State
  let viewer: any = null;
  let builtinCesiumToken = '';
  let ionConnected = false;
  let worldTerrainEnabled = false;
  let google3DTileset: any = null;
  let google3DEnabled = false;
  let activeTilesets: TilesetEntry[] = [];
  let currentSSE = 8;
  let currentHeightOffset = 0;
  let activeClipAssetId: number | null = null;
  let activeClippingCollection: any = null;
  let cameraBookmarks: CameraBookmark[] = [];

  // Survey Catalog State (Schema 2.0 dated epochs + dormant Before/After compare hook)
  let surveyCatalog: SurveyRecord[] = [
    createDefaultSurveyRecord({ label: 'Baseline Survey', status: 'planned' }),
  ];
  let activeSurveyId: string = surveyCatalog[0].surveyId;
  let compareSurveyId: string | null = null;
  let surveyCatalogTouched = false;

  // Chronograph HUD Choreography State (Clean globe on launch; single active card above bottom rail)
  let activeCard: ActiveCard = null;
  let hudMode: HudMode = 'rail';
  let spotlightTimer: number | null = null;
  let spotlightCleanup: (() => void) | null = null;

  // Virtual Drone Flight State
  let flightMode: FlightMode = 'explore';
  let wasdSpeedMps = 35;
  let orbitSpeedDegPerSec = 18;
  let activeLensMm = 24;
  const pressedKeys = new Set<string>();
  let lastPreUpdateTime = performance.now();
  let orbitTargetCartesian: any = null;
  let orbitHeadingRad = 0;
  let orbitPitchRad = -Cesium.Math.toRadians(35);
  let orbitRangeMeters = 250;
  let orbitAccumulatedDeg = 0;
  let orbitAutoStopRec = false;
  let tourCancelled = false;
  let tourHopMode = false;
  let tourGeneration = 0;
  let tourPlaybackRaf: number | null = null;
  let activeFlySeq = 0;
  let pendingCameraTarget: CameraState | null = null;

  // Video Recording State
  let mediaRecorder: MediaRecorder | null = null;
  let recordedChunks: Blob[] = [];
  let isRecording = false;
  let recordingStartMs = 0;
// NoDRONE camera path log: one sample per rendered frame while recording
let cameraPathSamples: any[] = [];
let cameraPathRemove: (() => void) | null = null;
  let recordingTimerHandle: number | null = null;
  let recordingModeLabel = 'Free Flight';
  let recordedClips: RecordedClip[] = [];

  // Offline Render Path State
  let loadedRenderPath: LoadedRenderPath | null = null;
  let loadedRenderPathBadgePrefix = '';
  let renderPathResolutionOverride: RenderResolution | null = null;
  let renderPathCleanRender = true;
  let isRenderingPath = false;
  let renderPathCancelled = false;
  let renderZipParts: RenderZipPart[] = [];
  let renderPathEntities: any[] = [];
  let isPreviewingRenderPath = false;
  let renderPathPreviewRaf: number | null = null;
  const supportsDirectoryPicker =
    typeof (window as unknown as { showDirectoryPicker?: unknown }).showDirectoryPicker === 'function';

  // 3D Surface Measurement State
  let measureMode: MeasureMode = 'off';
  let measurePositions: any[] = [];
  let measureEntities: any[] = [];
  let measureHandler: any = null;

  // Geo-Coordinate Draw Box & Splat Studio Capture State
  interface GeoDrawBoxState {
    name: string;
    south: number;
    north: number;
    west: number;
    east: number;
    surfaceBaseMeters: number;
    baseOffsetMeters: number;
    heightMeters: number;
    visible: boolean;
  }
  let geoBox: GeoDrawBoxState | null = null;
  let geoBoxDrawing = false;
  let geoBoxAnchor: { lat: number; lon: number; height: number } | null = null;
  let geoBoxEntities: any[] = [];
  let geoBoxPreviewEntities: any[] = [];
  let geoBoxDrawHandler: any = null;
  let geoBoxDragHandler: any = null;
  let geoBoxDraggingCorner: 'sw' | 'se' | 'ne' | 'nw' | 'top' | 'base' | null = null;
  let geoBoxDragStartY = 0;
  let geoBoxDragStartHeight = 25;
  let geoBoxDragStartBaseOffset = 0;
  let geoBoxVerticalMetersPerPx = 0.25;
  let geoBoxCaptureViews = 12;
  let geoBoxTrainingMode = true;
  let geoBoxTrainingSSE: TrainingModeSSE = TRAINING_MODE_SSE;
  let geoBoxIncludeHeldOut = false;
  let isCapturingGeoBox = false;
  let geoBoxCaptureCancelled = false;

  // Stage 1: Live NOAA/IEM Hail Swath, Independent Warning/MRMS Overlays & OSM Roof Auto-Snap State
  let hailSwathData: HailSwathPayload | null = null;
  let hailSwathEntities: any[] = [];
  let osmRoofEntities: any[] = [];
  let loadedOsmRoofs: ClassifiedRoofFootprint[] = [];
  let roofTargetQueue: ClassifiedRoofFootprint[] = [];
  let roofTargetQueueIndex = -1;
  let activeSnappedRoofId: string | null = null;
  let osmRoofClickHandler: any = null;
  let warningOverlayMode: WarningOverlayMode = 'outline';
  let selectedSwathId: string | null = null;
  let activeMrmsOverlayMode: MrmsOverlayMode = 'off';
  let mrmsOverlayOpacity = 0.55;
  let mrmsImageryLayer: any = null;
  let mrmsAvailabilityGeneration = 0;
  let lastMrmsStatus: {
    available: boolean;
    requestedUtc: string | null;
    resolvedUtc: string | null;
    unavailableReason: string | null;
  } | null = null;
  let lastOsmQueryMeta: {
    bbox: HailGeoBBox;
    queriedAreaSqKm: number;
    queriedWidthMeters: number;
    queriedHeightMeters: number;
    loadedCount: number;
    totalWaysReturned: number;
    capLimit: number;
    truncated: boolean;
    mirror: string;
    durationMs: number;
  } | null = null;
  let lastOsmQueryBBox: HailGeoBBox | null = null;
  let snappedGeoBoxByRoofId: Record<string, AutoSnappedGeoBoxSpec> = {};
  let isScanningHail = false;
  let isLoadingOsmRoofs = false;

  // Stage 2: High-Res Pre/Post Aerial Imagery, 3D Split-Swipe & Roof Capture Planner State
  let stage2WaybackCatalog: WaybackCatalogClientResponse | null = null;
  let stage2BeforeLayer: any = null;
  let stage2AfterLayer: any = null;
  let stage2UsgsLayer: any = null;
  let stage2ImageryMode: 'off' | 'before' | 'after' | 'split' | 'usgs' = 'off';
  let stage2SplitPosition = 0.5;
  let stage2PausedGoogle3D = false;
  let stage2InspectionEntities: any[] = [];
  let stage2GridVisible = false;
  let stage2ActivePlan: RoofInspectionPlan | null = null;
  let stage2BeforeCanvas: HTMLCanvasElement | null = null;
  let stage2AfterCanvas: HTMLCanvasElement | null = null;
  let stage2HeatmapCanvas: HTMLCanvasElement | null = null;
  let stage2ShowHeatmap = true;
  let stage2DiffWipeRatio = 0.5;
  let isDiscoveringStage2Imagery = false;
  let isExtractingStage2Diff = false;

  // Transparent Three.js WebGPU / WebGL2 Gaussian Splat Overlay Manager
  let splatOverlay: SplatOverlayManager | null = null;
  let suppressSplatOverlayRender = false;

  // Map Labels Overlay & Live Reverse-Geocode Location State
  let mapLabelsEnabled = true;
  let mapLabelsTempHidden = false;
  let mapLabelsImageryLayer: any = null;
  let mapLabelsImageryLoading = false;
  let mapLabelsImageryGeneration = 0;
  let mapLabelEntities: Array<{ entity: any; position: any }> = [];
  let reverseGeocodeTimer: number | null = null;
  let lastReverseLat = Number.NaN;
  let lastReverseLon = Number.NaN;
  let lastReverseData: {
    city: string | null;
    region: string | null;
    regionCode: string | null;
    country: string | null;
    countryCode: string | null;
    ocean: string | null;
  } | null = null;

  // Telemetry & Chronograph Cluster Gauge State
  let frameCount = 0;
  let lastFpsCheck = performance.now();
  let smoothedFps = 60;
  let clusterUnits: 'imperial' | 'metric' = 'imperial';
  let clusterCollapsed = false;
  let lastClusterSampleMs = 0;
  let prevCamPosCartesian: any = null;
  let prevCamAltMeters: number | null = null;
  let smoothedSpeedMps = 0;
  let smoothedClimbMps = 0;

  // Real-Time Weather Overlay State
  let weatherUnits: WeatherUnitSystem = 'imperial';
  let activeWeatherLayer: WeatherTileLayer = 'off';
  let weatherOpacity = 0.65;
  let weatherImageryLayer: any = null;
  let show3DWeatherOverlay = false;
  let weatherEntities: any[] = [];
  let lastWeatherData: SiteWeatherData | null = null;
  let lastWeatherLat = 33.5021;
  let lastWeatherLon = -82.0226;
  let weatherMoveDebounce: number | null = null;
  let weatherFetchSeq = 0;

  // DOM Element References
  const el = <T extends HTMLElement>(id: string): T | null =>
    document.getElementById(id) as T | null;

  const tokenModal = el<HTMLDivElement>('token-modal');
  const inputIonToken = el<HTMLTextAreaElement>('input-ion-token');
  const ionStatusDot = el<HTMLSpanElement>('ion-status-dot');
  const ionStatusText = el<HTMLSpanElement>('ion-status-text');
  const loadingOverlay = el<HTMLDivElement>('loading-overlay');
  const loadingText = el<HTMLParagraphElement>('loading-text');
  const cardStage = el<HTMLDivElement>('card-stage');
  const summonGrid = el<HTMLElement>('summon-grid');
  const flightClusterGauge = el<HTMLElement>('flight-cluster-gauge');
  const boxDrawBanner = el<HTMLDivElement>('box-draw-banner');
  const boxDrawBannerText = el<HTMLSpanElement>('box-draw-banner-text');
  const boxShapeBar = el<HTMLDivElement>('box-shape-bar');
  const boxShapeDims = el<HTMLSpanElement>('box-shape-dims');
  const spotlightTag = el<HTMLDivElement>('copilot-spotlight-tag');
  const healthLogList = el<HTMLDivElement>('health-log-list');
  const tilesetListEl = el<HTMLDivElement>('tileset-list');
  const bookmarkListEl = el<HTMLDivElement>('bookmark-list');
  const clipListEl = el<HTMLDivElement>('clip-list');
  const manifestFileInput = el<HTMLInputElement>('input-manifest-file');
  const renderPathFileInput = el<HTMLInputElement>('input-render-path-file');
  const renderPathStatusEl = el<HTMLSpanElement>('render-path-status');
  const selectRenderPathResolution = el<HTMLSelectElement>('select-render-path-resolution');
  const chkRenderClean = el<HTMLInputElement>('chk-render-clean');
  const btnRenderFrames = el<HTMLButtonElement>('btn-render-frames');
  const btnRenderToFolder = el<HTMLButtonElement>('btn-render-to-folder');
  const renderZipPartsList = el<HTMLDivElement>('render-zip-parts-list');
  const renderProgressOverlay = el<HTMLDivElement>('render-progress-overlay');
  const renderProgressText = el<HTMLSpanElement>('render-progress-text');
  const renderProgressBar = el<HTMLDivElement>('render-progress-bar');
  const toastContainer = el<HTMLDivElement>('toast-container');
  const flightHudBanner = el<HTMLDivElement>('flight-hud-banner');
  const flightHudLabel = el<HTMLSpanElement>('flight-hud-label');
  const flightHudHint = el<HTMLSpanElement>('flight-hud-hint');
  const recIndicator = el<HTMLDivElement>('rec-indicator');
  const recModeText = el<HTMLSpanElement>('rec-mode-text');
  const recTimer = el<HTMLSpanElement>('rec-timer');
  const clipModal = el<HTMLDivElement>('clip-modal');
  const clipModalVideo = el<HTMLVideoElement>('clip-modal-video');
  const clipModalTitle = el<HTMLHeadingElement>('clip-modal-title');
  const clipModalMeta = el<HTMLParagraphElement>('clip-modal-meta');
  const clipModalDownload = el<HTMLAnchorElement>('btn-download-clip-modal');
  const webglFallback = el<HTMLDivElement>('webgl-fallback');

  function showToast(message: string, type: 'info' | 'warn' | 'error' = 'info'): void {
    if (!toastContainer) return;
    const toast = document.createElement('div');
    const colorClass =
      type === 'error'
        ? 'bg-red-950/90 border-red-500/40 text-red-200'
        : type === 'warn'
          ? 'bg-amber-950/95 border-amber-500/50 text-amber-200'
          : 'bg-zinc-900/95 border-zinc-700/80 text-zinc-100';
    toast.className = `px-4 py-2.5 rounded-xl border backdrop-blur-md text-xs font-medium shadow-2xl transition-all duration-200 opacity-0 translate-y-2 ${colorClass}`;
    toast.textContent = message;
    toastContainer.appendChild(toast);
    requestAnimationFrame(() => toast.classList.remove('opacity-0', 'translate-y-2'));
    window.setTimeout(
      () => {
        toast.classList.add('opacity-0', 'translate-y-2');
        window.setTimeout(() => toast.remove(), 250);
      },
      type === 'warn' ? 5200 : 3400
    );
  }

  function logEvent(message: string, level: LogLevel = 'info'): void {
    if (!healthLogList) return;
    const ts = new Date().toTimeString().slice(0, 8);
    const styles: Record<LogLevel, string> = {
      ok: 'text-emerald-300',
      info: 'text-zinc-300',
      warn: 'text-amber-300',
      error: 'text-red-400',
    };
    const badges: Record<LogLevel, string> = {
      ok: '[OK]',
      info: '[INFO]',
      warn: '[WARN]',
      error: '[ERR]',
    };
    const div = document.createElement('div');
    div.className = `${styles[level]} break-words`;
    div.textContent = `${ts} ${badges[level]} ${message}`;
    healthLogList.appendChild(div);
    while (healthLogList.children.length > 60) {
      healthLogList.removeChild(healthLogList.firstChild!);
    }
    healthLogList.scrollTop = healthLogList.scrollHeight;
  }

  function setHealthState(state: HealthState): void {
    const dot = el<HTMLSpanElement>('health-dot');
    const dockDot = el<HTMLSpanElement>('dock-health-dot');
    const badge = el<HTMLSpanElement>('health-badge');
    if (!dot || !badge || !dockDot) return;

    if (state === 'critical') {
      dot.className = 'w-2 h-2 rounded-full bg-red-500';
      dockDot.className = 'w-1.5 h-1.5 rounded-full bg-red-500';
      badge.className = 'text-[11px] font-mono text-red-300';
      badge.textContent = 'High Load';
    } else if (state === 'warn') {
      dot.className = 'w-2 h-2 rounded-full bg-amber-400';
      dockDot.className = 'w-1.5 h-1.5 rounded-full bg-amber-400';
      badge.className = 'text-[11px] font-mono text-amber-300';
      badge.textContent = 'Moderate';
    } else {
      dot.className = 'w-2 h-2 rounded-full bg-emerald-400';
      dockDot.className = 'w-1.5 h-1.5 rounded-full bg-emerald-400';
      badge.className = 'text-[11px] font-mono text-emerald-300';
      badge.textContent = 'Healthy';
    }
  }

  function releaseCameraTransform(): void {
    if (!viewer || !viewer.camera) return;
    try {
      viewer.camera.lookAtTransform(Cesium.Matrix4.IDENTITY);
    } catch {
      // ignore if already identity
    }
  }

  function applyLensPreset(focalLengthMm: number): void {
    activeLensMm = focalLengthMm;
    // Full-frame 35mm sensor vertical height = 24mm -> vFOV = 2 * atan(24 / (2 * f))
    const vFovRad = 2 * Math.atan(24 / (2 * focalLengthMm));
    const vFovDeg = Cesium.Math.toDegrees(vFovRad);
    if (viewer && viewer.camera && viewer.camera.frustum && 'fov' in viewer.camera.frustum) {
      viewer.camera.frustum.fov = vFovRad;
    }

    const fovLabel = el<HTMLSpanElement>('val-lens-fov');
    if (fovLabel) {
      fovLabel.textContent = `${focalLengthMm}mm · ${vFovDeg.toFixed(1)}°`;
    }

    document.querySelectorAll<HTMLButtonElement>('.lens-btn').forEach((btn) => {
      const mm = Number(btn.dataset.lensMm);
      btn.setAttribute('data-active', String(mm === focalLengthMm));
    });

    logEvent(`Lens set to ${focalLengthMm}mm eq. (${vFovDeg.toFixed(1)}° vFOV).`, 'info');
  }

  function pickViewportTarget(): any {
    if (!viewer) return null;
    const canvas = viewer.scene.canvas;
    const centerScreen = new Cesium.Cartesian2(canvas.clientWidth / 2, canvas.clientHeight / 2);

    // 1. Try depth buffer pick (works on 3D Tiles, 3DGS, World Terrain)
    if (viewer.scene.pickPositionSupported) {
      const picked = viewer.scene.pickPosition(centerScreen);
      if (Cesium.defined(picked)) {
        return picked;
      }
    }

    // 2. Fallback to ray intersection on WGS84 ellipsoid
    const ray = viewer.camera.getPickRay(centerScreen);
    if (ray) {
      const hit = viewer.scene.globe.pick(ray, viewer.scene) || viewer.camera.pickEllipsoid(centerScreen);
      if (Cesium.defined(hit)) {
        return hit;
      }
    }

    // 3. Fallback to first visible tileset bounding sphere center
    const visibleTs = activeTilesets.find((t) => t.visible && t.tileset?.boundingSphere?.center);
    if (visibleTs) {
      return Cesium.Cartesian3.clone(visibleTs.tileset.boundingSphere.center);
    }

    // 4. Fallback: point directly below camera on surface
    const c = viewer.camera.positionCartographic;
    if (c) {
      return Cesium.Cartesian3.fromRadians(c.longitude, c.latitude, 0);
    }
    return null;
  }

  function updateFlightModeButtons(): void {
    const statusLabel = el<HTMLSpanElement>('flight-mode-status');
    const names: Record<FlightMode, string> = {
      explore: 'Explore',
      wasd: 'WASD Pilot',
      orbit: '360° Orbit',
      tour: 'Touring',
    };
    if (statusLabel) {
      statusLabel.textContent = flightMode === 'tour'
        ? (tourHopMode ? 'Hop Tour' : 'Fly-Through')
        : names[flightMode];
    }

    document.querySelectorAll<HTMLButtonElement>('.flight-mode-btn').forEach((btn) => {
      const m = btn.dataset.flightMode as FlightMode;
      btn.setAttribute('data-active', String(m === flightMode));
    });

    if (flightHudBanner && flightHudLabel && flightHudHint) {
      if (flightMode === 'wasd') {
        flightHudBanner.classList.remove('hidden');
        flightHudLabel.textContent = `WASD Pilot (${wasdSpeedMps} m/s)`;
        flightHudHint.textContent = 'W/A/S/D Move · Q/E Yaw · Space/Shift Alt · Arrows Tilt';
      } else if (flightMode === 'orbit') {
        flightHudBanner.classList.remove('hidden');
        flightHudLabel.textContent = `360° Survey Orbit (${orbitSpeedDegPerSec}°/s)`;
        flightHudHint.textContent = 'Click Explore or press Esc to release camera lock';
      } else if (flightMode === 'tour') {
        flightHudBanner.classList.remove('hidden');
        flightHudLabel.textContent = tourHopMode ? 'Bookmark Hop Tour' : 'Smooth Fly-Through';
        flightHudHint.textContent = tourHopMode
          ? 'Press Esc or click Explore to stop hop tour'
          : 'Press Esc or click Explore to stop fly-through';
      } else {
        flightHudBanner.classList.add('hidden');
      }
    }
  }

  function setFlightMode(nextMode: FlightMode, autoStopRecOnOrbitLap = false): void {
    // Cleanup previous mode
    if (flightMode === 'orbit') {
      releaseCameraTransform();
    }
    if (flightMode === 'tour') {
      tourCancelled = true;
      tourGeneration += 1;
      stopSmoothTourPlayback();
    }
    pressedKeys.clear();
    orbitAutoStopRec = false;

    if (nextMode === 'tour') {
      if (cameraBookmarks.length === 0) {
        showToast('Save at least 1 camera bookmark in Manifest tab first.', 'error');
        flightMode = 'explore';
        updateFlightModeButtons();
        return;
      }
      flightMode = 'tour';
      tourCancelled = false;
      updateFlightModeButtons();
      const generation = tourGeneration;
      if (tourHopMode) {
        void runBookmarkTour(generation);
      } else {
        runSmoothTour(generation);
      }
      return;
    }

    if (nextMode === 'orbit') {
      const target = pickViewportTarget();
      if (!target) {
        showToast('Zoom closer to a site or tileset to start a 360° orbit.', 'error');
        flightMode = 'explore';
        updateFlightModeButtons();
        return;
      }
      orbitTargetCartesian = target;
      const dist = Cesium.Cartesian3.distance(viewer.camera.positionWC, orbitTargetCartesian);
      orbitRangeMeters = Math.max(25, Math.min(dist, 25000));
      orbitHeadingRad = viewer.camera.heading;
      orbitPitchRad = Math.min(-Cesium.Math.toRadians(12), Math.max(-Cesium.Math.toRadians(80), viewer.camera.pitch));
      orbitAccumulatedDeg = 0;
      orbitAutoStopRec = autoStopRecOnOrbitLap;
      flightMode = 'orbit';
      updateFlightModeButtons();
      logEvent(`Locked 360° Survey Orbit (radius ${Math.round(orbitRangeMeters)}m).`, 'ok');
      return;
    }

    flightMode = nextMode;
    updateFlightModeButtons();
    if (nextMode === 'wasd') {
      logEvent('WASD Virtual Drone Pilot enabled.', 'info');
    }
  }

  function stopSmoothTourPlayback(): void {
    if (tourPlaybackRaf !== null) {
      window.cancelAnimationFrame(tourPlaybackRaf);
      tourPlaybackRaf = null;
    }
  }

  function bookmarkWaypoints() {
    return cameraBookmarks.map((bm) => ({
      name: bm.name,
      lat: bm.lat,
      lon: bm.lon,
      alt: bm.alt,
      heading: bm.heading || 0,
      pitch: bm.pitch ?? -30,
      roll: bm.roll || 0,
    }));
  }

  function runSmoothTour(generation: number): void {
    stopSmoothTourPlayback();
    const waypoints = bookmarkWaypoints();
    const spline = sampleFlightSpline(waypoints, {
      fps: 30,
      speedMps: Math.max(1, wasdSpeedMps),
      fovyDeg: verticalFovDegForLens(activeLensMm),
    });
    const samples = spline.samples;
    if (samples.length === 0) {
      flightMode = 'explore';
      updateFlightModeButtons();
      showToast('Could not build a fly-through from these bookmarks.', 'error');
      return;
    }
    logEvent(
      `Starting smooth fly-through across ${waypoints.length} bookmarks (${samples.length} frames, ${spline.segmentCount} ENU segment${spline.segmentCount === 1 ? '' : 's'}).`,
      'info'
    );
    const startMs = performance.now();
    const canvas = viewer?.scene?.canvas as HTMLCanvasElement | undefined;
    const tick = (now: number) => {
      if (generation !== tourGeneration || tourCancelled || flightMode !== 'tour' || !viewer) {
        stopSmoothTourPlayback();
        return;
      }
      const elapsed = (now - startMs) / 1000;
      const last = samples[samples.length - 1];
      if (elapsed > last.t + 1 / spline.fps) {
        stopSmoothTourPlayback();
        flightMode = 'explore';
        updateFlightModeButtons();
        logEvent('Smooth camera fly-through completed.', 'ok');
        showToast('Fly-through finished.');
        return;
      }
      let idx = 0;
      while (idx < samples.length - 1 && samples[idx + 1].t <= elapsed) idx += 1;
      const sample = samples[idx];
      if (
        typeof sample.fovyDeg === 'number' &&
        Number.isFinite(sample.fovyDeg) &&
        viewer.camera.frustum &&
        typeof viewer.camera.frustum.fov === 'number'
      ) {
        const w = canvas?.clientWidth || 1280;
        const h = canvas?.clientHeight || 720;
        viewer.camera.frustum.fov = computeAppliedFovRad(sample.fovyDeg, w, h);
      }
      viewer.camera.setView({
        destination: Cesium.Cartesian3.fromDegrees(sample.lon, sample.lat, sample.height),
        orientation: {
          heading: Cesium.Math.toRadians(sample.heading),
          pitch: Cesium.Math.toRadians(sample.pitch),
          roll: Cesium.Math.toRadians(sample.roll),
        },
      });
      tourPlaybackRaf = window.requestAnimationFrame(tick);
    };
    tourPlaybackRaf = window.requestAnimationFrame(tick);
  }

  function exportSmoothFlightPath(): void {
    if (cameraBookmarks.length === 0) {
      showToast('Save at least 1 camera bookmark before exporting a fly-through.', 'error');
      return;
    }
    const activeSurvey = getActiveSurvey();
    const canvas = viewer?.scene?.canvas as HTMLCanvasElement | undefined;
    const site = (el<HTMLInputElement>('input-site-title')?.value || 'nodrone').trim() || 'nodrone';
    const bundle = buildFlightExport({
      site,
      surveyId: activeSurvey.surveyId,
      capturedAt: activeSurvey.capturedAt,
      resolution: [canvas?.width || 1280, canvas?.height || 720],
      fovyDeg: verticalFovDegForLens(activeLensMm),
      waypoints: bookmarkWaypoints(),
      fps: 30,
      speedMps: Math.max(1, wasdSpeedMps),
    });
    const slug = site.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'nodrone';
    downloadJsonFile(`${slug}-${activeSurvey.surveyId}-camera-path.json`, bundle.cameraPath);
    window.setTimeout(() => {
      downloadJsonFile(`${slug}-${activeSurvey.surveyId}-trajectory.json`, bundle.trajectory);
    }, 350);

    const pathName = `${site} Fly-Through`;
    activeSurvey.paths = [
      ...activeSurvey.paths.filter((path) => path.name !== pathName),
      {
        pathId: `fly-${activeSurvey.surveyId}-${Date.now().toString(36)}`,
        name: pathName,
        format: 'nodrone-camera-path/1',
        sampleCount: bundle.spline.samples.length,
        smoothMode: 'catmull-rom',
      },
    ];
    activeSurvey.provenance.updatedAt = new Date().toISOString();
    surveyCatalogTouched = true;
    renderSurveyCatalogUI();
    logEvent(
      `Exported fly-through camera-path.json and trajectory.json for survey "${activeSurvey.surveyId}" (${bundle.spline.samples.length} frames).`,
      'ok'
    );
    showToast(`Exported fly-through for ${activeSurvey.surveyId}`);
  }

  function downloadJsonFile(filename: string, payload: unknown): void {
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  async function runBookmarkTour(generation: number): Promise<void> {
    logEvent(`Starting bookmark hop tour across ${cameraBookmarks.length} saved views.`, 'info');
    for (let i = 0; i < cameraBookmarks.length; i++) {
      if (tourCancelled || flightMode !== 'tour' || generation !== tourGeneration) break;
      const bm = cameraBookmarks[i];
      await new Promise<void>((resolve) => {
        if (!viewer || tourCancelled || generation !== tourGeneration) {
          resolve();
          return;
        }
        viewer.camera.flyTo({
          destination: Cesium.Cartesian3.fromDegrees(bm.lon, bm.lat, bm.alt),
          orientation: {
            heading: Cesium.Math.toRadians(bm.heading || 0),
            pitch: Cesium.Math.toRadians(bm.pitch ?? -30),
            roll: Cesium.Math.toRadians(bm.roll || 0),
          },
          duration: 2.6,
          complete: () => window.setTimeout(resolve, 1200),
          cancel: () => resolve(),
        });
      });
    }
    if (!tourCancelled && flightMode === 'tour' && generation === tourGeneration) {
      flightMode = 'explore';
      updateFlightModeButtons();
      logEvent('Camera bookmark hop tour completed.', 'ok');
      showToast('Bookmark hop tour finished.');
    }
  }

  function handlePreUpdate(): void {
    const now = performance.now();
    const dt = Math.min(0.1, (now - lastPreUpdateTime) / 1000);
    lastPreUpdateTime = now;

    if (!viewer || !viewer.camera) return;

    if (flightMode === 'wasd' && pressedKeys.size > 0) {
      const moveStep = wasdSpeedMps * dt;
      const yawStep = Cesium.Math.toRadians(55) * dt;
      const pitchStep = Cesium.Math.toRadians(40) * dt;

      if (pressedKeys.has('KeyW')) viewer.camera.moveForward(moveStep);
      if (pressedKeys.has('KeyS')) viewer.camera.moveBackward(moveStep);
      if (pressedKeys.has('KeyA')) viewer.camera.moveLeft(moveStep);
      if (pressedKeys.has('KeyD')) viewer.camera.moveRight(moveStep);
      if (pressedKeys.has('Space') || pressedKeys.has('KeyR')) viewer.camera.moveUp(moveStep * 0.75);
      if (pressedKeys.has('ShiftLeft') || pressedKeys.has('ShiftRight') || pressedKeys.has('KeyF')) {
        viewer.camera.moveDown(moveStep * 0.75);
      }
      if (pressedKeys.has('KeyQ') || pressedKeys.has('ArrowLeft')) viewer.camera.lookLeft(yawStep);
      if (pressedKeys.has('KeyE') || pressedKeys.has('ArrowRight')) viewer.camera.lookRight(yawStep);
      if (pressedKeys.has('ArrowUp')) viewer.camera.lookUp(pitchStep);
      if (pressedKeys.has('ArrowDown')) viewer.camera.lookDown(pitchStep);
    } else if (flightMode === 'orbit' && orbitTargetCartesian) {
      const deltaDeg = orbitSpeedDegPerSec * dt;
      orbitHeadingRad += Cesium.Math.toRadians(deltaDeg);
      orbitAccumulatedDeg += deltaDeg;

      const enuTransform = Cesium.Transforms.eastNorthUpToFixedFrame(orbitTargetCartesian);
      viewer.camera.lookAtTransform(
        enuTransform,
        new Cesium.HeadingPitchRange(orbitHeadingRad, orbitPitchRad, orbitRangeMeters)
      );

      if (orbitAutoStopRec && isRecording && orbitAccumulatedDeg >= 360) {
        orbitAutoStopRec = false;
        stopRecording();
        setFlightMode('explore');
        showToast('Completed 360° orbit clip!');
      }
    }
  }

  function formatTimer(seconds: number): string {
    const mins = Math.floor(seconds / 60);
    const secs = Math.floor(seconds % 60);
    return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }

  function updateRecordingUI(): void {
    const quickBtn = el<HTMLButtonElement>('btn-quick-record');
    const freeBtn = el<HTMLButtonElement>('btn-rec-free');

    if (recIndicator) recIndicator.classList.toggle('hidden', !isRecording);
    if (recModeText) recModeText.textContent = `REC · ${recordingModeLabel}`;

    if (quickBtn) {
      if (isRecording) {
        quickBtn.textContent = 'Stop Rec';
        quickBtn.className =
          'px-3 py-2 rounded-xl text-xs font-semibold bg-red-600 hover:bg-red-500 text-white transition-colors cursor-pointer whitespace-nowrap';
      } else {
        quickBtn.textContent = 'Record';
        quickBtn.className =
          'px-3 py-2 rounded-xl text-xs font-medium text-zinc-300 hover:bg-zinc-800 hover:text-white transition-colors cursor-pointer whitespace-nowrap';
      }
    }

    if (freeBtn) {
      freeBtn.textContent = isRecording ? 'Stop Recording' : 'Record Flight';
    }
  }

  function startRecording(modeLabel = 'Free Flight'): boolean {
    if (!viewer || !viewer.scene || !viewer.scene.canvas) return false;
    if (isRecording) {
      stopRecording();
      return false;
    }

    const canvas = viewer.scene.canvas as HTMLCanvasElement;
    if (typeof canvas.captureStream !== 'function' || typeof MediaRecorder === 'undefined') {
      showToast('Browser does not support WebGL MediaRecorder capture.', 'error');
      return false;
    }

    try {
      const stream = canvas.captureStream(30);
      const mimeTypes = [
        'video/webm;codecs=vp9',
        'video/webm;codecs=vp8',
        'video/webm',
      ];
      const chosenMime = mimeTypes.find((m) => MediaRecorder.isTypeSupported(m)) || '';

      recordedChunks = [];
      mediaRecorder = new MediaRecorder(
        stream,
        chosenMime ? { mimeType: chosenMime, videoBitsPerSecond: 8_000_000 } : undefined
      );

      recordingModeLabel = modeLabel;
      recordingStartMs = performance.now();

      // Start logging the exact camera pose for every rendered frame
      cameraPathSamples = [];
      if (cameraPathRemove) cameraPathRemove();
      cameraPathRemove = viewer.scene.postRender.addEventListener(() => {
        if (!viewer) return;
        const cam = viewer.camera;
        const c = cam.positionCartographic;
        const fr: any = cam.frustum;
        cameraPathSamples.push({
          t: +((performance.now() - recordingStartMs) / 1000).toFixed(4),
          lon: Cesium.Math.toDegrees(c.longitude),
          lat: Cesium.Math.toDegrees(c.latitude),
          height: c.height,
          heading: Cesium.Math.toDegrees(cam.heading),
          pitch: Cesium.Math.toDegrees(cam.pitch),
          roll: Cesium.Math.toDegrees(cam.roll),
          fovyDeg: fr && fr.fovy ? Cesium.Math.toDegrees(fr.fovy) : null,
        });
      });

      mediaRecorder.ondataavailable = (ev: BlobEvent) => {
        if (ev.data && ev.data.size > 0) {
          recordedChunks.push(ev.data);
        }
      };

      mediaRecorder.onstop = () => {
        // Stop the camera path log and attach it to the clip for download alongside WebM
        if (cameraPathRemove) { cameraPathRemove(); cameraPathRemove = null; }
        let cameraPath: { url: string; name: string } | undefined;
        try {
          const pathTitle = (el<HTMLInputElement>('input-site-title')?.value || 'nodrone').trim();
          const slug = pathTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'nodrone';
          const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
          const cv = viewer?.scene?.canvas as HTMLCanvasElement | undefined;
          const recordedSurvey = getActiveSurvey();
          const pathDoc = {
            schema: 'nodrone-camera-path/1',
            site: pathTitle,
            surveyId: recordedSurvey.surveyId,
            capturedAt: recordedSurvey.capturedAt,
            mode: recordingModeLabel,
            recordedAt: new Date().toISOString(),
            canvas: cv ? { width: cv.width, height: cv.height } : null,
            heightReference: 'WGS84 ellipsoid (meters)',
            angleUnits: 'degrees',
            frameCount: cameraPathSamples.length,
            samples: cameraPathSamples,
          };
          const pathBlob = new Blob([JSON.stringify(pathDoc)], { type: 'application/json' });
          cameraPath = {
            url: URL.createObjectURL(pathBlob),
            name: `${slug}_camera-path_${stamp}.json`,
          };
          logEvent(`Camera path ready (${cameraPathSamples.length} frames) — saves with Download WebM.`, 'ok');
        } catch (e: any) {
          logEvent(`Camera path export failed: ${e?.message || e}`, 'error');
        }
        const durationSec = Math.max(1, Math.round((performance.now() - recordingStartMs) / 1000));
        const blob = new Blob(recordedChunks, { type: chosenMime || 'video/webm' });
        const url = URL.createObjectURL(blob);
        const siteTitle = (el<HTMLInputElement>('input-site-title')?.value || 'SplatMap').trim();
        const clip: RecordedClip = {
          id: `clip-${Date.now()}`,
          name: `${siteTitle} · ${recordingModeLabel}`,
          url,
          blob,
          durationSec,
          mode: recordingModeLabel,
          createdAt: new Date().toTimeString().slice(0, 8),
          sizeMb: (blob.size / (1024 * 1024)).toFixed(2),
          ...(cameraPath ? { cameraPath } : {}),
        };
        recordedClips.unshift(clip);
        renderClipList();
        openClipModal(clip);
        logEvent(`Saved aerial clip (${clip.durationSec}s · ${clip.sizeMb} MB).`, 'ok');
      };

      mediaRecorder.start(250);
      isRecording = true;
      updateRecordingUI();

      if (recTimer) recTimer.textContent = '00:00';
      recordingTimerHandle = window.setInterval(() => {
        if (!isRecording) return;
        const elapsedSec = (performance.now() - recordingStartMs) / 1000;
        if (recTimer) recTimer.textContent = formatTimer(elapsedSec);
      }, 250);

      logEvent(`Started aerial WebM capture (${modeLabel}).`, 'info');
      return true;
    } catch (err: any) {
      logEvent(`Recording failed: ${err?.message || err}`, 'error');
      showToast('Could not start video recording.', 'error');
      return false;
    }
  }

  function stopRecording(): void {
    if (!isRecording) return;
    isRecording = false;
    if (recordingTimerHandle !== null) {
      window.clearInterval(recordingTimerHandle);
      recordingTimerHandle = null;
    }
    if (mediaRecorder && mediaRecorder.state !== 'inactive') {
      mediaRecorder.stop();
    }
    updateRecordingUI();
  }

  function openClipModal(clip: RecordedClip): void {
    if (!clipModal || !clipModalVideo || !clipModalTitle || !clipModalMeta || !clipModalDownload) return;
    clipModalTitle.textContent = clip.name;
    clipModalMeta.textContent = `${clip.durationSec}s · ${clip.sizeMb} MB · Captured ${clip.createdAt}`;
    clipModalVideo.src = clip.url;
    clipModalDownload.href = clip.url;
    const safeName = clip.name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
    clipModalDownload.download = `${safeName}.webm`;
    clipModalDownload.onclick = clip.cameraPath
      ? () => {
          const path = clip.cameraPath;
          if (!path) return;
          window.setTimeout(() => {
            const a = document.createElement('a');
            a.href = path.url;
            a.download = path.name;
            document.body.appendChild(a);
            a.click();
            a.remove();
          }, 300);
        }
      : null;
    clipModal.classList.remove('hidden');
  }

  function renderClipList(): void {
    if (!clipListEl) return;
    clipListEl.innerHTML = '';
    const countEl = el<HTMLSpanElement>('rec-clip-count');
    if (countEl) countEl.textContent = `${recordedClips.length} clip${recordedClips.length === 1 ? '' : 's'}`;

    if (recordedClips.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'text-[11px] text-zinc-500 italic';
      empty.textContent = 'No aerial video clips recorded yet.';
      clipListEl.appendChild(empty);
      return;
    }

    recordedClips.forEach((clip) => {
      const row = document.createElement('div');
      row.className = 'flex items-center justify-between gap-2 bg-zinc-950/70 border border-zinc-800/80 rounded-xl px-2.5 py-2';

      const info = document.createElement('div');
      info.className = 'min-w-0';
      const titleDiv = document.createElement('div');
      titleDiv.className = 'text-xs font-medium text-zinc-200 truncate';
      titleDiv.textContent = clip.name;
      const subDiv = document.createElement('div');
      subDiv.className = 'text-[10px] font-mono text-zinc-500 tabular-nums';
      subDiv.textContent = `${clip.durationSec}s · ${clip.sizeMb} MB · ${clip.createdAt}`;
      info.append(titleDiv, subDiv);

      const actions = document.createElement('div');
      actions.className = 'flex items-center gap-1 shrink-0';

      const btnPlay = document.createElement('button');
      btnPlay.type = 'button';
      btnPlay.className = 'px-2 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-[10px] font-medium text-zinc-200 transition-colors cursor-pointer';
      btnPlay.textContent = 'Play';
      btnPlay.addEventListener('click', () => openClipModal(clip));

      const btnDel = document.createElement('button');
      btnDel.type = 'button';
      btnDel.className = 'px-2 py-1 rounded-lg bg-red-950/60 hover:bg-red-900/70 text-[10px] font-medium text-red-300 transition-colors cursor-pointer';
      btnDel.textContent = '×';
      btnDel.addEventListener('click', () => {
        URL.revokeObjectURL(clip.url);
        if (clip.cameraPath?.url) URL.revokeObjectURL(clip.cameraPath.url);
        recordedClips = recordedClips.filter((c) => c.id !== clip.id);
        renderClipList();
      });

      actions.append(btnPlay, btnDel);
      row.append(info, actions);
      clipListEl.appendChild(row);
    });
  }

  function formatEtaSeconds(totalSec: number): string {
    if (!Number.isFinite(totalSec) || totalSec < 0) return '--:--';
    const sec = Math.ceil(totalSec);
    const mins = Math.floor(sec / 60);
    const rem = sec % 60;
    return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  }

  function formatFileSizeMb(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0.0 MB';
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function renderZipPartsUI(): void {
    if (!renderZipPartsList) return;
    renderZipPartsList.innerHTML = '';
    if (renderZipParts.length === 0) {
      renderZipPartsList.classList.add('hidden');
      return;
    }
    renderZipPartsList.classList.remove('hidden');

    for (const part of renderZipParts) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className =
        'w-full flex items-center justify-between gap-2 px-3 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-xs font-semibold text-white transition-colors cursor-pointer shadow-lg shadow-emerald-600/20';
      const label = document.createElement('span');
      label.className = 'truncate';
      label.textContent =
        renderZipParts.length === 1
          ? `Download Render (${part.name})`
          : `Download ${part.name}`;
      const meta = document.createElement('span');
      meta.className = 'font-mono text-[10px] text-emerald-100/90 shrink-0 tabular-nums';
      meta.textContent = `f${part.frameStart}–${part.frameEnd} · ${formatFileSizeMb(part.sizeBytes)}`;
      btn.append(label, meta);
      btn.addEventListener('click', () => {
        const a = document.createElement('a');
        a.href = part.url;
        a.download = part.name;
        document.body.appendChild(a);
        a.click();
        a.remove();
      });
      renderZipPartsList.appendChild(btn);
    }
  }

  function clearRenderPathOverlay(): void {
    if (viewer?.entities) {
      for (const ent of renderPathEntities) {
        viewer.entities.remove(ent);
      }
    }
    renderPathEntities = [];
  }

  function renderLoadedPathOverlay(): void {
    clearRenderPathOverlay();
    if (cleanRenderActive) return;
    if (!viewer?.entities || !loadedRenderPath || loadedRenderPath.samples.length === 0) return;

    const samples = loadedRenderPath.samples;
    const positions = samples.map((s) => Cesium.Cartesian3.fromDegrees(s.lon, s.lat, s.height));
    const goldBright = Cesium.Color.fromCssColorString('#f3dc9f');
    const emerald = Cesium.Color.fromCssColorString('#34d399');

    if (positions.length >= 2) {
      renderPathEntities.push(
        viewer.entities.add({
          polyline: {
            positions,
            width: 2.5,
            material: new Cesium.PolylineGlowMaterialProperty({
              glowPower: 0.18,
              color: goldBright.withAlpha(0.9),
            }),
            depthFailMaterial: goldBright.withAlpha(0.3),
          },
        })
      );
    }

    // Frame 1 START pin
    renderPathEntities.push(
      viewer.entities.add({
        position: positions[0],
        point: {
          pixelSize: 10,
          color: emerald,
          outlineColor: Cesium.Color.BLACK,
          outlineWidth: 2,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
        label: {
          text: `START · F1`,
          font: '600 10px "JetBrains Mono", monospace',
          fillColor: emerald,
          outlineColor: Cesium.Color.BLACK,
          outlineWidth: 2,
          style: Cesium.LabelStyle.FILL_AND_OUTLINE,
          pixelOffset: new Cesium.Cartesian2(0, -14),
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      })
    );

    if (positions.length >= 2) {
      renderPathEntities.push(
        viewer.entities.add({
          position: positions[positions.length - 1],
          point: {
            pixelSize: 8,
            color: goldBright,
            outlineColor: Cesium.Color.BLACK,
            outlineWidth: 2,
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          },
          label: {
            text: `END · F${positions.length}`,
            font: '600 10px "JetBrains Mono", monospace',
            fillColor: goldBright,
            outlineColor: Cesium.Color.BLACK,
            outlineWidth: 2,
            style: Cesium.LabelStyle.FILL_AND_OUTLINE,
            pixelOffset: new Cesium.Cartesian2(0, -14),
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          },
        })
      );
    }
  }

  function stopRenderPathPreview(): void {
    if (renderPathPreviewRaf !== null) {
      window.cancelAnimationFrame(renderPathPreviewRaf);
      renderPathPreviewRaf = null;
    }
    if (isPreviewingRenderPath) {
      isPreviewingRenderPath = false;
      updateRenderPathButtons();
    }
  }

  function flyToLoadedRenderPathStart(duration = 1.4): void {
    if (!viewer || !loadedRenderPath || loadedRenderPath.samples.length === 0) return;
    stopRenderPathPreview();
    if (flightMode !== 'explore') setFlightMode('explore');
    const first = loadedRenderPath.samples[0];
    const canvas = viewer.scene?.canvas as HTMLCanvasElement | undefined;
    if (
      typeof first.fovyDeg === 'number' &&
      Number.isFinite(first.fovyDeg) &&
      first.fovyDeg > 1 &&
      first.fovyDeg < 175 &&
      viewer.camera.frustum &&
      typeof viewer.camera.frustum.fov === 'number'
    ) {
      const w = canvas?.clientWidth || loadedRenderPath.resolution[0] || 1280;
      const h = canvas?.clientHeight || loadedRenderPath.resolution[1] || 720;
      viewer.camera.frustum.fov = computeAppliedFovRad(first.fovyDeg, w, h);
    }
    viewer.camera.flyTo({
      destination: Cesium.Cartesian3.fromDegrees(first.lon, first.lat, first.height),
      orientation: {
        heading: Cesium.Math.toRadians(first.heading),
        pitch: Cesium.Math.toRadians(first.pitch),
        roll: Cesium.Math.toRadians(first.roll),
      },
      duration,
    });
  }

  function toggleRenderPathPreview(): void {
    if (!viewer || !loadedRenderPath || loadedRenderPath.samples.length === 0 || isRenderingPath) return;
    if (isPreviewingRenderPath) {
      stopRenderPathPreview();
      showToast('Path preview stopped.');
      return;
    }

    const path = loadedRenderPath;
    if (flightMode !== 'explore') setFlightMode('explore');
    isPreviewingRenderPath = true;
    updateRenderPathButtons();

    const samples = path.samples;
    // Play orbital rigs (~8-25 frames) at a comfortable ~1.4 frames/sec so each angle is inspectable;
    // play dense flight/GES trajectories at their native fps.
    const playbackFps = samples.length <= 36 ? 1.5 : Math.max(10, Math.min(60, path.fps));
    const startMs = performance.now();
    const canvas = viewer.scene?.canvas as HTMLCanvasElement | undefined;

    const tick = (now: number) => {
      if (!isPreviewingRenderPath || !loadedRenderPath || loadedRenderPath !== path) {
        stopRenderPathPreview();
        return;
      }
      const elapsedSec = (now - startMs) / 1000;
      const idx = Math.floor(elapsedSec * playbackFps);
      if (idx >= samples.length) {
        stopRenderPathPreview();
        showToast(`Finished previewing ${samples.length} frames.`);
        return;
      }

      const s = samples[idx];
      if (
        typeof s.fovyDeg === 'number' &&
        Number.isFinite(s.fovyDeg) &&
        s.fovyDeg > 1 &&
        s.fovyDeg < 175 &&
        viewer.camera.frustum &&
        typeof viewer.camera.frustum.fov === 'number'
      ) {
        const w = canvas?.clientWidth || path.resolution[0] || 1280;
        const h = canvas?.clientHeight || path.resolution[1] || 720;
        viewer.camera.frustum.fov = computeAppliedFovRad(s.fovyDeg, w, h);
      }

      viewer.camera.setView({
        destination: Cesium.Cartesian3.fromDegrees(s.lon, s.lat, s.height),
        orientation: {
          heading: Cesium.Math.toRadians(s.heading),
          pitch: Cesium.Math.toRadians(s.pitch),
          roll: Cesium.Math.toRadians(s.roll),
        },
      });
      renderPathPreviewRaf = window.requestAnimationFrame(tick);
    };

    showToast(`Previewing "${path.site}" (${samples.length} views)…`);
    renderPathPreviewRaf = window.requestAnimationFrame(tick);
  }

  function syncRenderPathResolutionSelect(res: RenderResolution): void {
    if (!selectRenderPathResolution) return;
    const prevCustom = selectRenderPathResolution.querySelector('option[data-custom-resolution="true"]');
    if (prevCustom) prevCustom.remove();
    const val = formatResolutionValue(res);
    const hasOption = Array.from(selectRenderPathResolution.options).some((opt) => opt.value === val);
    if (!hasOption) {
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = `${res[0]}×${res[1]} (JSON)`;
      opt.setAttribute('data-custom-resolution', 'true');
      selectRenderPathResolution.appendChild(opt);
    }
    selectRenderPathResolution.value = val;
  }

  function updateRenderPathStatusBadge(): void {
    if (!renderPathStatusEl || !loadedRenderPath) return;
    const prefix = loadedRenderPathBadgePrefix ? `${loadedRenderPathBadgePrefix} ` : '';
    renderPathStatusEl.textContent = `${prefix}${loadedRenderPath.samples.length}f · ${loadedRenderPath.resolution[0]}×${loadedRenderPath.resolution[1]} · ${loadedRenderPath.fps}fps`;
    renderPathStatusEl.className = 'font-mono text-emerald-300 tabular-nums truncate max-w-[190px]';
  }

  function updateRenderPathButtons(): void {
    const btnJump = el<HTMLButtonElement>('btn-path-jump');
    const btnPreview = el<HTMLButtonElement>('btn-path-preview');
    if (btnRenderFrames) {
      btnRenderFrames.disabled = !loadedRenderPath || isRenderingPath;
    }
    if (btnJump) {
      btnJump.disabled = !loadedRenderPath || isRenderingPath;
    }
    if (btnPreview) {
      btnPreview.disabled = !loadedRenderPath || isRenderingPath;
      btnPreview.setAttribute('data-active', String(isPreviewingRenderPath));
      btnPreview.textContent = isPreviewingRenderPath ? 'Stop Preview' : 'Preview Path';
    }
    if (selectRenderPathResolution) {
      selectRenderPathResolution.disabled = isRenderingPath;
    }
    if (chkRenderClean) {
      chkRenderClean.disabled = isRenderingPath;
    }
    if (btnRenderToFolder) {
      if (supportsDirectoryPicker) {
        btnRenderToFolder.classList.remove('hidden');
        btnRenderToFolder.disabled = !loadedRenderPath || isRenderingPath;
      } else {
        btnRenderToFolder.classList.add('hidden');
      }
    }
    renderZipPartsUI();
  }

  function clearRenderZipParts(): void {
    for (const part of renderZipParts) {
      if (part.url) URL.revokeObjectURL(part.url);
    }
    renderZipParts = [];
    updateRenderPathButtons();
  }

  function finalizeLoadedRenderPath(
    path: LoadedRenderPath,
    badgePrefix: string,
    detailLog: string,
    toastText: string
  ): void {
    stopRenderPathPreview();
    loadedRenderPath = path;
    loadedRenderPathBadgePrefix = badgePrefix;
    clearRenderZipParts();
    renderLoadedPathOverlay();
    syncRenderPathResolutionSelect(path.resolution);
    updateRenderPathStatusBadge();
    updateRenderPathButtons();
    flyToLoadedRenderPathStart(1.4);
    logEvent(detailLog, 'ok');
    showToast(toastText);
  }

  async function loadRenderPathFile(file: File): Promise<void> {
    try {
      const text = await file.text();
      const raw = JSON.parse(text);
      const jsonRenderRes = extractPathJsonRenderResolution(raw);
      if (jsonRenderRes) {
        renderPathResolutionOverride = null;
      }
      const resolvedRes = resolveEffectiveRenderResolution({
        pathJson: raw,
        dropdownOverride: renderPathResolutionOverride,
      });

      // Format 1: Google Earth Studio 3D Tracking Data JSON (`cameraFrames[]`)
      if (isGesTrackingJson(raw)) {
        const ges = convertGesTrackingJson(raw as Record<string, unknown>, {
          convention: 'opencv',
          useEllipsoidal: false,
        });
        finalizeLoadedRenderPath(
          {
            fileName: file.name,
            site: ges.name || el<HTMLInputElement>('input-site-title')?.value || 'ges-site',
            fps: ges.fps,
            resolution: resolvedRes,
            samples: ges.cesiumSamples,
          },
          'GES',
          `Loaded GES 3D Tracking "${file.name}" (${ges.cesiumSamples.length} frames @ ${resolvedRes[0]}×${resolvedRes[1]}, ${ges.fps} fps, Blender f=${ges.blenderFocalMm.toFixed(2)}mm) — flying to Frame 1.`,
          `Loaded GES path (${ges.cesiumSamples.length} frames) — flying to start`
        );
        return;
      }

      // Format 2: Splat Studio Bundle Manifest (`splatthat-bundle.json` with `captureRig.poses[]`)
      if (raw && Array.isArray(raw?.captureRig?.poses) && raw.captureRig.poses.length > 0) {
        const poses = raw.captureRig.poses as Array<Record<string, any>>;
        const samples: RenderPathSample[] = poses.map((p, idx) => {
          const lat = Number(p?.lat);
          const lon = Number(p?.lon);
          const height = Number(p?.height);
          const heading = Number(p?.heading ?? 0);
          const pitch = Number(p?.pitch ?? -35);
          const roll = Number(p?.roll ?? 0);
          if (![lat, lon, height, heading, pitch, roll].every((n) => Number.isFinite(n))) {
            throw new Error(`Bundle pose #${idx + 1} has invalid coordinates/angles.`);
          }
          const fovyDeg = Number.isFinite(Number(p?.fovyDeg)) ? Number(p.fovyDeg) : null;
          return { t: Number((idx / 30).toFixed(4)), lat, lon, height, heading, pitch, roll, fovyDeg };
        });
        const site = String(raw?.asset?.name || file.name.replace(/\.json$/i, '')).trim();
        finalizeLoadedRenderPath(
          { fileName: file.name, site, fps: 30, resolution: resolvedRes, samples },
          'BUNDLE',
          `Loaded Splat Studio Bundle "${file.name}" (${samples.length} camera poses @ ${resolvedRes[0]}×${resolvedRes[1]}) — flying to View 1.`,
          `Loaded Studio Bundle (${samples.length} views) — flying to View 1`
        );
        return;
      }

      // Format 3: Flyover `camera_matrices.json` (`frames[]` with `c2w_enu_zup_rowmajor` + lat/lon/alt_asl_m)
      if (
        raw &&
        Array.isArray(raw.frames) &&
        raw.frames.length > 0 &&
        Array.isArray(raw.frames[0]?.c2w_enu_zup_rowmajor) &&
        typeof raw.frames[0]?.lat === 'number'
      ) {
        const frames = raw.frames as Array<Record<string, any>>;
        const samples: RenderPathSample[] = frames.map((fr, idx) => {
          const lat = Number(fr.lat);
          const lon = Number(fr.lon);
          const height = Number(fr.alt_asl_m ?? fr.height ?? 0);
          const hpr = c2wOpenCvToCesiumHPR(fr.c2w_enu_zup_rowmajor as number[]);
          const fovyDeg = Number.isFinite(Number(fr?.K?.fov_vertical_deg))
            ? Number(fr.K.fov_vertical_deg)
            : 40;
          return {
            t: Number.isFinite(Number(fr.time_s)) ? Number(fr.time_s) : Number((idx / 30).toFixed(4)),
            lat,
            lon,
            height,
            heading: hpr.heading,
            pitch: hpr.pitch,
            roll: hpr.roll,
            fovyDeg,
          };
        });
        const fps = Number.isFinite(Number(raw.fps)) && Number(raw.fps) > 0 ? Number(raw.fps) : 30;
        const site = String(raw.name || file.name.replace(/\.json$/i, '')).trim();
        finalizeLoadedRenderPath(
          { fileName: file.name, site, fps, resolution: resolvedRes, samples },
          'MAT',
          `Loaded camera_matrices.json "${file.name}" (${samples.length} frames @ ${resolvedRes[0]}×${resolvedRes[1]}, ${fps} fps) — flying to Frame 1.`,
          `Loaded camera matrices (${samples.length} frames) — flying to start`
        );
        return;
      }

      const fallbackSite = el<HTMLInputElement>('input-site-title')?.value || 'nodrone';

      // Format 4: Blender `trajectory.json` (ENU + OpenCV quaternion), stamped with surveyId + origin
      if (isFlightTrajectoryDocument(raw)) {
        const parsed = parseFlightTrajectoryDocument(raw, fallbackSite);
        finalizeLoadedRenderPath(
          {
            fileName: file.name,
            site: parsed.site,
            fps: parsed.fps,
            resolution: resolvedRes,
            samples: parsed.samples,
          },
          'TRAJ',
          `Loaded trajectory.json "${file.name}" (${parsed.samples.length} frames @ ${resolvedRes[0]}×${resolvedRes[1]}, ${parsed.fps} fps${parsed.surveyId ? `, survey ${parsed.surveyId}` : ''}) — flying to Frame 1.`,
          `Loaded trajectory (${parsed.samples.length} frames) — flying to start`
        );
        return;
      }

      // Format 5: Native `nodrone-camera-path/1` (`camera-path.json`)
      if (!isFlightCameraPathDocument(raw)) {
        throw new Error(
          'Unrecognized JSON. Pick camera-path.json, trajectory.json, a Google Earth Studio .json, camera_matrices.json, or splatthat-bundle.json.'
        );
      }
      const parsed = parseFlightCameraPathDocument(raw, fallbackSite);
      finalizeLoadedRenderPath(
        {
          fileName: file.name,
          site: parsed.site,
          fps: parsed.fps,
          resolution: resolvedRes,
          samples: parsed.samples,
        },
        '',
        `Loaded render path "${file.name}" (${parsed.samples.length} frames @ ${resolvedRes[0]}×${resolvedRes[1]}, ${parsed.fps} fps${parsed.surveyId ? `, survey ${parsed.surveyId}` : ''}) — flying to Frame 1.`,
        `Path loaded (${parsed.samples.length} frames) — flying to start`
      );
    } catch (err: any) {
      logEvent(`Render path load failed: ${err?.message || err}`, 'error');
      showToast(`Invalid path JSON: ${err?.message || 'parse error'}`, 'error');
    }
  }

  function areAllRenderSceneTilesLoaded(): boolean {
    if (!viewer?.scene) return false;
    const globe = viewer.scene.globe;
    if (globe && globe.show !== false && globe.tilesLoaded !== true) {
      return false;
    }

    if (google3DTileset && google3DTileset.show !== false && google3DTileset.tilesLoaded !== true) {
      return false;
    }

    for (const item of activeTilesets) {
      if (item.visible && item.tileset && item.tileset.show !== false && item.tileset.tilesLoaded !== true) {
        return false;
      }
    }

    const primitives = viewer.scene.primitives;
    if (primitives && typeof primitives.length === 'number') {
      for (let i = 0; i < primitives.length; i++) {
        const p = primitives.get(i);
        if (p && p.show !== false && typeof p.tilesLoaded === 'boolean' && p.tilesLoaded !== true) {
          return false;
        }
      }
    }

    return true;
  }

  function waitForRenderFrameSettled(
    timeoutMs = CAPTURE_SETTLE_TIMEOUT_MS
  ): Promise<CaptureSettleResult> {
    return waitForSceneSettle({
      timeoutMs,
      idleMs: CAPTURE_NETWORK_IDLE_MS,
      renderFrame: () => {
        viewer.scene.render();
      },
      areTilesLoaded: () => areAllRenderSceneTilesLoaded(),
      isCancelled: () => renderPathCancelled || geoBoxCaptureCancelled,
      getTilesets: () =>
        collectUniqueTilesets(viewer, [
          google3DTileset,
          ...activeTilesets.map((t) => t.tileset),
        ].filter(Boolean)),
      globe: viewer?.scene?.globe,
    });
  }

  function captureCanvasJpegBlob(canvas: HTMLCanvasElement, quality = 0.95): Promise<Blob> {
    return new Promise((resolve, reject) => {
      canvas.toBlob(
        (blob) => {
          if (blob) resolve(blob);
          else reject(new Error('Canvas JPEG capture returned null blob.'));
        },
        'image/jpeg',
        quality
      );
    });
  }

  function computeAppliedFovRad(fovyDeg: number, width: number, height: number): number {
    const fovyRad = Cesium.Math.toRadians(fovyDeg);
    const fov =
      width >= height
        ? 2 * Math.atan(Math.tan(fovyRad / 2) * (width / height))
        : fovyRad;
    return Math.max(0.01, Math.min(Math.PI - 0.01, fov));
  }

  function isImageCanvasDrawable(
    img: HTMLImageElement,
    cache: Map<string, boolean>
  ): boolean {
    const key = img.currentSrc || img.src;
    if (!key) return false;
    const cached = cache.get(key);
    if (cached !== undefined) return cached;
    if (!img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) {
      return false;
    }
    try {
      const probe = document.createElement('canvas');
      probe.width = 2;
      probe.height = 2;
      const pctx = probe.getContext('2d');
      if (!pctx) {
        cache.set(key, false);
        return false;
      }
      pctx.drawImage(img, 0, 0, 2, 2);
      probe.toDataURL();
      cache.set(key, true);
      return true;
    } catch {
      cache.set(key, false);
      return false;
    }
  }

  function compositeCreditsOntoFrame(
    ctx: CanvasRenderingContext2D,
    targetW: number,
    targetH: number,
    container: HTMLElement,
    logoSafetyCache: Map<string, boolean>
  ): { x: number; y: number; width: number; height: number } {
    const creditRoot =
      (viewer?.cesiumWidget?.creditContainer as HTMLElement | undefined) ||
      (container.querySelector('.cesium-widget-credits') as HTMLElement | null);

    const drawableLogos: HTMLImageElement[] = [];
    const textPieces: string[] = [];
    const seen = new Set<string>();
    const addText = (raw: string | null | undefined) => {
      const clean = (raw || '').replace(/\s+/g, ' ').trim();
      if (!clean) return;
      if (/^data attribution$/i.test(clean)) return;
      const key = clean.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      textPieces.push(clean);
    };

    let hasGoogleLogoDrawn = false;

    if (creditRoot) {
      const imgs = creditRoot.querySelectorAll('img');
      imgs.forEach((img) => {
        const style = window.getComputedStyle(img);
        if (style.display === 'none' || style.visibility === 'hidden') return;
        const altOrTitle = (img.alt || img.title || '').trim();
        if (isImageCanvasDrawable(img, logoSafetyCache)) {
          drawableLogos.push(img);
          if (/google/i.test(altOrTitle) || /google/i.test(img.currentSrc || img.src)) {
            hasGoogleLogoDrawn = true;
          }
        } else if (altOrTitle) {
          addText(altOrTitle);
        }
      });

      const textContainer =
        (creditRoot.querySelector('.cesium-credit-textContainer') as HTMLElement | null) || creditRoot;
      const walker = document.createTreeWalker(textContainer, NodeFilter.SHOW_TEXT);
      let node: Node | null;
      while ((node = walker.nextNode())) {
        const parentEl = node.parentElement;
        if (parentEl) {
          if (parentEl.closest('.cesium-credit-expand-link')) continue;
          const st = window.getComputedStyle(parentEl);
          if (st.display === 'none' || st.visibility === 'hidden') continue;
        }
        const val = (node.textContent || '').replace(/^\s*•\s*|\s*•\s*$/g, '').trim();
        if (val && val !== '•' && val !== '|') {
          addText(val);
        }
      }
    }

    if (google3DTileset && google3DTileset.show !== false && !hasGoogleLogoDrawn) {
      const mentionsGoogle = textPieces.some((t) => /google/i.test(t));
      if (!mentionsGoogle) {
        textPieces.unshift('Google');
      }
    }
    if (drawableLogos.length === 0 && textPieces.length === 0) {
      textPieces.push('Cesium');
    }

    const fontSize = Math.max(11, Math.round(targetH * 0.0135));
    const logoMaxH = Math.max(16, Math.round(targetH * 0.022));
    const padX = Math.max(12, Math.round(targetW * 0.012));
    const padY = Math.max(10, Math.round(targetH * 0.012));
    const innerPadX = Math.max(8, Math.round(fontSize * 0.7));
    const innerPadY = Math.max(5, Math.round(fontSize * 0.4));
    const gap = Math.max(8, Math.round(fontSize * 0.65));

    ctx.save();
    ctx.font = `600 ${fontSize}px "Plus Jakarta Sans", system-ui, -apple-system, sans-serif`;
    ctx.textBaseline = 'middle';

    const logoDims = drawableLogos.map((img) => {
      const ratio = img.naturalWidth / Math.max(1, img.naturalHeight);
      const h = logoMaxH;
      const w = Math.round(h * ratio);
      return { img, w, h };
    });

    let totalLogosW = 0;
    for (const ld of logoDims) {
      totalLogosW += ld.w + gap;
    }

    const maxTextWidth = Math.max(160, targetW - padX * 2 - innerPadX * 2 - totalLogosW);
    let attributionText = textPieces.join(' · ');
    if (attributionText && ctx.measureText(attributionText).width > maxTextWidth) {
      while (attributionText.length > 8 && ctx.measureText(`${attributionText}…`).width > maxTextWidth) {
        attributionText = attributionText.slice(0, -1);
      }
      attributionText = `${attributionText.trimEnd()}…`;
    }

    const textW = attributionText ? Math.ceil(ctx.measureText(attributionText).width) : 0;
    const contentW =
      (totalLogosW > 0 ? totalLogosW - (textW > 0 ? 0 : gap) : 0) + textW;
    const contentH = Math.max(logoDims.length > 0 ? logoMaxH : 0, Math.ceil(fontSize * 1.25));
    const boxW = contentW + innerPadX * 2;
    const boxH = contentH + innerPadY * 2;
    const boxX = padX;
    const boxY = targetH - padY - boxH;

    // Subtle translucent dark backing so Cesium & Google credits remain legible on any terrain/sky
    ctx.fillStyle = 'rgba(9, 9, 11, 0.56)';
    ctx.beginPath();
    const r = Math.min(6, Math.round(boxH * 0.22));
    ctx.roundRect(boxX, boxY, boxW, boxH, r);
    ctx.fill();

    let cursorX = boxX + innerPadX;
    const centerY = boxY + boxH / 2;

    for (const ld of logoDims) {
      ctx.drawImage(ld.img, cursorX, Math.round(centerY - ld.h / 2), ld.w, ld.h);
      cursorX += ld.w + gap;
    }

    if (attributionText) {
      ctx.shadowColor = 'rgba(0, 0, 0, 0.75)';
      ctx.shadowBlur = 3;
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = 1;
      ctx.fillStyle = 'rgba(244, 244, 245, 0.92)';
      ctx.fillText(attributionText, cursorX, centerY);
    }

    ctx.restore();
    return { x: boxX, y: boxY, width: boxW, height: boxH };
  }

  interface CaptureOverlayStateSnapshot {
    warningOverlayMode: WarningOverlayMode;
    activeMrmsOverlayMode: MrmsOverlayMode;
    mrmsLayerShow: boolean | null;
    weatherLayerShow: boolean | null;
    mapLabelsEnabled: boolean;
    stage2ImageryMode: 'off' | 'before' | 'after' | 'split' | 'usgs';
    geoBoxVisible: boolean | null;
    entityStates: Array<{ ent: any; show: boolean }>;
  }

  function getAllHelperEntities(): any[] {
    return [
      ...geoBoxEntities,
      ...geoBoxPreviewEntities,
      ...renderPathEntities,
      ...measureEntities,
      ...hailSwathEntities,
      ...osmRoofEntities,
      ...stage2InspectionEntities,
    ];
  }

  function captureOverlayStateSnapshot(): CaptureOverlayStateSnapshot {
    return {
      warningOverlayMode,
      activeMrmsOverlayMode,
      mrmsLayerShow: mrmsImageryLayer ? mrmsImageryLayer.show !== false : null,
      weatherLayerShow: weatherImageryLayer ? weatherImageryLayer.show !== false : null,
      mapLabelsEnabled,
      stage2ImageryMode,
      geoBoxVisible: geoBox ? geoBox.visible : null,
      entityStates: getAllHelperEntities().map((ent) => ({ ent, show: ent.show !== false })),
    };
  }

  function restoreOverlayStateSnapshot(snapshot: CaptureOverlayStateSnapshot | null): void {
    if (!snapshot) return;
    warningOverlayMode = snapshot.warningOverlayMode;
    activeMrmsOverlayMode = snapshot.activeMrmsOverlayMode;
    mapLabelsEnabled = snapshot.mapLabelsEnabled;
    if (geoBox && snapshot.geoBoxVisible !== null) {
      geoBox.visible = snapshot.geoBoxVisible;
    }
    for (const { ent, show } of snapshot.entityStates) {
      if (ent) ent.show = show;
    }
    setMapLabelsTemporarilyHidden(false);
    if (mrmsImageryLayer && snapshot.mrmsLayerShow !== null) {
      mrmsImageryLayer.show = snapshot.mrmsLayerShow && activeMrmsOverlayMode !== 'off';
    }
    if (weatherImageryLayer && snapshot.weatherLayerShow !== null) {
      weatherImageryLayer.show = snapshot.weatherLayerShow && activeWeatherLayer !== 'off';
    }
    if (hailSwathData) {
      renderHailSwathEntities(hailSwathData);
    }
    if (loadedOsmRoofs.length > 0) {
      renderOsmRoofFootprints();
    }
    refreshGeoBoxGraphics();
    renderLoadedPathOverlay();
  }

  function hideAllHelperGraphicsForCleanRender(): void {
    for (const ent of getAllHelperEntities()) {
      ent.show = false;
    }
    setMapLabelsTemporarilyHidden(true);
  }

  function countVisibleHelperEntities(): number {
    let visibleCount = 0;
    for (const ent of getAllHelperEntities()) {
      if (ent && ent.show !== false) {
        visibleCount += 1;
      }
    }
    for (const item of mapLabelEntities) {
      if (item?.entity && item.entity.show !== false) {
        visibleCount += 1;
      }
    }
    if (mapLabelsImageryLayer && mapLabelsImageryLayer.show !== false) {
      visibleCount += 1;
    }
    if (mrmsImageryLayer && mrmsImageryLayer.show !== false) {
      visibleCount += 1;
    }
    if (weatherImageryLayer && weatherImageryLayer.show !== false) {
      visibleCount += 1;
    }
    if (stage2BeforeLayer && stage2BeforeLayer.show !== false) {
      visibleCount += 1;
    }
    if (stage2AfterLayer && stage2AfterLayer.show !== false) {
      visibleCount += 1;
    }
    if (stage2UsgsLayer && stage2UsgsLayer.show !== false) {
      visibleCount += 1;
    }
    return visibleCount;
  }

  async function renderLoadedPathFrames(dirHandle?: any): Promise<void> {
    if (!viewer?.scene || !loadedRenderPath || isRenderingPath) return;
    if (isRecording) {
      showToast('Stop live recording before starting Render Frames.', 'error');
      return;
    }

    const path = loadedRenderPath;
    const total = path.samples.length;
    const [targetW, targetH] = path.resolution;
    const cleanRender = chkRenderClean ? chkRenderClean.checked : renderPathCleanRender;
    const container = el<HTMLDivElement>('cesium-container');
    if (!container) return;

    stopRenderPathPreview();
    isRenderingPath = true;
    renderPathCancelled = false;
    clearRenderZipParts();

    const savedOverlaySnapshot: CaptureOverlayStateSnapshot | null = cleanRender
      ? captureOverlayStateSnapshot()
      : null;
    updateRenderPathButtons();
    setFlightMode('explore');

    // Save camera, render loop, resolution settings, container/canvas styles, and HUD visibility
    const savedUseDefaultLoop = viewer.useDefaultRenderLoop;
    const savedUseBrowserRecommendedResolution = viewer.useBrowserRecommendedResolution;
    const savedResolutionScale = viewer.resolutionScale;
    const savedCameraPos = viewer.camera.position.clone();
    const savedHeading = viewer.camera.heading;
    const savedPitch = viewer.camera.pitch;
    const savedRoll = viewer.camera.roll;
    const savedFov =
      viewer.camera.frustum && typeof viewer.camera.frustum.fov === 'number'
        ? viewer.camera.frustum.fov
        : null;

    const canvas = viewer.scene.canvas as HTMLCanvasElement;
    const savedCanvasStyle = {
      width: canvas.style.width,
      height: canvas.style.height,
    };

    const savedContainerStyle = {
      position: container.style.position,
      top: container.style.top,
      left: container.style.left,
      right: container.style.right,
      bottom: container.style.bottom,
      width: container.style.width,
      height: container.style.height,
      minWidth: container.style.minWidth,
      minHeight: container.style.minHeight,
      maxWidth: container.style.maxWidth,
      maxHeight: container.style.maxHeight,
    };

    // Hide app HUD panels only — explicitly keep Cesium/Google credit container visible
    const hudElements = [
      document.querySelector('header') as HTMLElement | null,
      flightClusterGauge,
      boxDrawBanner,
      boxShapeBar,
      cardStage,
      summonGrid,
      spotlightTag,
      el<HTMLElement>('copilot-drawer'),
      flightHudBanner,
      recIndicator,
      document.querySelector('nav') as HTMLElement | null,
      el<HTMLElement>('btn-recall-hud'),
    ].filter((node): node is HTMLElement => Boolean(node));

    const savedHudDisplays = hudElements.map((node) => ({
      node,
      display: node.style.display,
    }));

    const updateProgressUI = (currentFrame: number, timeoutsCount: number, etaText: string) => {
      if (renderProgressText) {
        renderProgressText.textContent = `Rendering frame ${currentFrame} / ${total} · timeouts ${timeoutsCount} · ETA ${etaText}`;
      }
      if (renderProgressBar) {
        const pct = total > 0 ? Math.min(100, Math.round((currentFrame / total) * 100)) : 0;
        renderProgressBar.style.width = `${pct}%`;
      }
    };

    const startedAt = new Date().toISOString();
    const renderStartMs = performance.now();
    const perFrameWaitMs: number[] = [];
    const settledBy: SettleReason[] = [];
    const perFrameFovRad: number[] = [];
    const perFrameFovDeg: number[] = [];
    const perFrameSplatCount: number[] = [];
    const perViewTileStats: ViewTileStatsSnapshot[] = [];
    const helperEntitiesVisibleAtCapture: number[] = [];
    let googleCacheSnapshot: CaptureTilesetCacheSnapshot | null = null;
    let anyOverlaySplats = false;
    const chunkEntries: ZipEntryInput[] = [];
    let partIndex = 1;
    let chunkStartFrame = 1;
    let renderedFrames = 0;
    let timeouts = 0;
    const timedOutFrames: string[] = [];
    let abortedWithError = false;

    const flushZipPart = (frameEnd: number, includeLogBytes?: Uint8Array<ArrayBuffer>) => {
      if (includeLogBytes) {
        chunkEntries.push({
          name: 'render-log.json',
          data: includeLogBytes,
        });
      }
      if (chunkEntries.length === 0) return;
      const partName = `render_part${String(partIndex).padStart(2, '0')}.zip`;
      const partBlob = buildStoreZipBlob(chunkEntries);
      renderZipParts.push({
        url: URL.createObjectURL(partBlob),
        name: partName,
        frameStart: chunkStartFrame,
        frameEnd,
        sizeBytes: partBlob.size,
      });
      // Release all raw frame buffers immediately after packing this part
      chunkEntries.length = 0;
      logEvent(
        `Packed ${partName} (frames ${chunkStartFrame}–${frameEnd}, ${formatFileSizeMb(partBlob.size)}).`,
        'info'
      );
      partIndex += 1;
      chunkStartFrame = frameEnd + 1;
      renderZipPartsUI();
    };

    try {
      googleCacheSnapshot = applyCaptureGoogleTilesetCache(google3DTileset);
      if (cleanRender) {
        cleanRenderActive = true;
        hideAllHelperGraphicsForCleanRender();
        viewer.dataSourceDisplay?.update?.(viewer.clock.currentTime);
      }

      // Hide app HUD panels and show floating progress/cancel bar (keep Cesium/Google credits visible)
      for (const { node } of savedHudDisplays) {
        node.style.display = 'none';
      }
      if (renderProgressOverlay) {
        renderProgressOverlay.classList.remove('hidden');
        renderProgressOverlay.classList.add('flex');
      }
      updateProgressUI(0, 0, '--:--');

      // Force output pixels to exact render.resolution regardless of devicePixelRatio
      const dpr = window.devicePixelRatio || 1;
      viewer.useDefaultRenderLoop = false;
      viewer.useBrowserRecommendedResolution = false;
      viewer.resolutionScale = 1 / dpr;

      container.style.position = 'fixed';
      container.style.top = '0px';
      container.style.left = '0px';
      container.style.right = 'auto';
      container.style.bottom = 'auto';
      container.style.width = `${targetW}px`;
      container.style.height = `${targetH}px`;
      container.style.minWidth = `${targetW}px`;
      container.style.minHeight = `${targetH}px`;
      container.style.maxWidth = 'none';
      container.style.maxHeight = 'none';
      viewer.resize();

      // Wait one animation frame for DOM layout & Cesium canvas resize to take effect
      await new Promise<void>((r) => window.requestAnimationFrame(() => r()));
      viewer.resize();

      // Explicitly pin canvas CSS and backing store dimensions to eliminate fractional DPR rounding drift
      canvas.style.width = `${targetW}px`;
      canvas.style.height = `${targetH}px`;
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }

      if (viewer.camera.frustum && typeof viewer.camera.frustum.aspectRatio === 'number') {
        viewer.camera.frustum.aspectRatio = targetW / targetH;
      }

      // Assert exact output pixel dimensions before frame 1; abort with a clear error if mismatched
      const gl = viewer.scene?.context?._gl as WebGLRenderingContext | WebGL2RenderingContext | undefined;
      const drawingW = gl ? gl.drawingBufferWidth : canvas.width;
      const drawingH = gl ? gl.drawingBufferHeight : canvas.height;
      if (
        canvas.width !== targetW ||
        canvas.height !== targetH ||
        drawingW !== targetW ||
        drawingH !== targetH
      ) {
        throw new Error(
          `Canvas resolution mismatch before frame 1: expected ${targetW}×${targetH}, got canvas ${canvas.width}×${canvas.height} (WebGL buffer ${drawingW}×${drawingH}, dpr=${dpr}). Aborting render.`
        );
      }

      // Reusable 1:1 offscreen 2D canvas for compositing Cesium/Google attribution onto captured frames
      const outputCanvas = document.createElement('canvas');
      outputCanvas.width = targetW;
      outputCanvas.height = targetH;
      const outputCtx = outputCanvas.getContext('2d');
      const logoSafetyCache = new Map<string, boolean>();

      const modeLabel = dirHandle ? 'folder' : `zip parts (${RENDER_ZIP_PART_FRAMES}f/part)`;
      logEvent(
        `Starting offline render (${total} frames @ ${targetW}×${targetH}, ${path.fps} fps, ${modeLabel})...`,
        'info'
      );

      for (let i = 0; i < total; i++) {
        if (renderPathCancelled) break;
        const s = path.samples[i];
        const frameNum = String(i + 1).padStart(5, '0');
        const frameFileName = `frame_${frameNum}.jpg`;

        const avgMs = i > 0 ? (performance.now() - renderStartMs) / i : NaN;
        const etaBefore = Number.isFinite(avgMs) ? formatEtaSeconds(((total - i) * avgMs) / 1000) : '--:--';
        updateProgressUI(i + 1, timeouts, etaBefore);

        const placeFrameCamera = () => {
          // Exact camera placement: no flyTo, no animation
          viewer.camera.setView({
            destination: Cesium.Cartesian3.fromDegrees(s.lon, s.lat, s.height),
            orientation: {
              heading: Cesium.Math.toRadians(s.heading),
              pitch: Cesium.Math.toRadians(s.pitch),
              roll: Cesium.Math.toRadians(s.roll),
            },
          });

          if (viewer.camera.frustum && typeof viewer.camera.frustum.aspectRatio === 'number') {
            viewer.camera.frustum.aspectRatio = targetW / targetH;
          }

          // Cesium PerspectiveFrustum.fovy is read-only; set frustum.fov instead
          if (
            typeof s.fovyDeg === 'number' &&
            Number.isFinite(s.fovyDeg) &&
            s.fovyDeg > 1 &&
            s.fovyDeg < 175 &&
            viewer.camera.frustum &&
            typeof viewer.camera.frustum.fov === 'number'
          ) {
            viewer.camera.frustum.fov = computeAppliedFovRad(s.fovyDeg, targetW, targetH);
          }
        };

        const settle = await settleViewWithRetry({
          placeCamera: placeFrameCamera,
          waitForSettle: (timeoutMs) => waitForRenderFrameSettled(timeoutMs),
          isCancelled: () => renderPathCancelled,
        });
        if (settle.cancelled || renderPathCancelled) break;
        if (settle.timedOut) {
          timeouts += 1;
          timedOutFrames.push(frameFileName);
        }

        const appliedFov =
          viewer.camera.frustum && typeof viewer.camera.frustum.fov === 'number'
            ? Number(viewer.camera.frustum.fov)
            : NaN;

        perFrameWaitMs.push(settle.waitMs);
        settledBy.push(settle.settledBy);
        perFrameFovRad.push(Number.isFinite(appliedFov) ? Number(appliedFov.toFixed(6)) : 0);
        perFrameFovDeg.push(
          Number.isFinite(appliedFov) ? Number(Cesium.Math.toDegrees(appliedFov).toFixed(3)) : 0
        );

        // Re-hide every helper entity + map labels right before capture when Clean render is ON,
        // flush EntityVisualizer updates so Cesium hides entity primitives even with useDefaultRenderLoop = false,
        // then render the scene once and capture.
        if (cleanRender) {
          hideAllHelperGraphicsForCleanRender();
        }
        helperEntitiesVisibleAtCapture.push(countVisibleHelperEntities());

        // Final render immediately before reading WebGL backbuffer, then sync overlay splat canvas
        viewer.dataSourceDisplay?.update?.(viewer.clock.currentTime);
        viewer.scene.render();
        perViewTileStats.push(
          readCaptureTilesetStats(
            viewer,
            [google3DTileset, ...activeTilesets.map((t) => t.tileset)].filter(Boolean)
          )
        );
        const overlayCanvas = splatOverlay?.renderForCapture(viewer, targetW, targetH) ?? null;
        const overlayStats = splatOverlay?.getActiveSplatStats();
        const frameSplatCount =
          overlayCanvas && overlayStats?.hasVisibleSplat ? overlayStats.splatCount : 0;
        if (frameSplatCount > 0) anyOverlaySplats = true;
        perFrameSplatCount.push(frameSplatCount);

        let jpegBlob: Blob;
        if (outputCtx) {
          outputCtx.clearRect(0, 0, targetW, targetH);
          outputCtx.drawImage(canvas, 0, 0, targetW, targetH);
          if (overlayCanvas && overlayCanvas !== canvas) {
            try {
              outputCtx.drawImage(overlayCanvas, 0, 0, targetW, targetH);
            } catch {
              // Ignore transient overlay draw issues
            }
          }
          compositeCreditsOntoFrame(outputCtx, targetW, targetH, container, logoSafetyCache);
          try {
            jpegBlob = await captureCanvasJpegBlob(outputCanvas, 0.95);
          } catch {
            jpegBlob = await captureCanvasJpegBlob(canvas, 0.95);
          }
        } else {
          jpegBlob = await captureCanvasJpegBlob(canvas, 0.95);
        }

        if (dirHandle) {
          // Stream each frame straight to disk without holding blobs in memory
          const fileHandle = await dirHandle.getFileHandle(frameFileName, { create: true });
          const writable = await fileHandle.createWritable();
          await writable.write(jpegBlob);
          await writable.close();
        } else {
          const jpegBytes = new Uint8Array(await jpegBlob.arrayBuffer());
          chunkEntries.push({
            name: frameFileName,
            data: jpegBytes,
          });
          // Flush a zip part every 300 frames and release raw frame buffers
          if (chunkEntries.length >= RENDER_ZIP_PART_FRAMES && i < total - 1) {
            flushZipPart(i + 1);
          }
        }

        renderedFrames += 1;

        const avgAfterMs = (performance.now() - renderStartMs) / renderedFrames;
        const remainingFrames = total - renderedFrames;
        const etaAfter = remainingFrames > 0 ? formatEtaSeconds((remainingFrames * avgAfterMs) / 1000) : '00:00';
        updateProgressUI(renderedFrames, timeouts, etaAfter);
      }
    } catch (err: any) {
      abortedWithError = true;
      chunkEntries.length = 0;
      logEvent(`Render Path error: ${err?.message || err}`, 'error');
      showToast(`Render aborted: ${err?.message || 'unknown error'}`, 'error');
    } finally {
      // Restore canvas & container dimensions, pixel scale, render loop, camera, and HUD panels
      canvas.style.width = savedCanvasStyle.width;
      canvas.style.height = savedCanvasStyle.height;

      container.style.position = savedContainerStyle.position;
      container.style.top = savedContainerStyle.top;
      container.style.left = savedContainerStyle.left;
      container.style.right = savedContainerStyle.right;
      container.style.bottom = savedContainerStyle.bottom;
      container.style.width = savedContainerStyle.width;
      container.style.height = savedContainerStyle.height;
      container.style.minWidth = savedContainerStyle.minWidth;
      container.style.minHeight = savedContainerStyle.minHeight;
      container.style.maxWidth = savedContainerStyle.maxWidth;
      container.style.maxHeight = savedContainerStyle.maxHeight;

      viewer.useBrowserRecommendedResolution = savedUseBrowserRecommendedResolution;
      viewer.resolutionScale = savedResolutionScale;
      viewer.resize();

      viewer.camera.setView({
        destination: savedCameraPos,
        orientation: {
          heading: savedHeading,
          pitch: savedPitch,
          roll: savedRoll,
        },
      });
      if (savedFov !== null && viewer.camera.frustum && typeof viewer.camera.frustum.fov === 'number') {
        viewer.camera.frustum.fov = savedFov;
      }

      restoreCaptureGoogleTilesetCache(googleCacheSnapshot);
      cleanRenderActive = false;
      if (cleanRender) {
        restoreOverlayStateSnapshot(savedOverlaySnapshot);
      }

      viewer.dataSourceDisplay?.update?.(viewer.clock.currentTime);
      viewer.useDefaultRenderLoop = savedUseDefaultLoop;
      viewer.scene.render();

      for (const { node, display } of savedHudDisplays) {
        node.style.display = display;
      }
      if (renderProgressOverlay) {
        renderProgressOverlay.classList.add('hidden');
        renderProgressOverlay.classList.remove('flex');
      }
      isRenderingPath = false;
    }

    if (abortedWithError) {
      updateRenderPathButtons();
      return;
    }

    if (renderPathCancelled) {
      chunkEntries.length = 0;
      updateRenderPathButtons();
      logEvent(`Render cancelled after ${renderedFrames} / ${total} frames.`, 'warn');
      showToast('Render cancelled.');
      return;
    }

    if (renderedFrames > 0) {
      const finishedAt = new Date().toISOString();
      const firstFovRad = perFrameFovRad.length > 0 ? perFrameFovRad[0] : null;
      const firstFovDeg = perFrameFovDeg.length > 0 ? perFrameFovDeg[0] : null;
      const maxOverlaySplatCount = perFrameSplatCount.reduce((m, n) => (n > m ? n : m), 0);
      const renderLog = {
        frameCount: renderedFrames,
        fps: path.fps,
        resolution: [targetW, targetH] as [number, number],
        cleanRender,
        helperEntitiesVisibleAtCapture,
        timeouts,
        timedOutFrames,
        settledBy,
        fovRad: firstFovRad,
        fovDeg: firstFovDeg,
        perFrameFovRad,
        perFrameFovDeg,
        perFrameWaitMs,
        perViewTileStats,
        overlaySplats: anyOverlaySplats,
        overlaySplatCount: maxOverlaySplatCount,
        perFrameSplatCount,
        startedAt,
        finishedAt,
        outputMode: dirHandle ? 'folder' : 'zip-parts',
      };
      const logJson = JSON.stringify(renderLog, null, 2);
      const timeoutWarning = formatTimeoutWarningToast(timedOutFrames.length, 'frame');

      if (dirHandle) {
        try {
          const logHandle = await dirHandle.getFileHandle('render-log.json', { create: true });
          const writable = await logHandle.createWritable();
          await writable.write(logJson);
          await writable.close();
        } catch (err: any) {
          logEvent(`Failed to write render-log.json to folder: ${err?.message || err}`, 'error');
        }
        updateRenderPathButtons();
        if (renderPathStatusEl) {
          renderPathStatusEl.textContent = `Saved · ${renderedFrames}f · ${timeouts} timeout${timeouts === 1 ? '' : 's'}`;
          renderPathStatusEl.className = 'font-mono text-emerald-300 tabular-nums truncate max-w-[170px]';
        }
        logEvent(
          `Render complete: ${renderedFrames} frames, ${timeouts} timeouts.`,
          timeouts > 0 ? 'warn' : 'ok'
        );
        showToast(`Render complete (${renderedFrames} frames saved to folder).`);
        if (timeoutWarning) showToast(timeoutWarning, 'warn');
      } else {
        const logBytes = new TextEncoder().encode(logJson);
        const logBuf = new Uint8Array(new ArrayBuffer(logBytes.byteLength));
        logBuf.set(logBytes);
        flushZipPart(renderedFrames, logBuf);
        updateRenderPathButtons();
        if (renderPathStatusEl) {
          const partsLabel = renderZipParts.length > 1 ? ` · ${renderZipParts.length} parts` : '';
          renderPathStatusEl.textContent = `Ready · ${renderedFrames}f${partsLabel} · ${timeouts}t`;
          renderPathStatusEl.className = 'font-mono text-emerald-300 tabular-nums truncate max-w-[170px]';
        }
        logEvent(
          `Render complete: ${renderedFrames} frames, ${timeouts} timeouts.`,
          timeouts > 0 ? 'warn' : 'ok'
        );
        showToast(
          renderZipParts.length > 1
            ? `Render complete (${renderedFrames} frames in ${renderZipParts.length} zip parts).`
            : `Render complete (${renderedFrames} frames). Click Download Render.`
        );
        if (timeoutWarning) showToast(timeoutWarning, 'warn');
      }
    } else {
      updateRenderPathButtons();
    }
  }

  let isCapturingSnapshot = false;

  async function capturePngSnapshot(): Promise<boolean> {
    if (!viewer || !viewer.scene || isCapturingSnapshot || isCapturingGeoBox || isRenderingPath) {
      return false;
    }
    isCapturingSnapshot = true;
    const savedUseDefaultLoop = viewer.useDefaultRenderLoop;
    const snapshotCameraPos = viewer.camera.position.clone();
    const snapshotHeading = viewer.camera.heading;
    const snapshotPitch = viewer.camera.pitch;
    const snapshotRoll = viewer.camera.roll;

    let googleCacheSnapshot: CaptureTilesetCacheSnapshot | null = null;

    try {
      googleCacheSnapshot = applyCaptureGoogleTilesetCache(google3DTileset);
      viewer.useDefaultRenderLoop = false;

      const settle = await settleViewWithRetry({
        placeCamera: () => {
          viewer.camera.setView({
            destination: snapshotCameraPos,
            orientation: {
              heading: snapshotHeading,
              pitch: snapshotPitch,
              roll: snapshotRoll,
            },
          });
        },
        waitForSettle: (timeoutMs) => waitForRenderFrameSettled(timeoutMs),
      });

      const container = document.getElementById('cesium-container') as HTMLElement | null;
      const cesiumCanvas = viewer.scene.canvas as HTMLCanvasElement;
      const targetW = cesiumCanvas.width || 1280;
      const targetH = cesiumCanvas.height || 720;

      viewer.scene.render();
      const overlayCanvas = splatOverlay?.renderForCapture(viewer, targetW, targetH) ?? null;

      let dataUrl: string;
      const outCanvas = document.createElement('canvas');
      outCanvas.width = targetW;
      outCanvas.height = targetH;
      const outCtx = outCanvas.getContext('2d');
      if (outCtx) {
        outCtx.clearRect(0, 0, targetW, targetH);
        outCtx.drawImage(cesiumCanvas, 0, 0, targetW, targetH);
        if (overlayCanvas && overlayCanvas !== cesiumCanvas) {
          try {
            outCtx.drawImage(overlayCanvas, 0, 0, targetW, targetH);
          } catch {
            // Ignore transient overlay draw errors
          }
        }
        if (container) {
          compositeCreditsOntoFrame(outCtx, targetW, targetH, container, new Map<string, boolean>());
        }
        try {
          dataUrl = outCanvas.toDataURL('image/png');
        } catch {
          dataUrl = cesiumCanvas.toDataURL('image/png');
        }
      } else {
        dataUrl = cesiumCanvas.toDataURL('image/png');
      }

      const a = document.createElement('a');
      const siteTitle = (el<HTMLInputElement>('input-site-title')?.value || 'nodrone-view')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-');
      a.href = dataUrl;
      a.download = `${siteTitle}-${Date.now()}.png`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      if (settle.timedOut) {
        const warningMsg = formatTimeoutWarningToast(1, 'snapshot');
        logEvent('Exported viewport snapshot (PNG) after settle timeout and retry.', 'warn');
        showToast('Snapshot PNG downloaded.');
        if (warningMsg) showToast(warningMsg, 'warn');
      } else {
        logEvent('Exported high-resolution viewport snapshot (PNG).', 'ok');
        showToast('Snapshot PNG downloaded.');
      }
      return true;
    } catch (err: any) {
      logEvent(`Snapshot failed: ${err?.message || err}`, 'error');
      showToast('Snapshot blocked by cross-origin imagery.', 'error');
      return false;
    } finally {
      restoreCaptureGoogleTilesetCache(googleCacheSnapshot);
      viewer.useDefaultRenderLoop = savedUseDefaultLoop;
      if (savedUseDefaultLoop) {
        viewer.scene.render();
      }
      isCapturingSnapshot = false;
    }
  }

  // 3D Surface Measurement Tools
  function clearMeasurements(): void {
    if (viewer && viewer.entities) {
      measureEntities.forEach((ent) => viewer.entities.remove(ent));
    }
    measureEntities = [];
    measurePositions = [];
    setMeasureMode('off');
    const readout = el<HTMLDivElement>('measure-readout');
    if (readout) readout.classList.add('hidden');
  }

  function computeLocalPlanarAreaSqMeters(positions: any[]): number {
    if (positions.length < 3) return 0;
    const origin = positions[0];
    const enu = Cesium.Transforms.eastNorthUpToFixedFrame(origin);
    const invEnu = Cesium.Matrix4.inverse(enu, new Cesium.Matrix4());

    const pts2d = positions.map((p) => {
      const local = Cesium.Matrix4.multiplyByPoint(invEnu, p, new Cesium.Cartesian3());
      return { x: local.x, y: local.y };
    });

    let sum = 0;
    for (let i = 0; i < pts2d.length; i++) {
      const a = pts2d[i];
      const b = pts2d[(i + 1) % pts2d.length];
      sum += a.x * b.y - b.x * a.y;
    }
    return Math.abs(sum) * 0.5;
  }

  function updateMeasurementGraphics(): void {
    if (!viewer) return;
    measureEntities.forEach((ent) => viewer.entities.remove(ent));
    measureEntities = [];

    measurePositions.forEach((pos) => {
      measureEntities.push(
        viewer.entities.add({
          position: pos,
          point: {
            pixelSize: 7,
            color: Cesium.Color.fromCssColorString('#818cf8'),
            outlineColor: Cesium.Color.WHITE,
            outlineWidth: 2,
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          },
        })
      );
    });

    const primaryEl = el<HTMLDivElement>('measure-primary');
    const secondaryEl = el<HTMLDivElement>('measure-secondary');
    const readout = el<HTMLDivElement>('measure-readout');
    if (readout) readout.classList.remove('hidden');

    if (measureMode === 'distance') {
      if (measurePositions.length >= 2) {
        measureEntities.push(
          viewer.entities.add({
            polyline: {
              positions: measurePositions,
              width: 3,
              material: Cesium.Color.fromCssColorString('#818cf8'),
              depthFailMaterial: Cesium.Color.fromCssColorString('#818cf8').withAlpha(0.5),
            },
          })
        );
        let totalMeters = 0;
        for (let i = 1; i < measurePositions.length; i++) {
          totalMeters += Cesium.Cartesian3.distance(measurePositions[i - 1], measurePositions[i]);
        }
        const totalFeet = totalMeters * 3.28084;
        if (primaryEl) primaryEl.textContent = `${totalMeters.toFixed(2)} m  (${totalFeet.toFixed(1)} ft)`;
        if (secondaryEl) secondaryEl.textContent = `${measurePositions.length} vertices · Right-click to finish`;
      } else {
        if (primaryEl) primaryEl.textContent = 'Select next point...';
        if (secondaryEl) secondaryEl.textContent = 'Click 2+ points on the 3D globe or tileset.';
      }
    } else if (measureMode === 'area') {
      if (measurePositions.length >= 3) {
        measureEntities.push(
          viewer.entities.add({
            polygon: {
              hierarchy: new Cesium.PolygonHierarchy(measurePositions),
              material: Cesium.Color.fromCssColorString('#6366f1').withAlpha(0.32),
              outline: true,
              outlineColor: Cesium.Color.fromCssColorString('#a5b4fc'),
              perPositionHeight: true,
            },
          })
        );
        const sqMeters = computeLocalPlanarAreaSqMeters(measurePositions);
        const sqFeet = sqMeters * 10.7639;
        if (primaryEl) {
          primaryEl.textContent = `${sqMeters.toFixed(1)} m²  (${Math.round(sqFeet).toLocaleString()} sq ft)`;
        }
        if (secondaryEl) secondaryEl.textContent = `${measurePositions.length} corners · Right-click to finish`;
      } else {
        if (primaryEl) primaryEl.textContent = `Select ${3 - measurePositions.length} more point(s)...`;
        if (secondaryEl) secondaryEl.textContent = 'Click 3+ corners on a roof, site, or terrain.';
      }
    }
  }

  function setMeasureMode(mode: MeasureMode): void {
    measureMode = mode;
    const statusEl = el<HTMLSpanElement>('measure-status');
    const btnDist = el<HTMLButtonElement>('btn-measure-distance');
    const btnArea = el<HTMLButtonElement>('btn-measure-area');

    if (statusEl) {
      statusEl.textContent = mode === 'off' ? 'Idle' : mode === 'distance' ? 'Distance' : 'Area';
      statusEl.className =
        mode === 'off' ? 'text-[10px] font-mono text-slate-400' : 'text-[10px] font-mono text-[#e7cb88]';
    }

    if (btnDist) btnDist.setAttribute('data-active', String(mode === 'distance'));
    if (btnArea) btnArea.setAttribute('data-active', String(mode === 'area'));

    if (measureHandler) {
      measureHandler.destroy();
      measureHandler = null;
    }

    if (mode !== 'off' && viewer) {
      measurePositions = [];
      measureHandler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas);
      measureHandler.setInputAction((click: any) => {
        let cartesian = viewer.scene.pickPositionSupported
          ? viewer.scene.pickPosition(click.position)
          : undefined;
        if (!Cesium.defined(cartesian)) {
          const ray = viewer.camera.getPickRay(click.position);
          cartesian =
            (ray ? viewer.scene.globe.pick(ray, viewer.scene) : undefined) ||
            viewer.camera.pickEllipsoid(click.position);
        }
        if (Cesium.defined(cartesian)) {
          measurePositions.push(cartesian);
          updateMeasurementGraphics();
        }
      }, Cesium.ScreenSpaceEventType.LEFT_CLICK);

      measureHandler.setInputAction(() => {
        setMeasureMode('off');
        logEvent('3D measurement locked.', 'ok');
      }, Cesium.ScreenSpaceEventType.RIGHT_CLICK);

      const readout = el<HTMLDivElement>('measure-readout');
      const primaryEl = el<HTMLDivElement>('measure-primary');
      const secondaryEl = el<HTMLDivElement>('measure-secondary');
      if (readout) readout.classList.remove('hidden');
      if (primaryEl) primaryEl.textContent = mode === 'distance' ? 'Click start point...' : 'Click first corner...';
      if (secondaryEl) secondaryEl.textContent = 'Left-click points on the 3D scene · Right-click to finish.';
      logEvent(`3D ${mode} measurement tool active.`, 'info');
    }
  }

  // =========================================================================
  // Geo-Coordinate Draw Box & Splat Studio Multi-Angle Capture Engine
  // =========================================================================

  function pickGeoSurfacePoint(windowPos: any): { lat: number; lon: number; height: number } | null {
    if (!viewer) return null;
    let cartesian = viewer.scene.pickPositionSupported
      ? viewer.scene.pickPosition(windowPos)
      : undefined;
    if (!Cesium.defined(cartesian)) {
      const ray = viewer.camera.getPickRay(windowPos);
      cartesian =
        (ray ? viewer.scene.globe.pick(ray, viewer.scene) : undefined) ||
        viewer.camera.pickEllipsoid(windowPos);
    }
    if (!Cesium.defined(cartesian)) return null;
    const carto = Cesium.Cartographic.fromCartesian(cartesian);
    if (!carto) return null;
    return {
      lat: Cesium.Math.toDegrees(carto.latitude),
      lon: Cesium.Math.toDegrees(carto.longitude),
      height: Number.isFinite(carto.height) ? carto.height : 0,
    };
  }

  function computeGeoBoxMetrics(box: GeoDrawBoxState): GeoDrawBoxSnapshot {
    const centerLat = (box.south + box.north) * 0.5;
    const centerLon = (box.west + box.east) * 0.5;
    const baseEllipsoidalMeters = box.surfaceBaseMeters + box.baseOffsetMeters;
    const origin = {
      lat: round7(centerLat),
      lon: round7(centerLon),
      alt: baseEllipsoidalMeters,
    };
    const swEnu = wgs84ToEnuEllipsoidal(box.south, box.west, baseEllipsoidalMeters, origin);
    const neEnu = wgs84ToEnuEllipsoidal(box.north, box.east, baseEllipsoidalMeters, origin);
    const widthMeters = Math.max(0.1, Math.abs(neEnu[0] - swEnu[0]));
    const depthMeters = Math.max(0.1, Math.abs(neEnu[1] - swEnu[1]));
    const ceilingEllipsoidalMeters = baseEllipsoidalMeters + box.heightMeters;
    return {
      name: box.name.trim() || 'Site Asset Mesh',
      south: Number(box.south.toFixed(6)),
      north: Number(box.north.toFixed(6)),
      west: Number(box.west.toFixed(6)),
      east: Number(box.east.toFixed(6)),
      centerLat: Number(centerLat.toFixed(6)),
      centerLon: Number(centerLon.toFixed(6)),
      baseEllipsoidalMeters: Number(baseEllipsoidalMeters.toFixed(2)),
      baseOffsetMeters: Number(box.baseOffsetMeters.toFixed(2)),
      heightMeters: Number(box.heightMeters.toFixed(2)),
      ceilingEllipsoidalMeters: Number(ceilingEllipsoidalMeters.toFixed(2)),
      widthMeters: Number(widthMeters.toFixed(2)),
      depthMeters: Number(depthMeters.toFixed(2)),
      areaSqMeters: Number((widthMeters * depthMeters).toFixed(1)),
      captureViews: geoBoxCaptureViews,
      visible: box.visible,
    };
  }

  function clearGeoBoxEntities(list: any[]): void {
    if (viewer?.entities) {
      list.forEach((ent) => viewer.entities.remove(ent));
    }
    list.length = 0;
  }

  function syncGeoBoxUI(): void {
    const statusEl = el<HTMLSpanElement>('box-status');
    const dimEl = el<HTMLDivElement>('box-dim-readout');
    const areaEl = el<HTMLDivElement>('box-area-readout');
    const altEl = el<HTMLDivElement>('box-alt-readout');
    const centerEl = el<HTMLDivElement>('box-center-readout');
    const inpSouth = el<HTMLInputElement>('input-box-south');
    const inpNorth = el<HTMLInputElement>('input-box-north');
    const inpWest = el<HTMLInputElement>('input-box-west');
    const inpEast = el<HTMLInputElement>('input-box-east');
    const inpName = el<HTMLInputElement>('input-box-name');
    const sliderBase = el<HTMLInputElement>('slider-box-base');
    const sliderHeight = el<HTMLInputElement>('slider-box-height');
    const valBase = el<HTMLSpanElement>('val-box-base');
    const valHeight = el<HTMLSpanElement>('val-box-height');
    const btnDraw = el<HTMLButtonElement>('btn-box-draw');
    const btnVis = el<HTMLButtonElement>('btn-box-visible');
    const btnFrame = el<HTMLButtonElement>('btn-box-frame');
    const btnClear = el<HTMLButtonElement>('btn-box-clear');
    const btnBundle = el<HTMLButtonElement>('btn-box-capture-bundle');
    const btnToRenderPath = el<HTMLButtonElement>('btn-box-to-render-path');
    const btnJson = el<HTMLButtonElement>('btn-box-export-json');
    const btnGeoJson = el<HTMLButtonElement>('btn-box-export-geojson');
    const btnCopy = el<HTMLButtonElement>('btn-box-copy-coords');
    const valViews = el<HTMLSpanElement>('val-box-views');

    if (valViews) valViews.textContent = getOrbitPresetSummary(geoBoxCaptureViews);
    document.querySelectorAll<HTMLButtonElement>('.box-views-btn').forEach((btn) => {
      const v = Number(btn.dataset.boxViews || 12);
      btn.setAttribute('data-active', String(v === geoBoxCaptureViews));
    });

    if (btnDraw) {
      btnDraw.setAttribute('data-active', String(geoBoxDrawing));
      btnDraw.textContent = geoBoxDrawing ? 'Drawing…' : 'Draw on Globe';
    }

    const hasBox = geoBox !== null;
    const btnShapeMode = el<HTMLButtonElement>('btn-box-shape-mode');
    const btnStripCapture = el<HTMLButtonElement>('btn-box-strip-capture');
    [btnShapeMode, btnVis, btnFrame, btnClear, btnToRenderPath, btnJson, btnGeoJson, btnCopy].forEach((b) => {
      if (b) b.disabled = !hasBox;
    });
    const captureDisabled = !hasBox || isCapturingGeoBox || isRenderingPath || isRecording;
    if (btnBundle) {
      btnBundle.disabled = captureDisabled;
    }
    if (btnStripCapture) {
      btnStripCapture.disabled = captureDisabled;
    }
    const chkTrainingMode = el<HTMLInputElement>('chk-box-training-mode');
    if (chkTrainingMode) {
      chkTrainingMode.disabled = isCapturingGeoBox;
    }
    const selectTrainingSSE = el<HTMLSelectElement>('select-box-training-sse');
    if (selectTrainingSSE) {
      selectTrainingSSE.disabled = isCapturingGeoBox || !geoBoxTrainingMode;
    }
    const chkHeldOut = el<HTMLInputElement>('chk-box-heldout');
    if (chkHeldOut) {
      chkHeldOut.disabled = isCapturingGeoBox;
    }

    if (!geoBox) {
      if (statusEl) {
        statusEl.textContent = geoBoxDrawing ? 'Picking corners…' : 'No box';
        statusEl.className = geoBoxDrawing
          ? 'text-[11px] font-mono text-[#e7cb88] truncate'
          : 'text-[11px] font-mono text-slate-400 truncate';
      }
      if (dimEl) dimEl.textContent = '-- × -- m';
      if (areaEl) areaEl.textContent = '-- m²';
      if (altEl) altEl.textContent = '-- → -- m';
      if (centerEl) centerEl.textContent = '--°, --°';
      if (boxShapeDims) boxShapeDims.textContent = '-- × -- × -- m';
      if (inpSouth && document.activeElement !== inpSouth) inpSouth.value = '';
      if (inpNorth && document.activeElement !== inpNorth) inpNorth.value = '';
      if (inpWest && document.activeElement !== inpWest) inpWest.value = '';
      if (inpEast && document.activeElement !== inpEast) inpEast.value = '';
      if (btnVis) {
        btnVis.textContent = 'Visible';
        btnVis.setAttribute('data-active', 'true');
      }
      syncBoxShapeBarVisibility();
      syncStage2RoofCaptureUI();
      return;
    }

    const m = computeGeoBoxMetrics(geoBox);
    if (statusEl) {
      statusEl.textContent = geoBoxDrawing ? 'Redrawing…' : 'Locked';
      statusEl.className = 'text-[11px] font-mono text-emerald-300 truncate';
    }
    if (dimEl) dimEl.textContent = `${m.widthMeters.toFixed(1)} × ${m.depthMeters.toFixed(1)} m`;
    if (areaEl) {
      const sqFt = Math.round(m.areaSqMeters * 10.7639);
      areaEl.textContent = `${Math.round(m.areaSqMeters).toLocaleString()} m² · ${sqFt.toLocaleString()} ft²`;
    }
    if (altEl) {
      altEl.textContent = `${Math.round(m.baseEllipsoidalMeters)} → ${Math.round(m.ceilingEllipsoidalMeters)} m`;
    }
    if (centerEl) centerEl.textContent = `${m.centerLat.toFixed(5)}°, ${m.centerLon.toFixed(5)}°`;
    if (boxShapeDims) {
      boxShapeDims.textContent = `${m.widthMeters.toFixed(0)} × ${m.depthMeters.toFixed(0)} × ${m.heightMeters.toFixed(0)} m`;
    }

    if (inpSouth && document.activeElement !== inpSouth) inpSouth.value = m.south.toFixed(6);
    if (inpNorth && document.activeElement !== inpNorth) inpNorth.value = m.north.toFixed(6);
    if (inpWest && document.activeElement !== inpWest) inpWest.value = m.west.toFixed(6);
    if (inpEast && document.activeElement !== inpEast) inpEast.value = m.east.toFixed(6);
    if (inpName && document.activeElement !== inpName) inpName.value = geoBox.name;
    if (sliderBase) sliderBase.value = String(Math.round(geoBox.baseOffsetMeters));
    if (sliderHeight) sliderHeight.value = String(Math.round(geoBox.heightMeters));
    if (valBase) {
      valBase.textContent = `${geoBox.baseOffsetMeters >= 0 ? '+' : ''}${Math.round(geoBox.baseOffsetMeters)} m`;
    }
    if (valHeight) valHeight.textContent = `${Math.round(geoBox.heightMeters)} m`;
    if (btnVis) {
      btnVis.textContent = geoBox.visible ? 'Visible' : 'Hidden';
      btnVis.setAttribute('data-active', String(geoBox.visible));
    }
    syncBoxShapeBarVisibility();
    syncStage2RoofCaptureUI();
  }

  function syncBoxShapeBarVisibility(): void {
    const shouldShow =
      geoBox !== null &&
      !geoBoxDrawing &&
      !isCapturingGeoBox &&
      !isRenderingPath &&
      hudMode === 'rail' &&
      activeCard === null;
    if (boxShapeBar) {
      boxShapeBar.classList.toggle('hidden', !shouldShow);
    }
    document.body.setAttribute('data-box-strip', String(shouldShow));
  }

  function refreshGeoBoxGraphics(): void {
    clearGeoBoxEntities(geoBoxPreviewEntities);
    if (!geoBox) {
      clearGeoBoxEntities(geoBoxEntities);
      syncGeoBoxUI();
      notifyUiStateChanged();
      return;
    }
    const m = computeGeoBoxMetrics(geoBox);
    renderGeoBoxVolume(
      viewer,
      Cesium,
      geoBox.south,
      geoBox.north,
      geoBox.west,
      geoBox.east,
      m.baseEllipsoidalMeters,
      m.ceilingEllipsoidalMeters,
      geoBoxEntities,
      {
        interactive: true,
        show: geoBox.visible,
        labelText: `${m.widthMeters.toFixed(0)}m × ${m.depthMeters.toFixed(0)}m × ${m.heightMeters.toFixed(0)}m`,
      }
    );
    syncGeoBoxUI();
    ensureGeoBoxDragHandler();
    notifyUiStateChanged();
  }

  function destroyGeoBoxDragHandler(): void {
    if (geoBoxDragHandler) {
      geoBoxDragHandler.destroy();
      geoBoxDragHandler = null;
    }
    geoBoxDraggingCorner = null;
    document.body.setAttribute('data-box-dragging', 'false');
  }

  function ensureGeoBoxDragHandler(): void {
    if (!viewer || !geoBox || geoBoxDragHandler) return;
    geoBoxDragHandler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas);

    geoBoxDragHandler.setInputAction((evt: any) => {
      if (geoBoxDrawing || measureMode !== 'off' || !geoBox || !geoBox.visible) return;
      const picked = viewer.scene.pick(evt.position);
      const ent = picked?.id;
      const handle = ent?.properties?.geoBoxCorner?.getValue?.();
      if (
        handle === 'sw' ||
        handle === 'se' ||
        handle === 'ne' ||
        handle === 'nw' ||
        handle === 'top' ||
        handle === 'base'
      ) {
        geoBoxDraggingCorner = handle;
        document.body.setAttribute('data-box-dragging', 'true');
        if (activeCard !== null) setActiveCard(null);
        viewer.scene.screenSpaceCameraController.enableRotate = false;
        viewer.scene.screenSpaceCameraController.enableTranslate = false;
        viewer.scene.screenSpaceCameraController.enableZoom = false;

        if (handle === 'top' || handle === 'base') {
          geoBoxDragStartY = evt.position.y;
          geoBoxDragStartHeight = geoBox.heightMeters;
          geoBoxDragStartBaseOffset = geoBox.baseOffsetMeters;
          const m = computeGeoBoxMetrics(geoBox);
          const handleAlt = handle === 'top' ? m.ceilingEllipsoidalMeters : m.baseEllipsoidalMeters;
          const handlePos = Cesium.Cartesian3.fromDegrees(m.centerLon, m.centerLat, handleAlt);
          const dist = Cesium.Cartesian3.distance(viewer.camera.position, handlePos);
          const fov =
            typeof viewer.camera.frustum?.fovy === 'number'
              ? viewer.camera.frustum.fovy
              : Cesium.Math.toRadians(45);
          const canvasH = Math.max(200, viewer.scene.canvas.clientHeight || 720);
          geoBoxVerticalMetersPerPx = Math.max(
            0.04,
            Math.min(8.0, (2 * dist * Math.tan(fov * 0.5)) / canvasH)
          );
          viewer.scene.canvas.style.cursor = 'ns-resize';
        } else {
          viewer.scene.canvas.style.cursor = 'grabbing';
        }
      }
    }, Cesium.ScreenSpaceEventType.LEFT_DOWN);

    geoBoxDragHandler.setInputAction((movement: any) => {
      if (!geoBox) return;

      // Hover cursor affordance when not actively dragging
      if (!geoBoxDraggingCorner) {
        if (geoBoxDrawing || measureMode !== 'off' || !geoBox.visible) return;
        const picked = viewer.scene.pick(movement.endPosition);
        const handle = picked?.id?.properties?.geoBoxCorner?.getValue?.();
        if (handle === 'top' || handle === 'base') {
          viewer.scene.canvas.style.cursor = 'ns-resize';
        } else if (handle === 'sw' || handle === 'se' || handle === 'ne' || handle === 'nw') {
          viewer.scene.canvas.style.cursor = 'grab';
        } else if (viewer.scene.canvas.style.cursor === 'grab' || viewer.scene.canvas.style.cursor === 'ns-resize') {
          viewer.scene.canvas.style.cursor = '';
        }
        return;
      }

      // Vertical drag for TOP ceiling height or BASE elevation offset
      if (geoBoxDraggingCorner === 'top') {
        const deltaMeters = (geoBoxDragStartY - movement.endPosition.y) * geoBoxVerticalMetersPerPx;
        geoBox.heightMeters = Math.max(4, Math.min(500, Math.round((geoBoxDragStartHeight + deltaMeters) * 2) / 2));
        refreshGeoBoxGraphics();
        return;
      }
      if (geoBoxDraggingCorner === 'base') {
        const deltaMeters = (geoBoxDragStartY - movement.endPosition.y) * geoBoxVerticalMetersPerPx;
        geoBox.baseOffsetMeters = Math.max(
          -50,
          Math.min(250, Math.round((geoBoxDragStartBaseOffset + deltaMeters) * 2) / 2)
        );
        refreshGeoBoxGraphics();
        return;
      }

      // Horizontal XY drag for SW/SE/NE/NW footprint corners
      const pt = pickGeoSurfacePoint(movement.endPosition);
      if (!pt) return;
      const minSpan = 0.00002;
      if (geoBoxDraggingCorner === 'sw') {
        geoBox.south = Math.min(pt.lat, geoBox.north - minSpan);
        geoBox.west = Math.min(pt.lon, geoBox.east - minSpan);
      } else if (geoBoxDraggingCorner === 'se') {
        geoBox.south = Math.min(pt.lat, geoBox.north - minSpan);
        geoBox.east = Math.max(pt.lon, geoBox.west + minSpan);
      } else if (geoBoxDraggingCorner === 'ne') {
        geoBox.north = Math.max(pt.lat, geoBox.south + minSpan);
        geoBox.east = Math.max(pt.lon, geoBox.west + minSpan);
      } else if (geoBoxDraggingCorner === 'nw') {
        geoBox.north = Math.max(pt.lat, geoBox.south + minSpan);
        geoBox.west = Math.min(pt.lon, geoBox.east - minSpan);
      }
      refreshGeoBoxGraphics();
    }, Cesium.ScreenSpaceEventType.MOUSE_MOVE);

    geoBoxDragHandler.setInputAction(() => {
      if (!geoBoxDraggingCorner) return;
      const dragged = geoBoxDraggingCorner;
      geoBoxDraggingCorner = null;
      document.body.setAttribute('data-box-dragging', 'false');
      viewer.scene.screenSpaceCameraController.enableRotate = true;
      viewer.scene.screenSpaceCameraController.enableTranslate = true;
      viewer.scene.screenSpaceCameraController.enableZoom = true;
      viewer.scene.canvas.style.cursor = '';
      if (geoBox && (dragged === 'top' || dragged === 'base')) {
        const m = computeGeoBoxMetrics(geoBox);
        logEvent(
          `Geo-Box vertical envelope updated: base ${m.baseEllipsoidalMeters.toFixed(1)}m → ceiling ${m.ceilingEllipsoidalMeters.toFixed(1)}m (height ${m.heightMeters.toFixed(1)}m).`,
          'ok'
        );
      } else {
        logEvent('Geo-Box corner bounds updated.', 'ok');
      }
    }, Cesium.ScreenSpaceEventType.LEFT_UP);
  }

  function setGeoBoxDrawing(active: boolean): void {
    geoBoxDrawing = active;
    geoBoxAnchor = null;
    clearGeoBoxEntities(geoBoxPreviewEntities);

    if (geoBoxDrawHandler) {
      geoBoxDrawHandler.destroy();
      geoBoxDrawHandler = null;
    }

    if (!active) {
      document.body.setAttribute('data-box-drawing', 'false');
      if (boxDrawBanner) boxDrawBanner.classList.add('hidden');
      if (viewer?.scene?.canvas) viewer.scene.canvas.style.cursor = '';
      syncGeoBoxUI();
      return;
    }

    if (!viewer) {
      geoBoxDrawing = false;
      document.body.setAttribute('data-box-drawing', 'false');
      return;
    }

    if (measureMode !== 'off') setMeasureMode('off');
    if (flightMode !== 'explore') setFlightMode('explore');

    // Tuck active card out of the way so the user has an unobstructed globe while picking corners
    setActiveCard(null);
    document.body.setAttribute('data-box-drawing', 'true');
    if (boxDrawBanner) boxDrawBanner.classList.remove('hidden');
    if (boxDrawBannerText) boxDrawBannerText.textContent = 'Click corner 1 on the 3D globe or tileset';
    viewer.scene.canvas.style.cursor = 'crosshair';
    syncBoxShapeBarVisibility();

    geoBoxDrawHandler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas);

    geoBoxDrawHandler.setInputAction((click: any) => {
      const pt = pickGeoSurfacePoint(click.position);
      if (!pt) {
        showToast('Aim over the 3D globe or tileset to pick a corner.', 'error');
        return;
      }

      if (!geoBoxAnchor) {
        geoBoxAnchor = pt;
        if (boxDrawBannerText) {
          boxDrawBannerText.textContent = 'Move pointer and click corner 2 to lock capture box';
        }
        // Drop initial corner pin immediately
        clearGeoBoxEntities(geoBoxPreviewEntities);
        geoBoxPreviewEntities.push(
          viewer.entities.add({
            position: Cesium.Cartesian3.fromDegrees(pt.lon, pt.lat, pt.height + 1),
            point: {
              pixelSize: 9,
              color: Cesium.Color.fromCssColorString('#f3dc9f'),
              outlineColor: Cesium.Color.BLACK,
              outlineWidth: 2,
              disableDepthTestDistance: Number.POSITIVE_INFINITY,
            },
          })
        );
        return;
      }

      // Corner 2 clicked — finalize 3D Draw Box
      let south = Math.min(geoBoxAnchor.lat, pt.lat);
      let north = Math.max(geoBoxAnchor.lat, pt.lat);
      let west = Math.min(geoBoxAnchor.lon, pt.lon);
      let east = Math.max(geoBoxAnchor.lon, pt.lon);

      // Guarantee a sensible minimum footprint (~10m) if user double-clicked the same spot
      if (north - south < 0.00008) {
        const mid = (south + north) * 0.5;
        south = mid - 0.00018;
        north = mid + 0.00018;
      }
      if (east - west < 0.00008) {
        const mid = (west + east) * 0.5;
        west = mid - 0.00022;
        east = mid + 0.00022;
      }

      const nameInput = el<HTMLInputElement>('input-box-name')?.value?.trim() || 'Site Asset Mesh';
      const baseSlider = Number(el<HTMLInputElement>('slider-box-base')?.value ?? 0);
      const heightSlider = Number(el<HTMLInputElement>('slider-box-height')?.value ?? 25);
      const baseSurface = Math.min(geoBoxAnchor.height, pt.height);
      const approxOrigin = { lat: round7((south + north) * 0.5), lon: round7((west + east) * 0.5), alt: baseSurface };
      const swEnu = wgs84ToEnuEllipsoidal(south, west, baseSurface, approxOrigin);
      const neEnu = wgs84ToEnuEllipsoidal(north, east, baseSurface, approxOrigin);
      const maxSpan = Math.max(Math.abs(neEnu[0] - swEnu[0]), Math.abs(neEnu[1] - swEnu[1]));
      const smartHeight =
        heightSlider === 25
          ? Math.max(10, Math.min(80, Math.round(maxSpan * 0.45)))
          : Math.max(4, Math.min(500, heightSlider));

      geoBox = {
        name: nameInput,
        south,
        north,
        west,
        east,
        surfaceBaseMeters: Number.isFinite(baseSurface) ? baseSurface : 0,
        baseOffsetMeters: Number.isFinite(baseSlider) ? baseSlider : 0,
        heightMeters: Number.isFinite(smartHeight) ? smartHeight : 25,
        visible: true,
      };

      setGeoBoxDrawing(false);
      refreshGeoBoxGraphics();
      const m = computeGeoBoxMetrics(geoBox);
      showToast(
        `Geo-Box locked (${m.widthMeters.toFixed(0)}×${m.depthMeters.toFixed(0)}×${m.heightMeters.toFixed(0)}m) — drag corners or ↕ TOP/BASE`
      );
      logEvent(
        `Geo-Box locked (${m.widthMeters.toFixed(1)}×${m.depthMeters.toFixed(1)}×${m.heightMeters.toFixed(1)}m @ ${m.centerLat.toFixed(5)}°, ${m.centerLon.toFixed(5)}°).`,
        'ok'
      );
    }, Cesium.ScreenSpaceEventType.LEFT_CLICK);

    geoBoxDrawHandler.setInputAction((movement: any) => {
      if (!geoBoxAnchor) return;
      const pt = pickGeoSurfacePoint(movement.endPosition);
      if (!pt) return;
      const south = Math.min(geoBoxAnchor.lat, pt.lat);
      const north = Math.max(geoBoxAnchor.lat, pt.lat);
      const west = Math.min(geoBoxAnchor.lon, pt.lon);
      const east = Math.max(geoBoxAnchor.lon, pt.lon);
      if (north - south < 0.000005 || east - west < 0.000005) return;
      const baseOffset = Number(el<HTMLInputElement>('slider-box-base')?.value ?? 0);
      const boxHeight = Number(el<HTMLInputElement>('slider-box-height')?.value ?? 25);
      const baseAlt = Math.min(geoBoxAnchor.height, pt.height) + (Number.isFinite(baseOffset) ? baseOffset : 0);
      renderGeoBoxVolume(viewer, Cesium, south, north, west, east, baseAlt, baseAlt + boxHeight, geoBoxPreviewEntities, {
        interactive: false,
        show: true,
      });
    }, Cesium.ScreenSpaceEventType.MOUSE_MOVE);

    geoBoxDrawHandler.setInputAction(() => {
      setGeoBoxDrawing(false);
      setActiveCard('box');
      showToast('Geo-Box drawing canceled.');
    }, Cesium.ScreenSpaceEventType.RIGHT_CLICK);

    syncGeoBoxUI();
  }

  function dropGeoBoxAtView(options?: {
    name?: string;
    centerLat?: number;
    centerLon?: number;
    widthMeters?: number;
    depthMeters?: number;
    south?: number;
    north?: number;
    west?: number;
    east?: number;
    heightMeters?: number;
    baseOffsetMeters?: number;
    frame?: boolean;
  }): GeoDrawBoxSnapshot | null {
    if (!viewer) return null;
    setGeoBoxDrawing(false);

    let centerLat = options?.centerLat;
    let centerLon = options?.centerLon;
    let surfaceHeight = 0;

    if (
      typeof options?.south === 'number' &&
      typeof options?.north === 'number' &&
      typeof options?.west === 'number' &&
      typeof options?.east === 'number' &&
      Number.isFinite(options.south) &&
      Number.isFinite(options.north) &&
      Number.isFinite(options.west) &&
      Number.isFinite(options.east)
    ) {
      const south = Math.min(options.south, options.north);
      const north = Math.max(options.south, options.north);
      const west = Math.min(options.west, options.east);
      const east = Math.max(options.west, options.east);
      const carto = viewer.camera?.positionCartographic;
      surfaceHeight = carto ? Math.max(0, Math.min(carto.height - 80, 0)) : 0;
      geoBox = {
        name: options.name?.trim() || el<HTMLInputElement>('input-box-name')?.value?.trim() || 'Site Asset Mesh',
        south,
        north,
        west,
        east,
        surfaceBaseMeters: surfaceHeight,
        baseOffsetMeters:
          typeof options.baseOffsetMeters === 'number' && Number.isFinite(options.baseOffsetMeters)
            ? Math.max(-50, Math.min(250, options.baseOffsetMeters))
            : 0,
        heightMeters:
          typeof options.heightMeters === 'number' && Number.isFinite(options.heightMeters)
            ? Math.max(10, Math.min(500, options.heightMeters))
            : 60,
        visible: true,
      };
      refreshGeoBoxGraphics();
      if (options.frame) frameGeoBox();
      return computeGeoBoxMetrics(geoBox);
    }

    if (centerLat === undefined || centerLon === undefined || !Number.isFinite(centerLat) || !Number.isFinite(centerLon)) {
      // Raycast center of the viewport
      const canvas = viewer.scene.canvas;
      const centerPx = new Cesium.Cartesian2(canvas.clientWidth * 0.5, canvas.clientHeight * 0.5);
      const picked = pickGeoSurfacePoint(centerPx);
      if (picked) {
        centerLat = picked.lat;
        centerLon = picked.lon;
        surfaceHeight = picked.height;
      } else if (viewer.camera?.positionCartographic) {
        centerLat = Cesium.Math.toDegrees(viewer.camera.positionCartographic.latitude);
        centerLon = Cesium.Math.toDegrees(viewer.camera.positionCartographic.longitude);
        surfaceHeight = 0;
      } else {
        return null;
      }
    }

    // Scale default box footprint intelligently based on current camera altitude when width/depth not explicitly provided
    const camAlt = viewer.camera?.positionCartographic?.height ?? 350;
    const autoSpan = Math.max(40, Math.min(320, Math.round((camAlt * 0.28) / 10) * 10));
    const widthM =
      typeof options?.widthMeters === 'number' && Number.isFinite(options.widthMeters)
        ? Math.max(5, Math.min(5000, options.widthMeters))
        : autoSpan;
    const depthM =
      typeof options?.depthMeters === 'number' && Number.isFinite(options.depthMeters)
        ? Math.max(5, Math.min(5000, options.depthMeters))
        : autoSpan;

    const latRad = Cesium.Math.toRadians(centerLat);
    const dLat = (depthM * 0.5) / 111132.92;
    const dLon = (widthM * 0.5) / Math.max(1e-3, 111412.84 * Math.cos(latRad));

    geoBox = {
      name: options?.name?.trim() || el<HTMLInputElement>('input-box-name')?.value?.trim() || 'Site Asset Mesh',
      south: centerLat - dLat,
      north: centerLat + dLat,
      west: centerLon - dLon,
      east: centerLon + dLon,
      surfaceBaseMeters: surfaceHeight,
      baseOffsetMeters:
        typeof options?.baseOffsetMeters === 'number' && Number.isFinite(options.baseOffsetMeters)
          ? Math.max(-50, Math.min(250, options.baseOffsetMeters))
          : 0,
      heightMeters:
        typeof options?.heightMeters === 'number' && Number.isFinite(options.heightMeters)
          ? Math.max(10, Math.min(500, options.heightMeters))
          : Math.max(25, Math.min(180, Math.round(Math.max(widthM, depthM) * 0.55))),
      visible: true,
    };

    refreshGeoBoxGraphics();
    if (options?.frame) frameGeoBox();
    const m = computeGeoBoxMetrics(geoBox);
    showToast(`Geo-Box dropped (${m.widthMeters.toFixed(0)}m × ${m.depthMeters.toFixed(0)}m × ${m.heightMeters.toFixed(0)}m)`);
    logEvent(`Geo-Box created at ${m.centerLat.toFixed(5)}°, ${m.centerLon.toFixed(5)}° (${m.widthMeters.toFixed(0)}×${m.depthMeters.toFixed(0)}m).`, 'ok');
    return m;
  }

  function clearGeoBox(): void {
    setGeoBoxDrawing(false);
    destroyGeoBoxDragHandler();
    clearGeoBoxEntities(geoBoxEntities);
    clearGeoBoxEntities(geoBoxPreviewEntities);
    geoBox = null;
    syncGeoBoxUI();
    notifyUiStateChanged();
    logEvent('Geo-Coordinate Draw Box cleared.', 'info');
  }

  function frameGeoBox(): void {
    if (!viewer || !geoBox) return;
    const m = computeGeoBoxMetrics(geoBox);
    const centerMidAlt = m.baseEllipsoidalMeters + m.heightMeters * 0.5;
    const radius = Math.sqrt(
      Math.pow(m.widthMeters * 0.5, 2) +
        Math.pow(m.depthMeters * 0.5, 2) +
        Math.pow(m.heightMeters * 0.5, 2)
    );
    const range = Math.max(60, radius * 2.8);
    const centerCartesian = Cesium.Cartesian3.fromDegrees(m.centerLon, m.centerLat, centerMidAlt);
    const bs = new Cesium.BoundingSphere(centerCartesian, Math.max(10, radius));
    viewer.camera.flyToBoundingSphere(bs, {
      offset: new Cesium.HeadingPitchRange(
        Cesium.Math.toRadians(35),
        Cesium.Math.toRadians(-32),
        range
      ),
      duration: 1.2,
    });
  }

  function buildGeoBoxGeoJson(box: GeoDrawBoxState): Record<string, unknown> {
    const m = computeGeoBoxMetrics(box);
    return {
      type: 'FeatureCollection',
      properties: {
        source: 'NoDRONE',
        quotable: false,
        provenance: 'observed_guide_internal',
      },
      features: [
        {
          type: 'Feature',
          properties: {
            name: m.name,
            source: 'NoDRONE',
            quotable: false,
            provenance: 'observed_guide_internal',
            baseEllipsoidalMeters: m.baseEllipsoidalMeters,
            ceilingEllipsoidalMeters: m.ceilingEllipsoidalMeters,
            heightMeters: m.heightMeters,
            widthMeters: m.widthMeters,
            depthMeters: m.depthMeters,
            areaSqMeters: m.areaSqMeters,
          },
          geometry: {
            type: 'Polygon',
            coordinates: [
              [
                [m.west, m.south, m.baseEllipsoidalMeters],
                [m.east, m.south, m.baseEllipsoidalMeters],
                [m.east, m.north, m.baseEllipsoidalMeters],
                [m.west, m.north, m.baseEllipsoidalMeters],
                [m.west, m.south, m.baseEllipsoidalMeters],
              ],
            ],
          },
        },
      ],
    };
  }

  // ============================================================================
  // Stage 1: Live NOAA/IEM Hail Swath + Independent Warning/MRMS + OSM Auto-Snap
  // ============================================================================

  function clearEntityArray(list: any[]): void {
    if (!viewer) {
      list.length = 0;
      return;
    }
    for (const ent of list) {
      try {
        viewer.entities.remove(ent);
      } catch {
        // ignore if already removed
      }
    }
    list.length = 0;
  }

  function formatHeightSourceBadge(
    heightMeters: number,
    source?: BuildingHeightSource,
    levels?: number | null
  ): string {
    if (source === 'scene-3d-sampled') return `${heightMeters}m (3D sampled)`;
    if (source === 'osm-height') return `${heightMeters}m (OSM height)`;
    if (source === 'osm-levels') {
      return `Est. ${heightMeters}m (${levels ?? '?'} levels)`;
    }
    return `Est. ${heightMeters}m (default)`;
  }

  function formatStormAssociationBadge(roof: ClassifiedRoofFootprint): string {
    if (roof.stormAssociationType === 'warning-polygon') {
      return `${roof.maxHailInches !== null ? `${roof.maxHailInches.toFixed(2)}" ` : ''}warning polygon`;
    }
    if (roof.stormAssociationType === 'report-proximity') {
      const distStr =
        roof.nearestReportMeters !== null ? ` (${roof.nearestReportMeters}m)` : '';
      return `${roof.maxHailInches !== null ? `${roof.maxHailInches.toFixed(2)}" ` : ''}report proximity${distStr}`;
    }
    return 'Outside storm swath';
  }

  function renderMrmsMetaPanel(
    mode: MrmsOverlayMode,
    probeStatus?: {
      checking?: boolean;
      available?: boolean;
      requestedUtc?: string | null;
      resolvedUtc?: string | null;
      snapped?: boolean;
      unavailableReason?: string | null;
    }
  ): void {
    const metaBox = el<HTMLElement>('hail-mrms-meta-box');
    const productEl = el<HTMLElement>('hail-mrms-product-label');
    const tsEl = el<HTMLElement>('hail-mrms-timestamps');
    const legendEl = el<HTMLElement>('hail-mrms-legend');
    const provEl = el<HTMLElement>('hail-mrms-provenance');
    const unavailEl = el<HTMLElement>('hail-mrms-unavailable');

    if (!metaBox) return;
    if (mode === 'off') {
      metaBox.classList.add('hidden');
      if (unavailEl) {
        unavailEl.classList.add('hidden');
        unavailEl.textContent = '';
      }
      return;
    }

    const spec = MRMS_PRODUCT_SPECS[mode];
    metaBox.classList.remove('hidden');

    if (productEl) {
      productEl.textContent = `${spec.fullName} (${spec.units})`;
    }
    if (provEl) {
      provEl.textContent = spec.provenance;
    }
    if (legendEl) {
      legendEl.textContent = '';
      const unitPrefix = document.createElement('span');
      unitPrefix.className = 'text-slate-400';
      unitPrefix.textContent = `Legend (${spec.units}):`;
      legendEl.appendChild(unitPrefix);
      for (const stop of spec.legend) {
        const item = document.createElement('span');
        item.className = 'inline-flex items-center gap-1';
        const swatch = document.createElement('span');
        swatch.className = 'inline-block w-2.5 h-2 rounded-[2px]';
        swatch.style.backgroundColor = stop.color;
        const lbl = document.createElement('span');
        lbl.textContent = stop.label;
        item.appendChild(swatch);
        item.appendChild(lbl);
        legendEl.appendChild(item);
      }
    }

    const reqText = probeStatus?.requestedUtc || 'live';
    const dataText = probeStatus?.resolvedUtc || 'live';
    if (tsEl) {
      if (probeStatus?.checking) {
        tsEl.textContent = `Req: ${reqText} · Checking ${dataText}…`;
      } else if (probeStatus?.snapped && reqText !== dataText) {
        tsEl.textContent = `Req: ${reqText} → Data: ${dataText}`;
      } else {
        tsEl.textContent = `Req: ${reqText} · Data: ${dataText}`;
      }
    }

    if (unavailEl) {
      if (probeStatus && probeStatus.checking !== true && probeStatus.available === false) {
        unavailEl.classList.remove('hidden');
        unavailEl.textContent = `MRMS imagery unavailable: ${probeStatus.unavailableReason || 'No archive imagery returned by IEM for this product/timestamp.'}`;
      } else {
        unavailEl.classList.add('hidden');
        unavailEl.textContent = '';
      }
    }
  }

  function getActiveMrmsResolutionForMode(mode: MrmsProductKey): {
    requestedUtc: string;
    resolvedUtc: string;
    resolvedTimestamp12: string | null;
    snapped: boolean;
    archiveEligible: boolean;
    unavailableReason: string | null;
  } {
    const selectedSwath = hailSwathData?.swaths.find((s) => s.id === selectedSwathId) ?? null;
    const requestedIso =
      selectedSwath?.beginUtc ||
      hailSwathData?.mrmsRequestedUtc ||
      null;

    if (!requestedIso) {
      return {
        requestedUtc: 'live',
        resolvedUtc: 'live',
        resolvedTimestamp12: null,
        snapped: false,
        archiveEligible: true,
        unavailableReason: null,
      };
    }

    const res = resolveMrmsTimestampForProduct(mode, requestedIso);
    return {
      requestedUtc: res.requestedUtc || requestedIso,
      resolvedUtc: res.resolvedUtc || 'live',
      resolvedTimestamp12: res.resolvedTimestamp12,
      snapped: res.snapped,
      archiveEligible: res.archiveEligible,
      unavailableReason: res.unavailableReason,
    };
  }

  function setMrmsOverlayLayer(mode: MrmsOverlayMode, silent = false): void {
    activeMrmsOverlayMode = mode;
    mrmsAvailabilityGeneration += 1;
    const gen = mrmsAvailabilityGeneration;

    if (viewer && mrmsImageryLayer) {
      try {
        viewer.imageryLayers.remove(mrmsImageryLayer, true);
      } catch {
        // ignore if already removed
      }
      mrmsImageryLayer = null;
    }

    document.querySelectorAll<HTMLButtonElement>('.hail-mrms-btn').forEach((btn) => {
      btn.setAttribute('data-active', String(btn.dataset.mrmsMode === mode));
    });

    if (mode === 'off' || !viewer) {
      lastMrmsStatus = null;
      renderMrmsMetaPanel('off');
      if (!silent) logEvent('MRMS raster overlay disabled.', 'info');
      return;
    }

    const spec = MRMS_PRODUCT_SPECS[mode];
    const resolved = getActiveMrmsResolutionForMode(mode);

    if (!resolved.archiveEligible) {
      lastMrmsStatus = {
        available: false,
        requestedUtc: resolved.requestedUtc,
        resolvedUtc: resolved.resolvedUtc,
        unavailableReason: resolved.unavailableReason,
      };
      renderMrmsMetaPanel(mode, {
        checking: false,
        available: false,
        requestedUtc: resolved.requestedUtc,
        resolvedUtc: resolved.resolvedUtc,
        snapped: resolved.snapped,
        unavailableReason: resolved.unavailableReason,
      });
      if (!silent) {
        showToast(`MRMS ${spec.shortLabel} unavailable: ${resolved.unavailableReason}`, 'warn');
        logEvent(`MRMS ${spec.shortLabel} unavailable: ${resolved.unavailableReason}`, 'warn');
      }
      return;
    }

    const tsParam = resolved.resolvedTimestamp12 || 'live';
    const tsQuery = tsParam !== 'live' ? `?ts=${encodeURIComponent(tsParam)}` : '';
    const provider = new Cesium.UrlTemplateImageryProvider({
      url: `/api/hail/mesh-tile/${mode}/{z}/{x}/{y}.png${tsQuery}`,
      maximumLevel: 12,
      credit: `${spec.fullName} (${spec.units}) · NOAA NCEP / Iowa Environmental Mesonet`,
    });
    mrmsImageryLayer = viewer.imageryLayers.addImageryProvider(provider);
    mrmsImageryLayer.alpha = mrmsOverlayOpacity;
    mrmsImageryLayer.show = !mapLabelsTempHidden && !cleanRenderActive;

    renderMrmsMetaPanel(mode, {
      checking: true,
      requestedUtc: resolved.requestedUtc,
      resolvedUtc: resolved.resolvedUtc,
      snapped: resolved.snapped,
    });

    // Probe actual IEM tile availability at current storm/camera location so missing imagery is surfaced explicitly
    const selectedSwath = hailSwathData?.swaths.find((s) => s.id === selectedSwathId) ?? null;
    const camCarto = viewer.camera.positionCartographic;
    const probeLat =
      selectedSwath?.center.lat ??
      hailSwathData?.reports[0]?.lat ??
      (camCarto ? Cesium.Math.toDegrees(camCarto.latitude) : 35.0);
    const probeLon =
      selectedSwath?.center.lon ??
      hailSwathData?.reports[0]?.lon ??
      (camCarto ? Cesium.Math.toDegrees(camCarto.longitude) : -90.0);

    const statusQs = new URLSearchParams({
      layer: mode,
      ts: resolved.requestedUtc,
      lat: probeLat.toFixed(4),
      lon: probeLon.toFixed(4),
    });

    void fetch(`/api/hail/mrms-status?${statusQs.toString()}`)
      .then((r) => r.json().then((body) => ({ ok: r.ok, body })))
      .then(({ body }) => {
        if (gen !== mrmsAvailabilityGeneration || activeMrmsOverlayMode !== mode) return;
        const available = Boolean(body?.available);
        lastMrmsStatus = {
          available,
          requestedUtc: body?.requestedUtc ?? resolved.requestedUtc,
          resolvedUtc: body?.resolvedUtc ?? resolved.resolvedUtc,
          unavailableReason: body?.unavailableReason ?? null,
        };
        renderMrmsMetaPanel(mode, {
          checking: false,
          available,
          requestedUtc: lastMrmsStatus.requestedUtc,
          resolvedUtc: lastMrmsStatus.resolvedUtc,
          snapped: Boolean(body?.snapped ?? resolved.snapped),
          unavailableReason: lastMrmsStatus.unavailableReason,
        });
        if (!available) {
          logEvent(
            `MRMS ${spec.shortLabel} imagery unavailable for ${lastMrmsStatus.resolvedUtc || tsParam}: ${lastMrmsStatus.unavailableReason || 'upstream missing'}`,
            'warn'
          );
          if (!silent) {
            showToast(
              `MRMS ${spec.shortLabel} unavailable for ${lastMrmsStatus.resolvedUtc || tsParam}.`,
              'warn'
            );
          }
        }
      })
      .catch(() => {
        if (gen !== mrmsAvailabilityGeneration || activeMrmsOverlayMode !== mode) return;
        lastMrmsStatus = {
          available: false,
          requestedUtc: resolved.requestedUtc,
          resolvedUtc: resolved.resolvedUtc,
          unavailableReason: 'Could not verify IEM MRMS tile availability.',
        };
        renderMrmsMetaPanel(mode, {
          checking: false,
          available: false,
          requestedUtc: resolved.requestedUtc,
          resolvedUtc: resolved.resolvedUtc,
          snapped: resolved.snapped,
          unavailableReason: lastMrmsStatus.unavailableReason,
        });
      });

    if (!silent) {
      logEvent(
        `Enabled ${spec.fullName} (${spec.units}) — req ${resolved.requestedUtc}, data ${resolved.resolvedUtc}.`,
        'ok'
      );
    }
  }

  function setWarningOverlayMode(mode: WarningOverlayMode, silent = false): void {
    warningOverlayMode = mode;
    document.querySelectorAll<HTMLButtonElement>('.hail-warning-mode-btn').forEach((btn) => {
      btn.setAttribute('data-active', String(btn.dataset.warningMode === mode));
    });
    if (hailSwathData) {
      renderHailSwathEntities(hailSwathData);
    }
    if (!silent) {
      const label =
        mode === 'off' ? 'Off' : mode === 'outline' ? 'Outline Only' : 'Subtle Fill';
      logEvent(`Warning polygon overlay mode set to ${label}.`, 'info');
    }
  }

  function selectSwathWarning(swathId: string | null, opts?: { flyTo?: boolean }): void {
    selectedSwathId = swathId;
    const tagEl = el<HTMLElement>('hail-selected-warning-tag');
    const selected = hailSwathData?.swaths.find((s) => s.id === swathId) ?? null;
    if (tagEl) {
      tagEl.textContent = selected ? selected.label : 'No warning selected';
    }
    if (hailSwathData) {
      renderHailSwathEntities(hailSwathData);
      renderHailEventsList(hailSwathData);
    }
    if (activeMrmsOverlayMode !== 'off') {
      setMrmsOverlayLayer(activeMrmsOverlayMode, true);
    }
    if (selected && opts?.flyTo) {
      flyToHailTarget(selected.center.lat, selected.center.lon, 1500);
      showToast(`Selected ${selected.label} — zoom in & click "Load OSM Roofs"`);
    }
  }

  function renderOsmCoverageFeedback(state: {
    loading?: boolean;
    error?: string | null;
  } = {}): void {
    const box = el<HTMLElement>('osm-roofs-feedback');
    const mainEl = el<HTMLElement>('osm-roofs-feedback-main');
    const subEl = el<HTMLElement>('osm-roofs-feedback-sub');
    const retryBtn = el<HTMLButtonElement>('btn-hail-retry-roofs');
    if (!box || !mainEl || !subEl) return;

    if (state.loading) {
      box.classList.remove('hidden');
      box.classList.remove('border', 'border-red-400/40', 'border-amber-400/40');
      mainEl.className = 'text-sky-200';
      mainEl.textContent = 'Loading OpenStreetMap building footprints in bounded neighborhood…';
      subEl.textContent = 'Querying Overpass mirrors with bounded timeout and failover.';
      if (retryBtn) retryBtn.classList.add('hidden');
      return;
    }

    if (state.error) {
      box.classList.remove('hidden');
      box.classList.remove('border-amber-400/40');
      box.classList.add('border', 'border-red-400/40');
      mainEl.className = 'text-red-300';
      mainEl.textContent = `OSM footprint load failed: ${state.error}`;
      subEl.textContent = 'Click "Retry OSM Load" or zoom closer to query a smaller neighborhood.';
      if (retryBtn) retryBtn.classList.remove('hidden');
      return;
    }

    if (!lastOsmQueryMeta) {
      box.classList.add('hidden');
      if (retryBtn) retryBtn.classList.add('hidden');
      return;
    }

    box.classList.remove('hidden');
    box.classList.remove('border', 'border-red-400/40', 'border-amber-400/40');
    if (retryBtn) retryBtn.classList.add('hidden');

    const m = lastOsmQueryMeta;
    const inSwathCount = loadedOsmRoofs.filter((r) => r.inHailSwath).length;
    if (m.truncated) {
      box.classList.add('border', 'border-amber-400/40');
      mainEl.className = 'text-amber-200';
      mainEl.textContent = `TRUNCATED: Loaded ${m.loadedCount} of ${m.totalWaysReturned} footprints (server cap ${m.capLimit}) · ${inSwathCount} in storm`;
    } else {
      mainEl.className = 'text-slate-200';
      mainEl.textContent = `Loaded ${m.loadedCount} footprints (cap ${m.capLimit}, not truncated) · ${inSwathCount} in storm`;
    }
    subEl.textContent = `Queried ${m.queriedAreaSqKm.toFixed(2)} km² (${m.queriedWidthMeters}×${m.queriedHeightMeters}m) via ${m.mirror} (${m.durationMs}ms) · Batching uses loaded footprints only.`;
  }

  function syncRoofQueueUI(): void {
    const batchSwathBtn = el<HTMLButtonElement>('btn-hail-batch-swath');
    const batchAllBtn = el<HTMLButtonElement>('btn-hail-batch-all');
    const queueActiveBtn = el<HTMLButtonElement>('btn-hail-queue-active');
    const exportBtn = el<HTMLButtonElement>('btn-hail-export-queue');
    const queueBar = el<HTMLElement>('hail-roof-queue-bar');
    const queueTitle = el<HTMLElement>('hail-roof-queue-title');
    const queueMeta = el<HTMLElement>('hail-roof-queue-meta');
    const queueCounter = el<HTMLElement>('hail-roof-queue-counter');

    const inSwathCount = loadedOsmRoofs.filter((r) => r.inHailSwath).length;
    if (batchSwathBtn) {
      batchSwathBtn.disabled = loadedOsmRoofs.length === 0;
      batchSwathBtn.textContent = `Queue In-Swath (${inSwathCount})`;
    }
    if (batchAllBtn) {
      batchAllBtn.disabled = loadedOsmRoofs.length === 0;
      batchAllBtn.textContent = `Queue All Loaded (${loadedOsmRoofs.length})`;
    }
    if (queueActiveBtn) {
      queueActiveBtn.disabled = !activeSnappedRoofId;
    }
    if (exportBtn) {
      exportBtn.disabled = roofTargetQueue.length === 0;
      exportBtn.textContent =
        roofTargetQueue.length > 0 ? `Queue GeoJSON (${roofTargetQueue.length})` : 'Queue GeoJSON';
    }

    if (!queueBar) return;
    if (loadedOsmRoofs.length === 0) {
      queueBar.classList.add('hidden');
      return;
    }

    queueBar.classList.remove('hidden');
    const activeRoof =
      loadedOsmRoofs.find((r) => r.id === activeSnappedRoofId) ??
      (roofTargetQueueIndex >= 0 && roofTargetQueueIndex < roofTargetQueue.length
        ? roofTargetQueue[roofTargetQueueIndex]
        : null);

    if (queueTitle) {
      queueTitle.textContent = activeRoof
        ? `${activeRoof.name} (OSM way/${activeRoof.osmId})`
        : `${loadedOsmRoofs.length} OSM footprints loaded (${inSwathCount} in storm)`;
    }
    if (queueMeta) {
      if (activeRoof) {
        const snapped = snappedGeoBoxByRoofId[activeRoof.id];
        const heightText = formatHeightSourceBadge(
          snapped?.heightMeters ?? activeRoof.estimatedHeightMeters,
          snapped?.heightSource ?? activeRoof.heightSource,
          activeRoof.levels
        );
        const assocText = formatStormAssociationBadge(activeRoof);
        queueMeta.textContent = `${activeRoof.areaSqMeters.toLocaleString()} m² · ${heightText} · ${assocText}`;
      } else {
        queueMeta.textContent = 'Click any roof polygon on the globe to auto-snap Geo-Box';
      }
    }
    if (queueCounter) {
      queueCounter.textContent =
        roofTargetQueue.length > 0
          ? `${Math.max(1, roofTargetQueueIndex + 1)}/${roofTargetQueue.length}`
          : `0/${roofTargetQueue.length}`;
    }
  }

  function sampleRoofElevationFromScene(roof: OsmRoofFootprint): {
    groundMeters: number | null;
    roofPeakMeters: number | null;
  } {
    if (!viewer?.scene || typeof viewer.scene.sampleHeight !== 'function') {
      return { groundMeters: null, roofPeakMeters: null };
    }
    const sampleAt = (lon: number, lat: number): number | null => {
      try {
        const carto = Cesium.Cartographic.fromDegrees(lon, lat);
        const h = viewer.scene.sampleHeight(carto, [
          ...geoBoxEntities,
          ...geoBoxPreviewEntities,
          ...hailSwathEntities,
          ...osmRoofEntities,
        ]);
        return typeof h === 'number' && Number.isFinite(h) && h > -500 && h < 9000 ? h : null;
      } catch {
        return null;
      }
    };

    // Sample interior roof center + 4 padded exterior ground points
    const centerH = sampleAt(roof.center.lon, roof.center.lat);
    const padLat = 3.5 / 111_132.92;
    const padLon = 3.5 / (111_412.84 * Math.max(0.2, Math.cos((roof.center.lat * Math.PI) / 180)));
    const perimeterSamples = [
      sampleAt(roof.center.lon, roof.bbox.south - padLat),
      sampleAt(roof.center.lon, roof.bbox.north + padLat),
      sampleAt(roof.bbox.west - padLon, roof.center.lat),
      sampleAt(roof.bbox.east + padLon, roof.center.lat),
    ].filter((v): v is number => v !== null);

    // Also sample up to 4 roof ring vertices to find lowest ground/eave and highest peak
    const vertexSamples: number[] = [];
    const step = Math.max(1, Math.floor(roof.ring.length / 4));
    for (let i = 0; i < roof.ring.length; i += step) {
      const s = sampleAt(roof.ring[i][0], roof.ring[i][1]);
      if (s !== null) vertexSamples.push(s);
    }

    const allGroundCandidates = perimeterSamples.length > 0 ? perimeterSamples : vertexSamples;
    const groundMeters =
      allGroundCandidates.length > 0 ? Math.min(...allGroundCandidates) : centerH;
    const allPeakCandidates = [
      ...(centerH !== null ? [centerH] : []),
      ...vertexSamples,
    ];
    const roofPeakMeters = allPeakCandidates.length > 0 ? Math.max(...allPeakCandidates) : null;
    return { groundMeters, roofPeakMeters };
  }

  function ensureOsmRoofClickHandler(): void {
    if (!viewer?.scene?.canvas || osmRoofClickHandler) return;
    osmRoofClickHandler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas);
    osmRoofClickHandler.setInputAction((click: any) => {
      if (geoBoxDrawing || geoBoxDraggingCorner || measureMode !== 'off') return;
      if (osmRoofEntities.length === 0 && hailSwathEntities.length === 0) return;

      // Use drillPick so OSM roof polygons always take click priority over warning overlays
      const picks =
        typeof viewer.scene.drillPick === 'function'
          ? viewer.scene.drillPick(click.position, 12)
          : [viewer.scene.pick(click.position)].filter(Boolean);

      for (const picked of picks) {
        const ent = picked?.id;
        if (ent && typeof ent._nodroneRoofId === 'string') {
          const roof = loadedOsmRoofs.find((r) => r.id === ent._nodroneRoofId);
          if (roof) {
            const qIdx = roofTargetQueue.findIndex((r) => r.id === roof.id);
            if (qIdx >= 0) roofTargetQueueIndex = qIdx;
            autoSnapGeoBoxToRoof(roof, { flyTo: false });
            return;
          }
        }
      }

      for (const picked of picks) {
        const ent = picked?.id;
        if (ent && typeof ent._nodroneSwathId === 'string' && hailSwathData) {
          const swath = hailSwathData.swaths.find((s) => s.id === ent._nodroneSwathId);
          if (swath) {
            selectSwathWarning(swath.id, { flyTo: false });
            showToast(
              `Selected ${swath.label} (${swath.beginUtc.slice(0, 16).replace('T', ' ')}Z) — zoom in & click "Load OSM Roofs"`
            );
            return;
          }
        }
      }
    }, Cesium.ScreenSpaceEventType.LEFT_CLICK);
  }

  function renderOsmRoofFootprints(): void {
    clearEntityArray(osmRoofEntities);
    if (!viewer || loadedOsmRoofs.length === 0) {
      syncRoofQueueUI();
      return;
    }

    ensureOsmRoofClickHandler();
    const shouldShow = !cleanRenderActive;

    for (const roof of loadedOsmRoofs) {
      const flatCoords: number[] = [];
      for (const [lon, lat] of roof.ring) {
        flatCoords.push(lon, lat);
      }
      if (flatCoords.length < 6) continue;

      const isActive = roof.id === activeSnappedRoofId;
      const inQueue = roofTargetQueue.some((q) => q.id === roof.id);
      const severityHex =
        roof.inHailSwath && roof.maxHailInches !== null
          ? classifyHailSeverity(roof.maxHailInches).hex
          : '#38bdf8';

      const fillCss = isActive ? '#f3dc9f' : severityHex;
      const fillAlpha = isActive ? 0.34 : roof.inHailSwath ? 0.18 : 0.10;
      const outlineCss = isActive ? '#ffffff' : inQueue ? '#fde68a' : severityHex;

      const positions = Cesium.Cartesian3.fromDegreesArray(flatCoords);
      const ent = viewer.entities.add({
        show: shouldShow,
        polygon: {
          hierarchy: positions,
          material: Cesium.Color.fromCssColorString(fillCss).withAlpha(fillAlpha),
          classificationType: Cesium.ClassificationType.BOTH,
        },
        polyline: {
          positions,
          clampToGround: true,
          width: isActive ? 3.2 : 1.75,
          material: Cesium.Color.fromCssColorString(outlineCss).withAlpha(isActive ? 0.98 : 0.88),
        },
      });
      ent._nodroneRoofId = roof.id;
      osmRoofEntities.push(ent);
    }

    syncRoofQueueUI();
  }

  function autoSnapGeoBoxToRoof(
    roof: ClassifiedRoofFootprint,
    opts?: { flyTo?: boolean }
  ): void {
    const { groundMeters, roofPeakMeters } = sampleRoofElevationFromScene(roof);
    const snapped = computeAutoSnappedGeoBoxForRoof(roof, groundMeters, roofPeakMeters, 1.8);
    snappedGeoBoxByRoofId[roof.id] = snapped;

    geoBox = {
      name: snapped.name,
      south: snapped.south,
      north: snapped.north,
      west: snapped.west,
      east: snapped.east,
      surfaceBaseMeters: snapped.surfaceBaseMeters,
      baseOffsetMeters: snapped.baseOffsetMeters,
      heightMeters: snapped.heightMeters,
      visible: true,
    };
    activeSnappedRoofId = roof.id;

    // Sync selected storm warning highlight & export metadata to the clicked roof's matched warning
    if (
      roof.matchedStormId &&
      hailSwathData?.swaths.some((s) => s.id === roof.matchedStormId) &&
      selectedSwathId !== roof.matchedStormId
    ) {
      selectSwathWarning(roof.matchedStormId, { flyTo: false });
    }

    const nameInput = el<HTMLInputElement>('input-box-name');
    if (nameInput) nameInput.value = geoBox.name;
    const baseSlider = el<HTMLInputElement>('slider-box-base');
    if (baseSlider) baseSlider.value = String(geoBox.baseOffsetMeters);
    const heightSlider = el<HTMLInputElement>('slider-box-height');
    if (heightSlider) heightSlider.value = String(geoBox.heightMeters);

    refreshGeoBoxGraphics();
    renderOsmRoofFootprints();

    if (opts?.flyTo) {
      frameGeoBox();
    }

    const m = computeGeoBoxMetrics(geoBox);
    const heightTag = formatHeightSourceBadge(
      snapped.heightMeters,
      snapped.heightSource,
      roof.levels
    );
    const assocTag = formatStormAssociationBadge(roof);
    showToast(
      `Geo-Box snapped to "${roof.name}" (way/${roof.osmId}) · ${m.widthMeters.toFixed(0)}×${m.depthMeters.toFixed(0)}m · ${heightTag}`
    );
    logEvent(
      `Auto-snapped Geo-Box to OSM roof "${roof.name}" (way/${roof.osmId}, ${roof.areaSqMeters} m², ${m.widthMeters.toFixed(1)}×${m.depthMeters.toFixed(1)}×${m.heightMeters.toFixed(1)}m, ${heightTag}, ${assocTag}).`,
      'ok'
    );
  }

  function flyToHailTarget(lat: number, lon: number, altitudeMeters = 1350): void {
    if (!viewer) return;
    viewer.camera.flyTo({
      destination: Cesium.Cartesian3.fromDegrees(lon, lat, altitudeMeters),
      orientation: {
        heading: Cesium.Math.toRadians(0),
        pitch: Cesium.Math.toRadians(-58),
        roll: 0,
      },
      duration: 1.4,
    });
  }

  function renderHailEventsList(payload: HailSwathPayload): void {
    const resultsBox = el<HTMLElement>('hail-results-box');
    const epochSummary = el<HTMLElement>('hail-epoch-summary');
    const listEl = el<HTMLElement>('hail-events-list');
    const statusEl = el<HTMLElement>('hail-swath-status');

    const peakHail = Math.max(
      0,
      ...payload.swaths.map((s) => s.maxHailInches),
      ...payload.reports.map((r) => r.sizeInches)
    );
    const peakWind = Math.max(
      0,
      ...payload.swaths.map((s) => s.windTagMph || 0),
      ...payload.reports.map((r) => r.windMph || 0)
    );

    if (statusEl) {
      const peakParts: string[] = [];
      if (peakHail > 0) peakParts.push(`${peakHail.toFixed(2)}" hail`);
      if (peakWind > 0) peakParts.push(`${peakWind}mph wind`);
      statusEl.textContent =
        payload.swaths.length > 0 || payload.reports.length > 0
          ? `${payload.swaths.length} warnings · ${payload.reports.length} reports${peakParts.length ? ` · peak ${peakParts.join(' / ')}` : ''}`
          : `No storm reports in window`;
    }

    if (epochSummary) {
      epochSummary.textContent = `Before ${payload.recommendedBeforeDate} → After ${payload.recommendedAfterDate}`;
    }

    if (!resultsBox || !listEl) return;
    listEl.textContent = '';

    const hasItems = payload.swaths.length > 0 || payload.reports.length > 0;
    resultsBox.classList.toggle('hidden', !hasItems);
    if (!hasItems) return;

    const addRow = (
      badgeText: string,
      badgeHex: string,
      title: string,
      sub: string,
      isSelected: boolean,
      onClick: () => void
    ) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = isSelected
        ? 'w-full flex items-center justify-between gap-2 px-2 py-1 rounded bg-[#d4af63]/20 border border-[#d4af63]/50 text-left text-[10px] font-mono transition-colors cursor-pointer'
        : 'w-full flex items-center justify-between gap-2 px-2 py-1 rounded bg-white/[0.04] hover:bg-white/[0.09] text-left text-[10px] font-mono transition-colors cursor-pointer';

      const left = document.createElement('div');
      left.className = 'flex items-center gap-1.5 min-w-0';

      const dot = document.createElement('span');
      dot.className = 'w-2 h-2 rounded-full shrink-0';
      dot.style.backgroundColor = badgeHex;

      const labelSpan = document.createElement('span');
      labelSpan.className = 'text-slate-100 truncate';
      labelSpan.textContent = title;

      left.appendChild(dot);
      left.appendChild(labelSpan);

      const right = document.createElement('span');
      right.className = 'text-slate-400 tabular-nums whitespace-nowrap shrink-0';
      right.textContent = `${badgeText} · ${sub}`;

      btn.appendChild(left);
      btn.appendChild(right);
      btn.addEventListener('click', onClick);
      listEl.appendChild(btn);
    };

    for (const swath of payload.swaths.slice(0, 12)) {
      const isWindOnly = swath.hazardType === 'wind' || swath.maxHailInches <= 0;
      const badgeHex = isWindOnly ? '#38bdf8' : classifyHailSeverity(swath.maxHailInches).hex;
      const badgeText = isWindOnly
        ? `${swath.windTagMph || 60}mph`
        : swath.windTagMph
          ? `${swath.maxHailInches.toFixed(2)}"/${swath.windTagMph}mph`
          : `${swath.maxHailInches.toFixed(2)}"`;
      const dtLabel = swath.beginUtc.slice(5, 16).replace('T', ' ') + 'Z';
      addRow(badgeText, badgeHex, swath.label, dtLabel, swath.id === selectedSwathId, () => {
        selectSwathWarning(swath.id, { flyTo: true });
      });
    }

    for (const rep of payload.reports.slice(0, 15)) {
      const isTornado = rep.hazardType === 'tornado';
      const isWind = rep.hazardType === 'wind';
      const badgeHex = isTornado ? '#e879f9' : isWind ? '#38bdf8' : classifyHailSeverity(rep.sizeInches).hex;
      const badgeText = isTornado
        ? 'TOR'
        : isWind
          ? `${rep.windMph || 60}mph`
          : `${rep.sizeInches.toFixed(2)}"`;
      const place = [rep.city, rep.county, rep.state].filter(Boolean).join(', ') || 'Storm Report';
      const dtLabel = rep.validUtc.slice(5, 16).replace('T', ' ') + 'Z';
      addRow(badgeText, badgeHex, place, dtLabel, false, () => {
        flyToHailTarget(rep.lat, rep.lon, 950);
        showToast(`Flew to ${badgeText} report @ ${place} — click "Load OSM Roofs"`);
      });
    }
  }

  function renderHailSwathEntities(payload: HailSwathPayload): void {
    clearEntityArray(hailSwathEntities);
    if (!viewer) return;

    ensureOsmRoofClickHandler();
    const shouldShow = !cleanRenderActive;
    const showWarnings = shouldShow && warningOverlayMode !== 'off';
    const hasSelected = Boolean(selectedSwathId && payload.swaths.some((s) => s.id === selectedSwathId));

    // 1. NWS Severe Hail & Wind Warning Polygons (Outline-Only default, selected distinguished)
    if (warningOverlayMode !== 'off') {
      for (const swath of payload.swaths) {
        const isSelected = swath.id === selectedSwathId;
        const isWindOnly = swath.hazardType === 'wind' || swath.maxHailInches <= 0;
        const hex = isSelected
          ? '#fde047'
          : isWindOnly
            ? '#38bdf8'
            : classifyHailSeverity(swath.maxHailInches).hex;
        const baseColor = Cesium.Color.fromCssColorString(hex);
        const outlineAlpha = isSelected ? 0.98 : hasSelected ? 0.42 : 0.72;
        const outlineWidth = isSelected ? 3.5 : hasSelected ? 1.5 : 2.0;
        const fillAlpha =
          warningOverlayMode === 'fill'
            ? isSelected
              ? 0.09
              : hasSelected
                ? 0.035
                : 0.055
            : 0;

        for (const ring of swath.rings) {
          const flat: number[] = [];
          for (const [lon, lat] of ring) {
            flat.push(lon, lat);
          }
          if (flat.length < 6) continue;
          const positions = Cesium.Cartesian3.fromDegreesArray(flat);
          const entConfig: any = {
            show: showWarnings,
            polyline: {
              positions,
              clampToGround: true,
              width: outlineWidth,
              material: baseColor.withAlpha(outlineAlpha),
            },
          };
          if (warningOverlayMode === 'fill' && fillAlpha > 0) {
            entConfig.polygon = {
              hierarchy: positions,
              material: baseColor.withAlpha(fillAlpha),
              classificationType: Cesium.ClassificationType.BOTH,
            };
          }
          const polyEnt = viewer.entities.add(entConfig);
          polyEnt._nodroneSwathId = swath.id;
          hailSwathEntities.push(polyEnt);
        }

        const tagLabel = isWindOnly
          ? `${swath.windTagMph || 60}MPH WIND · ${swath.wfo || 'NWS'}`
          : `${swath.maxHailInches.toFixed(2)}" HAIL${swath.windTagMph ? ` · ${swath.windTagMph}MPH` : ''} · ${swath.wfo || 'NWS'}`;
        const labelEnt = viewer.entities.add({
          show: showWarnings,
          position: Cesium.Cartesian3.fromDegrees(swath.center.lon, swath.center.lat, 80),
          label: {
            text: isSelected ? `★ ${tagLabel}` : tagLabel,
            font: isSelected
              ? '700 11px ui-monospace, SFMono-Regular, Menlo, monospace'
              : '600 9.5px ui-monospace, SFMono-Regular, Menlo, monospace',
            fillColor: isSelected ? Cesium.Color.BLACK : Cesium.Color.WHITE.withAlpha(hasSelected ? 0.72 : 0.92),
            outlineColor: isSelected ? Cesium.Color.WHITE : Cesium.Color.BLACK,
            outlineWidth: isSelected ? 2 : 3,
            style: Cesium.LabelStyle.FILL_AND_OUTLINE,
            showBackground: true,
            backgroundColor: isSelected
              ? baseColor.withAlpha(0.92)
              : baseColor.withAlpha(hasSelected ? 0.42 : 0.65),
            backgroundPadding: new Cesium.Cartesian2(5, 3),
            distanceDisplayCondition: new Cesium.DistanceDisplayCondition(450, 900_000),
            disableDepthTestDistance: Number.POSITIVE_INFINITY,
          },
        });
        labelEnt._nodroneSwathId = swath.id;
        hailSwathEntities.push(labelEnt);
      }
    }

    // 2. NOAA / IEM Point Hail, Wind Damage & Tornado Reports
    for (const rep of payload.reports) {
      const isTornado = rep.hazardType === 'tornado';
      const isWind = rep.hazardType === 'wind';
      const hex = isTornado ? '#e879f9' : isWind ? '#38bdf8' : classifyHailSeverity(rep.sizeInches).hex;
      const col = Cesium.Color.fromCssColorString(hex);
      const pxSize = isTornado ? 11 : isWind ? 8 : rep.sizeInches >= 2.0 ? 11 : rep.sizeInches >= 1.5 ? 9 : 7;
      const shortVal = isTornado ? 'TOR' : isWind ? `${rep.windMph || 60}mph` : `${rep.sizeInches.toFixed(2)}"`;
      const ptEnt = viewer.entities.add({
        show: shouldShow,
        position: Cesium.Cartesian3.fromDegrees(rep.lon, rep.lat, 35),
        point: {
          pixelSize: pxSize,
          color: col,
          outlineColor: Cesium.Color.BLACK,
          outlineWidth: 2,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
        label: {
          text: `${shortVal} · ${rep.city || rep.county || rep.state}`,
          font: '600 10px ui-monospace, SFMono-Regular, Menlo, monospace',
          fillColor: Cesium.Color.WHITE,
          outlineColor: Cesium.Color.BLACK,
          outlineWidth: 2,
          style: Cesium.LabelStyle.FILL_AND_OUTLINE,
          pixelOffset: new Cesium.Cartesian2(0, -14),
          distanceDisplayCondition: new Cesium.DistanceDisplayCondition(0, 140_000),
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      });
      hailSwathEntities.push(ptEnt);
    }

    // 3. Live NEXRAD Hail Storm Cells (when present)
    for (const cell of payload.liveCells) {
      const sev = classifyHailSeverity(Math.max(cell.maxSizeInches, 1.0));
      const col = Cesium.Color.fromCssColorString(sev.hex);
      const cellEnt = viewer.entities.add({
        show: shouldShow,
        position: Cesium.Cartesian3.fromDegrees(cell.lon, cell.lat, 120),
        point: {
          pixelSize: 10,
          color: col,
          outlineColor: Cesium.Color.WHITE,
          outlineWidth: 2,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
        label: {
          text: `LIVE ${cell.nexrad} ${cell.maxSizeInches.toFixed(2)}" (${cell.poshPct}% POSH)`,
          font: '600 10px ui-monospace, SFMono-Regular, Menlo, monospace',
          fillColor: Cesium.Color.WHITE,
          outlineColor: Cesium.Color.BLACK,
          outlineWidth: 2,
          style: Cesium.LabelStyle.FILL_AND_OUTLINE,
          pixelOffset: new Cesium.Cartesian2(0, -16),
          distanceDisplayCondition: new Cesium.DistanceDisplayCondition(0, 350_000),
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
      });
      hailSwathEntities.push(cellEnt);
    }
  }

  async function scanHailSwaths(): Promise<void> {
    if (isScanningHail) return;
    const startInput = el<HTMLInputElement>('input-hail-start');
    const endInput = el<HTMLInputElement>('input-hail-end');
    const minSelect = el<HTMLSelectElement>('select-hail-min');
    const hazardSelect = el<HTMLSelectElement>('select-storm-hazard');
    const scanBtn = el<HTMLButtonElement>('btn-hail-scan');
    const statusEl = el<HTMLElement>('hail-swath-status');

    const startDate = (startInput?.value || '2025-04-02').trim();
    const endDate = (endInput?.value || '2025-04-03').trim();
    if (!isStrictIsoDate(startDate) || !isStrictIsoDate(endDate)) {
      showToast('Enter valid YYYY-MM-DD calendar dates for the storm window.', 'error');
      return;
    }
    const minHail = Number(minSelect?.value || 1.0);
    const hazard = (hazardSelect?.value || 'all') as StormHazardMode;

    isScanningHail = true;
    if (scanBtn) {
      scanBtn.disabled = true;
      scanBtn.textContent = 'Scanning…';
    }
    if (statusEl) statusEl.textContent = 'Querying NOAA/IEM storm feeds…';

    try {
      const todayIso = new Date().toISOString().slice(0, 10);
      const includeLive = endDate >= todayIso;
      const qs = new URLSearchParams({
        startDate,
        endDate,
        minHailInches: String(minHail),
        hazard,
        ...(includeLive ? { includeLiveNexrad: '1' } : {}),
      });
      const resp = await fetch(`/api/hail/events?${qs.toString()}`);
      const data = await resp.json();
      if (!resp.ok) {
        throw new Error(data?.error || `HTTP ${resp.status}`);
      }

      hailSwathData = data as HailSwathPayload;
      selectedSwathId = hailSwathData.swaths[0]?.id ?? null;
      const tagEl = el<HTMLElement>('hail-selected-warning-tag');
      if (tagEl) {
        tagEl.textContent = hailSwathData.swaths[0]?.label || 'No warning selected';
      }

      renderHailSwathEntities(hailSwathData);
      renderHailEventsList(hailSwathData);

      // Keep MRMS imagery strictly independent from warning overlays:
      // only refresh MRMS if the user has already explicitly enabled an MRMS layer.
      if (activeMrmsOverlayMode !== 'off') {
        setMrmsOverlayLayer(activeMrmsOverlayMode, true);
      }

      // Re-classify any already-loaded OSM roofs against the new storm swaths
      if (loadedOsmRoofs.length > 0) {
        loadedOsmRoofs = classifyRoofsAgainstHail(
          loadedOsmRoofs,
          hailSwathData.swaths,
          hailSwathData.reports,
          { minHailInches: hailSwathData.minHailInches }
        );
        renderOsmRoofFootprints();
        renderOsmCoverageFeedback();
      }

      const swCount = hailSwathData.swaths.length;
      const repCount = hailSwathData.reports.length;
      if (swCount === 0 && repCount === 0) {
        showToast(`No severe storm reports found for ${startDate} → ${endDate}.`, 'warn');
        logEvent(`Storm scan returned 0 events (${startDate}..${endDate}, ${hazard}).`, 'warn');
      } else {
        showToast(
          `Loaded ${swCount} NWS warnings + ${repCount} NOAA/IEM reports (${hailSwathData.recommendedBeforeDate} → ${hailSwathData.recommendedAfterDate})`
        );
        logEvent(
          `Storm scan loaded ${swCount} NWS warnings + ${repCount} reports (${hazard}) from ${hailSwathData.sources.join(', ')}.`,
          'ok'
        );

        // Fly toward the nearest storm swath/report to the current camera if far away (>120 km)
        if (viewer) {
          const camCarto = viewer.camera.positionCartographic;
          const camLat = camCarto ? Cesium.Math.toDegrees(camCarto.latitude) : 33.52;
          const camLon = camCarto ? Cesium.Math.toDegrees(camCarto.longitude) : -86.81;

          const candidates: Array<{ lat: number; lon: number; size: number }> = [
            ...hailSwathData.swaths.map((s) => ({
              lat: s.center.lat,
              lon: s.center.lon,
              size: s.maxHailInches,
            })),
            ...hailSwathData.reports.map((r) => ({
              lat: r.lat,
              lon: r.lon,
              size: r.sizeInches,
            })),
          ];
          if (candidates.length > 0) {
            candidates.sort(
              (a, b) =>
                haversineDistanceMeters(camLat, camLon, a.lat, a.lon) -
                haversineDistanceMeters(camLat, camLon, b.lat, b.lon)
            );
            const nearest = candidates[0];
            const distM = haversineDistanceMeters(camLat, camLon, nearest.lat, nearest.lon);
            if (distM > 120_000) {
              flyToHailTarget(nearest.lat, nearest.lon, 12_000);
            }
          }
        }
      }
    } catch (err: any) {
      const msg = err?.message || 'Storm swath scan failed.';
      if (statusEl) statusEl.textContent = 'Scan failed';
      showToast(`Storm swath scan failed: ${msg}`, 'error');
      logEvent(`Storm swath scan error: ${msg}`, 'error');
    } finally {
      isScanningHail = false;
      if (scanBtn) {
        scanBtn.disabled = false;
        scanBtn.textContent = 'Scan Storm Swaths';
      }
    }
  }

  async function loadOsmRoofsInCurrentView(overrideBbox?: HailGeoBBox | null): Promise<void> {
    if (!viewer || isLoadingOsmRoofs) return;
    const loadBtn = el<HTMLButtonElement>('btn-hail-load-roofs');

    let queryBbox: HailGeoBBox;
    if (overrideBbox) {
      queryBbox = overrideBbox;
    } else {
      const canvas = viewer.scene.canvas as HTMLCanvasElement;
      const centerPx = new Cesium.Cartesian2(canvas.clientWidth * 0.5, canvas.clientHeight * 0.5);
      const pickedCenter = pickGeoSurfacePoint(centerPx);
      const camCarto = viewer.camera.positionCartographic;
      const centerLat = pickedCenter?.lat ?? (camCarto ? Cesium.Math.toDegrees(camCarto.latitude) : 33.52);
      const centerLon = pickedCenter?.lon ?? (camCarto ? Cesium.Math.toDegrees(camCarto.longitude) : -86.81);

      let viewBbox: HailGeoBBox | null = null;
      try {
        const rect = viewer.camera.computeViewRectangle(viewer.scene.globe.ellipsoid);
        if (rect) {
          viewBbox = {
            south: Cesium.Math.toDegrees(rect.south),
            north: Cesium.Math.toDegrees(rect.north),
            west: Cesium.Math.toDegrees(rect.west),
            east: Cesium.Math.toDegrees(rect.east),
          };
        }
      } catch {
        viewBbox = null;
      }

      // Use a tight ~670 m neighborhood bbox to keep Overpass fast and reliable
      queryBbox = clampRoofQueryBBox(centerLat, centerLon, viewBbox, 0.003);
    }

    lastOsmQueryBBox = queryBbox;
    isLoadingOsmRoofs = true;
    if (loadBtn) {
      loadBtn.disabled = true;
      loadBtn.textContent = 'Loading OSM…';
    }
    renderOsmCoverageFeedback({ loading: true });

    try {
      const qs = new URLSearchParams({
        south: String(queryBbox.south),
        west: String(queryBbox.west),
        north: String(queryBbox.north),
        east: String(queryBbox.east),
      });
      const resp = await fetch(`/api/hail/buildings?${qs.toString()}`);
      const data = await resp.json();
      if (!resp.ok) {
        throw new Error(data?.error || `HTTP ${resp.status}`);
      }

      const rawRoofs: OsmRoofFootprint[] = Array.isArray(data?.roofs) ? data.roofs : [];
      const minHail = Number(el<HTMLSelectElement>('select-hail-min')?.value || 1.0);
      loadedOsmRoofs = classifyRoofsAgainstHail(
        rawRoofs,
        hailSwathData?.swaths ?? [],
        hailSwathData?.reports ?? [],
        { minHailInches: minHail }
      );
      roofTargetQueue = [];
      roofTargetQueueIndex = -1;
      activeSnappedRoofId = null;
      snappedGeoBoxByRoofId = {};

      lastOsmQueryMeta = {
        bbox: data.bbox || queryBbox,
        queriedAreaSqKm: Number(data.queriedAreaSqKm ?? 0),
        queriedWidthMeters: Number(data.queriedWidthMeters ?? 0),
        queriedHeightMeters: Number(data.queriedHeightMeters ?? 0),
        loadedCount: Number(data.loadedCount ?? loadedOsmRoofs.length),
        totalWaysReturned: Number(data.totalWaysReturned ?? loadedOsmRoofs.length),
        capLimit: Number(data.capLimit ?? 350),
        truncated: Boolean(data.truncated),
        mirror: String(data.mirror || 'overpass'),
        durationMs: Number(data.durationMs ?? 0),
      };

      renderOsmRoofFootprints();
      renderOsmCoverageFeedback();

      const inSwathCount = loadedOsmRoofs.filter((r) => r.inHailSwath).length;
      if (loadedOsmRoofs.length === 0) {
        showToast('No OSM building footprints found in this neighborhood. Pan over buildings and retry.', 'warn');
      } else {
        const truncNote = lastOsmQueryMeta.truncated
          ? ` (truncated at ${lastOsmQueryMeta.capLimit} of ${lastOsmQueryMeta.totalWaysReturned})`
          : '';
        showToast(
          `Loaded ${loadedOsmRoofs.length} OSM roofs (${inSwathCount} in storm)${truncNote} — click any roof to snap Geo-Box`
        );
        logEvent(
          `Loaded ${loadedOsmRoofs.length}/${lastOsmQueryMeta.totalWaysReturned} OSM footprints (${inSwathCount} in storm, ${lastOsmQueryMeta.queriedAreaSqKm.toFixed(2)} km², truncated=${lastOsmQueryMeta.truncated}) via ${lastOsmQueryMeta.mirror} in ${lastOsmQueryMeta.durationMs}ms.`,
          'ok'
        );
      }
    } catch (err: any) {
      const msg = err?.message || 'Failed to load OSM building footprints.';
      renderOsmCoverageFeedback({ error: msg });
      showToast(`OSM roof load failed: ${msg}`, 'error');
      logEvent(`OSM roof footprint error: ${msg}`, 'error');
    } finally {
      isLoadingOsmRoofs = false;
      if (loadBtn) {
        loadBtn.disabled = false;
        loadBtn.textContent = 'Load OSM Roofs';
      }
    }
  }

  function queueInSwathRoofs(): void {
    if (loadedOsmRoofs.length === 0) return;
    const selected = selectRoofsForBatchQueue(loadedOsmRoofs, 'in-swath');
    roofTargetQueue = selected;
    roofTargetQueueIndex = selected.length > 0 ? 0 : -1;

    if (selected.length === 0) {
      renderOsmRoofFootprints();
      syncRoofQueueUI();
      showToast(
        '0 loaded footprints are inside an active storm warning or report radius. Queue remains empty — use "Queue All Loaded" if you want non-swath buildings.',
        'warn'
      );
      logEvent('Queue In-Swath matched 0 loaded footprints; queue kept empty.', 'warn');
      return;
    }

    autoSnapGeoBoxToRoof(selected[0], { flyTo: true });
    showToast(
      `Queued ${selected.length} in-swath roofs (from ${loadedOsmRoofs.length} loaded footprints) — use ◀ / ▶ to cycle`
    );
    syncRoofQueueUI();
  }

  function queueAllLoadedRoofs(): void {
    if (loadedOsmRoofs.length === 0) return;
    const selected = selectRoofsForBatchQueue(loadedOsmRoofs, 'all-loaded');
    roofTargetQueue = selected;
    roofTargetQueueIndex = selected.length > 0 ? 0 : -1;

    if (selected[0]) {
      autoSnapGeoBoxToRoof(selected[0], { flyTo: true });
      showToast(
        `Queued all ${selected.length} loaded OSM footprints in this neighborhood — use ◀ / ▶ to cycle`
      );
    }
    syncRoofQueueUI();
  }

  function queueActiveSingleRoof(): void {
    if (!activeSnappedRoofId || loadedOsmRoofs.length === 0) return;
    const selected = selectRoofsForBatchQueue(loadedOsmRoofs, 'single', activeSnappedRoofId);
    if (selected.length === 0) return;
    roofTargetQueue = selected;
    roofTargetQueueIndex = 0;
    renderOsmRoofFootprints();
    syncRoofQueueUI();
    showToast(`Queued single roof "${selected[0].name}" (OSM way/${selected[0].osmId}) for GeoJSON export.`);
    logEvent(`Queued single roof "${selected[0].name}" (OSM way/${selected[0].osmId}).`, 'ok');
  }

  function stepRoofTargetQueue(delta: number): void {
    if (roofTargetQueue.length === 0) {
      showToast('Queue is empty — click "Queue Active Roof", "Queue In-Swath", or "Queue All Loaded" first.', 'warn');
      return;
    }
    roofTargetQueueIndex =
      (roofTargetQueueIndex + delta + roofTargetQueue.length) % roofTargetQueue.length;
    const roof = roofTargetQueue[roofTargetQueueIndex];
    if (roof) {
      autoSnapGeoBoxToRoof(roof, { flyTo: true });
    }
    syncRoofQueueUI();
  }

  function exportRoofTargetQueueGeoJson(): void {
    if (roofTargetQueue.length === 0) {
      showToast('Roof queue is empty. Queue a roof first before exporting GeoJSON.', 'warn');
      return;
    }
    const selectedSwath = hailSwathData?.swaths.find((s) => s.id === selectedSwathId) ?? null;
    const geoJson = buildRoofTargetQueueGeoJson(roofTargetQueue, {
      startDate: hailSwathData?.startDate,
      endDate: hailSwathData?.endDate,
      beforeDate: hailSwathData?.recommendedBeforeDate,
      afterDate: hailSwathData?.recommendedAfterDate,
      minHailInches: hailSwathData?.minHailInches,
      selectedStormId: selectedSwath?.id ?? null,
      selectedStormSource: selectedSwath ? `IEM/NWS SBW (${selectedSwath.wfo || 'NWS'} #${selectedSwath.eventId})` : null,
      selectedStormBeginUtc: selectedSwath?.beginUtc ?? null,
      selectedStormEndUtc: selectedSwath?.endUtc ?? null,
      selectedStormLabel: selectedSwath?.label ?? null,
      sources: hailSwathData?.sources ?? [],
      snappedGeoBoxByRoofId,
    });
    const blob = new Blob([JSON.stringify(geoJson, null, 2)], { type: 'application/geo+json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const singleIdSuffix =
      roofTargetQueue.length === 1 ? `-way-${roofTargetQueue[0].osmId}` : `-${roofTargetQueue.length}`;
    a.download = `nodrone-hail-roof-queue${singleIdSuffix}.geojson`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 5000);
    showToast(`Exported ${roofTargetQueue.length} queued roof target(s) + snapped Geo-Box specs as GeoJSON.`);
    logEvent(`Exported roof target GeoJSON (${a.download}, ${roofTargetQueue.length} feature(s)).`, 'ok');
  }

  async function stampHailBeforeAfterEpochs(): Promise<void> {
    if (!hailSwathData) return;
    const beforeDate = hailSwathData.recommendedBeforeDate;
    const afterDate = hailSwathData.recommendedAfterDate;
    const activeRoof = loadedOsmRoofs.find((r) => r.id === activeSnappedRoofId) ?? null;
    const sitePrefix = activeRoof
      ? `${activeRoof.name} (way/${activeRoof.osmId})`
      : geoBox?.name || 'Hail Target';
    const stormTag =
      activeRoof?.matchedStormId ||
      selectedSwathId ||
      hailSwathData.swaths[0]?.id ||
      hailSwathData.startDate;
    await createNewSurveyEpoch({
      capturedAt: beforeDate,
      label: `${sitePrefix} · Pre-Storm Baseline [${stormTag}]`,
      status: 'planned',
    });
    await createNewSurveyEpoch({
      capturedAt: afterDate,
      label: `${sitePrefix} · Post-Storm Hail (${hailSwathData.minHailInches.toFixed(2)}"+) [${stormTag}]`,
      status: 'planned',
    });
    showToast(`Stamped planned Pre-Storm (${beforeDate}) & Post-Storm (${afterDate}) epochs in Survey Catalog.`);
  }

  function clearHailSwathAndRoofs(): void {
    hailSwathData = null;
    selectedSwathId = null;
    loadedOsmRoofs = [];
    roofTargetQueue = [];
    roofTargetQueueIndex = -1;
    activeSnappedRoofId = null;
    lastOsmQueryMeta = null;
    lastOsmQueryBBox = null;
    snappedGeoBoxByRoofId = {};
    clearEntityArray(hailSwathEntities);
    clearEntityArray(osmRoofEntities);
    setMrmsOverlayLayer('off', true);
    const tagEl = el<HTMLElement>('hail-selected-warning-tag');
    if (tagEl) tagEl.textContent = 'No warning selected';
    const resultsBox = el<HTMLElement>('hail-results-box');
    if (resultsBox) resultsBox.classList.add('hidden');
    const listEl = el<HTMLElement>('hail-events-list');
    if (listEl) listEl.textContent = '';
    const statusEl = el<HTMLElement>('hail-swath-status');
    if (statusEl) statusEl.textContent = 'NOAA/IEM + OSM Footprints';
    renderOsmCoverageFeedback();
    syncRoofQueueUI();
    showToast('Cleared storm warnings, MRMS overlay, and OSM roof footprints.');
  }

  // ==========================================================================
  // STAGE 2: HIGH-RES PRE/POST AERIAL IMAGERY, 3D SPLIT-SWIPE & ROOF CAPTURE
  // ==========================================================================

  function formatWaybackReleaseLabel(rel: LocalWaybackReleaseClient): string {
    const dt = rel.captureDate || rel.releaseDate;
    const gsdPart =
      rel.resolutionMeters !== null && Number.isFinite(rel.resolutionMeters)
        ? `${(rel.resolutionMeters * 100).toFixed(1)} cm/px`
        : 'Ortho';
    return `${dt} · ${gsdPart} · ${rel.sourceName}`;
  }

  function removeStage2ImageryLayers(): void {
    if (!viewer) return;
    if (stage2BeforeLayer) {
      try {
        viewer.imageryLayers.remove(stage2BeforeLayer, true);
      } catch {
        // ignore
      }
      stage2BeforeLayer = null;
    }
    if (stage2AfterLayer) {
      try {
        viewer.imageryLayers.remove(stage2AfterLayer, true);
      } catch {
        // ignore
      }
      stage2AfterLayer = null;
    }
    if (stage2UsgsLayer) {
      try {
        viewer.imageryLayers.remove(stage2UsgsLayer, true);
      } catch {
        // ignore
      }
      stage2UsgsLayer = null;
    }
    const splitBar = el<HTMLElement>('imagery-split-bar');
    if (splitBar) splitBar.classList.add('hidden');

    if (stage2PausedGoogle3D && google3DTileset) {
      google3DTileset.show = google3DEnabled;
      stage2PausedGoogle3D = false;
    }
  }

  function updateStage2ImageryButtons(): void {
    const hasCatalog = Boolean(stage2WaybackCatalog && stage2WaybackCatalog.releases.length > 0);
    const btnBefore = el<HTMLButtonElement>('btn-s2-overlay-before');
    const btnAfter = el<HTMLButtonElement>('btn-s2-overlay-after');
    const btnSplit = el<HTMLButtonElement>('btn-s2-split-swipe');
    const btnDiff = el<HTMLButtonElement>('btn-s2-extract-pair');
    const btnUsgs = el<HTMLButtonElement>('btn-s2-usgs-ortho');

    if (btnBefore) {
      btnBefore.disabled = !hasCatalog;
      btnBefore.setAttribute('data-active', String(stage2ImageryMode === 'before'));
    }
    if (btnAfter) {
      btnAfter.disabled = !hasCatalog;
      btnAfter.setAttribute('data-active', String(stage2ImageryMode === 'after'));
    }
    if (btnSplit) {
      btnSplit.disabled = !hasCatalog;
      btnSplit.setAttribute('data-active', String(stage2ImageryMode === 'split'));
    }
    if (btnDiff) {
      btnDiff.disabled = !hasCatalog || isExtractingStage2Diff;
    }
    if (btnUsgs) {
      btnUsgs.setAttribute('data-active', String(stage2ImageryMode === 'usgs'));
    }
  }

  function setStage2SplitPosition(fraction: number): void {
    stage2SplitPosition = Math.max(0.08, Math.min(0.92, fraction));
    if (viewer?.scene) {
      viewer.scene.splitPosition = stage2SplitPosition;
    }
    const splitBar = el<HTMLElement>('imagery-split-bar');
    if (splitBar) {
      splitBar.style.left = `${(stage2SplitPosition * 100).toFixed(2)}%`;
    }
  }

  function getSelectedStage2Releases(): {
    before: LocalWaybackReleaseClient | null;
    after: LocalWaybackReleaseClient | null;
  } {
    if (!stage2WaybackCatalog) return { before: null, after: null };
    const beforeId = el<HTMLSelectElement>('select-s2-before')?.value || '';
    const afterId = el<HTMLSelectElement>('select-s2-after')?.value || '';
    return {
      before: stage2WaybackCatalog.releases.find((r) => r.releaseId === beforeId) || stage2WaybackCatalog.releases[1] || stage2WaybackCatalog.releases[0] || null,
      after: stage2WaybackCatalog.releases.find((r) => r.releaseId === afterId) || stage2WaybackCatalog.releases[0] || null,
    };
  }

  function setStage2ImageryOverlayMode(mode: 'off' | 'before' | 'after' | 'split' | 'usgs', silent = false): void {
    if (!viewer) return;
    removeStage2ImageryLayers();
    stage2ImageryMode = mode;

    if (mode === 'off') {
      updateStage2ImageryButtons();
      if (!silent) showToast('Cleared Pre/Post aerial imagery overlay.');
      return;
    }

    // Ensure the globe surface is visible so draped ortho imagery is immediately inspectable
    viewer.scene.globe.show = true;
    if (google3DTileset && google3DTileset.show) {
      google3DTileset.show = false;
      stage2PausedGoogle3D = true;
    }

    const showNow = !mapLabelsTempHidden;

    if (mode === 'usgs') {
      const provider = new Cesium.UrlTemplateImageryProvider({
        url: '/api/imagery/usgs/tile/{z}/{x}/{y}.jpg',
        minimumLevel: 1,
        maximumLevel: 19,
        credit: 'USGS The National Map High-Res Ortho',
      });
      stage2UsgsLayer = viewer.imageryLayers.addImageryProvider(provider);
      stage2UsgsLayer.show = showNow;
      updateStage2ImageryButtons();
      if (!silent) showToast('USGS High-Res Ortho overlay active (click Clear to restore Google 3D Tiles).');
      return;
    }

    const { before, after } = getSelectedStage2Releases();
    if (!before || !after) {
      stage2ImageryMode = 'off';
      updateStage2ImageryButtons();
      if (!silent) showToast('Click "Find Pre/Post Imagery" first to discover local historical captures.', 'warn');
      return;
    }

    if (mode === 'before') {
      const prov = new Cesium.UrlTemplateImageryProvider({
        url: before.tileUrlTemplate,
        minimumLevel: 1,
        maximumLevel: 19,
        credit: `Esri Wayback (${before.captureDate || before.releaseDate})`,
      });
      stage2BeforeLayer = viewer.imageryLayers.addImageryProvider(prov);
      stage2BeforeLayer.show = showNow;
      if (!silent) showToast(`Showing Pre-Storm aerial: ${formatWaybackReleaseLabel(before)}`);
    } else if (mode === 'after') {
      const prov = new Cesium.UrlTemplateImageryProvider({
        url: after.tileUrlTemplate,
        minimumLevel: 1,
        maximumLevel: 19,
        credit: `Esri Wayback (${after.captureDate || after.releaseDate})`,
      });
      stage2AfterLayer = viewer.imageryLayers.addImageryProvider(prov);
      stage2AfterLayer.show = showNow;
      if (!silent) showToast(`Showing Post-Storm aerial: ${formatWaybackReleaseLabel(after)}`);
    } else if (mode === 'split') {
      const provLeft = new Cesium.UrlTemplateImageryProvider({
        url: before.tileUrlTemplate,
        minimumLevel: 1,
        maximumLevel: 19,
        credit: `Before: ${before.captureDate || before.releaseDate}`,
      });
      const provRight = new Cesium.UrlTemplateImageryProvider({
        url: after.tileUrlTemplate,
        minimumLevel: 1,
        maximumLevel: 19,
        credit: `After: ${after.captureDate || after.releaseDate}`,
      });
      stage2BeforeLayer = viewer.imageryLayers.addImageryProvider(provLeft);
      stage2AfterLayer = viewer.imageryLayers.addImageryProvider(provRight);
      stage2BeforeLayer.splitDirection = Cesium.SplitDirection.LEFT;
      stage2AfterLayer.splitDirection = Cesium.SplitDirection.RIGHT;
      stage2BeforeLayer.show = showNow;
      stage2AfterLayer.show = showNow;

      const lblLeft = el<HTMLElement>('imagery-split-label-left');
      const lblRight = el<HTMLElement>('imagery-split-label-right');
      if (lblLeft) lblLeft.textContent = `BEFORE · ${before.captureDate || before.releaseDate}`;
      if (lblRight) lblRight.textContent = `AFTER · ${after.captureDate || after.releaseDate}`;

      const splitBar = el<HTMLElement>('imagery-split-bar');
      if (splitBar) splitBar.classList.toggle('hidden', !showNow);
      setStage2SplitPosition(stage2SplitPosition);
      if (!silent) showToast('3D Split-Swipe active — drag the gold divider bar to compare Before vs After.');
    }

    updateStage2ImageryButtons();
  }

  async function discoverStage2PrePostImagery(): Promise<void> {
    if (isDiscoveringStage2Imagery || !viewer) return;

    let lat: number;
    let lon: number;
    if (geoBox) {
      const m = computeGeoBoxMetrics(geoBox);
      lat = m.centerLat;
      lon = m.centerLon;
    } else {
      const c = viewer.camera.positionCartographic;
      lat = c ? Cesium.Math.toDegrees(c.latitude) : 33.518;
      lon = c ? Cesium.Math.toDegrees(c.longitude) : -86.81;
    }

    const stormDate = hailSwathData?.endDate || el<HTMLInputElement>('input-hail-end')?.value || '';
    const btn = el<HTMLButtonElement>('btn-s2-discover-imagery');
    const statusEl = el<HTMLElement>('stage2-status');
    isDiscoveringStage2Imagery = true;
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Searching…';
    }
    if (statusEl) statusEl.textContent = 'Querying Esri Wayback historical captures…';

    try {
      const qs = new URLSearchParams({
        lat: lat.toFixed(6),
        lon: lon.toFixed(6),
        ...(stormDate ? { stormDate } : {}),
      });
      const resp = await fetch(`/api/imagery/wayback/catalog?${qs.toString()}`);
      const data = await resp.json();
      if (!resp.ok) throw new Error(data?.error || `HTTP ${resp.status}`);

      stage2WaybackCatalog = data as WaybackCatalogClientResponse;
      const selBefore = el<HTMLSelectElement>('select-s2-before');
      const selAfter = el<HTMLSelectElement>('select-s2-after');

      const populateSelect = (sel: HTMLSelectElement | null, defaultId: string | null) => {
        if (!sel || !stage2WaybackCatalog) return;
        sel.textContent = '';
        for (const rel of stage2WaybackCatalog.releases) {
          const opt = document.createElement('option');
          opt.value = rel.releaseId;
          opt.textContent = formatWaybackReleaseLabel(rel);
          sel.appendChild(opt);
        }
        sel.disabled = stage2WaybackCatalog.releases.length === 0;
        if (defaultId && stage2WaybackCatalog.releases.some((r) => r.releaseId === defaultId)) {
          sel.value = defaultId;
        }
      };

      populateSelect(selBefore, stage2WaybackCatalog.recommendedBeforeReleaseId);
      populateSelect(selAfter, stage2WaybackCatalog.recommendedAfterReleaseId);

      const bestRes = stage2WaybackCatalog.releases
        .map((r) => r.resolutionMeters)
        .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0)
        .sort((a, b) => a - b)[0];

      if (statusEl) {
        statusEl.textContent =
          `${stage2WaybackCatalog.releases.length} local captures` +
          (bestRes ? ` · best ${(bestRes * 100).toFixed(1)} cm/px` : '');
      }
      updateStage2ImageryButtons();
      showToast(
        `Found ${stage2WaybackCatalog.releases.length} distinct historical aerial captures` +
          (bestRes ? ` (best ${(bestRes * 100).toFixed(1)} cm/px).` : '.')
      );
      logEvent(
        `Stage 2 imagery discovery: ${stage2WaybackCatalog.releases.length} local Wayback captures at ${lat.toFixed(4)}, ${lon.toFixed(4)}.`,
        'ok'
      );
    } catch (err: any) {
      if (statusEl) statusEl.textContent = 'Imagery lookup failed';
      showToast(err?.message || 'Failed to discover historical aerial imagery.', 'error');
    } finally {
      isDiscoveringStage2Imagery = false;
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Find Pre/Post Imagery';
      }
      updateStage2ImageryButtons();
    }
  }

  function loadSameOriginTileImage(url: string): Promise<HTMLImageElement | null> {
    return new Promise((resolve) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => resolve(null);
      img.src = url;
    });
  }

  async function stitchReleaseOrthoCrop(
    release: LocalWaybackReleaseClient,
    bounds: { south: number; west: number; north: number; east: number }
  ): Promise<{ canvas: HTMLCanvasElement; zoom: number; approxGsdCmPerPx: number }> {
    const grid = computeBBoxTileGrid(bounds, 19, 4);
    const fullCanvas = document.createElement('canvas');
    fullCanvas.width = grid.cols * grid.tileSizePx;
    fullCanvas.height = grid.rows * grid.tileSizePx;
    const fullCtx = fullCanvas.getContext('2d');
    if (!fullCtx) throw new Error('Canvas 2D context unavailable.');

    const imgs = await Promise.all(
      grid.tiles.map(async (t) => {
        const url = release.tileUrlTemplate
          .replace('{z}', String(t.z))
          .replace('{x}', String(t.x))
          .replace('{y}', String(t.y));
        const img = await loadSameOriginTileImage(url);
        return { t, img };
      })
    );

    for (const { t, img } of imgs) {
      if (img) {
        fullCtx.drawImage(img, t.col * grid.tileSizePx, t.row * grid.tileSizePx, grid.tileSizePx, grid.tileSizePx);
      }
    }

    const outW = 512;
    const aspect = grid.cropHeight / Math.max(1, grid.cropWidth);
    const outH = Math.max(220, Math.min(440, Math.round(outW * aspect)));
    const cropped = document.createElement('canvas');
    cropped.width = outW;
    cropped.height = outH;
    const cCtx = cropped.getContext('2d');
    if (!cCtx) throw new Error('Crop canvas unavailable.');
    cCtx.drawImage(fullCanvas, grid.cropX, grid.cropY, grid.cropWidth, grid.cropHeight, 0, 0, outW, outH);
    return { canvas: cropped, zoom: grid.zoom, approxGsdCmPerPx: grid.approxGsdCmPerPx };
  }

  function redrawStage2DiffCanvas(): void {
    const canvas = el<HTMLCanvasElement>('canvas-s2-diff');
    if (!canvas || !stage2BeforeCanvas || !stage2AfterCanvas) return;
    const w = stage2BeforeCanvas.width;
    const h = stage2BeforeCanvas.height;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const splitX = Math.round(w * stage2DiffWipeRatio);
    ctx.clearRect(0, 0, w, h);

    // Draw After full-frame on right side
    ctx.drawImage(stage2AfterCanvas, 0, 0, w, h);
    if (stage2ShowHeatmap && stage2HeatmapCanvas) {
      ctx.drawImage(stage2HeatmapCanvas, 0, 0, w, h);
    }

    // Clip and draw Before on left side
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, splitX, h);
    ctx.clip();
    ctx.drawImage(stage2BeforeCanvas, 0, 0, w, h);
    ctx.restore();

    const wipeLine = el<HTMLElement>('s2-diff-wipe-line');
    if (wipeLine) {
      wipeLine.style.left = `${(stage2DiffWipeRatio * 100).toFixed(1)}%`;
    }
  }

  async function extractBeforeAfterRoofDiff(): Promise<void> {
    if (isExtractingStage2Diff || !viewer) return;
    const { before, after } = getSelectedStage2Releases();
    if (!before || !after) {
      showToast('Find Pre/Post Imagery first before extracting roof ortho diff.', 'warn');
      return;
    }

    let bounds: { south: number; west: number; north: number; east: number };
    if (geoBox) {
      bounds = {
        south: Math.min(geoBox.south, geoBox.north),
        north: Math.max(geoBox.south, geoBox.north),
        west: Math.min(geoBox.west, geoBox.east),
        east: Math.max(geoBox.west, geoBox.east),
      };
    } else {
      const c = viewer.camera.positionCartographic;
      const lat = c ? Cesium.Math.toDegrees(c.latitude) : 33.518;
      const lon = c ? Cesium.Math.toDegrees(c.longitude) : -86.81;
      bounds = {
        south: lat - 0.00035,
        north: lat + 0.00035,
        west: lon - 0.00045,
        east: lon + 0.00045,
      };
    }

    isExtractingStage2Diff = true;
    const btn = el<HTMLButtonElement>('btn-s2-extract-pair');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Stitching…';
    }

    try {
      const [beforeStitch, afterStitch] = await Promise.all([
        stitchReleaseOrthoCrop(before, bounds),
        stitchReleaseOrthoCrop(after, bounds),
      ]);

      stage2BeforeCanvas = beforeStitch.canvas;
      stage2AfterCanvas = afterStitch.canvas;

      const w = stage2BeforeCanvas.width;
      const h = stage2BeforeCanvas.height;
      const bCtx = stage2BeforeCanvas.getContext('2d');
      const aCtx = stage2AfterCanvas.getContext('2d');
      if (!bCtx || !aCtx) throw new Error('Unable to read stitched ortho pixels.');

      const bData = bCtx.getImageData(0, 0, w, h).data;
      const aData = aCtx.getImageData(0, 0, w, h).data;

      const heatCanvas = document.createElement('canvas');
      heatCanvas.width = w;
      heatCanvas.height = h;
      const hCtx = heatCanvas.getContext('2d');
      const heatImg = hCtx ? hCtx.createImageData(w, h) : null;
      const delta = computeBeforeAfterRoofDelta(bData, aData, heatImg?.data, 34);
      if (hCtx && heatImg) {
        hCtx.putImageData(heatImg, 0, 0);
      }
      stage2HeatmapCanvas = heatCanvas;

      const container = el<HTMLElement>('s2-diff-container');
      const metricsEl = el<HTMLElement>('s2-diff-metrics');
      if (container) container.classList.remove('hidden');
      if (metricsEl) {
        const bDate = before.captureDate || before.releaseDate;
        const aDate = after.captureDate || after.releaseDate;
        metricsEl.textContent = `${bDate} → ${aDate} · ${delta.severityLabel} (${delta.changedPixelPct}% px · score ${delta.hotspotScore}/100 · z${beforeStitch.zoom})`;
      }

      redrawStage2DiffCanvas();
      showToast(`Stitched roof Before/After ortho pair (${delta.severityLabel} · ${delta.changedPixelPct}% changed).`);
    } catch (err: any) {
      showToast(err?.message || 'Roof Before/After ortho extraction failed.', 'error');
    } finally {
      isExtractingStage2Diff = false;
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Roof Diff';
      }
      updateStage2ImageryButtons();
    }
  }

  function downloadStage2BeforeAfterPngPair(): void {
    if (!stage2BeforeCanvas || !stage2AfterCanvas) return;
    const { before, after } = getSelectedStage2Releases();
    const slug = (geoBox?.name || 'roof-target').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'roof';
    const bTag = before?.captureDate || before?.releaseDate || 'before';
    const aTag = after?.captureDate || after?.releaseDate || 'after';

    const saveCanvas = (canvas: HTMLCanvasElement, filename: string) => {
      const a = document.createElement('a');
      a.href = canvas.toDataURL('image/png');
      a.download = filename;
      a.click();
    };

    saveCanvas(stage2BeforeCanvas, `${slug}-before-${bTag}.png`);
    window.setTimeout(() => {
      if (stage2AfterCanvas) saveCanvas(stage2AfterCanvas, `${slug}-after-${aTag}.png`);
    }, 220);
    showToast(`Downloaded aligned Before (${bTag}) & After (${aTag}) roof ortho PNGs.`);
  }

  function renderStage2FlightGrid(): void {
    clearEntityArray(stage2InspectionEntities);
    if (!viewer || !stage2GridVisible || !stage2ActivePlan) return;

    const shouldShow = !cleanRenderActive;
    const wps = stage2ActivePlan.waypoints;
    if (wps.length === 0) return;

    const nadirCoords: number[] = [];
    const obliqueCoords: number[] = [];
    for (const wp of wps) {
      if (wp.leg === 'oblique-orbit') {
        obliqueCoords.push(wp.lon, wp.lat, wp.altEllipsoidMeters);
      } else {
        nadirCoords.push(wp.lon, wp.lat, wp.altEllipsoidMeters);
      }
    }

    if (nadirCoords.length >= 6) {
      const nadirLine = viewer.entities.add({
        show: shouldShow,
        polyline: {
          positions: Cesium.Cartesian3.fromDegreesArrayHeights(nadirCoords),
          width: 2.2,
          material: Cesium.Color.fromCssColorString('#38bdf8').withAlpha(0.92),
        },
      });
      stage2InspectionEntities.push(nadirLine);
    }

    if (obliqueCoords.length >= 6) {
      // Close the oblique perimeter ring visually
      obliqueCoords.push(obliqueCoords[0], obliqueCoords[1], obliqueCoords[2]);
      const oblLine = viewer.entities.add({
        show: shouldShow,
        polyline: {
          positions: Cesium.Cartesian3.fromDegreesArrayHeights(obliqueCoords),
          width: 2.2,
          material: Cesium.Color.fromCssColorString('#d4af63').withAlpha(0.92),
        },
      });
      stage2InspectionEntities.push(oblLine);
    }

    for (const wp of wps) {
      const isObl = wp.leg === 'oblique-orbit';
      const pt = viewer.entities.add({
        show: shouldShow,
        position: Cesium.Cartesian3.fromDegrees(wp.lon, wp.lat, wp.altEllipsoidMeters),
        point: {
          pixelSize: isObl ? 6 : 5,
          color: Cesium.Color.fromCssColorString(isObl ? '#f59e0b' : '#38bdf8'),
          outlineColor: Cesium.Color.BLACK,
          outlineWidth: 1.5,
        },
      });
      stage2InspectionEntities.push(pt);
    }
  }

  function syncStage2RoofCaptureUI(): void {
    const sensorId = (el<HTMLSelectElement>('select-s2-sensor')?.value || 'mavic3e') as DroneSensorId;
    const pattern = (el<HTMLSelectElement>('select-s2-pattern')?.value || 'crosshatch-oblique') as InspectionPattern;
    const overlapPct = Number(el<HTMLSelectElement>('select-s2-overlap')?.value || 80);
    const aglMeters = Number(el<HTMLInputElement>('slider-s2-agl')?.value || 18);

    const valAgl = el<HTMLElement>('val-s2-agl');
    if (valAgl) valAgl.textContent = `${aglMeters} m`;

    const sensor = DRONE_SENSOR_PRESETS[sensorId] || DRONE_SENSOR_PRESETS.mavic3e;
    const gsd = computeRoofGsd(sensor, aglMeters);
    const gsdBadge = el<HTMLElement>('s2-gsd-badge');
    if (gsdBadge) {
      gsdBadge.textContent = `${gsd.gsdMmPerPx.toFixed(1)} mm/px · ${gsd.tierLabel}`;
      gsdBadge.className =
        gsd.tier === 'hail-bruising'
          ? 'text-emerald-300 font-semibold tabular-nums'
          : gsd.tier === 'shingle-dent'
            ? 'text-[#e7cb88] font-semibold tabular-nums'
            : 'text-amber-300 font-semibold tabular-nums';
    }

    const summaryEl = el<HTMLElement>('s2-plan-summary');
    const btnGrid = el<HTMLButtonElement>('btn-s2-preview-grid');
    const btnRender = el<HTMLButtonElement>('btn-s2-to-render-path');
    const btnCsv = el<HTMLButtonElement>('btn-s2-export-csv');
    const btnGeo = el<HTMLButtonElement>('btn-s2-export-geojson');

    if (!geoBox) {
      stage2ActivePlan = null;
      stage2GridVisible = false;
      clearEntityArray(stage2InspectionEntities);
      if (summaryEl) summaryEl.textContent = 'Snap or draw a Geo-Box to compute low-altitude GSD, shots & flight time';
      [btnGrid, btnRender, btnCsv, btnGeo].forEach((b) => {
        if (b) b.disabled = true;
      });
      if (btnGrid) btnGrid.setAttribute('data-active', 'false');
      return;
    }

    const m = computeGeoBoxMetrics(geoBox);
    const sideOverlap = Math.max(70, overlapPct - 5);
    stage2ActivePlan = generateRoofInspectionPlan({
      box: {
        name: geoBox.name,
        south: m.south,
        west: m.west,
        north: m.north,
        east: m.east,
        baseElevationMeters: m.baseEllipsoidalMeters,
        heightMeters: m.heightMeters,
      },
      sensorId,
      aglAboveRoofMeters: aglMeters,
      frontOverlapPct: overlapPct,
      sideOverlapPct: sideOverlap,
      pattern,
    });

    if (summaryEl) {
      summaryEl.textContent =
        `${stage2ActivePlan.waypoints.length} shots (${stage2ActivePlan.nadirCount} nadir + ${stage2ActivePlan.obliqueCount} oblique) · ` +
        `${stage2ActivePlan.totalDistanceMeters} m · ~${stage2ActivePlan.estimatedFlightMinutes} min`;
    }

    [btnGrid, btnRender, btnCsv, btnGeo].forEach((b) => {
      if (b) b.disabled = false;
    });
    if (btnGrid) btnGrid.setAttribute('data-active', String(stage2GridVisible));

    if (stage2GridVisible) {
      renderStage2FlightGrid();
    }
  }

  function loadStage2PlanIntoRenderPath(): void {
    if (!stage2ActivePlan || !viewer) return;
    const [targetW, targetH] = resolveEffectiveRenderResolution({
      pathJson: null,
      dropdownOverride: renderPathResolutionOverride,
    });
    const fovyDeg = Number(
      (
        (2 * Math.atan(stage2ActivePlan.sensor.sensorHeightMm / (2 * stage2ActivePlan.sensor.focalLengthMm)) * 180) /
        Math.PI
      ).toFixed(2)
    );
    const samples: RenderPathSample[] = stage2ActivePlan.waypoints.map((wp, i) => ({
      t: Number((i / 30).toFixed(4)),
      lat: wp.lat,
      lon: wp.lon,
      height: wp.altEllipsoidMeters,
      heading: wp.headingDeg,
      pitch: wp.gimbalPitchDeg,
      roll: 0,
      fovyDeg,
    }));
    const slug =
      stage2ActivePlan.targetName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'roof-mission';

    finalizeLoadedRenderPath(
      {
        fileName: `${slug}-stage2-${samples.length}f-roof-grid.json`,
        site: stage2ActivePlan.targetName,
        fps: 30,
        resolution: [targetW, targetH],
        samples,
      },
      'RIG',
      `Loaded Stage 2 Roof Capture Grid (${samples.length} nadir+oblique views @ ${stage2ActivePlan.gsd.gsdMmPerPx.toFixed(1)} mm/px) into Render Path.`,
      `Loaded ${samples.length}-shot roof inspection grid into Render Path`
    );
    setActiveCard('capture');
  }

  function exportStage2PlanCsv(): void {
    if (!stage2ActivePlan) return;
    const csv = buildInspectionWaypointsCsv(stage2ActivePlan);
    const slug =
      stage2ActivePlan.targetName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'roof-mission';
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${slug}-roof-inspection-litchi.csv`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 5000);
    showToast(`Exported ${stage2ActivePlan.waypoints.length}-waypoint DJI/Litchi CSV (${stage2ActivePlan.gsd.gsdMmPerPx.toFixed(1)} mm/px).`);
  }

  function exportStage2PlanGeoJson(): void {
    if (!stage2ActivePlan) return;
    const gj = buildInspectionPlanGeoJson(stage2ActivePlan);
    const slug =
      stage2ActivePlan.targetName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'roof-mission';
    const blob = new Blob([JSON.stringify(gj, null, 2)], { type: 'application/geo+json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${slug}-roof-inspection-plan.geojson`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 5000);
    showToast(`Exported Roof Inspection Flight Plan GeoJSON (${stage2ActivePlan.waypoints.length} waypoints).`);
  }

  interface GeoBoxRigPose {
    index: number;
    ring: OrbitRingRole | 'held-out';
    ringId: string;
    fileName: string;
    lat: number;
    lon: number;
    height: number;
    heading: number;
    pitch: number;
    roll: number;
    fovyDeg: number;
    enuPositionMeters: [number, number, number];
    c2w_enu_zup_rowmajor: number[];
    c2w_enu_zup_opengl_rowmajor: number[];
    K: PinholeIntrinsics;
    quaternionOpenCv: UnitQuaternion;
    threeJsLocalMeters: {
      position: [number, number, number];
      lookAt: [number, number, number];
    };
  }

  function buildGeoBoxRigPosesFromSpecs(
    box: GeoDrawBoxState,
    resolution: [number, number],
    viewSpecs: Array<{
      ring: OrbitRingRole | 'held-out';
      ringId: string;
      azimuthDeg: number;
      elevationDeg: number;
      distanceScale: number;
      fileName: string;
    }>
  ): GeoBoxRigPose[] {
    const m = computeGeoBoxMetrics(box);
    const originLat = round7(m.centerLat);
    const originLon = round7(m.centerLon);
    const originAlt = m.baseEllipsoidalMeters;
    const centerAlt = originAlt + m.heightMeters * 0.5;
    const centerCartesian = Cesium.Cartesian3.fromDegrees(originLon, originLat, centerAlt);
    const enuToFixed = Cesium.Transforms.eastNorthUpToFixedFrame(centerCartesian);

    // Compute clean 3D bounding sphere & camera standoff so the entire box fills frame cleanly
    const radius = Math.sqrt(
      Math.pow(m.widthMeters * 0.5, 2) +
        Math.pow(m.depthMeters * 0.5, 2) +
        Math.pow(m.heightMeters * 0.5, 2)
    );
    const fovyDeg = Number(((2 * Math.atan(24 / (2 * activeLensMm)) * 180) / Math.PI).toFixed(2));
    const fovyRad = Cesium.Math.toRadians(fovyDeg);
    const standoff = Math.max(radius * 2.35, radius / Math.max(0.2, Math.sin(fovyRad * 0.36)));
    const K = computePinholeK(resolution[0], resolution[1], fovyDeg);
    const targetEnu: [number, number, number] = [0, 0, roundTo(m.heightMeters * 0.5, 4)];

    const poses: GeoBoxRigPose[] = [];
    viewSpecs.forEach((spec, i) => {
      const rangeMeters = standoff * spec.distanceScale;
      const azRad = Cesium.Math.toRadians(spec.azimuthDeg);
      const elRad = Cesium.Math.toRadians(spec.elevationDeg);
      const horiz = rangeMeters * Math.cos(elRad);
      // Camera offset in local ENU relative to box center midpoint
      const east = horiz * Math.sin(azRad);
      const north = horiz * Math.cos(azRad);
      const upFromMid = rangeMeters * Math.sin(elRad);
      const upFromBase = m.heightMeters * 0.5 + upFromMid;

      const camCartesian = Cesium.Matrix4.multiplyByPoint(
        enuToFixed,
        new Cesium.Cartesian3(east, north, upFromMid),
        new Cesium.Cartesian3()
      );
      const camCarto = Cesium.Cartographic.fromCartesian(camCartesian);
      const heading = (spec.azimuthDeg + 180) % 360;
      const pitch = -spec.elevationDeg;

      const camEnu: [number, number, number] = [
        roundTo(east, 6),
        roundTo(north, 6),
        roundTo(upFromBase, 6),
      ];
      // Match Cesium heading = (az + 180) % 360 camera "up" direction for near-nadir views
      const nadirUpHint: [number, number, number] = [-Math.sin(azRad), -Math.cos(azRad), 0];
      const c2wOpenCv = buildLookAtC2W(camEnu, targetEnu, 'opencv', nadirUpHint).map((v) =>
        roundTo(v, 6)
      );
      const c2wOpenGl = openCvToOpenGlC2W(c2wOpenCv).map((v) => roundTo(v, 6));
      const qRaw = rotationMatrixToQuaternion(extractRotation3x3(c2wOpenCv));
      const quaternionOpenCv: UnitQuaternion = {
        qw: roundTo(qRaw.qw, 9),
        qx: roundTo(qRaw.qx, 9),
        qy: roundTo(qRaw.qy, 9),
        qz: roundTo(qRaw.qz, 9),
      };

      poses.push({
        index: i + 1,
        ring: spec.ring,
        ringId: spec.ringId,
        fileName: spec.fileName,
        lat: Number(Cesium.Math.toDegrees(camCarto.latitude).toFixed(7)),
        lon: Number(Cesium.Math.toDegrees(camCarto.longitude).toFixed(7)),
        height: Number(camCarto.height.toFixed(2)),
        heading: Number(heading.toFixed(2)),
        pitch: Number(pitch.toFixed(2)),
        roll: 0,
        fovyDeg,
        enuPositionMeters: [roundTo(east, 3), roundTo(north, 3), roundTo(upFromBase, 3)],
        c2w_enu_zup_rowmajor: c2wOpenCv,
        c2w_enu_zup_opengl_rowmajor: c2wOpenGl,
        K,
        quaternionOpenCv,
        // Three.js Y-up right-handed metric coordinates (X = East, Y = Up from box base, Z = South = -North)
        threeJsLocalMeters: {
          position: [
            Number(east.toFixed(3)),
            Number(upFromBase.toFixed(3)),
            Number((-north).toFixed(3)),
          ],
          lookAt: [0, Number((m.heightMeters * 0.5).toFixed(3)), 0],
        },
      });
    });

    return poses;
  }

  function computeGeoBoxCaptureRig(
    box: GeoDrawBoxState,
    totalOrbitalViews: number,
    resolution: [number, number] = [1920, 1080]
  ): GeoBoxRigPose[] {
    const ringSpecs = getOrbitRingSpecs(totalOrbitalViews);
    const viewSpecs: Array<{
      ring: OrbitRingRole;
      ringId: string;
      azimuthDeg: number;
      elevationDeg: number;
      distanceScale: number;
      fileName: string;
    }> = [];
    let idx = 1;
    for (const spec of ringSpecs) {
      for (let i = 0; i < spec.count; i++) {
        const az = (i * 360) / spec.count + spec.phaseOffsetDeg;
        viewSpecs.push({
          ring: spec.role,
          ringId: spec.id,
          azimuthDeg: az,
          elevationDeg: spec.elevationDeg,
          distanceScale: spec.distanceScale,
          fileName: `frames/view_${String(idx).padStart(3, '0')}.png`,
        });
        idx += 1;
      }
    }
    return buildGeoBoxRigPosesFromSpecs(box, resolution, viewSpecs);
  }

  function computeGeoBoxHeldOutRig(
    box: GeoDrawBoxState,
    totalOrbitalViews: number,
    resolution: [number, number] = [1920, 1080],
    heldOutCount = DEFAULT_HELDOUT_VIEW_COUNT
  ): GeoBoxRigPose[] {
    const heldOutSpecs = getHeldOutOrbitViews(totalOrbitalViews, heldOutCount);
    return buildGeoBoxRigPosesFromSpecs(
      box,
      resolution,
      heldOutSpecs.map((spec) => ({
        ring: 'held-out',
        ringId: spec.bandId,
        azimuthDeg: spec.azimuthDeg,
        elevationDeg: spec.elevationDeg,
        distanceScale: spec.distanceScale,
        fileName: `heldout/view_${String(spec.index).padStart(3, '0')}.png`,
      }))
    );
  }

  function loadGeoBoxRigIntoRenderPath(): void {
    if (!geoBox || !viewer) return;
    const [targetW, targetH] = resolveEffectiveRenderResolution({
      pathJson: null,
      dropdownOverride: renderPathResolutionOverride,
    });
    const poses = computeGeoBoxCaptureRig(geoBox, geoBoxCaptureViews, [targetW, targetH]);
    const m = computeGeoBoxMetrics(geoBox);
    const slug =
      m.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'site-asset';
    const samples: RenderPathSample[] = poses.map((p, i) => ({
      t: Number((i / 30).toFixed(4)),
      lat: p.lat,
      lon: p.lon,
      height: p.height,
      heading: p.heading,
      pitch: p.pitch,
      roll: p.roll,
      fovyDeg: p.fovyDeg,
    }));

    finalizeLoadedRenderPath(
      {
        fileName: `${slug}-${poses.length}f-orbit.json`,
        site: m.name,
        fps: 30,
        resolution: [targetW, targetH],
        samples,
      },
      'RIG',
      `Loaded Geo-Box multi-ring orbit (${poses.length} views @ ${targetW}×${targetH}) into Render Path — use Render to Folder or Render Frames.`,
      `Loaded ${poses.length}-view orbit into Render Path`
    );
    setActiveCard('capture');
  }

  function buildGeoBoxAnchorsJson(box: GeoDrawBoxState): FlyoverAnchor[] {
    const m = computeGeoBoxMetrics(box);
    const originLat = round7(m.centerLat);
    const originLon = round7(m.centerLon);
    const baseElev = roundTo(m.baseEllipsoidalMeters, 2);
    return [
      {
        name: 'A1_origin',
        role: 'origin',
        lat: formatDms(originLat, 'lat'),
        lon: formatDms(originLon, 'lon'),
        elev_m: baseElev,
        es_alt: baseElev,
        note: `${m.name} — Geo-Box center ground origin (0,0,0) in local ENU`,
      },
      {
        name: 'A2_box_SW',
        role: 'anchor',
        lat: formatDms(box.south, 'lat'),
        lon: formatDms(box.west, 'lon'),
        elev_m: baseElev,
        note: 'Geo-Box Southwest footprint corner',
      },
      {
        name: 'A3_box_SE',
        role: 'anchor',
        lat: formatDms(box.south, 'lat'),
        lon: formatDms(box.east, 'lon'),
        elev_m: baseElev,
        note: 'Geo-Box Southeast footprint corner',
      },
      {
        name: 'A4_box_NE',
        role: 'anchor',
        lat: formatDms(box.north, 'lat'),
        lon: formatDms(box.east, 'lon'),
        elev_m: baseElev,
        note: 'Geo-Box Northeast footprint corner',
      },
      {
        name: 'A5_box_NW',
        role: 'anchor',
        lat: formatDms(box.north, 'lat'),
        lon: formatDms(box.west, 'lon'),
        elev_m: baseElev,
        note: 'Geo-Box Northwest footprint corner',
      },
    ];
  }

  function buildGeoBoxCameraMatricesJson(
    box: GeoDrawBoxState,
    poses: GeoBoxRigPose[],
    plannedPoses?: GeoBoxRigPose[]
  ): CameraMatricesDocument {
    const m = computeGeoBoxMetrics(box);
    const originLat = round7(m.centerLat);
    const originLon = round7(m.centerLon);
    const originAlt = roundTo(m.baseEllipsoidalMeters, 2);
    const origin = { lat: originLat, lon: originLon, alt: originAlt };
    const fps = 30;
    const fmtCoord = (v: number) => v.toFixed(7).replace(/0+$/, '').replace(/\.$/, '');

    const corners: Array<{ name: string; lat: number; lon: number }> = [
      { name: 'A1_origin', lat: originLat, lon: originLon },
      { name: 'A2_box_SW', lat: box.south, lon: box.west },
      { name: 'A3_box_SE', lat: box.south, lon: box.east },
      { name: 'A4_box_NE', lat: box.north, lon: box.east },
      { name: 'A5_box_NW', lat: box.north, lon: box.west },
    ];

    const anchorsEnu = corners.map((c) => {
      const enu = wgs84ToEnuEllipsoidal(c.lat, c.lon, originAlt, origin);
      return {
        name: c.name,
        E: roundTo(enu[0], 2),
        N: roundTo(enu[1], 2),
        U: roundTo(enu[2], 2),
      };
    });

    return {
      name: m.name,
      frames_count: poses.length,
      fps,
      quotable: false,
      conventions: {
        world: `ENU metres from A1_origin ground point (${fmtCoord(originLat)}, ${fmtCoord(originLon)}, ${originAlt} m ASL): x=East, y=North, z=Up`,
        camera: 'OpenCV: x=right, y=down, z=forward (up = -y)',
        matrix:
          'camera-to-world, 4x4, row-major, translation in last column; world_point = c2w @ [x_cam, y_cam, z_cam, 1]; invert for world-to-camera',
        intrinsics: 'pinhole, principal point at image centre, fx=fy=(H/2)/tan(fov_v/2); no distortion',
        source:
          'NoDRONE Geo-Coordinate Draw Box orbital rig computed in WGS84 ellipsoidal ECEF->ENU frame',
      },
      verification: {
        ...computePoseVerificationStats(poses, [0, 0, roundTo(m.heightMeters * 0.5, 4)], origin),
        ...(plannedPoses ? { planned_vs_cesium: comparePlannedVsCesium(plannedPoses, poses) } : {}),
      },
      anchors_enu: anchorsEnu,
      frames: poses.map((p, i) => ({
        frame: i,
        time_s: roundTo(i / fps, 4),
        c2w_enu_zup_rowmajor: p.c2w_enu_zup_rowmajor,
        K: p.K,
        lat: p.lat,
        lon: p.lon,
        alt_asl_m: p.height,
      })),
    };
  }

  function buildGeoBoxTrajectoryJson(
    box: GeoDrawBoxState,
    poses: GeoBoxRigPose[],
    resolution: [number, number]
  ): BlenderTrajectoryDocument {
    const m = computeGeoBoxMetrics(box);
    const originLat = round7(m.centerLat);
    const originLon = round7(m.centerLon);
    const originAlt = roundTo(m.baseEllipsoidalMeters, 2);
    const fmtCoord = (v: number) => v.toFixed(7).replace(/0+$/, '').replace(/\.$/, '');
    const firstK = poses[0]?.K ?? computePinholeK(resolution[0], resolution[1], 40);
    const fMm = blenderFocalLengthMm(firstK.fx, firstK.width, 36.0);

    return {
      site: m.name,
      convention: 'opencv',
      fps: 30,
      quotable: false,
      world: `ENU metres from A1_origin ground point (${fmtCoord(originLat)}, ${fmtCoord(originLon)}, ${originAlt} m ASL): x=East, y=North, z=Up`,
      camera: 'OpenCV: x=right, y=down, z=forward (Blender G-buffer renderer applies OpenCV->OpenGL flip)',
      blender_focal_mm: fMm,
      sensor_width_mm: 36.0,
      resolution,
      trajectory: poses.map((p, i) => ({
        frame: i,
        x_enu: p.c2w_enu_zup_rowmajor[3],
        y_enu: p.c2w_enu_zup_rowmajor[7],
        z_enu: p.c2w_enu_zup_rowmajor[11],
        qx: p.quaternionOpenCv.qx,
        qy: p.quaternionOpenCv.qy,
        qz: p.quaternionOpenCv.qz,
        qw: p.quaternionOpenCv.qw,
      })),
    };
  }

  async function buildGeoBoxProvenanceJson(
    box: GeoDrawBoxState,
    entries: ZipEntryInput[]
  ): Promise<Record<string, unknown>> {
    const m = computeGeoBoxMetrics(box);
    const artifacts: Array<{ path: string; sizeBytes: number; sha256: string }> = [];
    for (const entry of entries) {
      const digest = await sha256Hex(entry.data);
      artifacts.push({
        path: entry.name,
        sizeBytes: entry.data.byteLength,
        sha256: digest,
      });
    }
    const activeSurvey = getActiveSurvey();
    return {
      schema: 'nodrone-provenance/1.0',
      site: m.name,
      survey: {
        surveyId: activeSurvey.surveyId,
        capturedAt: activeSurvey.capturedAt,
        label: activeSurvey.label,
        status: activeSurvey.status,
        compareSurveyId,
      },
      exportedAt: new Date().toISOString(),
      quotable: false,
      provenanceTag: 'observed_guide_internal',
      complianceBoundary:
        'Visual cinematography and spatial guide registration only; non-quotable (quotable: false).',
      attributionPolicy:
        'CesiumJS / Google 3D Tiles attribution badges composited onto all captured PNG guide frames.',
      artifactCount: artifacts.length,
      artifacts,
    };
  }

  function buildSplatStudioManifest(
    box: GeoDrawBoxState,
    poses: GeoBoxRigPose[],
    resolution: [number, number]
  ): Record<string, unknown> {
    const m = computeGeoBoxMetrics(box);
    const activeSurvey = getActiveSurvey();
    const centerCartesian = Cesium.Cartesian3.fromDegrees(
      m.centerLon,
      m.centerLat,
      m.baseEllipsoidalMeters + m.heightMeters * 0.5
    );
    const firstK = poses[0]?.K ?? computePinholeK(resolution[0], resolution[1], 40);
    const blenderFocalMm = blenderFocalLengthMm(firstK.fx, firstK.width, 36.0);
    return {
      schema: 'nodrone-splat-bundle/1.2',
      targetStudio: 'SplatEarthTheory (-splatthat)',
      exportedAt: new Date().toISOString(),
      quotable: false,
      provenance: 'observed_guide_internal',
      survey: {
        surveyId: activeSurvey.surveyId,
        capturedAt: activeSurvey.capturedAt,
        label: activeSurvey.label,
        status: activeSurvey.status,
        compareSurveyId,
      },
      asset: {
        name: m.name,
        slug: m.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'site-asset',
      },
      bounds: {
        wgs84: {
          south: m.south,
          north: m.north,
          west: m.west,
          east: m.east,
          centerLat: m.centerLat,
          centerLon: m.centerLon,
          baseEllipsoidalMeters: m.baseEllipsoidalMeters,
          ceilingEllipsoidalMeters: m.ceilingEllipsoidalMeters,
        },
        ecefCenterMeters: [
          Number(centerCartesian.x.toFixed(3)),
          Number(centerCartesian.y.toFixed(3)),
          Number(centerCartesian.z.toFixed(3)),
        ],
        localMetricDimensions: {
          widthMeters: m.widthMeters,
          depthMeters: m.depthMeters,
          heightMeters: m.heightMeters,
          areaSqMeters: m.areaSqMeters,
          coordinateSystem: 'Three.js Y-up right-handed (X=East, Y=Up from box base, Z=South)',
          geodesyMethod: 'WGS84 ellipsoidal ECEF->ENU (a=6378137.0, 1/f=298.257223563)',
        },
      },
      sceneContext: {
        lensMm: activeLensMm,
        blenderFocalMm,
        sensorWidthMm: 36.0,
        pinholeIntrinsics: firstK,
        resolution,
        worldTerrain: worldTerrainEnabled,
        google3DTiles: google3DEnabled,
        sse: currentSSE,
        verticalOffsetMeters: currentHeightOffset,
        tilesets: activeTilesets.map((t) => ({
          ionAssetId: t.id,
          name: t.name,
          visible: t.visible,
        })),
        weather: lastWeatherData
          ? {
              stationName: lastWeatherData.stationName,
              condition: lastWeatherData.condition,
              tempC: lastWeatherData.tempC,
              cloudCoverPct: lastWeatherData.cloudCoverPct,
              windSpeedMps: lastWeatherData.windSpeedMps,
              windDeg: lastWeatherData.windDeg,
            }
          : null,
      },
      captureRig: {
        totalViews: poses.length,
        poses,
      },
    };
  }

  function buildGeoBoxCameraPathJson(
    box: GeoDrawBoxState,
    poses: GeoBoxRigPose[],
    resolution: [number, number]
  ): Record<string, unknown> {
    const m = computeGeoBoxMetrics(box);
    const activeSurvey = getActiveSurvey();
    return {
      schema: 'nodrone-camera-path/1',
      site: m.name,
      surveyId: activeSurvey.surveyId,
      capturedAt: activeSurvey.capturedAt,
      recordedAt: new Date().toISOString(),
      quotable: false,
      mode: 'geo-box-multiview',
      render: {
        fps: 30,
        resolution,
      },
      samples: poses.map((p, idx) => ({
        t: Number((idx / 30).toFixed(4)),
        lat: p.lat,
        lon: p.lon,
        height: p.height,
        heading: p.heading,
        pitch: p.pitch,
        roll: p.roll,
        fovyDeg: p.fovyDeg,
      })),
    };
  }

  function captureCanvasPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
    return new Promise((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error('Canvas PNG capture returned null blob.'));
      }, 'image/png');
    });
  }

  async function captureGeoBoxStudioBundle(): Promise<void> {
    if (!viewer?.scene || !geoBox || isCapturingGeoBox || isRenderingPath) return;
    if (isRecording) {
      showToast('Stop live recording before capturing a Studio Bundle.', 'error');
      return;
    }

    const boxSnapshot = { ...geoBox };
    const m = computeGeoBoxMetrics(boxSnapshot);
    const canvas = viewer.scene.canvas as HTMLCanvasElement;
    const container = el<HTMLDivElement>('cesium-container');
    if (!container) return;

    const [targetW, targetH] = resolveEffectiveRenderResolution({
      pathJson: null,
      dropdownOverride: renderPathResolutionOverride,
    });
    const chkTrainingMode = el<HTMLInputElement>('chk-box-training-mode');
    const selectTrainingSSE = el<HTMLSelectElement>('select-box-training-sse');
    const chkHeldOut = el<HTMLInputElement>('chk-box-heldout');
    const chkMetricDepth = el<HTMLInputElement>('chk-box-metric-depth');
    const trainingMode = chkTrainingMode ? chkTrainingMode.checked : geoBoxTrainingMode;
    const trainingSSE = parseTrainingModeSSE(selectTrainingSSE ? selectTrainingSSE.value : geoBoxTrainingSSE);
    const includeHeldOut = chkHeldOut ? chkHeldOut.checked : geoBoxIncludeHeldOut;
    const includeMetricDepth = chkMetricDepth ? chkMetricDepth.checked : true;

    const poses = computeGeoBoxCaptureRig(boxSnapshot, geoBoxCaptureViews, [targetW, targetH]);
    const heldOutPoses = includeHeldOut
      ? computeGeoBoxHeldOutRig(
          boxSnapshot,
          geoBoxCaptureViews,
          [targetW, targetH],
          DEFAULT_HELDOUT_VIEW_COUNT
        )
      : [];
    const total = poses.length + heldOutPoses.length;

    stopRenderPathPreview();
    isCapturingGeoBox = true;
    geoBoxCaptureCancelled = false;
    setGeoBoxDrawing(false);
    setFlightMode('explore');
    syncGeoBoxUI();

    // Save camera, FOV, render loop, resolution settings, container/canvas styles, HUD visibility, and helper states
    const savedUseDefaultLoop = viewer.useDefaultRenderLoop;
    const savedUseBrowserRecommendedResolution = viewer.useBrowserRecommendedResolution;
    const savedResolutionScale = viewer.resolutionScale;
    const savedCameraPos = viewer.camera.position.clone();
    const savedHeading = viewer.camera.heading;
    const savedPitch = viewer.camera.pitch;
    const savedRoll = viewer.camera.roll;
    const savedFov =
      viewer.camera.frustum && typeof viewer.camera.frustum.fov === 'number'
        ? viewer.camera.frustum.fov
        : null;
    const savedOverlaySnapshot = captureOverlayStateSnapshot();
    let trainingSnapshot: TrainingModeSceneSnapshot | null = null;
    let googleCacheSnapshot: CaptureTilesetCacheSnapshot | null = null;

    const savedCanvasStyle = {
      width: canvas.style.width,
      height: canvas.style.height,
    };
    const savedContainerStyle = {
      position: container.style.position,
      top: container.style.top,
      left: container.style.left,
      right: container.style.right,
      bottom: container.style.bottom,
      width: container.style.width,
      height: container.style.height,
      minWidth: container.style.minWidth,
      minHeight: container.style.minHeight,
      maxWidth: container.style.maxWidth,
      maxHeight: container.style.maxHeight,
    };

    const hudElements = [
      document.querySelector('header') as HTMLElement | null,
      flightClusterGauge,
      boxDrawBanner,
      boxShapeBar,
      cardStage,
      summonGrid,
      spotlightTag,
      el<HTMLElement>('copilot-drawer'),
      flightHudBanner,
      recIndicator,
      document.querySelector('nav') as HTMLElement | null,
      el<HTMLElement>('btn-recall-hud'),
    ].filter((node): node is HTMLElement => Boolean(node));

    const savedHudDisplays = hudElements.map((node) => ({
      node,
      display: node.style.display,
    }));

    const outputCanvas = document.createElement('canvas');
    outputCanvas.width = targetW;
    outputCanvas.height = targetH;
    const outputCtx = outputCanvas.getContext('2d');
    const logoSafetyCache = new Map<string, boolean>();
    const zipEntries: ZipEntryInput[] = [];
    const startedAt = new Date().toISOString();

    interface BundleCapturePassStats {
      timeouts: number;
      timedOutViews: string[];
      settledBy: SettleReason[];
      perFrameWaitMs: number[];
      perViewTileStats: ViewTileStatsSnapshot[];
      perFrameFovRad: number[];
      perFrameFovDeg: number[];
      perFrameSplatCount: number[];
      helperEntitiesVisibleAtCapture: number[];
      frameFileNames: string[];
      capturedPoses: CapturedPose<GeoBoxRigPose>[];
      anyOverlaySplats: boolean;
      depthFileNamesByFrame: Map<string, string>;
      depthCapturedCount: number;
      depthSources: Set<MetricDepthSource>;
      depthMinMeters: number;
      depthMaxMeters: number;
      depthClippedPixels: number;
    }

    const createPassStats = (): BundleCapturePassStats => ({
      timeouts: 0,
      timedOutViews: [],
      settledBy: [],
      perFrameWaitMs: [],
      perViewTileStats: [],
      perFrameFovRad: [],
      perFrameFovDeg: [],
      perFrameSplatCount: [],
      helperEntitiesVisibleAtCapture: [],
      frameFileNames: [],
      capturedPoses: [],
      anyOverlaySplats: false,
      depthFileNamesByFrame: new Map<string, string>(),
      depthCapturedCount: 0,
      depthSources: new Set<MetricDepthSource>(),
      depthMinMeters: Number.POSITIVE_INFINITY,
      depthMaxMeters: 0,
      depthClippedPixels: 0,
    });

    // Box-base ENU frame inverse for live Cesium camera read-back & real 3D surface point sampling
    const originLat = round7(m.centerLat);
    const originLon = round7(m.centerLon);
    const originAlt = m.baseEllipsoidalMeters;
    const originCartesian = Cesium.Cartesian3.fromDegrees(originLon, originLat, originAlt);
    const enuToFixedOrigin = Cesium.Transforms.eastNorthUpToFixedFrame(originCartesian);
    const fixedToEnuOrigin = Cesium.Matrix4.inverseTransformation(
      enuToFixedOrigin,
      new Cesium.Matrix4()
    );

    const boxRadiusMeters = Math.sqrt(
      Math.pow(m.widthMeters * 0.5, 2) +
        Math.pow(m.depthMeters * 0.5, 2) +
        Math.pow(m.heightMeters * 0.5, 2)
    );
    const maxCamDistMeters = poses.reduce(
      (mx, p) => Math.max(mx, Math.hypot(p.enuPositionMeters[0], p.enuPositionMeters[1], p.enuPositionMeters[2])),
      Math.max(100, boxRadiusMeters * 2.5)
    );
    const depthUnitScaleFactor = selectMetricDepthUnitScale(maxCamDistMeters * 3.0);
    const depthCaptureSession = includeMetricDepth ? new CesiumDepthCaptureSession() : null;
    const pointAccumulator = new SurfacePointAccumulator({
      innerRadiusMeters: Math.max(40, boxRadiusMeters * 2.2),
      maxRadiusMeters: Math.max(1500, maxCamDistMeters * 4.5),
      innerVoxelMeters: Math.max(0.25, Math.min(0.6, boxRadiusMeters / 120)),
      outerVoxelMeters: Math.max(1.2, Math.min(3.0, boxRadiusMeters / 30)),
    });
    const sampleGridDims = computeSampleGridDimensions(poses.length, targetW, targetH, 36000);
    let attributionUnionRect: { minX: number; minY: number; maxX: number; maxY: number } | null =
      null;

    const readBackLiveCesiumPose = (basePose: GeoBoxRigPose): CapturedPose<GeoBoxRigPose> => {
      const cam = viewer.camera;
      if (!cam?.positionWC || !cam?.rightWC || !cam?.upWC || !cam?.directionWC) {
        return {
          pose: basePose,
          source: 'planned-fallback',
          reason: 'Cesium camera position/right/up/direction vectors missing after render',
        };
      }
      const posEnuVec = Cesium.Matrix4.multiplyByPoint(
        fixedToEnuOrigin,
        cam.positionWC,
        new Cesium.Cartesian3()
      );
      const rightEnuVec = Cesium.Matrix4.multiplyByPointAsVector(
        fixedToEnuOrigin,
        cam.rightWC,
        new Cesium.Cartesian3()
      );
      const upEnuVec = Cesium.Matrix4.multiplyByPointAsVector(
        fixedToEnuOrigin,
        cam.upWC,
        new Cesium.Cartesian3()
      );
      const dirEnuVec = Cesium.Matrix4.multiplyByPointAsVector(
        fixedToEnuOrigin,
        cam.directionWC,
        new Cesium.Cartesian3()
      );

      const posEnu: [number, number, number] = [posEnuVec.x, posEnuVec.y, posEnuVec.z];
      const c2wOpenCv = buildEnuOpenCvC2WFromBasis(
        posEnu,
        [rightEnuVec.x, rightEnuVec.y, rightEnuVec.z],
        [upEnuVec.x, upEnuVec.y, upEnuVec.z],
        [dirEnuVec.x, dirEnuVec.y, dirEnuVec.z]
      ).map((v) => roundTo(v, 6));
      const c2wOpenGl = openCvToOpenGlC2W(c2wOpenCv).map((v) => roundTo(v, 6));
      const qRaw = rotationMatrixToQuaternion(extractRotation3x3(c2wOpenCv));
      const quaternionOpenCv: UnitQuaternion = {
        qw: roundTo(qRaw.qw, 9),
        qx: roundTo(qRaw.qx, 9),
        qy: roundTo(qRaw.qy, 9),
        qz: roundTo(qRaw.qz, 9),
      };

      const liveFovyRad =
        cam.frustum && typeof cam.frustum.fovy === 'number' && Number.isFinite(cam.frustum.fovy) && cam.frustum.fovy > 0
          ? cam.frustum.fovy
          : null;
      const liveFovyDeg =
        liveFovyRad !== null ? Number(Cesium.Math.toDegrees(liveFovyRad).toFixed(4)) : basePose.fovyDeg;
      const liveK = computePinholeK(targetW, targetH, liveFovyDeg);
      const carto = Cesium.Cartographic.fromCartesian(cam.positionWC);

      const livePose: GeoBoxRigPose = {
        ...basePose,
        lat: carto ? Number(Cesium.Math.toDegrees(carto.latitude).toFixed(7)) : basePose.lat,
        lon: carto ? Number(Cesium.Math.toDegrees(carto.longitude).toFixed(7)) : basePose.lon,
        height: carto ? Number(carto.height.toFixed(3)) : basePose.height,
        heading: Number(Cesium.Math.toDegrees(cam.heading).toFixed(4)),
        pitch: Number(Cesium.Math.toDegrees(cam.pitch).toFixed(4)),
        roll: Number(Cesium.Math.toDegrees(cam.roll).toFixed(4)),
        fovyDeg: liveFovyDeg,
        enuPositionMeters: [roundTo(posEnu[0], 3), roundTo(posEnu[1], 3), roundTo(posEnu[2], 3)],
        c2w_enu_zup_rowmajor: c2wOpenCv,
        c2w_enu_zup_opengl_rowmajor: c2wOpenGl,
        K: liveK,
        quaternionOpenCv,
        threeJsLocalMeters: {
          position: [roundTo(posEnu[0], 3), roundTo(posEnu[2], 3), roundTo(-posEnu[1], 3)],
          lookAt: basePose.threeJsLocalMeters.lookAt,
        },
      };
      return { pose: livePose, source: 'cesium-live-readback' };
    };

    const updateProgress = (step: number, label: string) => {
      if (renderProgressText) {
        renderProgressText.textContent = `${label} ${step} / ${total} (${m.name})…`;
      }
      if (renderProgressBar) {
        const pct = total > 0 ? Math.min(100, Math.round((step / total) * 100)) : 0;
        renderProgressBar.style.width = `${pct}%`;
      }
    };

    try {
      // Activate cleanRenderActive guard so Geo-Box & path overlay builders cannot re-create visible helpers mid-capture
      cleanRenderActive = true;
      hideAllHelperGraphicsForCleanRender();
      viewer.dataSourceDisplay?.update?.(viewer.clock.currentTime);

      // Raise Google 3D tileset cache limits (1.5 GB cache, 1 GB overflow) during capture to avoid eviction thrashing
      googleCacheSnapshot = applyCaptureGoogleTilesetCache(google3DTileset);

      // Apply Training mode deterministic scene toggles, selected SSE, and Google 3D dynamicScreenSpaceError
      const extraTilesets = [google3DTileset, ...activeTilesets.map((t) => t.tileset)].filter(
        Boolean
      );
      if (trainingMode) {
        trainingSnapshot = applyTrainingModeSceneSettings(viewer, extraTilesets, {
          maximumScreenSpaceError: trainingSSE,
          google3DTileset,
        });
      }

      const renderSettingsJson = buildCaptureRenderSettingsJson({
        viewer,
        cesiumVersion: Cesium.VERSION || 'unknown',
        resolution: [targetW, targetH],
        trainingMode,
        currentSSE,
        trainingSSE,
        google3DTileset,
        extraTilesets,
        date: startedAt,
      });

      // Hide app HUD panels (keep Cesium/Google credits container visible for attribution compositing)
      for (const { node } of savedHudDisplays) {
        node.style.display = 'none';
      }
      if (renderProgressOverlay) {
        renderProgressOverlay.classList.remove('hidden');
        renderProgressOverlay.classList.add('flex');
      }
      updateProgress(0, 'Capturing Studio view');

      // Force output pixels to exact target resolution regardless of devicePixelRatio
      const dpr = window.devicePixelRatio || 1;
      viewer.useDefaultRenderLoop = false;
      viewer.useBrowserRecommendedResolution = false;
      viewer.resolutionScale = 1 / dpr;

      container.style.position = 'fixed';
      container.style.top = '0px';
      container.style.left = '0px';
      container.style.right = 'auto';
      container.style.bottom = 'auto';
      container.style.width = `${targetW}px`;
      container.style.height = `${targetH}px`;
      container.style.minWidth = `${targetW}px`;
      container.style.minHeight = `${targetH}px`;
      container.style.maxWidth = 'none';
      container.style.maxHeight = 'none';
      viewer.resize();

      await new Promise<void>((r) => window.requestAnimationFrame(() => r()));
      viewer.resize();

      canvas.style.width = `${targetW}px`;
      canvas.style.height = `${targetH}px`;
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }

      if (viewer.camera.frustum && typeof viewer.camera.frustum.aspectRatio === 'number') {
        viewer.camera.frustum.aspectRatio = targetW / targetH;
      }

      // Exact-pixel check before view 1 (identical to Render Path)
      const gl = viewer.scene?.context?._gl as WebGLRenderingContext | WebGL2RenderingContext | undefined;
      const drawingW = gl ? gl.drawingBufferWidth : canvas.width;
      const drawingH = gl ? gl.drawingBufferHeight : canvas.height;
      if (
        canvas.width !== targetW ||
        canvas.height !== targetH ||
        drawingW !== targetW ||
        drawingH !== targetH
      ) {
        throw new Error(
          `Canvas resolution mismatch before view 1: expected ${targetW}×${targetH}, got canvas ${canvas.width}×${canvas.height} (WebGL buffer ${drawingW}×${drawingH}, dpr=${dpr}). Aborting Capture Bundle.`
        );
      }

      const encoder = new TextEncoder();

      const capturePosePass = async (
        passPoses: GeoBoxRigPose[],
        label: string,
        progressOffset: number,
        collectSurfacePoints: boolean
      ): Promise<BundleCapturePassStats> => {
        const stats = createPassStats();
        const winScratch = new Cesium.Cartesian2();
        const pickedScratch = new Cesium.Cartesian3();
        const enuScratch = new Cesium.Cartesian3();
        const excludeBottomPx = Math.max(56, Math.round(targetH * 0.055));

        for (let i = 0; i < passPoses.length; i++) {
          if (geoBoxCaptureCancelled) break;
          const p = passPoses[i];
          updateProgress(progressOffset + i + 1, label);

          const placeViewCamera = () => {
            if (viewer.camera.frustum && typeof viewer.camera.frustum.aspectRatio === 'number') {
              viewer.camera.frustum.aspectRatio = targetW / targetH;
            }
            if (viewer.camera.frustum && typeof viewer.camera.frustum.fov === 'number') {
              viewer.camera.frustum.fov = computeAppliedFovRad(p.fovyDeg, targetW, targetH);
            }
            viewer.camera.setView({
              destination: Cesium.Cartesian3.fromDegrees(p.lon, p.lat, p.height),
              orientation: {
                heading: Cesium.Math.toRadians(p.heading),
                pitch: Cesium.Math.toRadians(p.pitch),
                roll: Cesium.Math.toRadians(p.roll),
              },
            });
          };

          const settle = await settleViewWithRetry({
            trainingMode,
            placeCamera: placeViewCamera,
            waitForSettle: (timeoutMs) => waitForRenderFrameSettled(timeoutMs),
            isCancelled: () => geoBoxCaptureCancelled,
          });
          if (settle.cancelled || geoBoxCaptureCancelled) break;
          if (settle.timedOut) {
            stats.timeouts += 1;
            stats.timedOutViews.push(p.fileName);
          }

          const appliedFov =
            viewer.camera.frustum && typeof viewer.camera.frustum.fov === 'number'
              ? Number(viewer.camera.frustum.fov)
              : NaN;

          stats.perFrameWaitMs.push(settle.waitMs);
          stats.settledBy.push(settle.settledBy);
          stats.perFrameFovRad.push(Number.isFinite(appliedFov) ? Number(appliedFov.toFixed(6)) : 0);
          stats.perFrameFovDeg.push(
            Number.isFinite(appliedFov) ? Number(Cesium.Math.toDegrees(appliedFov).toFixed(3)) : 0
          );

          // Re-hide every helper entity + map labels right before capture, flush EntityVisualizer, then render once.
          // While Training mode is ON, suppress splat drawing during Cesium's postRender so training frames stay pure 3D Tiles.
          hideAllHelperGraphicsForCleanRender();
          stats.helperEntitiesVisibleAtCapture.push(countVisibleHelperEntities());
          viewer.dataSourceDisplay?.update?.(viewer.clock.currentTime);
          if (trainingMode) suppressSplatOverlayRender = true;
          try {
            viewer.scene.render();
          } finally {
            suppressSplatOverlayRender = false;
          }
          stats.perViewTileStats.push(readCaptureTilesetStats(viewer, extraTilesets));

          // Read back the exact live Cesium WebGL camera pose so exported matrices match rendered pixels to machine precision
          const exactPose = readBackLiveCesiumPose(p);
          stats.capturedPoses.push(exactPose);

          // Do NOT composite splat overlay into Capture Bundle frames while Training mode is ON
          const overlayCanvas = trainingMode
            ? null
            : (splatOverlay?.renderForCapture(viewer, targetW, targetH) ?? null);
          const overlayStats = trainingMode ? null : splatOverlay?.getActiveSplatStats();
          const frameSplatCount =
            overlayCanvas && overlayStats?.hasVisibleSplat ? overlayStats.splatCount : 0;
          if (frameSplatCount > 0) stats.anyOverlaySplats = true;
          stats.perFrameSplatCount.push(frameSplatCount);

          let pngBlob: Blob;
          if (outputCtx) {
            outputCtx.clearRect(0, 0, targetW, targetH);
            outputCtx.drawImage(canvas, 0, 0, targetW, targetH);
            if (overlayCanvas && overlayCanvas !== canvas) {
              try {
                outputCtx.drawImage(overlayCanvas, 0, 0, targetW, targetH);
              } catch {
                // Ignore transient overlay draw errors
              }
            }

            // Sample real 3D surface positions + clean pixel RGB directly from rendered Google 3D Tiles BEFORE attribution bar
            if (collectSurfacePoints && viewer.scene.pickPositionSupported) {
              try {
                const framePixels = outputCtx.getImageData(0, 0, targetW, targetH).data;
                const sampleCoords = buildSampleGridCoordinates(
                  targetW,
                  targetH,
                  sampleGridDims.cols,
                  sampleGridDims.rows,
                  excludeBottomPx,
                  i
                );
                const sampleStartMs = performance.now();
                const perViewBudgetMs = 450;
                for (let k = 0; k < sampleCoords.length; k++) {
                  if (k > 0 && (k & 31) === 0 && performance.now() - sampleStartMs > perViewBudgetMs) {
                    break;
                  }
                  const sc = sampleCoords[k];
                  const pickPt = toCesiumPickPixelCenter(sc.x, sc.y);
                  winScratch.x = pickPt.x;
                  winScratch.y = pickPt.y;
                  const hit = viewer.scene.pickPosition(winScratch, pickedScratch);
                  if (!hit || !Number.isFinite(hit.x) || !Number.isFinite(hit.y) || !Number.isFinite(hit.z)) {
                    continue;
                  }
                  Cesium.Matrix4.multiplyByPoint(fixedToEnuOrigin, hit, enuScratch);
                  const pixIdx = (sc.y * targetW + sc.x) * 4;
                  pointAccumulator.addSample(
                    enuScratch.x,
                    enuScratch.y,
                    enuScratch.z,
                    framePixels[pixIdx],
                    framePixels[pixIdx + 1],
                    framePixels[pixIdx + 2]
                  );
                }
              } catch {
                // Ignore isolated frame readback errors; final count is logged honestly
              }
            }

            const creditRect = compositeCreditsOntoFrame(
              outputCtx,
              targetW,
              targetH,
              container,
              logoSafetyCache
            );
            if (creditRect && creditRect.width > 0 && creditRect.height > 0) {
              const pad = 4;
              const minX = Math.max(0, Math.floor(creditRect.x - pad));
              const minY = Math.max(0, Math.floor(creditRect.y - pad));
              const maxX = Math.min(targetW, Math.ceil(creditRect.x + creditRect.width + pad));
              const maxY = Math.min(targetH, Math.ceil(creditRect.y + creditRect.height + pad));
              if (!attributionUnionRect) {
                attributionUnionRect = { minX, minY, maxX, maxY };
              } else {
                attributionUnionRect.minX = Math.min(attributionUnionRect.minX, minX);
                attributionUnionRect.minY = Math.min(attributionUnionRect.minY, minY);
                attributionUnionRect.maxX = Math.max(attributionUnionRect.maxX, maxX);
                attributionUnionRect.maxY = Math.max(attributionUnionRect.maxY, maxY);
              }
            }
          }

          // Start GPU depth readback synchronously right after render (before async PNG encoding yields)
          // so WebGL depth textures & frustumCommandsList stay locked to this exact rendered frame.
          const depthCapturePromise = depthCaptureSession
            ? depthCaptureSession
                .captureFrame(viewer, targetW, targetH, depthUnitScaleFactor, {
                  triggerPickResolve: true,
                  cesiumCartesian2Ctor: Cesium.Cartesian2,
                })
                .catch(() => null)
            : null;

          if (outputCtx) {
            try {
              pngBlob = await captureCanvasPngBlob(outputCanvas);
            } catch {
              pngBlob = await captureCanvasPngBlob(canvas);
            }
          } else {
            pngBlob = await captureCanvasPngBlob(canvas);
          }

          const pngBytes = new Uint8Array(await pngBlob.arrayBuffer());
          zipEntries.push({
            name: p.fileName,
            data: pngBytes,
          });
          stats.frameFileNames.push(p.fileName);

          // Await matching 16-bit grayscale metric Z-depth PNG encoded from this frame's GPU depth readback
          if (depthCapturePromise) {
            const depthCapture = await depthCapturePromise;
            if (depthCapture) {
              const depthPath = depthFilePathForFrame(p.fileName);
              zipEntries.push({
                name: depthPath,
                data: depthCapture.pngBytes,
              });
              stats.depthFileNamesByFrame.set(p.fileName, depthPath);
              stats.depthCapturedCount++;
              stats.depthSources.add(depthCapture.depthSource);
              if (
                depthCapture.minDepthMeters !== null &&
                depthCapture.minDepthMeters < stats.depthMinMeters
              ) {
                stats.depthMinMeters = depthCapture.minDepthMeters;
              }
              if (
                depthCapture.maxDepthMeters !== null &&
                depthCapture.maxDepthMeters > stats.depthMaxMeters
              ) {
                stats.depthMaxMeters = depthCapture.maxDepthMeters;
              }
              stats.depthClippedPixels += depthCapture.clippedPixelCount;
            }
          }
        }
        return stats;
      };

      const trainingStats = await capturePosePass(poses, 'Capturing Studio view', 0, true);
      const heldOutStats =
        includeHeldOut && heldOutPoses.length > 0 && !geoBoxCaptureCancelled
          ? await capturePosePass(heldOutPoses, 'Capturing Held-out view', poses.length, false)
          : createPassStats();

      if (!geoBoxCaptureCancelled && trainingStats.frameFileNames.length > 0) {
        const finishedAt = new Date().toISOString();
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

        const realSurfacePoints = pointAccumulator.toPoints(65000);
        const pointCloudStats = pointAccumulator.getStats();
        const pointCloudSource: 'cesium-surface-pick' | 'none' =
          realSurfacePoints.length > 0 ? 'cesium-surface-pick' : 'none';
        const plyFilePath = realSurfacePoints.length > 0 ? 'points3d.ply' : undefined;

        // Build clean binary PNG mask covering strictly the attribution bar (white=keep, black=ignore)
        let attributionMaskBytes: Uint8Array | null = null;
        let attributionMaskPath: string | undefined;
        if (attributionUnionRect) {
          try {
            const maskCanvas = document.createElement('canvas');
            maskCanvas.width = targetW;
            maskCanvas.height = targetH;
            const maskCtx = maskCanvas.getContext('2d');
            if (maskCtx) {
              maskCtx.fillStyle = '#ffffff';
              maskCtx.fillRect(0, 0, targetW, targetH);
              maskCtx.fillStyle = '#000000';
              maskCtx.fillRect(
                attributionUnionRect.minX,
                attributionUnionRect.minY,
                attributionUnionRect.maxX - attributionUnionRect.minX,
                attributionUnionRect.maxY - attributionUnionRect.minY
              );
              const maskBlob = await captureCanvasPngBlob(maskCanvas);
              attributionMaskBytes = new Uint8Array(await maskBlob.arrayBuffer());
              attributionMaskPath = 'masks/attribution_mask.png';
            }
          } catch {
            attributionMaskBytes = null;
            attributionMaskPath = undefined;
          }
        }

        const buildBundleRenderLog = (
          stats: BundleCapturePassStats,
          outputMode: string,
          includePointCloudMeta: boolean
        ) => {
          const firstFovRad = stats.perFrameFovRad.length > 0 ? stats.perFrameFovRad[0] : null;
          const firstFovDeg = stats.perFrameFovDeg.length > 0 ? stats.perFrameFovDeg[0] : null;
          const maxOverlaySplatCount = stats.perFrameSplatCount.reduce(
            (mx, n) => (n > mx ? n : mx),
            0
          );
          return {
            frameCount: stats.frameFileNames.length,
            fps: 30,
            resolution: [targetW, targetH] as [number, number],
            cleanRender: true,
            trainingMode,
            cameraPoseSource: 'cesium-live-readback',
            ...(includePointCloudMeta
              ? {
                  pointCloudSource,
                  pointCloudCount: realSurfacePoints.length,
                  pointCloudStats,
                  plyFilePath: plyFilePath ?? null,
                  attributionMaskPath: attributionMaskPath ?? null,
                }
              : {}),
            helperEntitiesVisibleAtCapture: stats.helperEntitiesVisibleAtCapture,
            timeouts: stats.timeouts,
            timedOutViews: stats.timedOutViews,
            settledBy: stats.settledBy,
            fovRad: firstFovRad,
            fovDeg: firstFovDeg,
            perFrameFovRad: stats.perFrameFovRad,
            perFrameFovDeg: stats.perFrameFovDeg,
            perFrameWaitMs: stats.perFrameWaitMs,
            perViewTileStats: stats.perViewTileStats,
            frameFileNames: stats.frameFileNames,
            metricDepthEnabled: includeMetricDepth,
            metricDepthCapturedCount: stats.depthCapturedCount,
            metricDepthUnitScaleFactor: stats.depthCapturedCount > 0 ? depthUnitScaleFactor : null,
            metricDepthSources: Array.from(stats.depthSources),
            metricDepthMinMeters:
              stats.depthCapturedCount > 0 && Number.isFinite(stats.depthMinMeters)
                ? stats.depthMinMeters
                : null,
            metricDepthMaxMeters:
              stats.depthCapturedCount > 0 && stats.depthMaxMeters > 0
                ? stats.depthMaxMeters
                : null,
            metricDepthClippedPixels: stats.depthClippedPixels,
            overlaySplats: stats.anyOverlaySplats,
            overlaySplatCount: maxOverlaySplatCount,
            perFrameSplatCount: stats.perFrameSplatCount,
            startedAt,
            finishedAt,
            outputMode,
          };
        };

        const anchor = {
          lat: m.centerLat,
          lon: m.centerLon,
          baseHeightMeters: m.baseEllipsoidalMeters,
        };
        const anchorsJson = buildGeoBoxAnchorsJson(boxSnapshot);
        const cameraMatricesJson = buildGeoBoxCameraMatricesJson(boxSnapshot, capturedTrainingPoses, poses);
        const trajectoryJson = buildGeoBoxTrajectoryJson(
          boxSnapshot,
          capturedTrainingPoses,
          [targetW, targetH]
        );
        const bundleManifest = buildSplatStudioManifest(
          boxSnapshot,
          capturedTrainingPoses,
          [targetW, targetH]
        );
        const cameraPathJson = buildGeoBoxCameraPathJson(
          boxSnapshot,
          capturedTrainingPoses,
          [targetW, targetH]
        );
        const geoJson = buildGeoBoxGeoJson(boxSnapshot);
        const buildDepthMapMeta = (stats: BundleCapturePassStats) =>
          stats.depthCapturedCount > 0
            ? {
                format: 'png16-grayscale' as const,
                depth_unit_scale_factor: depthUnitScaleFactor,
                encoding: `eye_z_meters = uint16 * ${depthUnitScaleFactor}; 0 = sky/invalid`,
                max_representable_meters: Number((65535 * depthUnitScaleFactor).toFixed(3)),
                captured_count: stats.depthCapturedCount,
                depth_sources: Array.from(stats.depthSources),
              }
            : undefined;

        // Training manifests strictly include ONLY training poses (never held-out poses)
        const transformsJson = buildNerfstudioTransformsJson(
          capturedTrainingPoses.map((p) => ({
            ...p,
            depthFileName: trainingStats.depthFileNamesByFrame.get(p.fileName),
          })),
          {
            siteName: m.name,
            anchor,
            plyFilePath,
            maskPath: attributionMaskPath,
            pointCloudSource,
            pointCloudCount: realSurfacePoints.length,
            depthUnitScaleFactor:
              trainingStats.depthCapturedCount > 0 ? depthUnitScaleFactor : undefined,
            depthMapMeta: buildDepthMapMeta(trainingStats),
          }
        );
        const colmapSparse = buildColmapSparseTextFiles(capturedTrainingPoses, realSurfacePoints);
        const renderLogJson = buildBundleRenderLog(trainingStats, 'capture-bundle-zip', true);

        const manifestEntries: ZipEntryInput[] = [
          {
            name: 'anchors.json',
            data: encoder.encode(JSON.stringify(anchorsJson, null, 2)),
          },
          {
            name: 'camera_matrices.json',
            data: encoder.encode(JSON.stringify(cameraMatricesJson, null, 2)),
          },
          {
            name: 'trajectory.json',
            data: encoder.encode(JSON.stringify(trajectoryJson, null, 2)),
          },
          {
            name: 'transforms.json',
            data: encoder.encode(JSON.stringify(transformsJson, null, 2)),
          },
          ...(realSurfacePoints.length > 0
            ? [
                {
                  name: 'points3d.ply',
                  data: encodeBinaryPlyPointCloud(realSurfacePoints),
                },
              ]
            : []),
          ...(attributionMaskBytes && attributionMaskPath
            ? [
                {
                  name: attributionMaskPath,
                  data: attributionMaskBytes,
                },
              ]
            : []),
          {
            name: 'sparse/0/cameras.txt',
            data: encoder.encode(colmapSparse.camerasTxt),
          },
          {
            name: 'sparse/0/images.txt',
            data: encoder.encode(colmapSparse.imagesTxt),
          },
          {
            name: 'sparse/0/points3D.txt',
            data: encoder.encode(colmapSparse.points3DTxt),
          },
          {
            name: 'splatthat-bundle.json',
            data: encoder.encode(JSON.stringify(bundleManifest, null, 2)),
          },
          {
            name: 'camera-path.json',
            data: encoder.encode(JSON.stringify(cameraPathJson, null, 2)),
          },
          {
            name: 'box-footprint.geojson',
            data: encoder.encode(JSON.stringify(geoJson, null, 2)),
          },
          {
            name: 'render_settings.json',
            data: encoder.encode(JSON.stringify(renderSettingsJson, null, 2)),
          },
          {
            name: 'render-log.json',
            data: encoder.encode(JSON.stringify(renderLogJson, null, 2)),
          },
        ];

        if (includeHeldOut && heldOutStats.frameFileNames.length > 0) {
          const heldOutTransformsJson = buildNerfstudioTransformsJson(
            capturedHeldOutPoses.map((p) => {
              const rawDepthPath = heldOutStats.depthFileNamesByFrame.get(p.fileName);
              return {
                ...p,
                fileName: p.fileName.replace(/^heldout\//, ''),
                depthFileName: rawDepthPath ? rawDepthPath.replace(/^heldout\//, '') : undefined,
              };
            }),
            {
              siteName: m.name,
              anchor,
              maskPath: attributionMaskPath ? `../${attributionMaskPath}` : undefined,
              pointCloudSource,
              pointCloudCount: realSurfacePoints.length,
              depthUnitScaleFactor:
                heldOutStats.depthCapturedCount > 0 ? depthUnitScaleFactor : undefined,
              depthMapMeta: buildDepthMapMeta(heldOutStats),
            }
          );
          const heldOutRenderLogJson = buildBundleRenderLog(
            heldOutStats,
            'capture-bundle-heldout',
            false
          );
          manifestEntries.push(
            {
              name: 'heldout/heldout_transforms.json',
              data: encoder.encode(JSON.stringify(heldOutTransformsJson, null, 2)),
            },
            {
              name: 'heldout/heldout_render-log.json',
              data: encoder.encode(JSON.stringify(heldOutRenderLogJson, null, 2)),
            }
          );
        }

        zipEntries.unshift(...manifestEntries);

        // Decoupled Sidecar Provenance Registry with cryptographic SHA-256 hashes of every artifact + PNG frame
        const provenanceJson = await buildGeoBoxProvenanceJson(boxSnapshot, zipEntries);
        const provenanceBytes = encoder.encode(JSON.stringify(provenanceJson, null, 2));
        const provenanceDigest = await sha256Hex(provenanceBytes);
        zipEntries.splice(manifestEntries.length, 0, {
          name: 'provenance.json',
          data: provenanceBytes,
        });

        // Stamp capture provenance, Geo-Box splat anchor, & path reference onto the active Survey Catalog epoch
        const activeSurvey = getActiveSurvey();
        activeSurvey.assets.bundleProvenanceSha256 = provenanceDigest;
        if (activeSurvey.assets.splat && !activeSurvey.assets.splat.anchor) {
          activeSurvey.assets.splat.anchor = {
            lat: m.centerLat,
            lon: m.centerLon,
            baseHeightMeters: m.baseEllipsoidalMeters,
          };
        }
        if (activeSurvey.status === 'planned') {
          activeSurvey.status = 'captured';
        }
        const pathId = `rig-${activeSurvey.surveyId}-${Date.now().toString(36)}`;
        activeSurvey.paths = [
          ...activeSurvey.paths.filter((p) => p.name !== `${m.name} Rig`),
          {
            pathId,
            name: `${m.name} Rig`,
            format: 'splatthat-bundle',
            sampleCount: poses.length,
            smoothMode: 'linear',
          },
        ];
        activeSurvey.provenance.updatedAt = new Date().toISOString();
        surveyCatalogTouched = true;
        renderSurveyCatalogUI();

        const zipBlob = buildStoreZipBlob(zipEntries);
        const slug =
          m.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'site-asset';
        const fileName = `${slug}-${activeSurvey.surveyId}-splatthat-bundle.zip`;
        const url = URL.createObjectURL(zipBlob);
        const a = document.createElement('a');
        a.href = url;
        a.download = fileName;
        a.click();
        window.setTimeout(() => URL.revokeObjectURL(url), 10000);

        const heldOutSuffix =
          heldOutStats.frameFileNames.length > 0
            ? ` + ${heldOutStats.frameFileNames.length} held-out`
            : '';
        const totalTimedOutViews =
          trainingStats.timedOutViews.length + heldOutStats.timedOutViews.length;
        const bundleTimeoutWarning = formatTimeoutWarningToast(totalTimedOutViews, 'view');
        const totalDepthFrames =
          trainingStats.depthCapturedCount + heldOutStats.depthCapturedCount;
        const depthSummary = includeMetricDepth
          ? ` · ${totalDepthFrames} depth PNGs`
          : '';
        const ptsSummary =
          realSurfacePoints.length > 0
            ? `${realSurfacePoints.length.toLocaleString()} surface pts`
            : '0 surface pts';
        showToast(
          `Studio Bundle ready (${activeSurvey.surveyId}): ${poses.length} views${heldOutSuffix}${depthSummary} · ${ptsSummary} @ ${targetW}×${targetH} (${formatFileSizeMb(zipBlob.size)})`
        );
        if (realSurfacePoints.length === 0) {
          showToast(
            'Warning: 0 3D surface points were sampled (WebGL depth picking unavailable); points3d.ply was omitted.',
            'warn'
          );
        }
        if (includeMetricDepth && totalDepthFrames === 0) {
          showToast(
            'Warning: 0 metric depth maps were read from WebGL2; depth_file_path was omitted from transforms.json.',
            'warn'
          );
        }
        if (bundleTimeoutWarning) {
          showToast(bundleTimeoutWarning, 'warn');
        }
        logEvent(
          `Exported Splat Studio Bundle "${fileName}" linked to survey "${activeSurvey.surveyId}" (${poses.length} PNG views${heldOutSuffix}, ${totalDepthFrames} metric depth PNGs @ scale=${depthUnitScaleFactor}m, ${realSurfacePoints.length} sampled 3D surface points, ${targetW}×${targetH}, trainingMode=${trainingMode}, timedOutViews=${totalTimedOutViews}).`,
          totalTimedOutViews > 0 || realSurfacePoints.length === 0 ? 'warn' : 'ok'
        );
      } else if (geoBoxCaptureCancelled) {
        showToast('Studio Bundle capture canceled.');
        logEvent('Studio Bundle capture canceled by user.', 'warn');
      }
    } catch (err: any) {
      showToast(`Studio Bundle capture failed: ${err?.message || err}`, 'error');
      logEvent(`Studio Bundle capture error: ${err?.message || err}`, 'error');
    } finally {
      depthCaptureSession?.dispose();
      // Restore canvas & container dimensions, pixel scale, camera, Training mode toggles, helper entities, render loop, and HUD cleanly
      canvas.style.width = savedCanvasStyle.width;
      canvas.style.height = savedCanvasStyle.height;

      container.style.position = savedContainerStyle.position;
      container.style.top = savedContainerStyle.top;
      container.style.left = savedContainerStyle.left;
      container.style.right = savedContainerStyle.right;
      container.style.bottom = savedContainerStyle.bottom;
      container.style.width = savedContainerStyle.width;
      container.style.height = savedContainerStyle.height;
      container.style.minWidth = savedContainerStyle.minWidth;
      container.style.minHeight = savedContainerStyle.minHeight;
      container.style.maxWidth = savedContainerStyle.maxWidth;
      container.style.maxHeight = savedContainerStyle.maxHeight;

      viewer.useBrowserRecommendedResolution = savedUseBrowserRecommendedResolution;
      viewer.resolutionScale = savedResolutionScale;
      viewer.resize();

      viewer.camera.setView({
        destination: savedCameraPos,
        orientation: {
          heading: savedHeading,
          pitch: savedPitch,
          roll: savedRoll,
        },
      });
      if (savedFov !== null && viewer.camera.frustum && typeof viewer.camera.frustum.fov === 'number') {
        viewer.camera.frustum.fov = savedFov;
      }

      restoreTrainingModeSceneSettings(viewer, trainingSnapshot);
      restoreCaptureGoogleTilesetCache(googleCacheSnapshot);

      cleanRenderActive = false;
      restoreOverlayStateSnapshot(savedOverlaySnapshot);

      viewer.dataSourceDisplay?.update?.(viewer.clock.currentTime);
      viewer.useDefaultRenderLoop = savedUseDefaultLoop;
      viewer.scene.render();

      for (const { node, display } of savedHudDisplays) {
        node.style.display = display;
      }
      if (renderProgressOverlay) {
        renderProgressOverlay.classList.add('hidden');
        renderProgressOverlay.classList.remove('flex');
      }
      isCapturingGeoBox = false;
      geoBoxCaptureCancelled = false;
      syncGeoBoxUI();
    }
  }

  // =========================================================================
  // Real-Time Weather Overlay (OpenWeatherMap API + 3D Globe Vectors)
  // =========================================================================

  function formatTemp(tempC: number): string {
    if (weatherUnits === 'imperial') {
      return `${Math.round((tempC * 9) / 5 + 32)}°F`;
    }
    return `${tempC.toFixed(1)}°C`;
  }

  function formatWind(speedMps: number): string {
    if (weatherUnits === 'imperial') {
      return `${(speedMps * 2.23694).toFixed(1)} mph`;
    }
    return `${speedMps.toFixed(1)} m/s`;
  }

  function clear3DWeatherOverlay(): void {
    if (viewer?.entities) {
      weatherEntities.forEach((ent) => viewer.entities.remove(ent));
    }
    weatherEntities = [];
  }

  function render3DWeatherOverlay(data: SiteWeatherData): void {
    clear3DWeatherOverlay();
    if (!viewer || !show3DWeatherOverlay) return;

    const baseHeight = 95;
    const centerPos = Cesium.Cartesian3.fromDegrees(data.lon, data.lat, baseHeight);
    const enu = Cesium.Transforms.eastNorthUpToFixedFrame(centerPos);

    // Wind direction in meteorology = direction wind comes FROM (0° = from North, 90° = from East).
    // Wind flow arrow points TOWARD (windDeg + 180)°.
    const flowDeg = (data.windDeg + 180) % 360;
    const flowRad = Cesium.Math.toRadians(flowDeg);
    const dirEast = Math.sin(flowRad);
    const dirNorth = Math.cos(flowRad);
    const perpEast = -dirNorth;
    const perpNorth = dirEast;

    // Scale arrow length visually with wind speed (clamped for clean geospatial readability)
    const arrowHalfLen = Math.max(95, Math.min(280, 95 + data.windSpeedMps * 14));
    const laneSpacing = 85;

    const arrowColorCss =
      data.flightAdvisory === 'high-wind'
        ? '#f87171'
        : data.flightAdvisory === 'caution'
          ? '#fbbf24'
          : '#38bdf8';
    const arrowColor = Cesium.Color.fromCssColorString(arrowColorCss);

    // Draw 3 parallel elevated 3D wind vector streamlines over the site
    [-1, 0, 1].forEach((laneIdx) => {
      const lateral = laneIdx * laneSpacing;
      const startLocal = new Cesium.Cartesian3(
        -dirEast * arrowHalfLen + perpEast * lateral,
        -dirNorth * arrowHalfLen + perpNorth * lateral,
        0
      );
      const endLocal = new Cesium.Cartesian3(
        dirEast * arrowHalfLen + perpEast * lateral,
        dirNorth * arrowHalfLen + perpNorth * lateral,
        0
      );
      const startWorld = Cesium.Matrix4.multiplyByPoint(enu, startLocal, new Cesium.Cartesian3());
      const endWorld = Cesium.Matrix4.multiplyByPoint(enu, endLocal, new Cesium.Cartesian3());

      weatherEntities.push(
        viewer.entities.add({
          polyline: {
            positions: [startWorld, endWorld],
            width: laneIdx === 0 ? 11 : 7,
            material: new Cesium.PolylineArrowMaterialProperty(
              laneIdx === 0 ? arrowColor : arrowColor.withAlpha(0.65)
            ),
          },
        })
      );
    });

    // Translucent atmospheric cloud cover canopy hovering above the site
    if (data.cloudCoverPct > 5) {
      const canopyAlpha = Math.max(0.06, Math.min(0.42, (data.cloudCoverPct / 100) * 0.45 * weatherOpacity));
      weatherEntities.push(
        viewer.entities.add({
          position: Cesium.Cartesian3.fromDegrees(data.lon, data.lat, baseHeight + 140),
          ellipse: {
            semiMajorAxis: 340,
            semiMinorAxis: 340,
            height: baseHeight + 140,
            material: Cesium.Color.fromCssColorString('#e2e8f0').withAlpha(canopyAlpha),
            outline: true,
            outlineColor: Cesium.Color.fromCssColorString('#94a3b8').withAlpha(Math.min(0.45, canopyAlpha + 0.12)),
          },
        })
      );
    }

    // Floating 3D Site Weather Callout Label directly on the globe
    weatherEntities.push(
      viewer.entities.add({
        position: Cesium.Cartesian3.fromDegrees(data.lon, data.lat, baseHeight + 45),
        point: {
          pixelSize: 6,
          color: arrowColor,
          outlineColor: Cesium.Color.WHITE,
          outlineWidth: 1.5,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
        label: {
          text: `${formatTemp(data.tempC)} · ${formatWind(data.windSpeedMps)} ${data.windCardinal} · ${Math.round(data.cloudCoverPct)}% Clouds`,
          font: '600 11px "JetBrains Mono", monospace',
          fillColor: Cesium.Color.WHITE,
          showBackground: true,
          backgroundColor: Cesium.Color.fromCssColorString('#09090b').withAlpha(0.82),
          backgroundPadding: new Cesium.Cartesian2(8, 5),
          pixelOffset: new Cesium.Cartesian2(0, -18),
          verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
          distanceDisplayCondition: new Cesium.DistanceDisplayCondition(0.0, 45000.0),
        },
      })
    );
  }

  function renderWeatherHud(data: SiteWeatherData): void {
    const stationEl = el<HTMLHeadingElement>('weather-station');
    const sourceEl = el<HTMLSpanElement>('weather-source');
    const condEl = el<HTMLParagraphElement>('weather-condition');
    const tempEl = el<HTMLDivElement>('weather-temp');
    const feelsEl = el<HTMLDivElement>('weather-feels');
    const windEl = el<HTMLDivElement>('weather-wind');
    const windDirEl = el<HTMLSpanElement>('weather-wind-dir');
    const windArrowEl = el<HTMLElement>('weather-wind-arrow');
    const cloudsEl = el<HTMLDivElement>('weather-clouds');
    const cloudsBarEl = el<HTMLDivElement>('weather-clouds-bar');
    const atmosEl = el<HTMLSpanElement>('weather-atmos');
    const advEl = el<HTMLSpanElement>('weather-advisory');
    const unitBtn = el<HTMLButtonElement>('btn-weather-units');

    if (stationEl) {
      stationEl.textContent = data.country ? `${data.stationName}, ${data.country}` : data.stationName;
    }
    if (sourceEl) {
      sourceEl.textContent = data.source === 'openweathermap' ? 'OWM Live' : 'Live Meteo';
    }
    if (condEl) {
      condEl.textContent = data.description || data.condition;
    }
    if (tempEl) tempEl.textContent = formatTemp(data.tempC);
    const railTempEl = el<HTMLSpanElement>('rail-weather-temp');
    if (railTempEl) railTempEl.textContent = formatTemp(data.tempC);
    if (feelsEl) feelsEl.textContent = `Feels ${formatTemp(data.feelsLikeC)}`;
    if (windEl) windEl.textContent = formatWind(data.windSpeedMps);
    if (windDirEl) {
      const gustSuffix =
        data.windGustMps && data.windGustMps > data.windSpeedMps + 1
          ? ` · G${weatherUnits === 'imperial' ? Math.round(data.windGustMps * 2.23694) : Math.round(data.windGustMps)}`
          : '';
      windDirEl.textContent = `${data.windCardinal} ${Math.round(data.windDeg)}°${gustSuffix}`;
    }
    if (windArrowEl) {
      const flowDeg = (data.windDeg + 180) % 360;
      windArrowEl.style.transform = `rotate(${flowDeg}deg)`;
    }
    if (cloudsEl) cloudsEl.textContent = `${Math.round(data.cloudCoverPct)}%`;
    if (cloudsBarEl) {
      cloudsBarEl.style.width = `${Math.max(0, Math.min(100, data.cloudCoverPct))}%`;
    }
    if (atmosEl) {
      atmosEl.textContent = `RH ${Math.round(data.humidityPct)}% · ${Math.round(data.pressureHpa)} hPa`;
    }
    if (advEl) {
      advEl.textContent = data.flightAdvisoryLabel;
      advEl.className =
        data.flightAdvisory === 'high-wind'
          ? 'font-mono font-medium text-red-300 whitespace-nowrap shrink-0'
          : data.flightAdvisory === 'caution'
            ? 'font-mono font-medium text-amber-300 whitespace-nowrap shrink-0'
            : 'font-mono font-medium text-emerald-300 whitespace-nowrap shrink-0';
    }
    if (unitBtn) {
      unitBtn.textContent = weatherUnits === 'imperial' ? '°F' : '°C';
    }

    render3DWeatherOverlay(data);
  }

  function setWeatherTileLayer(layer: WeatherTileLayer, silent = false): void {
    activeWeatherLayer = layer;

    if (viewer && weatherImageryLayer) {
      try {
        viewer.imageryLayers.remove(weatherImageryLayer, true);
      } catch {
        // ignore if already removed
      }
      weatherImageryLayer = null;
    }

    document.querySelectorAll<HTMLButtonElement>('.weather-layer-btn').forEach((btn) => {
      const isSelected = btn.dataset.weatherLayer === layer;
      btn.setAttribute('data-active', String(isSelected));
    });

    if (layer === 'off' || !viewer) {
      if (!silent) logEvent('Global weather tile layer disabled.', 'info');
      return;
    }

    if (lastWeatherData && !lastWeatherData.owmTilesAvailable && !silent) {
      logEvent(
        'OpenWeatherMap global raster tiles require OPENWEATHERMAP_API_KEY in Settings -> Secrets. 3D site wind & cloud overlay remains active.',
        'warn'
      );
      showToast('Set OPENWEATHERMAP_API_KEY in Secrets for global OWM raster tiles.');
    }

    const provider = new Cesium.UrlTemplateImageryProvider({
      url: `/api/weather/tile/${layer}/{z}/{x}/{y}.png`,
      maximumLevel: 12,
      credit: 'OpenWeatherMap',
    });
    weatherImageryLayer = viewer.imageryLayers.addImageryProvider(provider);
    weatherImageryLayer.alpha = weatherOpacity;

    if (!silent) {
      const labels: Record<WeatherTileLayer, string> = {
        off: 'Off',
        clouds_new: 'Global Clouds',
        wind_new: 'Global Wind',
        precipitation_new: 'Global Precipitation',
        temp_new: 'Global Temperature',
      };
      logEvent(`Enabled OpenWeatherMap layer: ${labels[layer]}.`, 'ok');
    }
  }

  async function fetchAndRenderSiteWeather(
    lat: number,
    lon: number,
    silent = false
  ): Promise<SiteWeatherData | null> {
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
    lastWeatherLat = lat;
    lastWeatherLon = lon;
    const reqId = ++weatherFetchSeq;

    try {
      const res = await fetch(`/api/weather/current?lat=${encodeURIComponent(lat.toFixed(5))}&lon=${encodeURIComponent(lon.toFixed(5))}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as SiteWeatherData;
      if (reqId !== weatherFetchSeq) return lastWeatherData; // stale response guard

      lastWeatherData = data;
      renderWeatherHud(data);

      if (!silent) {
        logEvent(
          `Weather (${data.stationName}): ${formatTemp(data.tempC)}, wind ${formatWind(data.windSpeedMps)} ${data.windCardinal}, clouds ${Math.round(data.cloudCoverPct)}%.`,
          'ok'
        );
      }
      return data;
    } catch (err: any) {
      if (reqId !== weatherFetchSeq) return lastWeatherData;
      const condEl = el<HTMLParagraphElement>('weather-condition');
      if (condEl) condEl.textContent = 'Weather feed temporarily unavailable';
      logEvent(`Weather fetch failed: ${err?.message || err}`, 'warn');
      return null;
    }
  }

  function scheduleCameraWeatherSync(): void {
    if (weatherMoveDebounce !== null) {
      window.clearTimeout(weatherMoveDebounce);
    }
    weatherMoveDebounce = window.setTimeout(() => {
      if (!viewer?.camera?.positionCartographic) return;
      const camAlt = viewer.camera.positionCartographic.height;
      // Only auto-sync weather when viewing regional/site scale (< 350 km)
      if (camAlt > 350000) return;

      const target = pickViewportTarget();
      const carto = target ? Cesium.Cartographic.fromCartesian(target) : viewer.camera.positionCartographic;
      if (!carto) return;

      const lat = Cesium.Math.toDegrees(carto.latitude);
      const lon = Cesium.Math.toDegrees(carto.longitude);
      const movedDeg = Math.hypot(lat - lastWeatherLat, lon - lastWeatherLon);
      if (movedDeg >= 0.025) {
        fetchAndRenderSiteWeather(lat, lon, true);
      }
    }, 900);
  }

  // =========================================================================
  // Map Labels & Borders Overlay + Live Reverse-Geocoded Location Readout
  // =========================================================================

  async function ensureMapLabelImageryLayer(): Promise<void> {
    if (!viewer) return;
    const shouldShow = mapLabelsEnabled && !mapLabelsTempHidden;
    if (mapLabelsImageryLayer) {
      try {
        if (viewer.imageryLayers.contains(mapLabelsImageryLayer)) {
          mapLabelsImageryLayer.show = shouldShow;
          return;
        }
      } catch {
        mapLabelsImageryLayer = null;
      }
    }
    if (mapLabelsImageryLoading) return;
    mapLabelsImageryLoading = true;
    const gen = mapLabelsImageryGeneration;
    try {
      // Public Esri ArcGIS World Boundaries & Places reference overlay (no API key, transparent RGBA)
      const provider = await Cesium.ArcGisMapServerImageryProvider.fromUrl(
        'https://services.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer'
      );
      if (!viewer || gen !== mapLabelsImageryGeneration) return;
      mapLabelsImageryLayer = viewer.imageryLayers.addImageryProvider(provider);
      mapLabelsImageryLayer.alpha = 0.92;
      mapLabelsImageryLayer.show = mapLabelsEnabled && !mapLabelsTempHidden;
    } catch (err) {
      console.warn('Map labels tile overlay could not be initialized:', err);
    } finally {
      if (gen === mapLabelsImageryGeneration) {
        mapLabelsImageryLoading = false;
      }
    }
  }

  function updateMapLabelHorizonVisibility(): void {
    if (!viewer || mapLabelEntities.length === 0) return;
    if (!mapLabelsEnabled || mapLabelsTempHidden) {
      for (const item of mapLabelEntities) {
        item.entity.show = false;
      }
      return;
    }

    let occluder: any = null;
    try {
      let camPos = viewer.camera.positionWC;
      const carto = viewer.camera.positionCartographic;
      if (carto && carto.height < 15) {
        camPos = Cesium.Cartesian3.fromRadians(carto.longitude, carto.latitude, 50);
      }
      occluder = new Cesium.EllipsoidalOccluder(Cesium.Ellipsoid.WGS84, camPos);
    } catch {
      occluder = null;
    }

    for (const item of mapLabelEntities) {
      item.entity.show = occluder ? occluder.isPointVisible(item.position) : true;
    }
  }

  function ensureMapLabelEntities(): void {
    if (!viewer?.entities || mapLabelEntities.length > 0) return;

    const countryDist = new Cesium.DistanceDisplayCondition(900_000, 28_000_000);
    const stateDist = new Cesium.DistanceDisplayCondition(120_000, 4_200_000);
    const cityDist = new Cesium.DistanceDisplayCondition(1_200, 1_200_000);
    const countryColor = Cesium.Color.fromCssColorString('#f3dc9f').withAlpha(0.92);
    const stateColor = Cesium.Color.fromCssColorString('#cbd5e1').withAlpha(0.88);
    const cityColor = Cesium.Color.fromCssColorString('#ffffff').withAlpha(0.95);
    const outlineDark = Cesium.Color.fromCssColorString('#06080d').withAlpha(0.92);

    for (const p of WORLD_COUNTRIES) {
      const position = Cesium.Cartesian3.fromDegrees(p.lon, p.lat, 5000);
      const entity = viewer.entities.add({
        show: false,
        position,
        label: {
          text: p.name,
          font: '600 12px "JetBrains Mono", monospace',
          fillColor: countryColor,
          outlineColor: outlineDark,
          outlineWidth: 3,
          style: Cesium.LabelStyle.FILL_AND_OUTLINE,
          horizontalOrigin: Cesium.HorizontalOrigin.CENTER,
          verticalOrigin: Cesium.VerticalOrigin.CENTER,
          distanceDisplayCondition: countryDist,
          disableDepthTestDistance: 0,
        },
      });
      mapLabelEntities.push({ entity, position });
    }

    for (const p of US_STATES) {
      const position = Cesium.Cartesian3.fromDegrees(p.lon, p.lat, 2500);
      const entity = viewer.entities.add({
        show: false,
        position,
        label: {
          text: p.name.toUpperCase(),
          font: '500 10.5px "JetBrains Mono", monospace',
          fillColor: stateColor,
          outlineColor: outlineDark,
          outlineWidth: 2.5,
          style: Cesium.LabelStyle.FILL_AND_OUTLINE,
          horizontalOrigin: Cesium.HorizontalOrigin.CENTER,
          verticalOrigin: Cesium.VerticalOrigin.CENTER,
          distanceDisplayCondition: stateDist,
          disableDepthTestDistance: 0,
        },
      });
      mapLabelEntities.push({ entity, position });
    }

    for (const p of MAJOR_CITIES) {
      const position = Cesium.Cartesian3.fromDegrees(p.lon, p.lat, 400);
      const entity = viewer.entities.add({
        show: false,
        position,
        point: {
          pixelSize: 4.5,
          color: Cesium.Color.fromCssColorString('#e7cb88'),
          outlineColor: outlineDark,
          outlineWidth: 1.5,
          distanceDisplayCondition: cityDist,
          disableDepthTestDistance: 35_000,
        },
        label: {
          text: p.sub ? `${p.name}, ${p.sub}` : p.name,
          font: '600 11px "Plus Jakarta Sans", system-ui, sans-serif',
          fillColor: cityColor,
          outlineColor: outlineDark,
          outlineWidth: 3,
          style: Cesium.LabelStyle.FILL_AND_OUTLINE,
          horizontalOrigin: Cesium.HorizontalOrigin.LEFT,
          verticalOrigin: Cesium.VerticalOrigin.CENTER,
          pixelOffset: new Cesium.Cartesian2(7, 0),
          distanceDisplayCondition: cityDist,
          disableDepthTestDistance: 35_000,
        },
      });
      mapLabelEntities.push({ entity, position });
    }
  }

  function setMapLabelsTemporarilyHidden(hidden: boolean): void {
    mapLabelsTempHidden = hidden;
    const visible = !hidden && mapLabelsEnabled;
    if (mapLabelsImageryLayer) {
      mapLabelsImageryLayer.show = visible;
    }
    if (mrmsImageryLayer) {
      mrmsImageryLayer.show = !hidden && activeMrmsOverlayMode !== 'off';
    }
    if (weatherImageryLayer) {
      weatherImageryLayer.show = !hidden && activeWeatherLayer !== 'off';
    }
    if (stage2BeforeLayer) {
      stage2BeforeLayer.show = !hidden && (stage2ImageryMode === 'before' || stage2ImageryMode === 'split');
    }
    if (stage2AfterLayer) {
      stage2AfterLayer.show = !hidden && (stage2ImageryMode === 'after' || stage2ImageryMode === 'split');
    }
    if (stage2UsgsLayer) {
      stage2UsgsLayer.show = !hidden && stage2ImageryMode === 'usgs';
    }
    const splitBar = el<HTMLElement>('imagery-split-bar');
    if (splitBar) {
      splitBar.classList.toggle('hidden', hidden || stage2ImageryMode !== 'split');
    }
    updateMapLabelHorizonVisibility();
  }

  function setMapLabelsEnabled(enabled: boolean, silent = false): void {
    mapLabelsEnabled = enabled;
    void ensureMapLabelImageryLayer();
    ensureMapLabelEntities();
    if (mapLabelsImageryLayer) {
      mapLabelsImageryLayer.show = enabled && !mapLabelsTempHidden;
    }
    updateMapLabelHorizonVisibility();
    updateLayerButton('btn-toggle-map-labels', 'status-map-labels', enabled);
    const hudBtn = el<HTMLButtonElement>('btn-hud-map-labels');
    if (hudBtn) {
      hudBtn.setAttribute('data-active', String(enabled));
    }
    if (!silent) {
      showToast(enabled ? 'Map Labels & Borders Overlay ON' : 'Map Labels Overlay OFF');
      logEvent(enabled ? 'Map Labels & Borders overlay enabled.' : 'Map Labels overlay hidden.', 'info');
    }
    notifyUiStateChanged();
  }

  function formatLocationForAltitude(
    data: NonNullable<typeof lastReverseData>,
    altMeters: number
  ): string {
    if (data.ocean && !data.country && !data.city) {
      return data.ocean;
    }
    const regionShort = data.regionCode || data.region;
    const countryShort = data.countryCode || data.country;

    // High orbital altitude (> 2,200 km): show Country
    if (altMeters > 2_200_000) {
      return data.country || data.ocean || 'Earth Orbit';
    }
    // Regional altitude (65 km – 2,200 km): show State / Region · Country
    if (altMeters > 65_000) {
      if (data.region && countryShort) return `${data.region} · ${countryShort}`;
      return data.region || data.country || data.ocean || 'Earth View';
    }
    // City / Street / Building altitude (< 65 km): show City, State · Country
    if (data.city && regionShort && countryShort) {
      return `${data.city}, ${regionShort} · ${countryShort}`;
    }
    if (data.city && countryShort) {
      return `${data.city} · ${countryShort}`;
    }
    if (data.region && countryShort) {
      return `${data.region} · ${countryShort}`;
    }
    return data.country || data.ocean || 'Unknown Region';
  }

  function updateHudLocationDisplay(): void {
    const locEl = el<HTMLSpanElement>('hud-location-text');
    if (!locEl || !lastReverseData) return;
    const alt = viewer?.camera?.positionCartographic?.height ?? 500;
    locEl.textContent = formatLocationForAltitude(lastReverseData, alt);
  }

  async function refreshLiveLocationReadout(force = false): Promise<void> {
    if (!viewer?.scene || isRenderingPath || isCapturingGeoBox) return;
    const canvas = viewer.scene.canvas;
    const camCarto = viewer.camera?.positionCartographic;
    const camAlt = camCarto?.height ?? 0;

    let lat: number | null = null;
    let lon: number | null = null;

    if (canvas.clientWidth > 0 && canvas.clientHeight > 0) {
      const centerPx = new Cesium.Cartesian2(canvas.clientWidth * 0.5, canvas.clientHeight * 0.5);
      if (camAlt > 50_000) {
        // High altitude / orbital view: intersect WGS84 ellipsoid cleanly without depth-buffer artifacts
        const ellipPos = viewer.camera.pickEllipsoid(centerPx, Cesium.Ellipsoid.WGS84);
        if (ellipPos) {
          const c = Cesium.Cartographic.fromCartesian(ellipPos);
          if (c) {
            lat = Cesium.Math.toDegrees(c.latitude);
            lon = Cesium.Math.toDegrees(c.longitude);
          }
        }
      } else {
        const picked = pickGeoSurfacePoint(centerPx);
        if (picked && Number.isFinite(picked.lat) && Number.isFinite(picked.lon)) {
          lat = picked.lat;
          lon = picked.lon;
        }
      }
    }

    if ((lat === null || lon === null) && camCarto) {
      lat = Cesium.Math.toDegrees(camCarto.latitude);
      lon = Cesium.Math.toDegrees(camCarto.longitude);
    }
    if (lat === null || lon === null || !Number.isFinite(lat) || !Number.isFinite(lon)) {
      return;
    }

    const movedEnough =
      force ||
      !Number.isFinite(lastReverseLat) ||
      Math.abs(lat - lastReverseLat) > 0.008 ||
      Math.abs(lon - lastReverseLon) > 0.008;

    if (!movedEnough) {
      updateHudLocationDisplay();
      return;
    }

    lastReverseLat = lat;
    lastReverseLon = lon;
    try {
      const resp = await fetch(`/api/maps/reverse?lat=${encodeURIComponent(lat.toFixed(5))}&lon=${encodeURIComponent(lon.toFixed(5))}`);
      if (!resp.ok) return;
      const data = await resp.json();
      lastReverseData = {
        city: data.city ?? null,
        region: data.region ?? null,
        regionCode: data.regionCode ?? null,
        country: data.country ?? null,
        countryCode: data.countryCode ?? null,
        ocean: data.ocean ?? null,
      };
      updateHudLocationDisplay();
    } catch {
      // Keep last known location silently on transient network error
    }
  }

  function scheduleLiveLocationLookup(): void {
    if (reverseGeocodeTimer !== null) {
      window.clearTimeout(reverseGeocodeTimer);
    }
    reverseGeocodeTimer = window.setTimeout(() => {
      reverseGeocodeTimer = null;
      void refreshLiveLocationReadout(false);
    }, 600);
  }

  /**
   * Initializes the CesiumJS 1.147 Viewer on a guaranteed WGS84 Globe with public satellite imagery.
   */
  async function initCesium(): Promise<void> {
    try {
      builtinCesiumToken = Cesium.Ion.defaultAccessToken || '';

      viewer = new Cesium.Viewer('cesium-container', {
        baseLayer: false,
        terrainProvider: new Cesium.EllipsoidTerrainProvider(),
        animation: false,
        baseLayerPicker: false,
        fullscreenButton: false,
        geocoder: false,
        homeButton: false,
        infoBox: false,
        sceneModePicker: false,
        selectionIndicator: false,
        timeline: false,
        navigationHelpButton: false,
        msaaSamples: 4,
        contextOptions: {
          webgl: {
            preserveDrawingBuffer: true,
          },
        },
      });

      viewer.scene.globe.show = true;
      viewer.scene.globe.baseColor = Cesium.Color.fromCssColorString('#111827');
      viewer.scene.globe.depthTestAgainstTerrain = false;
      viewer.scene.skyAtmosphere.show = true;

      // WebGL context resilience
      const canvas = viewer.scene.canvas as HTMLCanvasElement;
      canvas.addEventListener('webglcontextlost', (e) => {
        e.preventDefault();
        if (webglFallback) webglFallback.classList.remove('hidden');
        logEvent('WebGL context lost.', 'error');
      });
      canvas.addEventListener('webglcontextrestored', () => {
        if (webglFallback) webglFallback.classList.add('hidden');
        logEvent('WebGL context restored.', 'ok');
      });

      // Load CORS-friendly public satellite imagery (works inside iframes without an ion token)
      try {
        const arcgisSatellite = await Cesium.ArcGisMapServerImageryProvider.fromUrl(
          'https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer'
        );
        viewer.imageryLayers.addImageryProvider(arcgisSatellite);
        if (ionStatusText) ionStatusText.textContent = 'Satellite Globe (No ion Token)';
      } catch {
        logEvent('ArcGIS imagery blocked; falling back to OpenStreetMap...', 'warn');
        viewer.imageryLayers.addImageryProvider(
          new Cesium.OpenStreetMapImageryProvider({ url: 'https://tile.openstreetmap.org/' })
        );
        if (ionStatusText) ionStatusText.textContent = 'OSM Globe (No ion Token)';
      }

      // Initialize SparkJS Gaussian Splat overlay on Cesium's own WebGL2 context (depth-occluded, no stacked canvas)
      const cesiumHost = document.getElementById('cesium-container');
      if (cesiumHost) {
        splatOverlay = createSplatOverlayManager(cesiumHost, { viewer, onLog: logEvent });
      }

      // Scene hooks: Pre-update for Drone Flight, Post-render for Splat Overlay + Telemetry, Camera listeners for Horizon Culling, Weather & Location Sync
      viewer.camera.percentageChanged = 0.05;
      viewer.scene.preUpdate.addEventListener(handlePreUpdate);
      viewer.scene.postRender.addEventListener(() => {
        if (!suppressSplatOverlayRender) {
          splatOverlay?.renderFrame(viewer);
        }
        updateTelemetry();
      });
      viewer.camera.changed.addEventListener(updateMapLabelHorizonVisibility);
      viewer.camera.moveEnd.addEventListener(updateMapLabelHorizonVisibility);
      viewer.camera.moveEnd.addEventListener(scheduleCameraWeatherSync);
      viewer.camera.moveEnd.addEventListener(scheduleLiveLocationLookup);

      // Default starting camera over the Continental US
      viewer.camera.setView({
        destination: Cesium.Cartesian3.fromDegrees(-96.0, 38.5, 9500000),
        orientation: {
          heading: 0.0,
          pitch: -Cesium.Math.PI_OVER_TWO,
          roll: 0.0,
        },
      });

      // Enable dual-layer Map Labels (Esri World Boundaries & Places + horizon-culled 3D labels over 3D tiles)
      setMapLabelsEnabled(true, true);
      updateMapLabelHorizonVisibility();
      void refreshLiveLocationReadout(true);

      applyLensPreset(activeLensMm);
      logEvent('CesiumJS 1.147 WGS84 Globe initialized.', 'ok');
      setupUI();

      // Load initial real-time site weather for the default WGS84 coordinates
      fetchAndRenderSiteWeather(lastWeatherLat, lastWeatherLon, true);

      // Check for saved or default Cesium ion token
      const savedToken = DEFAULT_ION_TOKEN || localStorage.getItem(STORAGE_KEY) || '';
      if (savedToken.trim()) {
        if (inputIonToken) inputIonToken.value = savedToken.trim();
        await connectCesiumIon(savedToken.trim(), true);
      } else {
        logEvent('Click "ion Token" to unlock World Terrain & 3DGS Tilesets.', 'info');
      }

      // Render initial Survey Catalog UI and resolve ?manifest=, ?survey=, ?compare= URL parameters
      const params = new URLSearchParams(window.location.search);
      const manifestUrl = params.get('manifest');
      const requestedSurveyId = params.get('survey');
      const requestedCompareId = params.get('compare');

      if (manifestUrl) {
        await loadManifestFromUrl(manifestUrl, {
          requestedSurveyId,
          requestedCompareId,
        });
      } else {
        if (requestedSurveyId) {
          const existing = surveyCatalog.find(
            (s) =>
              s.surveyId.toLowerCase() === requestedSurveyId.trim().toLowerCase() ||
              s.capturedAt === requestedSurveyId.trim()
          );
          if (existing) {
            activeSurveyId = existing.surveyId;
          } else {
            // Preserve deep-linked survey ID on the active epoch until a manifest is loaded
            const active = getActiveSurvey();
            active.surveyId = requestedSurveyId.trim();
            active.capturedAt = toIsoDateOnly(requestedSurveyId.trim());
            activeSurveyId = active.surveyId;
          }
          surveyCatalogTouched = true;
        }
        if (requestedCompareId && requestedCompareId.trim() !== activeSurveyId) {
          compareSurveyId = requestedCompareId.trim();
          surveyCatalogTouched = true;
        }
        renderSurveyCatalogUI();
      }
    } catch (err: any) {
      console.error('Cesium init error:', err);
      logEvent(`Cesium init failed: ${err?.message || err}`, 'error');
      showToast('Failed to initialize CesiumJS WebGL globe.', 'error');
    }
  }

  /**
   * Applies a Cesium ion access token and upgrades the globe to World Terrain + Aerial Imagery.
   */
  async function connectCesiumIon(token: string, silent = false): Promise<void> {
    if (!token || !token.trim()) {
      showToast('Please paste a valid Cesium ion token.', 'error');
      return;
    }

    if (loadingText) loadingText.textContent = 'Connecting to Cesium ion...';
    if (loadingOverlay) loadingOverlay.classList.remove('hidden');

    try {
      Cesium.Ion.defaultAccessToken = token.trim();

      try {
        const aerialProvider = await Cesium.IonImageryProvider.fromAssetId(2);
        viewer.imageryLayers.removeAll();
        viewer.imageryLayers.addImageryProvider(aerialProvider);
        mapLabelsImageryGeneration += 1;
        mapLabelsImageryLayer = null;
        mapLabelsImageryLoading = false;
        if (activeWeatherLayer !== 'off') {
          setWeatherTileLayer(activeWeatherLayer, true);
        }
        if (mapLabelsEnabled) {
          void ensureMapLabelImageryLayer();
        }
      } catch {
        logEvent('Token does not include Bing Aerial (Asset #2)—keeping satellite base layer.', 'warn');
      }

      try {
        const worldTerrain = await Cesium.CesiumTerrainProvider.fromIonAssetId(1);
        viewer.terrainProvider = worldTerrain;
        viewer.scene.globe.depthTestAgainstTerrain = true;
        worldTerrainEnabled = true;
        updateLayerButton('btn-toggle-terrain', 'status-terrain', true);
      } catch {
        viewer.terrainProvider = new Cesium.EllipsoidTerrainProvider();
        viewer.scene.globe.depthTestAgainstTerrain = false;
        worldTerrainEnabled = false;
        updateLayerButton('btn-toggle-terrain', 'status-terrain', false);
        logEvent('Token does not include World Terrain (Asset #1)—keeping WGS84 Ellipsoid.', 'warn');
      }

      viewer.scene.globe.show = true;
      ionConnected = true;
      localStorage.setItem(STORAGE_KEY, token.trim());

      if (ionStatusDot) ionStatusDot.className = 'w-1.5 h-1.5 rounded-full bg-emerald-400 shrink-0';
      if (ionStatusText) ionStatusText.textContent = 'Cesium ion Connected';

      if (loadingOverlay) loadingOverlay.classList.add('hidden');
      if (tokenModal) tokenModal.classList.add('hidden');
      logEvent('Connected to Cesium ion (World Terrain + Aerial active).', 'ok');
      if (!silent) showToast('Cesium ion connected.');
    } catch (err: any) {
      console.error('Cesium ion connection failed:', err);
      if (loadingOverlay) loadingOverlay.classList.add('hidden');
      ionConnected = false;
      if (ionStatusDot) ionStatusDot.className = 'w-1.5 h-1.5 rounded-full bg-red-500 shrink-0';
      if (ionStatusText) ionStatusText.textContent = 'Token Invalid';
      logEvent(`Cesium ion auth failed: ${err?.message || err}`, 'error');
      showToast('Cesium ion token failed. Check token scopes.', 'error');
    }
  }

  /**
   * Loads a 3D Tileset (including 3D Gaussian Splats with HLODs) by Cesium ion Asset ID.
   */
  async function loadIonTileset(
    assetId: string | number,
    label = ''
  ): Promise<{ ok: boolean; assetId?: number; name?: string; error?: string; requiresToken?: boolean }> {
    let numericId = parseInt(String(assetId || '').trim(), 10);
    if (isNaN(numericId) || numericId <= 0) {
      showToast('Enter a valid numeric Cesium ion Asset ID.', 'error');
      return { ok: false, error: 'Invalid numeric Cesium ion Asset ID.' };
    }

    if (numericId === 454722) {
      numericId = REDMOND_SPLAT_ASSET_ID;
      const assetInput = el<HTMLInputElement>('input-asset-id');
      if (assetInput) assetInput.value = String(REDMOND_SPLAT_ASSET_ID);
      if (!label) label = 'Redmond 110M Splat';
      logEvent('Auto-corrected Asset ID 454722 -> 4547222 (Redmond 110M Splat).', 'info');
    }

    const isPublicDemo = numericId === REDMOND_SPLAT_ASSET_ID;
    if (!ionConnected && !isPublicDemo) {
      if (tokenModal) tokenModal.classList.remove('hidden');
      showToast('Connect your Cesium ion token first.', 'info');
      return {
        ok: false,
        assetId: numericId,
        requiresToken: true,
        error: 'Cesium ion token not connected. Opened the ion Token modal.',
      };
    }

    const existing = activeTilesets.find((t) => t.id === numericId);
    if (existing) {
      setFlightMode('explore');
      viewer.zoomTo(existing.tileset);
      showToast(`Flying to ${existing.name}`);
      return { ok: true, assetId: existing.id, name: existing.name };
    }

    const displayName = label || `Asset #${numericId}`;
    if (loadingText) loadingText.textContent = `Streaming ${displayName}...`;
    if (loadingOverlay) loadingOverlay.classList.remove('hidden');
    logEvent(`Requesting Cesium ion 3D Tileset #${numericId}...`, 'info');

    try {
      let tileset: any;
      try {
        if (ionConnected) {
          tileset = await Cesium.Cesium3DTileset.fromIonAssetId(numericId, {
            maximumScreenSpaceError: currentSSE,
          });
        } else if (isPublicDemo && builtinCesiumToken) {
          const resource = await Cesium.IonResource.fromAssetId(numericId, {
            accessToken: builtinCesiumToken,
          });
          tileset = await Cesium.Cesium3DTileset.fromUrl(resource, {
            maximumScreenSpaceError: currentSSE,
          });
        } else {
          throw new Error('No Cesium ion token available.');
        }
      } catch (primaryErr) {
        if (isPublicDemo && builtinCesiumToken && Cesium.Ion.defaultAccessToken !== builtinCesiumToken) {
          logEvent('Token scoped to specific assets—retrying public demo with built-in token...', 'warn');
          const resource = await Cesium.IonResource.fromAssetId(numericId, {
            accessToken: builtinCesiumToken,
          });
          tileset = await Cesium.Cesium3DTileset.fromUrl(resource, {
            maximumScreenSpaceError: currentSSE,
          });
        } else {
          throw primaryErr;
        }
      }

      viewer.scene.primitives.add(tileset);
      const entry: TilesetEntry = {
        id: numericId,
        name: displayName,
        tileset,
        visible: true,
      };
      activeTilesets.push(entry);

      if (currentHeightOffset !== 0) {
        applyHeightOffsetToTileset(tileset, currentHeightOffset);
      }

      renderTilesetList();
      updateTilesetMetric();
      setFlightMode('explore');

      if (isPublicDemo) {
        const seq = ++activeFlySeq;
        pendingCameraTarget = {
          lat: 47.644605,
          lon: -122.141186,
          ellipsoidalHeight: 170.48,
          heading: 100.0,
          pitch: -25.0,
          roll: 0.0,
        };
        viewer.camera.flyTo({
          destination: Cesium.Cartesian3.fromDegrees(-122.141186, 47.644605, 170.48),
          orientation: {
            heading: Cesium.Math.toRadians(100.0),
            pitch: Cesium.Math.toRadians(-25.0),
            roll: 0.0,
          },
          duration: 2.2,
          complete: () => {
            if (activeFlySeq === seq) pendingCameraTarget = null;
          },
          cancel: () => {
            if (activeFlySeq === seq) pendingCameraTarget = null;
          },
        });
        fetchAndRenderSiteWeather(47.644605, -122.141186, false);
      } else {
        await viewer.zoomTo(tileset);
        if (tileset?.boundingSphere?.center) {
          const carto = Cesium.Cartographic.fromCartesian(tileset.boundingSphere.center);
          if (carto) {
            fetchAndRenderSiteWeather(
              Cesium.Math.toDegrees(carto.latitude),
              Cesium.Math.toDegrees(carto.longitude),
              false
            );
          }
        }
      }

      if (loadingOverlay) loadingOverlay.classList.add('hidden');
      logEvent(`Streaming "${displayName}" (#${numericId}) with LOD SSE=${currentSSE}px.`, 'ok');
      showToast(`Loaded ${displayName}`);
      return { ok: true, assetId: numericId, name: displayName };
    } catch (err: any) {
      if (loadingOverlay) loadingOverlay.classList.add('hidden');
      const status = err?.statusCode ?? null;
      const code = status
        ? `HTTP ${status}`
        : err?.message
          ? String(err.message).replace(/access_token=[^&\s"]+/gi, 'access_token=[REDACTED]')
          : 'Unknown error';

      console.warn(`Tileset ${numericId} could not be loaded (${code}).`);
      logEvent(`Asset #${numericId} failed (${code}).`, 'error');

      if (status === 404) {
        showToast(`Asset #${numericId} not found (404). Check the Asset ID.`, 'error');
      } else if (status === 401 || status === 403) {
        showToast(`Access denied (${code}) for Asset #${numericId}. Check token scope.`, 'error');
      } else {
        showToast(`Could not load Asset #${numericId} (${code}).`, 'error');
      }
      return { ok: false, assetId: numericId, error: `Could not load Asset #${numericId} (${code}).` };
    }
  }

  function applyHeightOffsetToTileset(tileset: any, heightMeters: number): void {
    if (!tileset || !tileset.boundingSphere) return;
    const center = tileset.boundingSphere.center;
    if (!center || Cesium.Cartesian3.equals(center, Cesium.Cartesian3.ZERO)) return;

    const cartographic = Cesium.Cartographic.fromCartesian(center);
    if (!cartographic) return;

    const surface = Cesium.Cartesian3.fromRadians(cartographic.longitude, cartographic.latitude, 0.0);
    const offset = Cesium.Cartesian3.fromRadians(cartographic.longitude, cartographic.latitude, heightMeters);
    const translation = Cesium.Cartesian3.subtract(offset, surface, new Cesium.Cartesian3());
    tileset.modelMatrix = Cesium.Matrix4.fromTranslation(translation);
  }

  async function toggleGoogle3DTiles(): Promise<void> {
    if (!ionConnected) {
      if (tokenModal) tokenModal.classList.remove('hidden');
      showToast('Connect your Cesium ion token first.', 'info');
      return;
    }

    if (google3DEnabled && google3DTileset) {
      google3DTileset.show = false;
      viewer.scene.globe.show = true;
      google3DEnabled = false;
      updateLayerButton('btn-toggle-google3d', 'status-google3d', false);
      logEvent('Google Photorealistic 3D Tiles hidden.', 'info');
      return;
    }

    if (google3DTileset) {
      google3DTileset.show = true;
      viewer.scene.globe.show = false;
      google3DEnabled = true;
      updateLayerButton('btn-toggle-google3d', 'status-google3d', true);
      logEvent('Google Photorealistic 3D Tiles enabled.', 'ok');
      return;
    }

    if (loadingText) loadingText.textContent = 'Loading Google Photorealistic 3D Tiles...';
    if (loadingOverlay) loadingOverlay.classList.remove('hidden');

    try {
      google3DTileset = await Cesium.createGooglePhotorealistic3DTileset({
        onlyUsingWithGoogleGeocoder: true,
      });
      if (activeClippingCollection) {
        google3DTileset.clippingPolygons = activeClippingCollection;
      }
      viewer.scene.primitives.add(google3DTileset);
      viewer.scene.globe.show = false;
      google3DEnabled = true;
      updateLayerButton('btn-toggle-google3d', 'status-google3d', true);
      if (loadingOverlay) loadingOverlay.classList.add('hidden');
      logEvent('Google Photorealistic 3D Tiles active.', 'ok');
      showToast('Google Photorealistic 3D Tiles enabled.');
    } catch (err: any) {
      console.error('Google 3D Tiles error:', err);
      if (loadingOverlay) loadingOverlay.classList.add('hidden');
      logEvent(`Google 3D Tiles error: ${err?.message || err}`, 'error');
      showToast('Could not load Google 3D Tiles (check ion token permissions).', 'error');
    }
  }

  async function toggleWorldTerrain(): Promise<void> {
    if (!ionConnected) {
      if (tokenModal) tokenModal.classList.remove('hidden');
      showToast('Connect your Cesium ion token first.', 'info');
      return;
    }

    if (!worldTerrainEnabled) {
      try {
        const worldTerrain = await Cesium.CesiumTerrainProvider.fromIonAssetId(1);
        viewer.terrainProvider = worldTerrain;
        viewer.scene.globe.depthTestAgainstTerrain = true;
        worldTerrainEnabled = true;
        logEvent('Cesium World Terrain enabled.', 'ok');
      } catch (err: any) {
        viewer.terrainProvider = new Cesium.EllipsoidTerrainProvider();
        worldTerrainEnabled = false;
        logEvent(`World Terrain unavailable (${err?.statusCode || err?.message}).`, 'warn');
        showToast('Token does not include World Terrain—staying on Ellipsoid.', 'error');
      }
    } else {
      viewer.terrainProvider = new Cesium.EllipsoidTerrainProvider();
      viewer.scene.globe.depthTestAgainstTerrain = false;
      worldTerrainEnabled = false;
      logEvent('Switched to flat WGS84 Ellipsoid.', 'info');
    }
    updateLayerButton('btn-toggle-terrain', 'status-terrain', worldTerrainEnabled);
  }

  function updateLayerButton(btnId: string, statusId: string, active: boolean): void {
    const btn = el<HTMLButtonElement>(btnId);
    const status = el<HTMLElement>(statusId);
    if (!btn || !status) return;

    btn.setAttribute('data-active', String(active));
    status.className = active ? 'text-[10px] font-mono text-[#e7cb88]' : 'text-[10px] font-mono text-slate-400';
    status.textContent = active ? 'On' : 'Off';
  }

  function renderTilesetList(): void {
    if (!tilesetListEl) return;
    tilesetListEl.innerHTML = '';
    if (activeTilesets.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'text-[11px] text-zinc-500 italic';
      empty.textContent = 'No custom 3DGS / 3D Tilesets loaded yet.';
      tilesetListEl.appendChild(empty);
      renderSurveyCatalogUI();
      return;
    }

    activeTilesets.forEach((item) => {
      const row = document.createElement('div');
      row.className = 'flex items-center justify-between gap-2 bg-zinc-950/70 border border-zinc-800/80 rounded-xl px-2.5 py-2';

      const info = document.createElement('div');
      info.className = 'min-w-0';
      const titleDiv = document.createElement('div');
      titleDiv.className = 'text-xs font-medium text-zinc-200 truncate';
      titleDiv.textContent = item.name;
      const idDiv = document.createElement('div');
      idDiv.className = 'text-[10px] font-mono text-zinc-500';
      idDiv.textContent = `ID: ${item.id}`;
      info.append(titleDiv, idDiv);

      const actions = document.createElement('div');
      actions.className = 'flex items-center gap-1 shrink-0';

      const btnFly = document.createElement('button');
      btnFly.type = 'button';
      btnFly.className = 'px-2 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-[10px] font-medium text-zinc-200 transition-colors cursor-pointer';
      btnFly.textContent = 'Fly';
      btnFly.addEventListener('click', () => {
        setFlightMode('explore');
        viewer.zoomTo(item.tileset);
      });

      const btnVis = document.createElement('button');
      btnVis.type = 'button';
      btnVis.className = 'px-2 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-[10px] font-medium text-zinc-300 transition-colors cursor-pointer';
      btnVis.textContent = item.visible ? 'Hide' : 'Show';
      btnVis.addEventListener('click', () => {
        setTilesetVisibleById(item.id, !item.visible);
      });

      const btnDel = document.createElement('button');
      btnDel.type = 'button';
      btnDel.className = 'px-2 py-1 rounded-lg bg-red-950/60 hover:bg-red-900/70 text-[10px] font-medium text-red-300 transition-colors cursor-pointer';
      btnDel.textContent = '×';
      btnDel.title = 'Remove Tileset';
      btnDel.addEventListener('click', () => {
        removeTilesetById(item.id);
      });

      actions.append(btnFly, btnVis, btnDel);
      row.append(info, actions);
      tilesetListEl.appendChild(row);
    });
    renderSurveyCatalogUI();
  }

  function setTilesetVisibleById(
    assetId: number,
    visible: boolean
  ): { ok: boolean; assetId: number; name?: string; visible?: boolean; error?: string } {
    const item = activeTilesets.find((t) => t.id === assetId);
    if (!item) {
      return { ok: false, assetId, error: `Tileset #${assetId} is not loaded.` };
    }
    item.visible = Boolean(visible);
    item.tileset.show = item.visible;
    renderTilesetList();
    logEvent(`${item.visible ? 'Shown' : 'Hidden'} "${item.name}" (#${item.id}).`, 'info');
    return { ok: true, assetId: item.id, name: item.name, visible: item.visible };
  }

  function removeTilesetById(
    assetId: number
  ): { ok: boolean; assetId: number; name?: string; error?: string } {
    const item = activeTilesets.find((t) => t.id === assetId);
    if (!item) {
      return { ok: false, assetId, error: `Tileset #${assetId} is not loaded.` };
    }
    if (viewer?.scene?.primitives) {
      viewer.scene.primitives.remove(item.tileset);
    }
    activeTilesets = activeTilesets.filter((t) => t.id !== item.id);
    renderTilesetList();
    updateTilesetMetric();
    logEvent(`Removed "${item.name}" (#${item.id}).`, 'info');
    return { ok: true, assetId: item.id, name: item.name };
  }

  function applySSE(value: number): number {
    const clamped = Math.max(1, Math.min(32, Math.round(value)));
    currentSSE = clamped;
    const sliderSSE = el<HTMLInputElement>('slider-sse');
    const valSSE = el<HTMLSpanElement>('val-sse');
    if (sliderSSE) sliderSSE.value = String(currentSSE);
    if (valSSE) valSSE.textContent = `${currentSSE} px`;
    activeTilesets.forEach((item) => {
      item.tileset.maximumScreenSpaceError = currentSSE;
    });
    return currentSSE;
  }

  function applyHeightNudge(meters: number): number {
    const clamped = Math.max(-60, Math.min(60, Number(meters)));
    currentHeightOffset = Math.round(clamped * 10) / 10;
    const sliderH = el<HTMLInputElement>('slider-height-offset');
    const valH = el<HTMLSpanElement>('val-height-offset');
    if (sliderH) sliderH.value = String(currentHeightOffset);
    if (valH) valH.textContent = `${currentHeightOffset >= 0 ? '+' : ''}${currentHeightOffset.toFixed(1)} m`;
    activeTilesets.forEach((item) => {
      applyHeightOffsetToTileset(item.tileset, currentHeightOffset);
    });
    const active = surveyCatalog.find((s) => s.surveyId === activeSurveyId);
    if (active) {
      active.verticalOffsetMeters = currentHeightOffset;
      splatOverlay?.updatePlacement(active.surveyId, {
        verticalOffsetMeters: currentHeightOffset,
      });
    }
    return currentHeightOffset;
  }

  function applyAirspeed(mps: number): number {
    const clamped = Math.max(5, Math.min(150, Math.round(mps)));
    wasdSpeedMps = clamped;
    const sliderSpeed = el<HTMLInputElement>('slider-flight-speed');
    const valSpeed = el<HTMLSpanElement>('val-flight-speed');
    if (sliderSpeed) sliderSpeed.value = String(wasdSpeedMps);
    if (valSpeed) valSpeed.textContent = `${wasdSpeedMps} m/s`;
    if (flightMode === 'wasd') updateFlightModeButtons();
    return wasdSpeedMps;
  }

  function startRecord360Lap(): { ok: boolean; mode: FlightMode; recording: boolean; orbitRadiusMeters?: number; orbitSpeedDegPerSec?: number; error?: string } {
    if (isRecording) stopRecording();
    setFlightMode('orbit', true);
    if (flightMode === 'orbit') {
      const started = startRecording('360° Survey Orbit');
      return {
        ok: started,
        mode: flightMode,
        recording: isRecording,
        orbitRadiusMeters: Math.round(orbitRangeMeters),
        orbitSpeedDegPerSec,
        error: started ? undefined : 'Could not start WebM recording in this browser.',
      };
    }
    return {
      ok: false,
      mode: flightMode,
      recording: isRecording,
      error: 'Could not lock an orbit target.',
    };
  }

  function updateTilesetMetric(): void {
    const metricEl = el<HTMLDivElement>('metric-tilesets');
    if (metricEl) metricEl.textContent = `${activeTilesets.length}`;
  }

  async function applyClippingGeoJson(assetId: string | number): Promise<void> {
    const numericId = parseInt(String(assetId || '').trim(), 10);
    if (isNaN(numericId) || numericId <= 0) {
      showToast('Enter a valid numeric GeoJSON Asset ID.', 'error');
      return;
    }
    if (!ionConnected) {
      if (tokenModal) tokenModal.classList.remove('hidden');
      showToast('Connect your Cesium ion token first.', 'info');
      return;
    }

    if (loadingText) loadingText.textContent = `Loading Clipping GeoJSON #${numericId}...`;
    if (loadingOverlay) loadingOverlay.classList.remove('hidden');

    try {
      const resource = await Cesium.IonResource.fromAssetId(numericId);
      const dataSource = await Cesium.GeoJsonDataSource.load(resource);
      const now = Cesium.JulianDate.now();
      const polygons: any[] = [];

      dataSource.entities.values.forEach((entity: any) => {
        if (entity.polygon && entity.polygon.hierarchy) {
          const hierarchy = entity.polygon.hierarchy.getValue(now);
          if (hierarchy && hierarchy.positions && hierarchy.positions.length >= 3) {
            polygons.push(new Cesium.ClippingPolygon({ positions: hierarchy.positions }));
          }
        }
      });

      if (polygons.length === 0) {
        throw new Error('GeoJSON contains no valid polygon geometries.');
      }

      activeClippingCollection = new Cesium.ClippingPolygonCollection({ polygons });
      activeClipAssetId = numericId;

      if (viewer?.scene?.globe) {
        viewer.scene.globe.clippingPolygons = activeClippingCollection;
      }
      if (google3DTileset) {
        google3DTileset.clippingPolygons = activeClippingCollection;
      }

      const statusEl = el<HTMLSpanElement>('clip-status');
      if (statusEl) {
        statusEl.textContent = `#${numericId} (${polygons.length} poly)`;
        statusEl.className = 'text-[11px] font-mono text-emerald-300 font-medium';
      }

      if (loadingOverlay) loadingOverlay.classList.add('hidden');
      logEvent(`Applied Clipping Polygon #${numericId} (${polygons.length} polygon${polygons.length > 1 ? 's' : ''}).`, 'ok');
      showToast(`Clipping cutout #${numericId} applied.`);
    } catch (err: any) {
      if (loadingOverlay) loadingOverlay.classList.add('hidden');
      const msg = String(err?.message || 'Unknown error').replace(/access_token=[^&\s"]+/gi, 'access_token=[REDACTED]');
      logEvent(`Clipping GeoJSON #${numericId} failed: ${msg}`, 'error');
      showToast(`Could not load Clipping GeoJSON #${numericId}.`, 'error');
    }
  }

  function clearClippingGeoJson(): void {
    activeClipAssetId = null;
    activeClippingCollection = null;
    if (viewer?.scene?.globe) {
      viewer.scene.globe.clippingPolygons = undefined;
    }
    if (google3DTileset) {
      google3DTileset.clippingPolygons = undefined;
    }
    const input = el<HTMLInputElement>('input-clip-asset-id');
    if (input) input.value = '';
    const statusEl = el<HTMLSpanElement>('clip-status');
    if (statusEl) {
      statusEl.textContent = 'None';
      statusEl.className = 'text-[11px] font-mono text-zinc-500';
    }
    logEvent('Cleared clipping polygon cutout.', 'info');
  }

  function saveCurrentCameraBookmark(nameOverride?: string): CameraBookmark | null {
    if (!viewer?.camera) return null;
    const carto = viewer.camera.positionCartographic;
    if (!carto) return null;

    const nameInput = el<HTMLInputElement>('input-bookmark-name');
    const customName = (nameOverride?.trim()) || (nameInput?.value.trim()) || `View ${cameraBookmarks.length + 1}`;

    const bookmark: CameraBookmark = {
      name: customName,
      lat: Number(Cesium.Math.toDegrees(carto.latitude).toFixed(6)),
      lon: Number(Cesium.Math.toDegrees(carto.longitude).toFixed(6)),
      alt: Number(carto.height.toFixed(2)),
      heading: Number(Cesium.Math.toDegrees(viewer.camera.heading).toFixed(2)),
      pitch: Number(Cesium.Math.toDegrees(viewer.camera.pitch).toFixed(2)),
      roll: Number(Cesium.Math.toDegrees(viewer.camera.roll).toFixed(2)),
    };

    cameraBookmarks.push(bookmark);
    if (!nameOverride && nameInput) nameInput.value = '';
    renderBookmarkList();
    logEvent(`Saved camera bookmark "${bookmark.name}".`, 'ok');
    showToast(`Saved bookmark: ${bookmark.name}`);
    return bookmark;
  }

  function flyToBookmark(bm: CameraBookmark): void {
    if (!viewer || !bm) return;
    setFlightMode('explore');
    const headingDeg = bm.heading || 0;
    const pitchDeg = bm.pitch ?? -30;
    const rollDeg = bm.roll || 0;
    const seq = ++activeFlySeq;
    pendingCameraTarget = {
      lat: Number(bm.lat.toFixed(6)),
      lon: Number(bm.lon.toFixed(6)),
      ellipsoidalHeight: Number(bm.alt.toFixed(2)),
      heading: Number(headingDeg.toFixed(2)),
      pitch: Number(pitchDeg.toFixed(2)),
      roll: Number(rollDeg.toFixed(2)),
    };
    viewer.camera.flyTo({
      destination: Cesium.Cartesian3.fromDegrees(bm.lon, bm.lat, bm.alt),
      orientation: {
        heading: Cesium.Math.toRadians(headingDeg),
        pitch: Cesium.Math.toRadians(pitchDeg),
        roll: Cesium.Math.toRadians(rollDeg),
      },
      duration: 1.8,
      complete: () => {
        if (activeFlySeq === seq) pendingCameraTarget = null;
      },
      cancel: () => {
        if (activeFlySeq === seq) pendingCameraTarget = null;
      },
    });
    fetchAndRenderSiteWeather(bm.lat, bm.lon, true);
    logEvent(`Flying to bookmark "${bm.name}".`, 'info');
  }

  function renderBookmarkList(): void {
    if (!bookmarkListEl) return;
    bookmarkListEl.innerHTML = '';
    const countEl = el<HTMLSpanElement>('bookmark-count');
    if (countEl) countEl.textContent = `${cameraBookmarks.length} saved`;

    if (cameraBookmarks.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'text-[11px] text-zinc-500 italic';
      empty.textContent = 'No camera views saved yet.';
      bookmarkListEl.appendChild(empty);
      renderSurveyCatalogUI();
      return;
    }

    cameraBookmarks.forEach((bm, idx) => {
      const row = document.createElement('div');
      row.className = 'flex items-center justify-between gap-2 bg-zinc-950/70 border border-zinc-800/80 rounded-xl px-2.5 py-1.5';

      const info = document.createElement('div');
      info.className = 'min-w-0';
      const titleDiv = document.createElement('div');
      titleDiv.className = 'text-xs font-medium text-zinc-200 truncate';
      titleDiv.textContent = bm.name;
      const metaDiv = document.createElement('div');
      metaDiv.className = 'text-[10px] font-mono text-zinc-500 tabular-nums';
      metaDiv.textContent = `${bm.lat.toFixed(4)}°, ${bm.lon.toFixed(4)}° · ${Math.round(bm.alt)}m`;
      info.append(titleDiv, metaDiv);

      const actions = document.createElement('div');
      actions.className = 'flex items-center gap-1 shrink-0';

      const btnFly = document.createElement('button');
      btnFly.type = 'button';
      btnFly.className = 'chrono-pusher px-2 py-1 rounded-md text-[10px] font-medium cursor-pointer';
      btnFly.textContent = 'Fly';
      btnFly.addEventListener('click', () => {
        flyToBookmark(bm);
        setActiveCard(null);
      });

      const btnDel = document.createElement('button');
      btnDel.type = 'button';
      btnDel.className = 'px-2 py-1 rounded-lg bg-red-950/60 hover:bg-red-900/70 text-[10px] font-medium text-red-300 transition-colors cursor-pointer';
      btnDel.textContent = '×';
      btnDel.title = 'Delete Bookmark';
      btnDel.addEventListener('click', () => {
        cameraBookmarks.splice(idx, 1);
        renderBookmarkList();
      });

      actions.append(btnFly, btnDel);
      row.append(info, actions);
      bookmarkListEl.appendChild(row);
    });
    renderSurveyCatalogUI();
  }

  // =========================================================================
  // Survey Catalog (Schema 2.0) — Dated Epochs, URL Routing & B/A Hook
  // =========================================================================

  function getActiveSurvey(): SurveyRecord {
    let found = surveyCatalog.find((s) => s.surveyId === activeSurveyId);
    if (!found) {
      if (surveyCatalog.length === 0) {
        surveyCatalog = [createDefaultSurveyRecord({ label: 'Baseline Survey', status: 'planned' })];
      }
      found = surveyCatalog[0];
      activeSurveyId = found.surveyId;
    }
    return found;
  }

  function parseSplatReferenceInput(
    raw: string,
    label: string,
    existing?: SurveyRecord['assets']['splat']
  ): SurveyRecord['assets']['splat'] {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
      const id = Number(trimmed);
      if (Number.isFinite(id) && id > 0) {
        return {
          name: `${label} 3DGS`,
          ionAssetId: id,
          url: null,
          format: '3dtiles-3dgs',
          anchor: existing?.anchor ?? null,
          headingDeg: existing?.headingDeg ?? 0,
          scale: existing?.scale ?? 1,
          offsetMeters: existing?.offsetMeters ?? 0,
          originMode: existing?.originMode ?? 'auto-ground',
          upAxis: existing?.upAxis ?? 'y-up',
          splatCount: null,
          lastError: null,
        };
      }
    }
    const format = inferSplatFormatFromUrl(trimmed);
    return {
      name: `${label} Splat`,
      ionAssetId: null,
      url: trimmed,
      format,
      anchor: existing?.anchor ?? null,
      headingDeg: existing?.headingDeg ?? 0,
      scale: existing?.scale ?? 1,
      offsetMeters: existing?.offsetMeters ?? 0,
      originMode: existing?.originMode ?? 'auto-ground',
      upAxis: existing?.upAxis ?? 'y-up',
      splatCount: null,
      lastError: null,
    };
  }

  /**
   * Resolves the geographic ENU anchor for a survey's overlay splat:
   * 1. Existing survey splat anchor (unless `preferGeoBox` is requested for re-anchoring)
   * 2. Active Geo-Box center (lat, lon, baseEllipsoidalMeters)
   * 3. Current viewport surface pick / camera ground nadir
   * 4. First camera bookmark / continental fallback
   */
  function resolveAnchorForSurvey(
    survey: SurveyRecord,
    preferGeoBox = false
  ): SurveySplatAnchor {
    if (!preferGeoBox && survey.assets.splat?.anchor) {
      return { ...survey.assets.splat.anchor };
    }
    if (geoBox) {
      const m = computeGeoBoxMetrics(geoBox);
      return {
        lat: m.centerLat,
        lon: m.centerLon,
        baseHeightMeters: m.baseEllipsoidalMeters,
      };
    }
    if (survey.assets.splat?.anchor) {
      return { ...survey.assets.splat.anchor };
    }
    if (viewer?.scene?.canvas) {
      const canvas = viewer.scene.canvas as HTMLCanvasElement;
      const centerPx = new Cesium.Cartesian2(
        (canvas.clientWidth || canvas.width || 1280) * 0.5,
        (canvas.clientHeight || canvas.height || 720) * 0.5
      );
      const picked = pickGeoSurfacePoint(centerPx);
      if (picked) {
        return {
          lat: picked.lat,
          lon: picked.lon,
          baseHeightMeters: Number.isFinite(picked.height) ? picked.height : 0,
        };
      }
      const carto = viewer.camera?.positionCartographic;
      if (carto) {
        return {
          lat: Cesium.Math.toDegrees(carto.latitude),
          lon: Cesium.Math.toDegrees(carto.longitude),
          baseHeightMeters: 0,
        };
      }
    }
    const bm = survey.bookmarks[0] || cameraBookmarks[0];
    if (bm) {
      return {
        lat: bm.lat,
        lon: bm.lon,
        baseHeightMeters: Math.max(0, bm.alt - 60),
      };
    }
    return { lat: 38.5, lon: -96.0, baseHeightMeters: 0 };
  }

  /**
   * Loads (or re-activates from cache) the Three.js overlay Gaussian Splat for a survey,
   * updating status honestly: promotes to `'processed'` ONLY when splatCount > 0, or
   * preserves prior status + records `assets.splat.lastError` on failure.
   */
  async function activateSurveyOverlaySplat(
    survey: SurveyRecord,
    options?: { silent?: boolean; forceReload?: boolean }
  ): Promise<boolean> {
    if (!splatOverlay) return false;
    const splat = survey.assets.splat;
    if (!splat || !splat.url) {
      splatOverlay.setActiveSurvey(null);
      return false;
    }

    const anchor = resolveAnchorForSurvey(survey, false);
    splat.anchor = anchor;
    const placement = {
      anchor,
      verticalOffsetMeters:
        typeof survey.verticalOffsetMeters === 'number' && Number.isFinite(survey.verticalOffsetMeters)
          ? survey.verticalOffsetMeters
          : currentHeightOffset,
      headingDeg: typeof splat.headingDeg === 'number' ? splat.headingDeg : 0,
      scale: typeof splat.scale === 'number' && splat.scale > 0 ? splat.scale : 1,
      offsetMeters: typeof splat.offsetMeters === 'number' ? splat.offsetMeters : 0,
      originMode: splat.originMode === 'enu-origin' ? ('enu-origin' as const) : ('auto-ground' as const),
      upAxis: splat.upAxis === 'z-up' ? ('z-up' as const) : ('y-up' as const),
    };

    if (!options?.forceReload && splatOverlay.hasCachedSplat(survey.surveyId, splat.url)) {
      splatOverlay.updatePlacement(survey.surveyId, placement);
      splatOverlay.setActiveSurvey(survey.surveyId);
      const stats = splatOverlay.getActiveSplatStats();
      if (stats.splatCount > 0) {
        markSurveySplatLoaded(survey, { splatCount: stats.splatCount, anchor });
      }
      renderSurveyCatalogUI();
      notifyUiStateChanged();
      return true;
    }

    // Local file references (`local-file://...`) can only be loaded from live drop cache
    if (splat.url.startsWith('local-file://')) {
      const msg = `Local splat "${splat.url.replace(/^local-file:\/\//, '')}" must be dropped onto the globe again in this session.`;
      markSurveySplatLoadError(survey, msg);
      splatOverlay.setActiveSurvey(null);
      renderSurveyCatalogUI();
      if (!options?.silent) showToast(msg, 'error');
      return false;
    }

    try {
      if (!options?.silent) {
        showToast(`Loading splat overlay (${splat.format || '3DGS'})…`, 'info');
      }
      const res = await splatOverlay.loadSurveySplatFromUrl(survey.surveyId, splat.url, placement);
      if (res.splatCount > 0) {
        markSurveySplatLoaded(survey, { splatCount: res.splatCount, anchor: res.anchor });
        if (activeSurveyId === survey.surveyId) {
          splatOverlay.setActiveSurvey(survey.surveyId);
        }
        renderSurveyCatalogUI();
        notifyUiStateChanged();
        if (!options?.silent) {
          showToast(
            `Splat placed (${res.splatCount.toLocaleString()} splats · ${res.backend.toUpperCase()})`
          );
        }
        return true;
      }
      throw new Error('Splat file loaded with 0 valid Gaussian splats.');
    } catch (err: any) {
      const reason = err?.message ? String(err.message) : 'Failed to load splat URL.';
      markSurveySplatLoadError(survey, reason);
      if (activeSurveyId === survey.surveyId) {
        splatOverlay.setActiveSurvey(null);
      }
      logEvent(`Splat load failed for "${survey.surveyId}": ${reason}`, 'error');
      renderSurveyCatalogUI();
      notifyUiStateChanged();
      if (!options?.silent) {
        showToast(`Splat failed: ${reason}`, 'error');
      }
      return false;
    }
  }

  /**
   * Attaches a drag-and-dropped local `.spz`/`.ply`/`.splat`/`.ksplat` file to the active survey.
   */
  async function attachDroppedSplatFile(file: File): Promise<boolean> {
    if (!splatOverlay) {
      showToast('3D viewport is not initialized yet.', 'error');
      return false;
    }
    const active = getActiveSurvey();
    const anchor = resolveAnchorForSurvey(active, false);
    const localRef = `local-file://${file.name}`;
    const existing = active.assets.splat;

    applySurveySplatRef(active, {
      name: file.name,
      ionAssetId: null,
      url: localRef,
      format: inferSplatFormatFromUrl(file.name),
      anchor,
      headingDeg: existing?.headingDeg ?? 0,
      scale: existing?.scale ?? 1,
      offsetMeters: existing?.offsetMeters ?? 0,
      originMode: existing?.originMode ?? 'auto-ground',
      upAxis: existing?.upAxis ?? 'y-up',
    });
    surveyCatalogTouched = true;
    renderSurveyCatalogUI();

    const placement = {
      anchor,
      verticalOffsetMeters:
        typeof active.verticalOffsetMeters === 'number' && Number.isFinite(active.verticalOffsetMeters)
          ? active.verticalOffsetMeters
          : currentHeightOffset,
      headingDeg: active.assets.splat?.headingDeg ?? 0,
      scale: active.assets.splat?.scale ?? 1,
      offsetMeters: active.assets.splat?.offsetMeters ?? 0,
      originMode:
        active.assets.splat?.originMode === 'enu-origin'
          ? ('enu-origin' as const)
          : ('auto-ground' as const),
      upAxis: active.assets.splat?.upAxis === 'z-up' ? ('z-up' as const) : ('y-up' as const),
    };

    try {
      showToast(`Loading dropped splat "${file.name}"…`, 'info');
      const res = await splatOverlay.loadSurveySplatFromFile(active.surveyId, file, placement);
      if (res.splatCount > 0) {
        markSurveySplatLoaded(active, { splatCount: res.splatCount, anchor: res.anchor });
        splatOverlay.setActiveSurvey(active.surveyId);
        renderSurveyCatalogUI();
        notifyUiStateChanged();
        showToast(
          `Attached "${file.name}" (${res.splatCount.toLocaleString()} splats) to ${active.label}`
        );
        return true;
      }
      throw new Error(`"${file.name}" contained 0 valid Gaussian splats.`);
    } catch (err: any) {
      const reason = err?.message ? String(err.message) : `Failed to parse "${file.name}".`;
      markSurveySplatLoadError(active, reason);
      splatOverlay.setActiveSurvey(null);
      logEvent(`Dropped splat failed ("${file.name}"): ${reason}`, 'error');
      renderSurveyCatalogUI();
      notifyUiStateChanged();
      showToast(`Splat failed: ${reason}`, 'error');
      return false;
    }
  }

  function formatSplatReferenceInput(splat: SurveyRecord['assets']['splat']): string {
    if (!splat) return '';
    if (splat.url) return splat.url;
    if (typeof splat.ionAssetId === 'number' && splat.ionAssetId > 0) {
      return String(splat.ionAssetId);
    }
    return '';
  }

  function syncSurveyUrlParams(forceWrite = false): void {
    try {
      const url = new URL(window.location.href);
      const hadSurveyParam = url.searchParams.has('survey') || url.searchParams.has('compare');
      if (!forceWrite && !hadSurveyParam && !surveyCatalogTouched && surveyCatalog.length <= 1) {
        return;
      }
      url.searchParams.set('survey', activeSurveyId);
      if (compareSurveyId && compareSurveyId !== activeSurveyId) {
        url.searchParams.set('compare', compareSurveyId);
      } else {
        url.searchParams.delete('compare');
      }
      window.history.replaceState({}, '', url.toString());
    } catch {
      // Ignore history restrictions inside sandboxed iframes
    }
  }

  function syncLiveSceneIntoActiveSurvey(): void {
    const active = getActiveSurvey();
    const liveTilesets: SurveyTilesetRef[] = activeTilesets.map((t) => {
      const lower = t.name.toLowerCase();
      const inferredType =
        lower.includes('splat') || lower.includes('3dgs') || lower.includes('gaussian')
          ? '3dgs'
          : '3dtiles';
      return {
        name: t.name,
        ionAssetId: t.id,
        type: inferredType,
        visible: t.visible,
        clippingGeoJsonAssetId: activeClipAssetId,
      };
    });

    // Preserve explicit offline/unconnected tileset refs if live scene hasn't loaded ion tiles yet
    const effectiveTilesets =
      liveTilesets.length > 0 || ionConnected ? liveTilesets : active.assets.tilesets;
    const classified = classifyTilesetRefs(effectiveTilesets);

    active.verticalOffsetMeters = Number(currentHeightOffset.toFixed(2));
    active.assets.tilesets = effectiveTilesets;
    active.assets.mesh = classified.mesh;
    if (classified.splat && !active.assets.splat?.url) {
      active.assets.splat = classified.splat;
    }
    active.assets.clippingGeoJsonAssetId = activeClipAssetId;
    active.assets.imagery = {
      provider: google3DEnabled
        ? 'Google Photorealistic 3D Tiles'
        : ionConnected
          ? 'Cesium ion Bing Aerial'
          : 'Esri World Imagery',
      capturedAt: active.capturedAt,
    };
    active.bookmarks = cameraBookmarks.map((b) => ({ ...b }));
    active.provenance.updatedAt = new Date().toISOString();
  }

  function clearAllLoadedTilesets(): void {
    if (viewer?.scene?.primitives) {
      for (const item of activeTilesets) {
        try {
          viewer.scene.primitives.remove(item.tileset);
        } catch {
          // Ignore already-removed primitive
        }
      }
    }
    activeTilesets = [];
    renderTilesetList();
    updateTilesetMetric();
  }

  function renderSurveyCatalogUI(): void {
    const active = getActiveSurvey();
    const ordered = sortSurveysNewestFirst(surveyCatalog);

    const countEl = el<HTMLSpanElement>('survey-count');
    if (countEl) {
      countEl.textContent = `${ordered.length} ${ordered.length === 1 ? 'epoch' : 'epochs'}`;
    }

    const activeIdEl = el<HTMLSpanElement>('survey-active-id');
    if (activeIdEl) {
      activeIdEl.textContent = active.surveyId;
      activeIdEl.title = `Active Survey ID: ${active.surveyId}`;
    }

    // Subtle header badge appears once multiple epochs exist, a compare hook is armed, or a manifest/survey was activated
    const hudSurveyBtn = el<HTMLButtonElement>('btn-hud-survey');
    const hudSurveyLabel = el<HTMLSpanElement>('hud-survey-label');
    if (hudSurveyBtn && hudSurveyLabel) {
      const showBadge = surveyCatalogTouched || ordered.length > 1 || Boolean(compareSurveyId);
      hudSurveyBtn.classList.toggle('hidden', !showBadge);
      hudSurveyBtn.classList.toggle('flex', showBadge);
      hudSurveyLabel.textContent = compareSurveyId
        ? `${active.capturedAt} ↔ B/A`
        : `${active.capturedAt} · ${active.label}`;
    }

    // Populate active survey inline metadata editor (avoid clobbering focused input)
    const dateInput = el<HTMLInputElement>('input-active-survey-date');
    const labelInput = el<HTMLInputElement>('input-active-survey-label');
    const statusSelect = el<HTMLSelectElement>('select-active-survey-status');
    const splatInput = el<HTMLInputElement>('input-active-survey-splat');
    if (dateInput && document.activeElement !== dateInput) {
      dateInput.value = active.capturedAt;
    }
    if (labelInput && document.activeElement !== labelInput) {
      labelInput.value = active.label;
    }
    if (statusSelect && document.activeElement !== statusSelect) {
      statusSelect.value = active.status;
    }
    if (splatInput && document.activeElement !== splatInput) {
      splatInput.value = formatSplatReferenceInput(active.assets.splat);
    }

    // Inline splat load error banner
    const splatErrEl = el<HTMLDivElement>('survey-splat-error');
    if (splatErrEl) {
      const errText = active.assets.splat?.lastError || '';
      if (errText) {
        splatErrEl.textContent = `Splat error: ${errText}`;
        splatErrEl.classList.remove('hidden');
      } else {
        splatErrEl.textContent = '';
        splatErrEl.classList.add('hidden');
      }
    }

    // Per-splat placement nudge sliders (heading / scale / Z offset) when an overlay splat URL/file is attached
    const splatNudgesEl = el<HTMLDivElement>('survey-splat-nudges');
    const splatCountEl = el<HTMLSpanElement>('survey-splat-count');
    const sliderHdg = el<HTMLInputElement>('slider-splat-heading');
    const valHdg = el<HTMLSpanElement>('val-splat-heading');
    const sliderScale = el<HTMLInputElement>('slider-splat-scale');
    const valScale = el<HTMLSpanElement>('val-splat-scale');
    const sliderOff = el<HTMLInputElement>('slider-splat-offset');
    const valOff = el<HTMLSpanElement>('val-splat-offset');
    const hasOverlaySplatRef = Boolean(active.assets.splat?.url);
    if (splatNudgesEl) {
      splatNudgesEl.classList.toggle('hidden', !hasOverlaySplatRef);
    }
    if (hasOverlaySplatRef && active.assets.splat) {
      const hdg = typeof active.assets.splat.headingDeg === 'number' ? active.assets.splat.headingDeg : 0;
      const scl = typeof active.assets.splat.scale === 'number' ? active.assets.splat.scale : 1;
      const off = typeof active.assets.splat.offsetMeters === 'number' ? active.assets.splat.offsetMeters : 0;
      if (sliderHdg && document.activeElement !== sliderHdg) sliderHdg.value = String(Math.round(hdg));
      if (valHdg) valHdg.textContent = `${Math.round(hdg)}°`;
      if (sliderScale && document.activeElement !== sliderScale) sliderScale.value = scl.toFixed(2);
      if (valScale) valScale.textContent = `${scl.toFixed(2)}×`;
      if (sliderOff && document.activeElement !== sliderOff) sliderOff.value = off.toFixed(1);
      if (valOff) valOff.textContent = `${off >= 0 ? '+' : ''}${off.toFixed(1)} m`;
      if (splatCountEl) {
        const cnt = active.assets.splat.splatCount;
        splatCountEl.textContent =
          typeof cnt === 'number' && cnt > 0 ? `${cnt.toLocaleString()} splats` : 'unloaded';
      }
      const btnOriginMode = el<HTMLButtonElement>('btn-splat-origin-mode');
      if (btnOriginMode) {
        const isEnu = active.assets.splat.originMode === 'enu-origin';
        btnOriginMode.textContent = isEnu ? 'ENU Origin' : 'Auto-Ground';
        btnOriginMode.setAttribute('data-active', String(isEnu));
      }
      const btnUpAxis = el<HTMLButtonElement>('btn-splat-up-axis');
      if (btnUpAxis) {
        const isZUp = active.assets.splat.upAxis === 'z-up';
        btnUpAxis.textContent = isZUp ? 'Z-up' : 'Y-up';
        btnUpAxis.setAttribute('data-active', String(isZUp));
      }
    }

    // Dormant Before/After Compare Hook banner
    const compareBanner = el<HTMLDivElement>('survey-compare-banner');
    const compareText = el<HTMLSpanElement>('survey-compare-text');
    if (compareBanner && compareText) {
      const compareTarget = compareSurveyId
        ? ordered.find((s) => s.surveyId === compareSurveyId)
        : null;
      if (compareTarget && compareTarget.surveyId !== active.surveyId) {
        compareBanner.classList.remove('hidden');
        compareText.textContent = `B/A Hook: ${active.capturedAt} (${active.label}) ↔ ${compareTarget.capturedAt} (${compareTarget.label}) · ready for split/swipe`;
      } else {
        compareBanner.classList.add('hidden');
      }
    }

    const listEl = el<HTMLDivElement>('survey-list');
    if (!listEl) return;
    listEl.innerHTML = '';

    for (const item of ordered) {
      const isActive = item.surveyId === active.surveyId;
      const isCompare = item.surveyId === compareSurveyId && !isActive;

      const row = document.createElement('div');
      row.className = isActive
        ? 'flex items-center justify-between gap-2 rounded-md px-2 py-1.5 bg-[#d4af63]/14 border border-[#d4af63]/50 transition-colors'
        : 'flex items-center justify-between gap-2 rounded-md px-2 py-1.5 bg-black/40 border border-white/8 hover:border-white/20 transition-colors';

      const mainBtn = document.createElement('button');
      mainBtn.type = 'button';
      mainBtn.className = 'flex-1 min-w-0 text-left flex items-center gap-2 cursor-pointer';
      mainBtn.title = `Switch to survey "${item.surveyId}"`;
      mainBtn.addEventListener('click', () => {
        if (!isActive) {
          void selectSurvey(item.surveyId, { flyToFirst: true });
        }
      });

      const dot = document.createElement('span');
      dot.className = isActive
        ? 'w-1.5 h-1.5 rounded-full bg-[#e7cb88] shrink-0'
        : 'w-1.5 h-1.5 rounded-full bg-slate-600 shrink-0';

      const textCol = document.createElement('div');
      textCol.className = 'min-w-0 flex-1';

      const topLine = document.createElement('div');
      topLine.className = 'flex items-center gap-1.5 min-w-0';

      const dateSpan = document.createElement('span');
      dateSpan.className = isActive
        ? 'text-[10px] font-mono font-semibold text-[#e7cb88] shrink-0 tabular-nums'
        : 'text-[10px] font-mono text-slate-300 shrink-0 tabular-nums';
      dateSpan.textContent = item.capturedAt;

      const labelSpan = document.createElement('span');
      labelSpan.className = 'text-[11px] font-medium text-slate-100 truncate';
      labelSpan.textContent = item.label;

      const statusSpan = document.createElement('span');
      const statusColor =
        item.status === 'processed'
          ? 'text-emerald-300'
          : item.status === 'captured'
            ? 'text-sky-300'
            : 'text-slate-400';
      statusSpan.className = `text-[9px] font-mono uppercase tracking-[0.06em] shrink-0 ${statusColor}`;
      statusSpan.textContent = item.status;

      topLine.append(dateSpan, labelSpan, statusSpan);

      const metaLine = document.createElement('div');
      metaLine.className = 'text-[9px] font-mono text-slate-400 truncate';
      const tileCount = isActive ? activeTilesets.length : item.assets.tilesets.length;
      const bmCount = isActive ? cameraBookmarks.length : item.bookmarks.length;
      const parts: string[] = [item.surveyId];
      if (tileCount > 0) parts.push(`${tileCount} ${tileCount === 1 ? 'tileset' : 'tilesets'}`);
      if (item.assets.splat) {
        if (item.assets.splat.lastError) {
          parts.push('splat error');
        } else if (typeof item.assets.splat.splatCount === 'number' && item.assets.splat.splatCount > 0) {
          parts.push(`${(item.assets.splat.splatCount / 1000).toFixed(0)}k splats`);
        } else {
          parts.push('splat');
        }
      }
      if (bmCount > 0) parts.push(`${bmCount} ${bmCount === 1 ? 'view' : 'views'}`);
      if (item.paths.length > 0) parts.push(`${item.paths.length} ${item.paths.length === 1 ? 'path' : 'paths'}`);
      metaLine.textContent = parts.join(' · ');

      textCol.append(topLine, metaLine);
      mainBtn.append(dot, textCol);

      const actions = document.createElement('div');
      actions.className = 'flex items-center gap-1 shrink-0';

      if (!isActive) {
        const btnCompare = document.createElement('button');
        btnCompare.type = 'button';
        btnCompare.className = isCompare
          ? 'px-1.5 py-0.5 rounded bg-[#d4af63]/25 border border-[#d4af63]/60 text-[9px] font-mono font-semibold text-[#e7cb88] cursor-pointer'
          : 'px-1.5 py-0.5 rounded bg-white/5 hover:bg-white/12 border border-white/10 text-[9px] font-mono text-slate-300 cursor-pointer';
        btnCompare.textContent = isCompare ? 'B/A ✓' : 'B/A';
        btnCompare.title = isCompare
          ? 'Clear Before/After comparison hook'
          : 'Arm this survey as Before/After comparison target (?compare=)';
        btnCompare.addEventListener('click', (e) => {
          e.stopPropagation();
          setCompareSurvey(isCompare ? null : item.surveyId);
        });
        actions.appendChild(btnCompare);
      }

      if (ordered.length > 1) {
        const btnDel = document.createElement('button');
        btnDel.type = 'button';
        btnDel.className =
          'px-1.5 py-0.5 rounded bg-red-950/50 hover:bg-red-900/70 text-[10px] font-mono text-red-300 cursor-pointer';
        btnDel.textContent = '×';
        btnDel.title = `Remove survey "${item.label}"`;
        btnDel.addEventListener('click', (e) => {
          e.stopPropagation();
          void deleteSurveyEpoch(item.surveyId);
        });
        actions.appendChild(btnDel);
      }

      row.append(mainBtn, actions);
      listEl.appendChild(row);
    }
  }

  function setCompareSurvey(targetId: string | null, silent = false): void {
    if (!targetId || targetId === activeSurveyId) {
      compareSurveyId = null;
    } else {
      const exists = surveyCatalog.find((s) => s.surveyId === targetId);
      compareSurveyId = exists ? exists.surveyId : null;
    }
    surveyCatalogTouched = true;
    syncSurveyUrlParams(true);
    renderSurveyCatalogUI();
    notifyUiStateChanged();
    if (!silent) {
      if (compareSurveyId) {
        logEvent(`Armed Before/After comparison hook: ${activeSurveyId} ↔ ${compareSurveyId}.`, 'info');
        showToast(`B/A hook armed: ${compareSurveyId}`);
      } else {
        logEvent('Cleared Before/After comparison hook.', 'info');
        showToast('Cleared B/A comparison hook');
      }
    }
  }

  async function selectSurvey(
    targetId: string,
    options?: {
      skipSnapshot?: boolean;
      flyToFirst?: boolean;
      silent?: boolean;
      syncUrl?: boolean;
    }
  ): Promise<boolean> {
    const target =
      surveyCatalog.find((s) => s.surveyId === targetId) ||
      surveyCatalog.find((s) => s.capturedAt === targetId);
    if (!target) {
      if (!options?.silent) {
        showToast(`Survey "${targetId}" not found in catalog.`, 'error');
      }
      return false;
    }

    if (!options?.skipSnapshot && target.surveyId !== activeSurveyId) {
      syncLiveSceneIntoActiveSurvey();
    }

    activeSurveyId = target.surveyId;
    if (compareSurveyId === activeSurveyId) {
      compareSurveyId = null;
    }
    surveyCatalogTouched = true;

    // Swap live scene tilesets & clipping polygon to the target survey's assets
    clearAllLoadedTilesets();

    if (typeof target.verticalOffsetMeters === 'number' && Number.isFinite(target.verticalOffsetMeters)) {
      applyHeightNudge(target.verticalOffsetMeters);
    }

    const clipId = target.assets.clippingGeoJsonAssetId ?? null;
    const clipInput = el<HTMLInputElement>('input-clip-asset-id');
    if (clipId) {
      if (clipInput) clipInput.value = String(clipId);
      if (ionConnected) {
        await applyClippingGeoJson(clipId);
      }
    } else {
      if (clipInput) clipInput.value = '';
      if (activeClipAssetId !== null) {
        clearClippingGeoJson();
      }
    }

    const tilesetsToLoad = [...target.assets.tilesets];
    // If survey specifies a numeric splat ionAssetId not already in tilesets, include it
    if (
      target.assets.splat?.ionAssetId &&
      !tilesetsToLoad.some((t) => t.ionAssetId === target.assets.splat!.ionAssetId)
    ) {
      tilesetsToLoad.push({
        name: target.assets.splat.name || `${target.label} 3DGS`,
        ionAssetId: target.assets.splat.ionAssetId,
        type: '3dgs',
        visible: true,
        clippingGeoJsonAssetId: clipId,
      });
    }

    if (tilesetsToLoad.length > 0) {
      if (ionConnected) {
        for (const ts of tilesetsToLoad) {
          if (ts?.ionAssetId) {
            const loadRes = await loadIonTileset(ts.ionAssetId, ts.name || `Asset #${ts.ionAssetId}`);
            if (loadRes.ok) {
              if (ts.visible === false) {
                setTilesetVisibleById(ts.ionAssetId, false);
              }
              // Honest status: promote to 'processed' only after the ion splat tileset is actually ready on the globe
              if (target.assets.splat?.ionAssetId === ts.ionAssetId) {
                markSurveySplatLoaded(target, { ionReady: true });
              }
            } else if (target.assets.splat?.ionAssetId === ts.ionAssetId) {
              markSurveySplatLoadError(target, loadRes.error || `Failed to load Cesium ion asset #${ts.ionAssetId}.`);
            }
          }
        }
      } else if (!options?.silent) {
        logEvent(
          `Survey "${target.surveyId}" references ${tilesetsToLoad.length} Cesium ion asset(s) — connect ion Token to stream them.`,
          'info'
        );
      }
    }

    // Switch Three.js overlay Gaussian Splat: hide previous survey's overlay, show/load target's if URL/file-backed
    if (target.assets.splat?.url) {
      await activateSurveyOverlaySplat(target, { silent: options?.silent });
    } else {
      splatOverlay?.setActiveSurvey(null);
    }

    cameraBookmarks = target.bookmarks.map((b) => ({ ...b }));
    renderBookmarkList();

    if (options?.flyToFirst && cameraBookmarks.length > 0) {
      flyToBookmark(cameraBookmarks[0]);
    }

    if (options?.syncUrl !== false) {
      syncSurveyUrlParams(true);
    }
    renderSurveyCatalogUI();
    notifyUiStateChanged();

    if (!options?.silent) {
      logEvent(`Active survey switched to "${target.label}" (${target.capturedAt} · ${target.surveyId}).`, 'ok');
      showToast(`Survey: ${target.capturedAt} · ${target.label}`);
    }
    return true;
  }

  async function createNewSurveyEpoch(input: {
    capturedAt?: string;
    label?: string;
    status?: SurveyStatus;
    splatInput?: string;
    cloneBookmarks?: boolean;
  }): Promise<SurveyRecord> {
    syncLiveSceneIntoActiveSurvey();
    const prevActive = getActiveSurvey();
    const capturedAt = toIsoDateOnly(input.capturedAt);
    const label = (input.label || '').trim() || `Survey ${capturedAt}`;
    const splat = parseSplatReferenceInput(input.splatInput || '', label);

    const geoAnchor = geoBox
      ? (() => {
          const m = computeGeoBoxMetrics(geoBox);
          return {
            lat: m.centerLat,
            lon: m.centerLon,
            baseHeightMeters: m.baseEllipsoidalMeters,
          };
        })()
      : null;

    // Honest status rule: creating a survey with a splat ref must NEVER set 'processed'.
    // Keep it 'captured' (if a splat/capture exists) or 'planned' until the splat actually loads.
    const requestedStatus = input.status ? normalizeSurveyStatus(input.status) : undefined;
    const honestInitialStatus: SurveyStatus =
      requestedStatus && requestedStatus !== 'processed'
        ? requestedStatus
        : splat
          ? 'captured'
          : 'planned';

    const record = createDefaultSurveyRecord({
      capturedAt,
      label,
      status: honestInitialStatus,
      verticalOffsetMeters: currentHeightOffset,
      clippingGeoJsonAssetId: activeClipAssetId,
      bookmarks: input.cloneBookmarks !== false ? prevActive.bookmarks : [],
      splatUrl: splat?.url ?? null,
      splatAssetId: splat?.ionAssetId ?? null,
      splatAnchor: geoAnchor,
      existingIds: surveyCatalog.map((s) => s.surveyId),
    });

    surveyCatalog = sortSurveysNewestFirst([...surveyCatalog, record]);
    surveyCatalogTouched = true;
    await selectSurvey(record.surveyId, { skipSnapshot: true, flyToFirst: false, silent: true });
    logEvent(`Created survey epoch "${record.label}" (${record.surveyId}).`, 'ok');
    showToast(`Created survey: ${record.capturedAt} · ${record.label}`);
    return record;
  }

  async function deleteSurveyEpoch(surveyId: string): Promise<void> {
    if (surveyCatalog.length <= 1) {
      showToast('Site manifest must keep at least one survey epoch.', 'info');
      return;
    }
    const target = surveyCatalog.find((s) => s.surveyId === surveyId);
    if (!target) return;
    splatOverlay?.removeSurveySplat(surveyId);
    surveyCatalog = surveyCatalog.filter((s) => s.surveyId !== surveyId);
    if (compareSurveyId === surveyId) {
      compareSurveyId = null;
    }
    if (activeSurveyId === surveyId) {
      const next = sortSurveysNewestFirst(surveyCatalog)[0];
      await selectSurvey(next.surveyId, { skipSnapshot: true, flyToFirst: false, silent: true });
    } else {
      syncSurveyUrlParams(true);
      renderSurveyCatalogUI();
      notifyUiStateChanged();
    }
    logEvent(`Removed survey epoch "${target.label}" (${target.surveyId}).`, 'info');
    showToast(`Removed survey: ${target.label}`);
  }

  function copyActiveSurveyUrl(): void {
    syncSurveyUrlParams(true);
    const urlStr = window.location.href;
    if (navigator.clipboard?.writeText) {
      navigator.clipboard
        .writeText(urlStr)
        .then(() => {
          showToast(`Copied survey link (?survey=${activeSurveyId})`);
          logEvent(`Copied survey URL: ${urlStr}`, 'ok');
        })
        .catch(() => {
          showToast('Could not copy URL to clipboard.', 'error');
        });
    } else {
      const ta = document.createElement('textarea');
      ta.value = urlStr;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand('copy');
        showToast(`Copied survey link (?survey=${activeSurveyId})`);
      } catch {
        showToast('Could not copy URL to clipboard.', 'error');
      }
      ta.remove();
    }
  }

  function buildSiteManifest(): SiteManifest {
    syncLiveSceneIntoActiveSurvey();
    const active = getActiveSurvey();
    const orderedSurveys = sortSurveysNewestFirst(surveyCatalog);
    const title = (el<HTMLInputElement>('input-site-title')?.value || 'SplatMap Site').trim();
    const siteId = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'splatmap-site';
    const sourceCRS = (el<HTMLInputElement>('input-source-crs')?.value || 'NAD83 / NAVD88').trim();

    let origin = {
      lat: parseFloat(el<HTMLInputElement>('input-lat')?.value || '0') || 0,
      lon: parseFloat(el<HTMLInputElement>('input-lon')?.value || '0') || 0,
      ellipsoidalHeight: parseFloat(el<HTMLInputElement>('input-alt')?.value || '0') || 0,
    };

    if (cameraBookmarks.length > 0) {
      origin = {
        lat: cameraBookmarks[0].lat,
        lon: cameraBookmarks[0].lon,
        ellipsoidalHeight: cameraBookmarks[0].alt,
      };
    } else if (viewer?.camera?.positionCartographic) {
      const c = viewer.camera.positionCartographic;
      origin = {
        lat: Number(Cesium.Math.toDegrees(c.latitude).toFixed(6)),
        lon: Number(Cesium.Math.toDegrees(c.longitude).toFixed(6)),
        ellipsoidalHeight: Number(c.height.toFixed(2)),
      };
    }

    const validCompare =
      compareSurveyId &&
      compareSurveyId !== active.surveyId &&
      orderedSurveys.some((s) => s.surveyId === compareSurveyId)
        ? compareSurveyId
        : null;

    return {
      schemaVersion: '2.0',
      siteId,
      title,
      exportedAt: new Date().toISOString(),
      activeSurveyId: active.surveyId,
      compareSurveyId: validCompare,
      comparisonHook: {
        baselineSurveyId: active.surveyId,
        targetSurveyId: validCompare,
        mode: 'off',
      },
      geodesy: {
        sourceCRS,
        convertedBy: 'MSP GEOTRANS',
        wgs84Origin: origin,
        verticalOffsetMeters: Number(currentHeightOffset.toFixed(2)),
      },
      layers: {
        worldTerrain: worldTerrainEnabled,
        google3DTiles: google3DEnabled,
        defaultSSE: currentSSE,
        clippingGeoJsonAssetId: activeClipAssetId,
      },
      surveys: orderedSurveys,
      tilesets: active.assets.tilesets.map((t) => ({ ...t })),
      bookmarks: active.bookmarks.map((b) => ({ ...b })),
    };
  }

  function exportSiteManifest(): void {
    const manifest = buildSiteManifest();
    const json = JSON.stringify(manifest, null, 2);
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${manifest.siteId}_manifest.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    logEvent(
      `Exported "${manifest.siteId}_manifest.json" (Schema 2.0 · ${manifest.surveys.length} survey epoch(s), active: ${manifest.activeSurveyId}).`,
      'ok'
    );
    showToast(`Exported ${manifest.siteId}_manifest.json (${manifest.surveys.length} surveys)`);
  }

  function copySiteManifestToClipboard(): void {
    const manifest = buildSiteManifest();
    const json = JSON.stringify(manifest, null, 2);
    const ta = document.createElement('textarea');
    ta.value = json;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try {
      document.execCommand('copy');
      logEvent(`Copied Schema 2.0 site_manifest.json (${manifest.surveys.length} surveys) to clipboard.`, 'ok');
      showToast('Copied Schema 2.0 manifest to clipboard.');
    } catch {
      logEvent('Clipboard copy blocked—use Export JSON instead.', 'warn');
      showToast('Copy blocked—click Export JSON instead.', 'error');
    }
    ta.remove();
  }

  async function applySiteManifest(
    rawManifest: any,
    options?: {
      requestedSurveyId?: string | null;
      requestedCompareId?: string | null;
    }
  ): Promise<void> {
    const { manifest, upgradedFromV1 } = normalizeSiteManifest(rawManifest);

    logEvent(
      `Applying site manifest "${manifest.title}" (Schema 2.0${upgradedFromV1 ? ', upgraded from v1.0' : ''} · ${manifest.surveys.length} survey epoch(s))...`,
      'info'
    );

    const titleInput = el<HTMLInputElement>('input-site-title');
    if (titleInput) titleInput.value = manifest.title;
    const crsInput = el<HTMLInputElement>('input-source-crs');
    if (crsInput) crsInput.value = manifest.geodesy.sourceCRS;

    applySSE(manifest.layers.defaultSSE);
    applyHeightNudge(manifest.geodesy.verticalOffsetMeters);

    if (ionConnected) {
      if (manifest.layers.worldTerrain !== worldTerrainEnabled) {
        await toggleWorldTerrain();
      }
      if (manifest.layers.google3DTiles !== google3DEnabled) {
        await toggleGoogle3DTiles();
      }
    }

    surveyCatalog = manifest.surveys;
    surveyCatalogTouched = true;

    const urlParams = new URLSearchParams(window.location.search);
    const desiredSurvey = options?.requestedSurveyId ?? urlParams.get('survey');
    const desiredCompare =
      options?.requestedCompareId ?? urlParams.get('compare') ?? manifest.compareSurveyId;

    const resolved = resolveSurveySelection(
      surveyCatalog,
      desiredSurvey,
      desiredCompare,
      manifest.activeSurveyId
    );
    compareSurveyId = resolved.compareSurveyId;

    await selectSurvey(resolved.activeSurveyId, {
      skipSnapshot: true,
      flyToFirst: true,
      silent: true,
      syncUrl: true,
    });

    if (cameraBookmarks.length === 0 && manifest.geodesy?.wgs84Origin) {
      const o = manifest.geodesy.wgs84Origin;
      if (typeof o.lat === 'number' && typeof o.lon === 'number') {
        const latInput = el<HTMLInputElement>('input-lat');
        const lonInput = el<HTMLInputElement>('input-lon');
        const altInput = el<HTMLInputElement>('input-alt');
        if (latInput) latInput.value = String(o.lat);
        if (lonInput) lonInput.value = String(o.lon);
        if (altInput) altInput.value = String(o.ellipsoidalHeight || 300);
        flyToWGS84(o.lat, o.lon, o.ellipsoidalHeight || 300, -35);
      }
    }

    const active = getActiveSurvey();
    logEvent(
      `Loaded "${manifest.title}" · ${surveyCatalog.length} survey(s) · active: ${active.capturedAt} "${active.label}"${compareSurveyId ? ` · B/A hook: ${compareSurveyId}` : ''}.`,
      'ok'
    );
    showToast(`Loaded "${manifest.title}" · ${active.capturedAt} (${active.label})`);
  }

  async function loadManifestFromUrl(
    url: string,
    options?: {
      requestedSurveyId?: string | null;
      requestedCompareId?: string | null;
    }
  ): Promise<void> {
    try {
      logEvent(`Fetching manifest from ${url}...`, 'info');
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const json = await res.json();
      await applySiteManifest(json, options);
    } catch (err: any) {
      logEvent(`Failed to load manifest URL: ${err?.message || err}`, 'error');
      showToast('Could not load manifest from URL.', 'error');
    }
  }

  function flyToWGS84(
    lat: number,
    lon: number,
    alt: number,
    pitchDeg = -35,
    headingDeg = 0,
    rollDeg = 0,
    options?: { keepAltitudeFlat?: boolean; preserveExactPosition?: boolean; duration?: number }
  ): boolean {
    if (isNaN(lat) || isNaN(lon) || isNaN(alt) || !viewer?.camera) {
      showToast('Enter valid numeric Lat, Lon, and Alt values.', 'error');
      return false;
    }
    const latInput = el<HTMLInputElement>('input-lat');
    const lonInput = el<HTMLInputElement>('input-lon');
    const altInput = el<HTMLInputElement>('input-alt');
    if (latInput) latInput.value = lat.toFixed(5);
    if (lonInput) lonInput.value = lon.toFixed(5);
    if (altInput) altInput.value = String(Math.round(alt));

    setFlightMode('explore');

    const wasMidFlight = pendingCameraTarget !== null;
    const exactDest =
      options?.preserveExactPosition && !wasMidFlight
        ? viewer.camera.position.clone()
        : Cesium.Cartesian3.fromDegrees(lon, lat, alt);

    const seq = ++activeFlySeq;
    pendingCameraTarget = {
      lat: Number(lat.toFixed(6)),
      lon: Number(lon.toFixed(6)),
      ellipsoidalHeight: Number(alt.toFixed(2)),
      heading: Number(headingDeg.toFixed(2)),
      pitch: Number(pitchDeg.toFixed(2)),
      roll: Number(rollDeg.toFixed(2)),
    };

    const currentAlt = viewer.camera.positionCartographic?.height ?? alt;
    const isShortLocalMove = Boolean(options?.keepAltitudeFlat);
    const flyOptions: Record<string, unknown> = {
      destination: exactDest,
      orientation: {
        heading: Cesium.Math.toRadians(headingDeg),
        pitch: Cesium.Math.toRadians(pitchDeg),
        roll: Cesium.Math.toRadians(rollDeg),
      },
      duration: options?.duration ?? (isShortLocalMove ? 0.8 : 2.0),
      complete: () => {
        if (activeFlySeq === seq) pendingCameraTarget = null;
      },
      cancel: () => {
        if (activeFlySeq === seq) pendingCameraTarget = null;
      },
    };
    if (isShortLocalMove && Math.abs(currentAlt - alt) < 250) {
      flyOptions.maximumHeight = Math.max(currentAlt, alt);
    }

    viewer.camera.flyTo(flyOptions);
    fetchAndRenderSiteWeather(lat, lon, false);
    logEvent(`Flying to ${lat.toFixed(4)}°, ${lon.toFixed(4)}° (${Math.round(alt)}m WGS84).`, 'info');
    return true;
  }

  async function searchGlobalAddress(
    query: string
  ): Promise<{
    ok: boolean;
    name?: string;
    formattedAddress?: string;
    lat?: number;
    lon?: number;
    height?: number;
    error?: string;
  }> {
    const trimmed = query.trim();
    if (!trimmed) return { ok: false, error: 'Empty search query.' };
    logEvent(`Geocoding "${trimmed}"...`, 'info');
    try {
      const res = await fetch('/api/maps/geocode', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: trimmed }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const lat = Number(data?.location?.lat);
      const lng = Number(data?.location?.lng);
      if (isNaN(lat) || isNaN(lng)) throw new Error('No coordinates returned');

      const defaultAlt = 650;
      flyToWGS84(lat, lng, defaultAlt, -38);
      showToast(`Flying to ${data.name || trimmed}`);
      return {
        ok: true,
        name: data.name || trimmed,
        formattedAddress: data.formattedAddress || trimmed,
        lat: Number(lat.toFixed(6)),
        lon: Number(lng.toFixed(6)),
        height: defaultAlt,
      };
    } catch (err: any) {
      logEvent(`Address lookup failed: ${err?.message || err}`, 'error');
      showToast('Could not locate address.', 'error');
      return { ok: false, error: err?.message || 'Address lookup failed.' };
    }
  }

  function updateTelemetry(): void {
    frameCount++;
    const now = performance.now();
    updateFlightClusterGauge(now);

    if (now - lastFpsCheck < 500) return;

    const elapsed = now - lastFpsCheck;
    const fps = (frameCount * 1000) / elapsed;
    smoothedFps = smoothedFps * 0.6 + fps * 0.4;
    frameCount = 0;
    lastFpsCheck = now;

    const fpsEl = el<HTMLDivElement>('metric-fps');
    const railFpsEl = el<HTMLSpanElement>('rail-fps-val');
    const altEl = el<HTMLDivElement>('metric-alt');
    const latLonEl = el<HTMLSpanElement>('metric-latlon');
    const hdgPitchEl = el<HTMLSpanElement>('metric-hdg-pitch');

    const roundedFps = Math.round(smoothedFps);
    if (fpsEl) fpsEl.textContent = `${roundedFps}`;
    if (railFpsEl) railFpsEl.textContent = `${roundedFps} fps`;

    if (viewer?.camera?.positionCartographic) {
      const carto = viewer.camera.positionCartographic;
      const lat = Cesium.Math.toDegrees(carto.latitude);
      const lon = Cesium.Math.toDegrees(carto.longitude);
      const alt = carto.height;
      const hdg = Math.round(Cesium.Math.toDegrees(viewer.camera.heading));
      const pitch = Math.round(Cesium.Math.toDegrees(viewer.camera.pitch));

      if (latLonEl) latLonEl.textContent = `${lat.toFixed(4)}°, ${lon.toFixed(4)}°`;
      if (hdgPitchEl) hdgPitchEl.textContent = `H ${hdg}° · P ${pitch}°`;
      if (altEl) {
        altEl.textContent = alt >= 10000 ? `${(alt / 1000).toFixed(1)} km` : `${Math.round(alt)} m`;
      }
    }

    if (smoothedFps < 18) setHealthState('critical');
    else if (smoothedFps < 32) setHealthState('warn');
    else setHealthState('ok');
  }

  function applyClusterUnitLabels(): void {
    const btn = el<HTMLButtonElement>('btn-cluster-units');
    const altUnitEl = el<HTMLSpanElement>('gauge-alt-unit');
    const spdUnitEl = el<HTMLSpanElement>('gauge-spd-unit');
    const l1 = el<HTMLElement>('gauge-spd-lbl-1');
    const l2 = el<HTMLElement>('gauge-spd-lbl-2');
    const l3 = el<HTMLElement>('gauge-spd-lbl-3');
    const l4 = el<HTMLElement>('gauge-spd-lbl-4');

    const isImp = clusterUnits === 'imperial';
    if (btn) btn.textContent = isImp ? 'FT·KT' : 'M·M/S';
    if (altUnitEl) altUnitEl.textContent = isImp ? 'FT' : 'M';
    if (spdUnitEl) spdUnitEl.textContent = isImp ? 'KT' : 'M/S';
    if (l1) l1.textContent = isImp ? '40' : '20';
    if (l2) l2.textContent = isImp ? '80' : '40';
    if (l3) l3.textContent = isImp ? '120' : '60';
    if (l4) l4.textContent = isImp ? '160' : '80';
  }

  function updateFlightClusterGauge(nowMs: number): void {
    if (!viewer?.camera?.positionWC || !viewer?.camera?.positionCartographic) return;
    if (nowMs - lastClusterSampleMs < 55) return;

    const dtSec = lastClusterSampleMs > 0 ? Math.max(0.016, (nowMs - lastClusterSampleMs) / 1000) : 0.055;
    lastClusterSampleMs = nowMs;

    const currPos = viewer.camera.positionWC;
    const carto = viewer.camera.positionCartographic;
    const altMeters = Math.max(0, carto.height);
    const hdgDeg = ((Math.round(Cesium.Math.toDegrees(viewer.camera.heading)) % 360) + 360) % 360;

    if (prevCamPosCartesian) {
      const distMeters = Cesium.Cartesian3.distance(prevCamPosCartesian, currPos);
      // Clamp huge jump spikes (e.g. instant teleport) while staying responsive to flights
      const instSpeedMps = distMeters / dtSec;
      const clampedInst = instSpeedMps > 2000 ? 0 : instSpeedMps;
      smoothedSpeedMps = smoothedSpeedMps * 0.72 + clampedInst * 0.28;
      if (smoothedSpeedMps < 0.08) smoothedSpeedMps = 0;
    }
    prevCamPosCartesian = Cesium.Cartesian3.clone(currPos, prevCamPosCartesian || new Cesium.Cartesian3());

    if (prevCamAltMeters !== null) {
      const instClimb = (altMeters - prevCamAltMeters) / dtSec;
      const clampedClimb = Math.abs(instClimb) > 2000 ? 0 : instClimb;
      smoothedClimbMps = smoothedClimbMps * 0.75 + clampedClimb * 0.25;
    }
    prevCamAltMeters = altMeters;

    const hdgEl = el<HTMLSpanElement>('cluster-hdg');
    if (hdgEl) hdgEl.textContent = `HDG ${String(hdgDeg).padStart(3, '0')}°`;

    if (clusterCollapsed) return;

    const isImp = clusterUnits === 'imperial';
    const altVal = isImp ? altMeters * 3.28084 : altMeters;
    const spdVal = isImp ? smoothedSpeedMps * 1.94384 : smoothedSpeedMps; // knots or m/s
    const spdMax = isImp ? 160 : 80;

    // Dual-hand barometric altimeter rotation:
    // Long gold hand = 1 full revolution per 1,000 units; short silver hand = 1 revolution per 10,000 units
    const alt100Deg = ((altVal % 1000) / 1000) * 360;
    const alt1000Deg = ((altVal % 10000) / 10000) * 360;

    const altNeedle100 = el<HTMLElement>('gauge-alt-needle-100');
    const altNeedle1000 = el<HTMLElement>('gauge-alt-needle-1000');
    if (altNeedle100) altNeedle100.style.transform = `rotate(${alt100Deg.toFixed(1)}deg)`;
    if (altNeedle1000) altNeedle1000.style.transform = `rotate(${alt1000Deg.toFixed(1)}deg)`;

    // Altimeter digital drum readout
    const altReadoutEl = el<HTMLSpanElement>('gauge-alt-readout');
    const altUnitEl = el<HTMLSpanElement>('gauge-alt-unit');
    if (altReadoutEl && altUnitEl) {
      if (isImp) {
        if (altVal >= 100000) {
          altReadoutEl.textContent = `${(altVal / 1000).toFixed(0)}k`;
          altUnitEl.textContent = 'FT';
        } else if (altVal >= 10000) {
          altReadoutEl.textContent = `${(altVal / 1000).toFixed(1)}k`;
          altUnitEl.textContent = 'FT';
        } else {
          altReadoutEl.textContent = `${Math.round(altVal)}`;
          altUnitEl.textContent = 'FT';
        }
      } else {
        if (altVal >= 10000) {
          altReadoutEl.textContent = `${(altVal / 1000).toFixed(1)}`;
          altUnitEl.textContent = 'KM';
        } else {
          altReadoutEl.textContent = `${Math.round(altVal)}`;
          altUnitEl.textContent = 'M';
        }
      }
    }

    // Climb / Descent vertical speed chevron
    const vsiEl = el<HTMLSpanElement>('gauge-vsi-badge');
    if (vsiEl) {
      if (smoothedClimbMps > 0.6) {
        vsiEl.textContent = '▲';
        vsiEl.className = 'text-[8px] font-mono text-emerald-400 leading-none';
      } else if (smoothedClimbMps < -0.6) {
        vsiEl.textContent = '▼';
        vsiEl.className = 'text-[8px] font-mono text-red-400 leading-none';
      } else {
        vsiEl.textContent = '·';
        vsiEl.className = 'text-[8px] font-mono text-slate-500 leading-none';
      }
    }

    // Airspeed needle: -135° (0) to +135° (max), clamped gracefully at redline
    const spdRatio = Math.max(0, Math.min(1, spdVal / spdMax));
    const spdDeg = -135 + spdRatio * 270;
    const spdNeedle = el<HTMLElement>('gauge-spd-needle');
    if (spdNeedle) spdNeedle.style.transform = `rotate(${spdDeg.toFixed(1)}deg)`;

    const spdReadoutEl = el<HTMLSpanElement>('gauge-spd-readout');
    if (spdReadoutEl) {
      spdReadoutEl.textContent = spdVal >= 999 ? '999+' : `${Math.round(spdVal)}`;
    }

    const spdModeEl = el<HTMLElement>('gauge-spd-mode');
    if (spdModeEl) {
      const modeCode =
        flightMode === 'wasd'
          ? 'WASD'
          : flightMode === 'orbit'
            ? 'ORB'
            : flightMode === 'tour'
              ? 'TOUR'
              : smoothedSpeedMps > 0.5
                ? 'FLY'
                : 'HVR';
      spdModeEl.textContent = modeCode;
    }
  }

  function setupUI(): void {
    renderTilesetList();
    renderBookmarkList();
    renderClipList();

    // WebGL Reload Fallback
    el<HTMLButtonElement>('btn-reload-webgl')?.addEventListener('click', () => {
      window.location.reload();
    });

    // Token Modal Controls
    el<HTMLButtonElement>('btn-open-token')?.addEventListener('click', () => {
      tokenModal?.classList.remove('hidden');
    });
    const closeTokenModal = () => tokenModal?.classList.add('hidden');
    el<HTMLButtonElement>('btn-close-token-modal')?.addEventListener('click', closeTokenModal);
    el<HTMLButtonElement>('btn-cancel-token')?.addEventListener('click', closeTokenModal);
    el<HTMLButtonElement>('btn-apply-token')?.addEventListener('click', () => {
      connectCesiumIon(inputIonToken?.value || '');
    });
    el<HTMLButtonElement>('btn-clear-token')?.addEventListener('click', () => {
      localStorage.removeItem(STORAGE_KEY);
      if (inputIonToken) inputIonToken.value = '';
      showToast('Cleared saved Cesium ion token.');
    });

    // Featured 110M Splat Button
    el<HTMLButtonElement>('btn-load-redmond')?.addEventListener('click', () => {
      loadIonTileset(REDMOND_SPLAT_ASSET_ID, 'Redmond 110M Splat');
    });

    // Custom Asset ID Loader
    const inputAssetId = el<HTMLInputElement>('input-asset-id');
    el<HTMLButtonElement>('btn-load-asset')?.addEventListener('click', () => {
      loadIonTileset(inputAssetId?.value || '');
    });
    inputAssetId?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') loadIonTileset(inputAssetId.value);
    });

    // Global Layers
    el<HTMLButtonElement>('btn-toggle-terrain')?.addEventListener('click', toggleWorldTerrain);
    el<HTMLButtonElement>('btn-toggle-google3d')?.addEventListener('click', toggleGoogle3DTiles);
    el<HTMLButtonElement>('btn-toggle-map-labels')?.addEventListener('click', () => {
      setMapLabelsEnabled(!mapLabelsEnabled);
    });
    el<HTMLButtonElement>('btn-hud-map-labels')?.addEventListener('click', () => {
      setMapLabelsEnabled(!mapLabelsEnabled);
    });

    // Real-Time Weather Overlay Controls
    document.querySelectorAll<HTMLButtonElement>('.weather-layer-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const layer = btn.dataset.weatherLayer as WeatherTileLayer;
        if (layer) setWeatherTileLayer(layer);
      });
    });

    const sliderWeatherOpacity = el<HTMLInputElement>('slider-weather-opacity');
    const valWeatherOpacity = el<HTMLSpanElement>('val-weather-opacity');
    sliderWeatherOpacity?.addEventListener('input', () => {
      const pct = parseInt(sliderWeatherOpacity.value, 10);
      weatherOpacity = pct / 100;
      if (valWeatherOpacity) valWeatherOpacity.textContent = `${pct}%`;
      if (weatherImageryLayer) weatherImageryLayer.alpha = weatherOpacity;
      if (lastWeatherData && show3DWeatherOverlay) {
        render3DWeatherOverlay(lastWeatherData);
      }
    });

    const btnToggle3DWeather = el<HTMLButtonElement>('btn-toggle-3d-weather');
    btnToggle3DWeather?.addEventListener('click', () => {
      show3DWeatherOverlay = !show3DWeatherOverlay;
      btnToggle3DWeather.textContent = show3DWeatherOverlay ? '3D Wind: On' : '3D Wind: Off';
      btnToggle3DWeather.setAttribute('data-active', String(show3DWeatherOverlay));
      if (show3DWeatherOverlay && lastWeatherData) {
        render3DWeatherOverlay(lastWeatherData);
      } else {
        clear3DWeatherOverlay();
      }
    });

    el<HTMLButtonElement>('btn-weather-units')?.addEventListener('click', () => {
      weatherUnits = weatherUnits === 'imperial' ? 'metric' : 'imperial';
      if (lastWeatherData) renderWeatherHud(lastWeatherData);
    });

    el<HTMLButtonElement>('btn-weather-refresh')?.addEventListener('click', () => {
      const target = pickViewportTarget();
      if (target) {
        const carto = Cesium.Cartographic.fromCartesian(target);
        if (carto) {
          fetchAndRenderSiteWeather(
            Cesium.Math.toDegrees(carto.latitude),
            Cesium.Math.toDegrees(carto.longitude),
            false
          );
          return;
        }
      }
      fetchAndRenderSiteWeather(lastWeatherLat, lastWeatherLon, false);
    });

    // Clipping Polygon GeoJSON Controls
    const inputClipAssetId = el<HTMLInputElement>('input-clip-asset-id');
    el<HTMLButtonElement>('btn-apply-clip')?.addEventListener('click', () => {
      applyClippingGeoJson(inputClipAssetId?.value || '');
    });
    inputClipAssetId?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') applyClippingGeoJson(inputClipAssetId.value);
    });
    el<HTMLButtonElement>('btn-clear-clip')?.addEventListener('click', clearClippingGeoJson);

    // LOD SSE Slider
    const sliderSSE = el<HTMLInputElement>('slider-sse');
    sliderSSE?.addEventListener('input', () => {
      applySSE(parseInt(sliderSSE.value, 10));
    });

    // Geotrans Ellipsoidal Height Offset Slider
    const sliderHeight = el<HTMLInputElement>('slider-height-offset');
    sliderHeight?.addEventListener('input', () => {
      applyHeightNudge(parseFloat(sliderHeight.value));
    });

    // Global Address Search
    const inputAddress = el<HTMLInputElement>('input-address-search');
    el<HTMLButtonElement>('btn-address-search')?.addEventListener('click', () => {
      searchGlobalAddress(inputAddress?.value || '');
    });
    inputAddress?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') searchGlobalAddress(inputAddress.value);
    });

    // WGS84 Coordinate Jumper
    el<HTMLButtonElement>('btn-fly-coords')?.addEventListener('click', () => {
      const lat = parseFloat(el<HTMLInputElement>('input-lat')?.value || '');
      const lon = parseFloat(el<HTMLInputElement>('input-lon')?.value || '');
      const alt = parseFloat(el<HTMLInputElement>('input-alt')?.value || '');
      flyToWGS84(lat, lon, alt);
    });

    document.querySelectorAll<HTMLButtonElement>('.preset-loc').forEach((btn) => {
      btn.addEventListener('click', () => {
        const lat = parseFloat(btn.getAttribute('data-lat') || '0');
        const lon = parseFloat(btn.getAttribute('data-lon') || '0');
        const alt = parseFloat(btn.getAttribute('data-alt') || '400');
        const pitch = parseFloat(btn.getAttribute('data-pitch') || '-35');
        const latInput = el<HTMLInputElement>('input-lat');
        const lonInput = el<HTMLInputElement>('input-lon');
        const altInput = el<HTMLInputElement>('input-alt');
        if (latInput) latInput.value = String(lat);
        if (lonInput) lonInput.value = String(lon);
        if (altInput) altInput.value = String(alt);
        flyToWGS84(lat, lon, alt, pitch);
        setActiveCard(null);
      });
    });

    // Virtual Drone Flight Controls
    document.querySelectorAll<HTMLButtonElement>('.flight-mode-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = btn.dataset.flightMode as FlightMode;
        if (mode) setFlightMode(mode);
      });
    });

    el<HTMLInputElement>('toggle-tour-hop')?.addEventListener('change', (e) => {
      tourHopMode = (e.target as HTMLInputElement).checked;
      if (flightMode === 'tour') {
        setFlightMode('tour');
      } else {
        updateFlightModeButtons();
      }
    });
    el<HTMLButtonElement>('btn-export-flight-path')?.addEventListener('click', () => {
      exportSmoothFlightPath();
    });

    const sliderSpeed = el<HTMLInputElement>('slider-flight-speed');
    sliderSpeed?.addEventListener('input', () => {
      applyAirspeed(parseInt(sliderSpeed.value, 10));
    });

    const sliderOrbit = el<HTMLInputElement>('slider-orbit-speed');
    const valOrbit = el<HTMLSpanElement>('val-orbit-speed');
    sliderOrbit?.addEventListener('input', () => {
      orbitSpeedDegPerSec = parseInt(sliderOrbit.value, 10);
      if (valOrbit) valOrbit.textContent = `${orbitSpeedDegPerSec} °/s`;
      if (flightMode === 'orbit') updateFlightModeButtons();
    });

    document.querySelectorAll<HTMLButtonElement>('.lens-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mm = Number(btn.dataset.lensMm);
        if (!isNaN(mm)) applyLensPreset(mm);
      });
    });

    // Video Recording & Snapshot Controls (auto-tuck capture card when live recording begins)
    el<HTMLButtonElement>('btn-rec-free')?.addEventListener('click', () => {
      if (isRecording) {
        stopRecording();
      } else if (startRecording(flightMode === 'wasd' ? 'WASD Pilot' : 'Free Flight')) {
        setActiveCard(null);
      }
    });
    el<HTMLButtonElement>('btn-rec-orbit')?.addEventListener('click', () => {
      const res = startRecord360Lap();
      if (res.ok) setActiveCard(null);
    });
    el<HTMLButtonElement>('btn-snapshot-png')?.addEventListener('click', () => {
      void capturePngSnapshot();
    });
    el<HTMLButtonElement>('btn-stop-rec-banner')?.addEventListener('click', stopRecording);

    // Offline Render Path Controls
    updateRenderPathButtons();
    selectRenderPathResolution?.addEventListener('change', () => {
      const parsed = parseResolutionPresetValue(selectRenderPathResolution.value);
      if (!parsed) return;
      renderPathResolutionOverride = parsed;
      if (loadedRenderPath) {
        loadedRenderPath.resolution = [parsed[0], parsed[1]];
        updateRenderPathStatusBadge();
      }
    });
    chkRenderClean?.addEventListener('change', () => {
      renderPathCleanRender = chkRenderClean.checked;
    });
    el<HTMLButtonElement>('btn-load-render-path')?.addEventListener('click', () => {
      if (!renderPathFileInput || isRenderingPath) return;
      renderPathFileInput.value = '';
      renderPathFileInput.click();
    });
    renderPathFileInput?.addEventListener('change', async (e) => {
      const target = e.target as HTMLInputElement;
      const file = target.files?.[0];
      if (!file) return;
      await loadRenderPathFile(file);
    });
    btnRenderFrames?.addEventListener('click', () => {
      renderLoadedPathFrames();
    });
    el<HTMLButtonElement>('btn-path-jump')?.addEventListener('click', () => {
      flyToLoadedRenderPathStart(1.2);
    });
    el<HTMLButtonElement>('btn-path-preview')?.addEventListener('click', () => {
      toggleRenderPathPreview();
    });
    btnRenderToFolder?.addEventListener('click', async () => {
      if (!loadedRenderPath || isRenderingPath || !supportsDirectoryPicker) return;
      if (isRecording) {
        showToast('Stop live recording before starting Render to folder.', 'error');
        return;
      }
      let dirHandle: any;
      try {
        dirHandle = await (window as any).showDirectoryPicker({ mode: 'readwrite' });
      } catch (err: any) {
        if (err?.name === 'AbortError') return;
        const msg =
          err?.name === 'SecurityError'
            ? 'Folder picker blocked in this frame — use Render Frames (.zip parts) instead.'
            : `Folder picker failed: ${err?.message || err}`;
        logEvent(msg, 'error');
        showToast(msg, 'error');
        return;
      }
      await renderLoadedPathFrames(dirHandle);
    });
    el<HTMLButtonElement>('btn-cancel-render')?.addEventListener('click', () => {
      if (isRenderingPath) {
        renderPathCancelled = true;
      }
      if (isCapturingGeoBox) {
        geoBoxCaptureCancelled = true;
      }
    });

    // Clip Playback Modal Controls
    const closeClipModal = () => {
      if (clipModalVideo) {
        clipModalVideo.pause();
        clipModalVideo.removeAttribute('src');
      }
      clipModal?.classList.add('hidden');
    };
    el<HTMLButtonElement>('btn-close-clip-modal')?.addEventListener('click', closeClipModal);
    el<HTMLButtonElement>('btn-close-clip-modal-footer')?.addEventListener('click', closeClipModal);

    // Site Manifest Builder & Survey Catalog Controls
    el<HTMLButtonElement>('btn-hud-survey')?.addEventListener('click', () => {
      setActiveCard('site');
    });

    const newSurveyForm = el<HTMLDivElement>('new-survey-form');
    const newSurveyDateInput = el<HTMLInputElement>('input-new-survey-date');
    const newSurveyLabelInput = el<HTMLInputElement>('input-new-survey-label');
    const newSurveyStatusSelect = el<HTMLSelectElement>('select-new-survey-status');
    const newSurveySplatInput = el<HTMLInputElement>('input-new-survey-splat');

    el<HTMLButtonElement>('btn-toggle-new-survey')?.addEventListener('click', () => {
      if (!newSurveyForm) return;
      const opening = newSurveyForm.classList.contains('hidden');
      newSurveyForm.classList.toggle('hidden', !opening);
      if (opening) {
        if (newSurveyDateInput && !newSurveyDateInput.value) {
          newSurveyDateInput.value = toIsoDateOnly();
        }
        newSurveyLabelInput?.focus();
      }
    });
    el<HTMLButtonElement>('btn-cancel-new-survey')?.addEventListener('click', () => {
      newSurveyForm?.classList.add('hidden');
    });
    el<HTMLButtonElement>('btn-create-survey')?.addEventListener('click', async () => {
      const capturedAt = newSurveyDateInput?.value || toIsoDateOnly();
      const label = newSurveyLabelInput?.value || '';
      const status = normalizeSurveyStatus(newSurveyStatusSelect?.value);
      const splatInput = newSurveySplatInput?.value || '';
      await createNewSurveyEpoch({ capturedAt, label, status, splatInput });
      if (newSurveyLabelInput) newSurveyLabelInput.value = '';
      if (newSurveySplatInput) newSurveySplatInput.value = '';
      newSurveyForm?.classList.add('hidden');
    });
    el<HTMLButtonElement>('btn-copy-survey-url')?.addEventListener('click', copyActiveSurveyUrl);
    el<HTMLButtonElement>('btn-clear-compare-survey')?.addEventListener('click', () => {
      setCompareSurvey(null);
    });

    // Active Survey inline metadata editing
    el<HTMLInputElement>('input-active-survey-date')?.addEventListener('change', (e) => {
      const val = (e.target as HTMLInputElement).value;
      if (!val) return;
      const active = getActiveSurvey();
      const otherIds = surveyCatalog.filter((s) => s.surveyId !== active.surveyId).map((s) => s.surveyId);
      const prevId = active.surveyId;
      active.capturedAt = toIsoDateOnly(val);
      active.surveyId = createSurveyId(active.capturedAt, active.label, otherIds);
      active.provenance.updatedAt = new Date().toISOString();
      splatOverlay?.renameSurveyId(prevId, active.surveyId);
      activeSurveyId = active.surveyId;
      if (compareSurveyId === prevId) compareSurveyId = null;
      surveyCatalogTouched = true;
      syncSurveyUrlParams(true);
      renderSurveyCatalogUI();
    });
    el<HTMLInputElement>('input-active-survey-label')?.addEventListener('change', (e) => {
      const val = (e.target as HTMLInputElement).value.trim();
      if (!val) return;
      const active = getActiveSurvey();
      const otherIds = surveyCatalog.filter((s) => s.surveyId !== active.surveyId).map((s) => s.surveyId);
      const prevId = active.surveyId;
      active.label = val;
      active.surveyId = createSurveyId(active.capturedAt, active.label, otherIds);
      active.provenance.updatedAt = new Date().toISOString();
      splatOverlay?.renameSurveyId(prevId, active.surveyId);
      activeSurveyId = active.surveyId;
      surveyCatalogTouched = true;
      syncSurveyUrlParams(true);
      renderSurveyCatalogUI();
    });
    el<HTMLSelectElement>('select-active-survey-status')?.addEventListener('change', (e) => {
      const val = (e.target as HTMLSelectElement).value;
      const active = getActiveSurvey();
      active.status = normalizeSurveyStatus(val);
      active.provenance.updatedAt = new Date().toISOString();
      surveyCatalogTouched = true;
      renderSurveyCatalogUI();
    });
    el<HTMLInputElement>('input-active-survey-splat')?.addEventListener('change', async (e) => {
      const val = (e.target as HTMLInputElement).value;
      const active = getActiveSurvey();
      const parsed = parseSplatReferenceInput(val, active.label, active.assets.splat);

      // Honest status: editing a splat ref NEVER sets 'processed' on its own.
      applySurveySplatRef(active, parsed);
      surveyCatalogTouched = true;
      renderSurveyCatalogUI();

      if (!parsed) {
        splatOverlay?.removeSurveySplat(active.surveyId);
        renderSurveyCatalogUI();
        return;
      }

      if (parsed.ionAssetId) {
        splatOverlay?.setActiveSurvey(null);
        if (ionConnected) {
          const loadRes = await loadIonTileset(parsed.ionAssetId, parsed.name || `Asset #${parsed.ionAssetId}`);
          if (loadRes.ok) {
            markSurveySplatLoaded(active, { ionReady: true });
          } else {
            markSurveySplatLoadError(
              active,
              loadRes.error || `Failed to load Cesium ion asset #${parsed.ionAssetId}.`
            );
          }
          renderSurveyCatalogUI();
        } else {
          const msg = `Connect your Cesium ion Token to load asset #${parsed.ionAssetId}.`;
          markSurveySplatLoadError(active, msg);
          showToast(msg, 'info');
          renderSurveyCatalogUI();
        }
      } else if (parsed.url) {
        await activateSurveyOverlaySplat(active, { forceReload: true });
      }
    });

    // Per-splat placement nudge sliders (heading / scale / vertical offset) + re-anchor button
    const handleSplatNudgeChange = () => {
      const active = getActiveSurvey();
      if (!active.assets.splat) return;
      const headingDeg = Number(el<HTMLInputElement>('slider-splat-heading')?.value ?? 0);
      const scale = Number(el<HTMLInputElement>('slider-splat-scale')?.value ?? 1);
      const offsetMeters = Number(el<HTMLInputElement>('slider-splat-offset')?.value ?? 0);
      active.assets.splat.headingDeg = Number.isFinite(headingDeg) ? headingDeg : 0;
      active.assets.splat.scale = Number.isFinite(scale) && scale > 0 ? scale : 1;
      active.assets.splat.offsetMeters = Number.isFinite(offsetMeters) ? offsetMeters : 0;

      const valHdg = el<HTMLSpanElement>('val-splat-heading');
      const valScale = el<HTMLSpanElement>('val-splat-scale');
      const valOff = el<HTMLSpanElement>('val-splat-offset');
      if (valHdg) valHdg.textContent = `${Math.round(active.assets.splat.headingDeg)}°`;
      if (valScale) valScale.textContent = `${active.assets.splat.scale.toFixed(2)}×`;
      if (valOff) {
        valOff.textContent = `${active.assets.splat.offsetMeters >= 0 ? '+' : ''}${active.assets.splat.offsetMeters.toFixed(1)} m`;
      }

      splatOverlay?.updatePlacement(active.surveyId, {
        headingDeg: active.assets.splat.headingDeg,
        scale: active.assets.splat.scale,
        offsetMeters: active.assets.splat.offsetMeters,
      });
    };
    el<HTMLInputElement>('slider-splat-heading')?.addEventListener('input', handleSplatNudgeChange);
    el<HTMLInputElement>('slider-splat-scale')?.addEventListener('input', handleSplatNudgeChange);
    el<HTMLInputElement>('slider-splat-offset')?.addEventListener('input', handleSplatNudgeChange);
    el<HTMLButtonElement>('btn-splat-origin-mode')?.addEventListener('click', () => {
      const active = getActiveSurvey();
      if (!active.assets.splat) return;
      const nextMode = active.assets.splat.originMode === 'enu-origin' ? 'auto-ground' : 'enu-origin';
      active.assets.splat.originMode = nextMode;
      active.provenance.updatedAt = new Date().toISOString();
      splatOverlay?.updatePlacement(active.surveyId, { originMode: nextMode });
      renderSurveyCatalogUI();
      showToast(
        nextMode === 'enu-origin'
          ? 'Splat origin: Keep ENU (0,0,0) for georeferenced site splats'
          : 'Splat origin: Auto-ground bottom center for object splats'
      );
    });
    el<HTMLButtonElement>('btn-splat-up-axis')?.addEventListener('click', () => {
      const active = getActiveSurvey();
      if (!active.assets.splat) return;
      const nextAxis = active.assets.splat.upAxis === 'z-up' ? 'y-up' : 'z-up';
      active.assets.splat.upAxis = nextAxis;
      active.provenance.updatedAt = new Date().toISOString();
      splatOverlay?.updatePlacement(active.surveyId, { upAxis: nextAxis });
      renderSurveyCatalogUI();
      showToast(
        nextAxis === 'z-up'
          ? 'Splat up-axis: Z-up (Blender / COLMAP ENU -> rotated upright)'
          : 'Splat up-axis: Y-up (glTF / render_views.py --yup)'
      );
    });
    el<HTMLButtonElement>('btn-splat-reanchor')?.addEventListener('click', () => {
      const active = getActiveSurvey();
      if (!active.assets.splat) return;
      const nextAnchor = resolveAnchorForSurvey(active, true);
      active.assets.splat.anchor = nextAnchor;
      splatOverlay?.updatePlacement(active.surveyId, { anchor: nextAnchor });
      renderSurveyCatalogUI();
      showToast(
        `Re-anchored splat to ${nextAnchor.lat.toFixed(5)}°, ${nextAnchor.lon.toFixed(5)}° (${nextAnchor.baseHeightMeters.toFixed(1)} m)`
      );
    });

    // Drag-and-drop .spz / .ply / .splat / .ksplat onto the globe to attach to the active survey
    const splatDropOverlay = el<HTMLDivElement>('splat-drop-overlay');
    let splatDragDepth = 0;
    const isFileDrag = (evt: DragEvent): boolean =>
      Boolean(evt.dataTransfer && Array.from(evt.dataTransfer.types || []).includes('Files'));

    document.addEventListener('dragenter', (e) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      splatDragDepth += 1;
      splatDropOverlay?.classList.remove('hidden');
    });
    document.addEventListener('dragover', (e) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    });
    document.addEventListener('dragleave', (e) => {
      if (!isFileDrag(e)) return;
      splatDragDepth = Math.max(0, splatDragDepth - 1);
      if (splatDragDepth === 0) {
        splatDropOverlay?.classList.add('hidden');
      }
    });
    document.addEventListener('drop', (e) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      splatDragDepth = 0;
      splatDropOverlay?.classList.add('hidden');
      const files = Array.from(e.dataTransfer?.files || []);
      const splatFile = files.find((f) => isSupportedSplatFileName(f.name));
      if (!splatFile) {
        if (files.length > 0) {
          showToast('Unsupported drop file. Drop a .spz, .sog, .ply, .splat, .ksplat, or .rad splat file.', 'error');
        }
        return;
      }
      void attachDroppedSplatFile(splatFile);
    });

    el<HTMLButtonElement>('btn-load-manifest')?.addEventListener('click', () => {
      if (!manifestFileInput) return;
      manifestFileInput.value = '';
      manifestFileInput.click();
    });
    manifestFileInput?.addEventListener('change', async (e) => {
      const target = e.target as HTMLInputElement;
      const file = target.files?.[0];
      if (!file) return;
      try {
        const text = await file.text();
        const manifest = JSON.parse(text);
        await applySiteManifest(manifest);
      } catch (err: any) {
        logEvent(`Manifest parse error: ${err?.message || err}`, 'error');
        showToast('Invalid site_manifest.json file.', 'error');
      }
    });
    el<HTMLButtonElement>('btn-export-manifest')?.addEventListener('click', exportSiteManifest);
    el<HTMLButtonElement>('btn-copy-manifest')?.addEventListener('click', copySiteManifestToClipboard);

    // Camera Bookmark Controls
    const inputBookmarkName = el<HTMLInputElement>('input-bookmark-name');
    el<HTMLButtonElement>('btn-save-bookmark')?.addEventListener('click', () => {
      saveCurrentCameraBookmark();
    });
    inputBookmarkName?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') saveCurrentCameraBookmark();
    });

    // 3D Surface Measurement Controls
    el<HTMLButtonElement>('btn-measure-distance')?.addEventListener('click', () => {
      setMeasureMode(measureMode === 'distance' ? 'off' : 'distance');
    });
    el<HTMLButtonElement>('btn-measure-area')?.addEventListener('click', () => {
      setMeasureMode(measureMode === 'area' ? 'off' : 'area');
    });
    el<HTMLButtonElement>('btn-measure-clear')?.addEventListener('click', clearMeasurements);

    // Geo-Coordinate Draw Box Controls
    el<HTMLButtonElement>('btn-box-shape-mode')?.addEventListener('click', () => {
      if (!geoBox) return;
      setActiveCard(null);
      showToast('Shaping mode — drag corners or ↕ TOP/BASE on the 3D globe');
    });
    el<HTMLButtonElement>('btn-box-draw')?.addEventListener('click', () => {
      setGeoBoxDrawing(!geoBoxDrawing);
    });
    el<HTMLButtonElement>('btn-box-cancel-draw')?.addEventListener('click', () => {
      setGeoBoxDrawing(false);
      if (!geoBox) setActiveCard('box');
    });
    el<HTMLButtonElement>('btn-box-from-view')?.addEventListener('click', () => {
      const snap = dropGeoBoxAtView();
      if (snap) setActiveCard(null);
    });
    el<HTMLButtonElement>('btn-box-frame')?.addEventListener('click', () => {
      frameGeoBox();
      if (geoBox) setActiveCard(null);
    });
    el<HTMLButtonElement>('btn-box-clear')?.addEventListener('click', () => {
      clearGeoBox();
    });
    el<HTMLButtonElement>('btn-box-visible')?.addEventListener('click', () => {
      if (!geoBox) return;
      geoBox.visible = !geoBox.visible;
      refreshGeoBoxGraphics();
    });

    // Slim unobstructed Geo-Box shaping bar actions
    el<HTMLButtonElement>('btn-box-strip-frame')?.addEventListener('click', () => {
      frameGeoBox();
    });
    el<HTMLButtonElement>('btn-box-strip-redraw')?.addEventListener('click', () => {
      setGeoBoxDrawing(true);
    });
    el<HTMLButtonElement>('btn-box-strip-panel')?.addEventListener('click', () => {
      setActiveCard('box');
    });
    el<HTMLButtonElement>('btn-box-strip-capture')?.addEventListener('click', () => {
      void captureGeoBoxStudioBundle();
    });
    el<HTMLButtonElement>('btn-box-strip-clear')?.addEventListener('click', () => {
      clearGeoBox();
    });

    el<HTMLInputElement>('input-box-name')?.addEventListener('input', (e) => {
      if (!geoBox) return;
      geoBox.name = (e.target as HTMLInputElement).value;
      notifyUiStateChanged();
    });

    const handleManualBoxBoundsEdit = () => {
      const s = parseFloat(el<HTMLInputElement>('input-box-south')?.value ?? '');
      const n = parseFloat(el<HTMLInputElement>('input-box-north')?.value ?? '');
      const w = parseFloat(el<HTMLInputElement>('input-box-west')?.value ?? '');
      const eastVal = parseFloat(el<HTMLInputElement>('input-box-east')?.value ?? '');
      if (!Number.isFinite(s) || !Number.isFinite(n) || !Number.isFinite(w) || !Number.isFinite(eastVal)) {
        return;
      }
      if (Math.abs(n - s) < 0.00001 || Math.abs(eastVal - w) < 0.00001) return;
      if (!geoBox) {
        dropGeoBoxAtView({ south: s, north: n, west: w, east: eastVal });
      } else {
        geoBox.south = Math.min(s, n);
        geoBox.north = Math.max(s, n);
        geoBox.west = Math.min(w, eastVal);
        geoBox.east = Math.max(w, eastVal);
        refreshGeoBoxGraphics();
      }
    };
    ['input-box-south', 'input-box-north', 'input-box-west', 'input-box-east'].forEach((id) => {
      el<HTMLInputElement>(id)?.addEventListener('change', handleManualBoxBoundsEdit);
    });

    el<HTMLInputElement>('slider-box-base')?.addEventListener('input', (e) => {
      const v = Number((e.target as HTMLInputElement).value);
      const valEl = el<HTMLSpanElement>('val-box-base');
      if (valEl) valEl.textContent = `${v >= 0 ? '+' : ''}${Math.round(v)} m`;
      if (!geoBox) return;
      geoBox.baseOffsetMeters = v;
      refreshGeoBoxGraphics();
    });

    el<HTMLInputElement>('slider-box-height')?.addEventListener('input', (e) => {
      const v = Number((e.target as HTMLInputElement).value);
      const valEl = el<HTMLSpanElement>('val-box-height');
      if (valEl) valEl.textContent = `${Math.round(v)} m`;
      if (!geoBox) return;
      geoBox.heightMeters = Math.max(4, v);
      refreshGeoBoxGraphics();
    });

    document.querySelectorAll<HTMLButtonElement>('.box-views-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const count = Number(btn.dataset.boxViews || 12);
        if (Number.isFinite(count) && count >= 4) {
          geoBoxCaptureViews = count;
          syncGeoBoxUI();
        }
      });
    });

    el<HTMLInputElement>('chk-box-training-mode')?.addEventListener('change', (ev) => {
      geoBoxTrainingMode = Boolean((ev.currentTarget as HTMLInputElement).checked);
      syncGeoBoxUI();
    });
    el<HTMLSelectElement>('select-box-training-sse')?.addEventListener('change', (ev) => {
      geoBoxTrainingSSE = parseTrainingModeSSE((ev.currentTarget as HTMLSelectElement).value);
    });
    el<HTMLInputElement>('chk-box-heldout')?.addEventListener('change', (ev) => {
      geoBoxIncludeHeldOut = Boolean((ev.currentTarget as HTMLInputElement).checked);
    });

    el<HTMLButtonElement>('btn-box-capture-bundle')?.addEventListener('click', () => {
      void captureGeoBoxStudioBundle();
    });
    el<HTMLButtonElement>('btn-box-to-render-path')?.addEventListener('click', () => {
      loadGeoBoxRigIntoRenderPath();
    });

    el<HTMLButtonElement>('btn-box-export-json')?.addEventListener('click', () => {
      if (!geoBox) return;
      const res = resolveEffectiveRenderResolution({
        pathJson: null,
        dropdownOverride: renderPathResolutionOverride,
      });
      const poses = computeGeoBoxCaptureRig(geoBox, geoBoxCaptureViews, res);
      const manifest = buildSplatStudioManifest(geoBox, poses, res);
      const slug =
        geoBox.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'site-asset';
      const blob = new Blob([JSON.stringify(manifest, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${slug}-splatthat-bundle.json`;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 5000);
      showToast('Exported Splat Studio Bundle JSON (OpenCV/OpenGL c2w + K + Quat).');
    });

    el<HTMLButtonElement>('btn-box-export-geojson')?.addEventListener('click', () => {
      if (!geoBox) return;
      const geoJson = buildGeoBoxGeoJson(geoBox);
      const slug =
        geoBox.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'site-asset';
      const blob = new Blob([JSON.stringify(geoJson, null, 2)], { type: 'application/geo+json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${slug}-footprint.geojson`;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 5000);
      showToast('Exported WGS84 GeoJSON footprint.');
    });

    // Stage 1: Hail Swath + MRMS Overlay + OSM Roof Auto-Snap Controls
    document.querySelectorAll<HTMLButtonElement>('.hail-preset-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const preset = btn.dataset.hailPreset || '';
        const startInput = el<HTMLInputElement>('input-hail-start');
        const endInput = el<HTMLInputElement>('input-hail-end');
        document.querySelectorAll<HTMLButtonElement>('.hail-preset-btn').forEach((b) => {
          b.setAttribute('data-active', String(b === btn));
        });
        if (!startInput || !endInput) return;
        if (preset === 'recent7') {
          const end = new Date();
          const start = new Date(end.getTime() - 7 * 86_400_000);
          startInput.value = start.toISOString().slice(0, 10);
          endInput.value = end.toISOString().slice(0, 10);
        } else if (preset === 'apr2025-se') {
          startInput.value = '2025-04-02';
          endInput.value = '2025-04-03';
        } else if (preset === 'may2024-plains') {
          startInput.value = '2024-05-25';
          endInput.value = '2024-05-28';
        }
      });
    });

    el<HTMLButtonElement>('btn-hail-scan')?.addEventListener('click', () => {
      void scanHailSwaths();
    });
    el<HTMLButtonElement>('btn-hail-clear')?.addEventListener('click', () => {
      clearHailSwathAndRoofs();
    });
    document.querySelectorAll<HTMLButtonElement>('.hail-warning-mode-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = (btn.dataset.warningMode || 'outline') as WarningOverlayMode;
        setWarningOverlayMode(mode);
      });
    });
    document.querySelectorAll<HTMLButtonElement>('.hail-mrms-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const mode = (btn.dataset.mrmsMode || 'off') as MrmsOverlayMode;
        setMrmsOverlayLayer(mode);
      });
    });
    el<HTMLInputElement>('slider-hail-mrms-opacity')?.addEventListener('input', (ev) => {
      const pct = Number((ev.currentTarget as HTMLInputElement).value);
      if (!Number.isFinite(pct)) return;
      mrmsOverlayOpacity = Math.max(0.15, Math.min(0.95, pct / 100));
      const valEl = el<HTMLElement>('val-hail-mrms-opacity');
      if (valEl) valEl.textContent = `${Math.round(pct)}%`;
      if (mrmsImageryLayer) mrmsImageryLayer.alpha = mrmsOverlayOpacity;
    });
    el<HTMLButtonElement>('btn-hail-stamp-epochs')?.addEventListener('click', () => {
      void stampHailBeforeAfterEpochs();
    });
    el<HTMLButtonElement>('btn-hail-load-roofs')?.addEventListener('click', () => {
      void loadOsmRoofsInCurrentView();
    });
    el<HTMLButtonElement>('btn-hail-retry-roofs')?.addEventListener('click', () => {
      void loadOsmRoofsInCurrentView(lastOsmQueryBBox);
    });
    el<HTMLButtonElement>('btn-hail-queue-active')?.addEventListener('click', () => {
      queueActiveSingleRoof();
    });
    el<HTMLButtonElement>('btn-hail-batch-swath')?.addEventListener('click', () => {
      queueInSwathRoofs();
    });
    el<HTMLButtonElement>('btn-hail-batch-all')?.addEventListener('click', () => {
      queueAllLoadedRoofs();
    });
    el<HTMLButtonElement>('btn-hail-export-queue')?.addEventListener('click', () => {
      exportRoofTargetQueueGeoJson();
    });
    el<HTMLButtonElement>('btn-hail-queue-prev')?.addEventListener('click', () => {
      stepRoofTargetQueue(-1);
    });
    el<HTMLButtonElement>('btn-hail-queue-next')?.addEventListener('click', () => {
      stepRoofTargetQueue(1);
    });

    // Stage 2: High-Resolution Pre/Post Aerial Imagery, 3D Split-Swipe & Roof Capture Controls
    el<HTMLButtonElement>('btn-s2-discover-imagery')?.addEventListener('click', () => {
      void discoverStage2PrePostImagery();
    });
    el<HTMLButtonElement>('btn-s2-usgs-ortho')?.addEventListener('click', () => {
      setStage2ImageryOverlayMode(stage2ImageryMode === 'usgs' ? 'off' : 'usgs');
    });
    el<HTMLButtonElement>('btn-s2-clear-imagery')?.addEventListener('click', () => {
      setStage2ImageryOverlayMode('off');
    });
    el<HTMLButtonElement>('btn-s2-overlay-before')?.addEventListener('click', () => {
      setStage2ImageryOverlayMode(stage2ImageryMode === 'before' ? 'off' : 'before');
    });
    el<HTMLButtonElement>('btn-s2-overlay-after')?.addEventListener('click', () => {
      setStage2ImageryOverlayMode(stage2ImageryMode === 'after' ? 'off' : 'after');
    });
    el<HTMLButtonElement>('btn-s2-split-swipe')?.addEventListener('click', () => {
      setStage2ImageryOverlayMode(stage2ImageryMode === 'split' ? 'off' : 'split');
    });
    el<HTMLSelectElement>('select-s2-before')?.addEventListener('change', () => {
      if (stage2ImageryMode === 'before' || stage2ImageryMode === 'split') {
        setStage2ImageryOverlayMode(stage2ImageryMode, true);
      }
    });
    el<HTMLSelectElement>('select-s2-after')?.addEventListener('change', () => {
      if (stage2ImageryMode === 'after' || stage2ImageryMode === 'split') {
        setStage2ImageryOverlayMode(stage2ImageryMode, true);
      }
    });
    el<HTMLButtonElement>('btn-s2-extract-pair')?.addEventListener('click', () => {
      void extractBeforeAfterRoofDiff();
    });
    el<HTMLInputElement>('slider-s2-diff-wipe')?.addEventListener('input', (ev) => {
      const pct = Number((ev.currentTarget as HTMLInputElement).value);
      if (!Number.isFinite(pct)) return;
      stage2DiffWipeRatio = Math.max(0, Math.min(1, pct / 100));
      redrawStage2DiffCanvas();
    });
    el<HTMLInputElement>('chk-s2-diff-heatmap')?.addEventListener('change', (ev) => {
      stage2ShowHeatmap = (ev.currentTarget as HTMLInputElement).checked;
      redrawStage2DiffCanvas();
    });
    el<HTMLButtonElement>('btn-s2-download-pair')?.addEventListener('click', () => {
      downloadStage2BeforeAfterPngPair();
    });

    // Draggable 3D Split-Swipe Divider Bar
    const splitBarEl = el<HTMLElement>('imagery-split-bar');
    if (splitBarEl) {
      let draggingSplit = false;
      const onPointerMove = (ev: PointerEvent) => {
        if (!draggingSplit) return;
        const width = window.innerWidth || 1;
        setStage2SplitPosition(ev.clientX / width);
      };
      const onPointerUp = () => {
        draggingSplit = false;
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerUp);
      };
      splitBarEl.addEventListener('pointerdown', (ev) => {
        ev.preventDefault();
        draggingSplit = true;
        window.addEventListener('pointermove', onPointerMove);
        window.addEventListener('pointerup', onPointerUp);
      });
    }

    // Stage 2 Roof Inspection Capture Planner Controls
    ['select-s2-sensor', 'select-s2-pattern', 'select-s2-overlap'].forEach((id) => {
      el<HTMLSelectElement>(id)?.addEventListener('change', () => {
        syncStage2RoofCaptureUI();
      });
    });
    el<HTMLInputElement>('slider-s2-agl')?.addEventListener('input', () => {
      syncStage2RoofCaptureUI();
    });
    el<HTMLButtonElement>('btn-s2-preview-grid')?.addEventListener('click', () => {
      stage2GridVisible = !stage2GridVisible;
      const btn = el<HTMLButtonElement>('btn-s2-preview-grid');
      if (btn) btn.setAttribute('data-active', String(stage2GridVisible));
      renderStage2FlightGrid();
      showToast(stage2GridVisible ? '3D Roof Inspection Flight Grid ON' : '3D Roof Inspection Flight Grid OFF');
    });
    el<HTMLButtonElement>('btn-s2-to-render-path')?.addEventListener('click', () => {
      loadStage2PlanIntoRenderPath();
    });
    el<HTMLButtonElement>('btn-s2-export-csv')?.addEventListener('click', () => {
      exportStage2PlanCsv();
    });
    el<HTMLButtonElement>('btn-s2-export-geojson')?.addEventListener('click', () => {
      exportStage2PlanGeoJson();
    });
    syncStage2RoofCaptureUI();

    el<HTMLButtonElement>('btn-box-copy-coords')?.addEventListener('click', async () => {
      if (!geoBox) return;
      const m = computeGeoBoxMetrics(geoBox);
      const payload = JSON.stringify(
        {
          name: m.name,
          south: m.south,
          north: m.north,
          west: m.west,
          east: m.east,
          center: [m.centerLat, m.centerLon],
          baseEllipsoidalMeters: m.baseEllipsoidalMeters,
          ceilingEllipsoidalMeters: m.ceilingEllipsoidalMeters,
          dimensionsMeters: [m.widthMeters, m.depthMeters, m.heightMeters],
        },
        null,
        2
      );
      try {
        await navigator.clipboard.writeText(payload);
        showToast('Geo-Box WGS84 coordinates copied.');
      } catch {
        showToast('Clipboard blocked by browser permissions.', 'error');
      }
    });

    // Home / Globe View
    el<HTMLButtonElement>('btn-home')?.addEventListener('click', () => {
      setFlightMode('explore');
      viewer.scene.globe.show = true;
      if (google3DTileset && !google3DEnabled) google3DTileset.show = false;
      const seq = ++activeFlySeq;
      pendingCameraTarget = {
        lat: 38.5,
        lon: -96.0,
        ellipsoidalHeight: 9500000,
        heading: 0,
        pitch: -90,
        roll: 0,
      };
      viewer.camera.flyTo({
        destination: Cesium.Cartesian3.fromDegrees(-96.0, 38.5, 9500000),
        orientation: {
          heading: 0.0,
          pitch: -Cesium.Math.PI_OVER_TWO,
          roll: 0.0,
        },
        duration: 1.8,
        complete: () => {
          if (activeFlySeq === seq) pendingCameraTarget = null;
        },
        cancel: () => {
          if (activeFlySeq === seq) pendingCameraTarget = null;
        },
      });
      setActiveCard(null);
    });

    // Keyboard Listeners for WASD Pilot, Escape Auto-Tuck & Zen Mode (H)
    window.addEventListener('keydown', (e) => {
      const target = e.target as HTMLElement | null;
      const isTyping =
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
      if (isTyping) return;

      if (e.key === 'Escape') {
        clearSpotlight();
        const modalWasOpen =
          (tokenModal && !tokenModal.classList.contains('hidden')) ||
          (clipModal && !clipModal.classList.contains('hidden'));
        const modeWasActive = flightMode !== 'explore' || measureMode !== 'off' || geoBoxDrawing;
        if (flightMode !== 'explore') setFlightMode('explore');
        if (measureMode !== 'off') setMeasureMode('off');
        if (geoBoxDrawing) {
          setGeoBoxDrawing(false);
          setActiveCard('box');
        }
        closeTokenModal();
        closeClipModal();
        if (!modalWasOpen && !modeWasActive && (activeCard !== null || hudMode === 'summon')) {
          setActiveCard(null);
        }
        return;
      }

      if ((e.key === 'h' || e.key === 'H') && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        setHudTucked(hudMode !== 'zen');
        return;
      }

      if (flightMode === 'wasd') {
        if (
          [
            'KeyW',
            'KeyA',
            'KeyS',
            'KeyD',
            'KeyQ',
            'KeyE',
            'KeyR',
            'KeyF',
            'Space',
            'ShiftLeft',
            'ShiftRight',
            'ArrowUp',
            'ArrowDown',
            'ArrowLeft',
            'ArrowRight',
          ].includes(e.code)
        ) {
          e.preventDefault();
          pressedKeys.add(e.code);
        }
      }
    });

    window.addEventListener('keyup', (e) => {
      pressedKeys.delete(e.code);
    });
    window.addEventListener('blur', () => {
      pressedKeys.clear();
    });
  }

  const ALL_CARDS: Array<Exclude<ActiveCard, null>> = [
    'world',
    'flight',
    'capture',
    'box',
    'site',
    'weather',
    'telemetry',
  ];

  // Declarative Control-to-Card Registry for Co-Pilot Real-Time UI Awareness & Spotlighting
  const CONTROL_CARD_MAP: Record<string, Exclude<ActiveCard, null>> = {
    'btn-load-redmond': 'world',
    'input-asset-id': 'world',
    'btn-load-asset': 'world',
    'btn-toggle-terrain': 'world',
    'btn-toggle-google3d': 'world',
    'input-clip-asset-id': 'world',
    'btn-apply-clip': 'world',
    'btn-clear-clip': 'world',
    'slider-sse': 'world',
    'slider-height-offset': 'world',
    'input-address-search': 'world',
    'btn-address-search': 'world',
    'btn-fly-coords': 'world',
    'btn-home': 'flight',
    'toggle-tour-hop': 'flight',
    'btn-export-flight-path': 'flight',
    'slider-flight-speed': 'flight',
    'slider-orbit-speed': 'flight',
    'btn-rec-free': 'capture',
    'btn-rec-orbit': 'capture',
    'btn-snapshot-png': 'capture',
    'btn-load-render-path': 'capture',
    'btn-render-frames': 'capture',
    'btn-render-to-folder': 'capture',
    'input-box-name': 'box',
    'btn-box-draw': 'box',
    'btn-box-from-view': 'box',
    'btn-box-frame': 'box',
    'btn-box-visible': 'box',
    'btn-box-clear': 'box',
    'slider-box-base': 'box',
    'slider-box-height': 'box',
    'btn-box-capture-bundle': 'box',
    'btn-box-to-render-path': 'box',
    'btn-box-export-json': 'box',
    'btn-box-export-geojson': 'box',
    'btn-box-copy-coords': 'box',
    'btn-toggle-new-survey': 'site',
    'btn-copy-survey-url': 'site',
    'input-active-survey-date': 'site',
    'input-active-survey-label': 'site',
    'select-active-survey-status': 'site',
    'input-active-survey-splat': 'site',
    'slider-splat-heading': 'site',
    'slider-splat-scale': 'site',
    'slider-splat-offset': 'site',
    'btn-splat-origin-mode': 'site',
    'btn-splat-up-axis': 'site',
    'btn-splat-reanchor': 'site',
    'input-site-title': 'site',
    'input-source-crs': 'site',
    'btn-load-manifest': 'site',
    'btn-export-manifest': 'site',
    'btn-copy-manifest': 'site',
    'input-bookmark-name': 'site',
    'btn-save-bookmark': 'site',
    'btn-measure-distance': 'site',
    'btn-measure-area': 'site',
    'btn-measure-clear': 'site',
    'btn-weather-units': 'weather',
    'btn-weather-refresh': 'weather',
    'btn-toggle-3d-weather': 'weather',
    'slider-weather-opacity': 'weather',
  };

  let zenSnapshot: {
    activeCard: ActiveCard;
    hudMode: 'rail' | 'summon';
    copilotOpen: boolean;
  } = {
    activeCard: null,
    hudMode: 'rail',
    copilotOpen: false,
  };

  function clearSpotlight(): void {
    if (spotlightTimer !== null) {
      window.clearTimeout(spotlightTimer);
      spotlightTimer = null;
    }
    if (spotlightCleanup) {
      spotlightCleanup();
      spotlightCleanup = null;
    }
    if (spotlightTag) {
      spotlightTag.classList.add('hidden');
      spotlightTag.textContent = '';
    }
  }

  function highlightControl(controlId: string, note?: string): { ok: boolean; controlId: string; card?: string; error?: string } {
    clearSpotlight();
    const id = controlId.trim();
    if (!id) return { ok: false, controlId: id, error: 'controlId is required.' };

    if (hudMode === 'zen') {
      setHudTucked(false);
    }

    const parentCard = CONTROL_CARD_MAP[id];
    if (parentCard && activeCard !== parentCard) {
      setActiveCard(parentCard);
    }

    const target = el<HTMLElement>(id);
    if (!target) {
      return { ok: false, controlId: id, error: `Control "#${id}" not found in HUD.` };
    }

    const applyHighlight = () => {
      target.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      target.classList.add('copilot-spotlight');

      if (spotlightTag) {
        const rect = target.getBoundingClientRect();
        const tagText = (note || '').trim() || target.textContent?.trim() || id;
        spotlightTag.textContent = tagText;
        spotlightTag.classList.remove('hidden');
        const tagW = spotlightTag.offsetWidth || 120;
        const left = Math.max(12, Math.min(window.innerWidth - tagW - 12, rect.left + rect.width / 2 - tagW / 2));
        const top = Math.max(12, rect.top - 32);
        spotlightTag.style.left = `${Math.round(left)}px`;
        spotlightTag.style.top = `${Math.round(top)}px`;
      }

      const onInteract = () => clearSpotlight();
      target.addEventListener('click', onInteract, { once: true });
      spotlightCleanup = () => {
        target.classList.remove('copilot-spotlight');
        target.removeEventListener('click', onInteract);
      };
      spotlightTimer = window.setTimeout(clearSpotlight, 6000);
    };

    window.setTimeout(applyHighlight, parentCard ? 250 : 30);
    return { ok: true, controlId: id, card: parentCard || activeCard || 'rail' };
  }

  function notifyUiStateChanged(): void {
    try {
      controller.onUiStateChange?.(getContextSnapshot());
    } catch {
      // ignore
    }
  }

  function updateRailActiveButtons(): void {
    document.querySelectorAll<HTMLButtonElement>('[data-rail-card]').forEach((btn) => {
      const card = btn.dataset.railCard as Exclude<ActiveCard, null>;
      btn.setAttribute('data-active', String(hudMode === 'rail' && activeCard === card));
    });
    const summonBtn = el<HTMLButtonElement>('btn-summon-all');
    if (summonBtn) {
      summonBtn.setAttribute('data-active', String(hudMode === 'summon'));
    }
  }

  function setActiveCard(card: ActiveCard): void {
    if (hudMode === 'zen' && card !== null) {
      setHudTucked(false);
    }

    // Close Summon-All grid whenever isolating or tucking a single card
    if (summonGrid) {
      summonGrid.setAttribute('data-tucked', 'true');
      summonGrid.setAttribute('aria-hidden', 'true');
    }

    hudMode = 'rail';
    activeCard = card;

    ALL_CARDS.forEach((c) => {
      const node = el<HTMLElement>(`card-${c}`);
      if (!node) return;
      if (c === card) {
        node.classList.remove('hidden');
        requestAnimationFrame(() => {
          if (activeCard === c && hudMode === 'rail') {
            node.setAttribute('data-tucked', 'false');
            node.setAttribute('aria-hidden', 'false');
          }
        });
      } else {
        node.setAttribute('data-tucked', 'true');
        node.setAttribute('aria-hidden', 'true');
        window.setTimeout(() => {
          if (activeCard !== c) {
            node.classList.add('hidden');
          }
        }, 190);
      }
    });

    updateRailActiveButtons();
    syncBoxShapeBarVisibility();
    notifyUiStateChanged();
  }

  function toggleSummonAll(): void {
    if (hudMode === 'zen') {
      setHudTucked(false);
    }
    if (hudMode === 'summon') {
      setActiveCard(null);
      return;
    }

    // Tuck any currently open single card cleanly
    ALL_CARDS.forEach((c) => {
      const node = el<HTMLElement>(`card-${c}`);
      if (!node) return;
      node.setAttribute('data-tucked', 'true');
      node.setAttribute('aria-hidden', 'true');
      window.setTimeout(() => {
        if (activeCard !== c) node.classList.add('hidden');
      }, 190);
    });

    activeCard = null;
    hudMode = 'summon';
    if (summonGrid) {
      summonGrid.setAttribute('data-tucked', 'false');
      summonGrid.setAttribute('aria-hidden', 'false');
    }

    updateRailActiveButtons();
    syncBoxShapeBarVisibility();
    notifyUiStateChanged();
  }

  function setHudTucked(tucked: boolean): void {
    const isCurrentlyZen = hudMode === 'zen';
    if (isCurrentlyZen === tucked) return;

    const headerEl = document.querySelector('header') as HTMLElement | null;
    const dockEl = el<HTMLElement>('hud-dock');
    const recallBtn = el<HTMLButtonElement>('btn-recall-hud');

    if (tucked) {
      clearSpotlight();
      zenSnapshot = {
        activeCard,
        hudMode: hudMode === 'summon' ? 'summon' : 'rail',
        copilotOpen: controller.isCopilotDrawerVisible?.() ?? false,
      };
      hudMode = 'zen';

      ALL_CARDS.forEach((c) => {
        const node = el<HTMLElement>(`card-${c}`);
        if (!node) return;
        node.setAttribute('data-tucked', 'true');
        node.setAttribute('aria-hidden', 'true');
      });
      if (summonGrid) {
        summonGrid.setAttribute('data-tucked', 'true');
        summonGrid.setAttribute('aria-hidden', 'true');
      }
      controller.setCopilotDrawerVisible?.(false);

      headerEl?.setAttribute('data-tucked', 'true');
      flightClusterGauge?.setAttribute('data-tucked', 'true');
      flightClusterGauge?.setAttribute('aria-hidden', 'true');
      dockEl?.setAttribute('data-tucked', 'true');
      recallBtn?.setAttribute('data-tucked', 'false');
      recallBtn?.setAttribute('aria-hidden', 'false');
      syncBoxShapeBarVisibility();
      notifyUiStateChanged();
    } else {
      hudMode = 'rail';
      recallBtn?.setAttribute('data-tucked', 'true');
      recallBtn?.setAttribute('aria-hidden', 'true');
      headerEl?.setAttribute('data-tucked', 'false');
      flightClusterGauge?.setAttribute('data-tucked', 'false');
      flightClusterGauge?.setAttribute('aria-hidden', 'false');
      dockEl?.setAttribute('data-tucked', 'false');

      if (zenSnapshot.copilotOpen) {
        controller.setCopilotDrawerVisible?.(true);
      }
      if (zenSnapshot.hudMode === 'summon') {
        toggleSummonAll();
      } else {
        setActiveCard(zenSnapshot.activeCard);
      }
    }
  }

  function getVisibleControlsSnapshot(): UiControlEntry[] {
    const entries: UiControlEntry[] = [];
    if (hudMode === 'zen') {
      entries.push({ id: 'btn-recall-hud', label: 'Show HUD (H)', card: 'zen' });
      return entries;
    }

    if (hudMode === 'summon') {
      return [
        { id: 'card-world', label: 'World (3DGS, Layers, LOD, Coords)', card: 'summon' },
        { id: 'card-flight', label: 'Flight (WASD, Orbit, Speed, Lens)', card: 'summon' },
        { id: 'card-capture', label: 'Capture (Record, 360°, Render Path)', card: 'summon' },
        { id: 'card-site', label: 'Site (Manifest, Bookmarks, Measure)', card: 'summon' },
      ];
    }

    if (activeCard === 'world') {
      return [
        { id: 'btn-load-redmond', label: '110M Splat Campus (#4547222)', card: 'world' },
        { id: 'btn-toggle-terrain', label: 'World Terrain', card: 'world', active: worldTerrainEnabled },
        { id: 'btn-toggle-google3d', label: 'Google 3D Tiles', card: 'world', active: google3DEnabled },
        { id: 'btn-load-asset', label: 'Load Ion Asset ID', card: 'world' },
        { id: 'btn-apply-clip', label: 'Clip GeoJSON', card: 'world', active: activeClipAssetId !== null },
        { id: 'slider-sse', label: 'LOD SSE', card: 'world', value: `${currentSSE} px` },
        { id: 'slider-height-offset', label: 'Height Nudge', card: 'world', value: `${currentHeightOffset} m` },
        { id: 'btn-address-search', label: 'Find Address', card: 'world' },
        { id: 'btn-fly-coords', label: 'Fly To Coordinates', card: 'world' },
      ];
    }
    if (activeCard === 'flight') {
      return [
        { id: 'flight-mode-status', label: 'Flight Mode', card: 'flight', value: flightMode === 'tour' && !tourHopMode ? 'fly-through' : flightMode },
        { id: 'toggle-tour-hop', label: 'Hop Between Bookmarks', card: 'flight', active: tourHopMode },
        { id: 'btn-export-flight-path', label: 'Export Fly-Through', card: 'flight', value: `${cameraBookmarks.length} bookmarks` },
        { id: 'slider-flight-speed', label: 'Airspeed', card: 'flight', value: `${wasdSpeedMps} m/s` },
        { id: 'slider-orbit-speed', label: 'Orbit Rate', card: 'flight', value: `${orbitSpeedDegPerSec} deg/s` },
        { id: 'val-lens-fov', label: '35mm Lens', card: 'flight', value: `${activeLensMm}mm` },
        { id: 'btn-home', label: 'Reset Globe', card: 'flight' },
      ];
    }
    if (activeCard === 'capture') {
      return [
        { id: 'btn-rec-free', label: isRecording ? 'Stop Recording' : 'Record Flight', card: 'capture', active: isRecording },
        { id: 'btn-rec-orbit', label: '1-Lap 360° Clip', card: 'capture' },
        { id: 'btn-snapshot-png', label: 'Snapshot PNG', card: 'capture' },
        { id: 'btn-load-render-path', label: 'Load Render Path JSON', card: 'capture', value: loadedRenderPath ? `${loadedRenderPath.samples.length} frames` : 'none' },
        { id: 'btn-render-frames', label: 'Render Frames (ZIP)', card: 'capture', disabled: !loadedRenderPath || isRenderingPath },
        { id: 'btn-render-to-folder', label: 'Render to Folder', card: 'capture', disabled: !loadedRenderPath || isRenderingPath || !supportsDirectoryPicker },
      ];
    }
    if (activeCard === 'box') {
      const m = geoBox ? computeGeoBoxMetrics(geoBox) : null;
      return [
        { id: 'btn-box-draw', label: 'Draw on Globe', card: 'box', active: geoBoxDrawing },
        { id: 'btn-box-from-view', label: 'Drop Box at View', card: 'box' },
        { id: 'btn-box-frame', label: 'Frame Geo-Box', card: 'box', disabled: !geoBox },
        { id: 'btn-box-capture-bundle', label: 'Capture Studio Bundle (ZIP)', card: 'box', disabled: !geoBox || isCapturingGeoBox, value: `${geoBoxCaptureViews} views` },
        { id: 'btn-box-export-json', label: 'Export Bundle JSON', card: 'box', disabled: !geoBox },
        { id: 'btn-box-export-geojson', label: 'Export GeoJSON', card: 'box', disabled: !geoBox },
        { id: 'slider-box-height', label: 'Ceiling Height', card: 'box', value: m ? `${m.heightMeters} m` : '60 m' },
      ];
    }
    if (activeCard === 'site') {
      return [
        { id: 'btn-load-manifest', label: 'Load Manifest JSON', card: 'site' },
        { id: 'btn-export-manifest', label: 'Export Manifest JSON', card: 'site' },
        { id: 'btn-copy-manifest', label: 'Copy Manifest JSON', card: 'site' },
        { id: 'btn-save-bookmark', label: 'Save Camera Bookmark', card: 'site', value: `${cameraBookmarks.length} saved` },
        { id: 'btn-measure-distance', label: 'Measure Distance', card: 'site', active: measureMode === 'distance' },
        { id: 'btn-measure-area', label: 'Measure Area', card: 'site', active: measureMode === 'area' },
        { id: 'btn-measure-clear', label: 'Clear Measurement', card: 'site' },
      ];
    }
    if (activeCard === 'weather') {
      return [
        { id: 'btn-weather-units', label: 'Temperature Units', card: 'weather', value: weatherUnits },
        { id: 'btn-weather-refresh', label: 'Refresh Weather', card: 'weather' },
        { id: 'btn-toggle-3d-weather', label: '3D Wind Vectors', card: 'weather', active: show3DWeatherOverlay },
        { id: 'slider-weather-opacity', label: 'Weather Layer Opacity', card: 'weather', value: `${Math.round(weatherOpacity * 100)}%` },
      ];
    }
    if (activeCard === 'telemetry') {
      return [
        { id: 'metric-fps', label: 'FPS', card: 'telemetry', value: `${Math.round(smoothedFps)}` },
        { id: 'metric-tilesets', label: 'Loaded Tilesets', card: 'telemetry', value: `${activeTilesets.length}` },
      ];
    }

    // No card open: bottom command rail + ion token pill are visible
    return [
      { id: 'btn-open-token', label: 'ion Token', card: 'header', active: ionConnected },
      { id: 'btn-summon-all', label: 'Summon All Cards', card: 'rail' },
      { id: 'btn-toggle-copilot', label: 'Co-Pilot', card: 'rail', active: controller.isCopilotDrawerVisible?.() ?? false },
      { id: 'btn-tuck-hud', label: 'Zen Mode (H)', card: 'rail' },
    ];
  }

  function getCameraState(): CameraState | null {
    if (pendingCameraTarget) {
      return { ...pendingCameraTarget };
    }
    if (!viewer?.camera?.positionCartographic) return null;
    const carto = viewer.camera.positionCartographic;
    return {
      lat: Number(Cesium.Math.toDegrees(carto.latitude).toFixed(6)),
      lon: Number(Cesium.Math.toDegrees(carto.longitude).toFixed(6)),
      ellipsoidalHeight: Number(carto.height.toFixed(2)),
      heading: Number(Cesium.Math.toDegrees(viewer.camera.heading).toFixed(2)),
      pitch: Number(Cesium.Math.toDegrees(viewer.camera.pitch).toFixed(2)),
      roll: Number(Cesium.Math.toDegrees(viewer.camera.roll).toFixed(2)),
    };
  }

  function getContextSnapshot(): CopilotContextSnapshot {
    const uiState: UiStateSnapshot = {
      hudMode,
      activeCard,
      copilotOpen: controller.isCopilotDrawerVisible?.() ?? false,
      visibleControls: getVisibleControlsSnapshot(),
    };
    return {
      camera: getCameraState(),
      loadedTilesets: activeTilesets.map((t) => ({
        assetId: t.id,
        name: t.name,
        visible: t.visible,
      })),
      activeLayers: {
        worldTerrain: worldTerrainEnabled,
        google3DTiles: google3DEnabled,
        ionConnected,
        sse: currentSSE,
        verticalOffsetMeters: currentHeightOffset,
        weatherLayer: activeWeatherLayer,
        show3DWeather: show3DWeatherOverlay,
      },
      flightMode,
      isRecording,
      lensMm: activeLensMm,
      airspeedMps: wasdSpeedMps,
      bookmarkCount: cameraBookmarks.length,
      weatherAdvisory: lastWeatherData
        ? {
            stationName: lastWeatherData.stationName,
            advisory: lastWeatherData.flightAdvisory,
            advisoryLabel: lastWeatherData.flightAdvisoryLabel,
            windSpeedMps: lastWeatherData.windSpeedMps,
            windCardinal: lastWeatherData.windCardinal,
            tempC: lastWeatherData.tempC,
            cloudCoverPct: lastWeatherData.cloudCoverPct,
            updatedAt: lastWeatherData.updatedAt,
          }
        : null,
      geoBox: geoBox ? computeGeoBoxMetrics(geoBox) : null,
      surveyCatalog: {
        activeSurveyId,
        compareSurveyId,
        surveyCount: surveyCatalog.length,
        surveys: sortSurveysNewestFirst(surveyCatalog).map((s) => ({
          surveyId: s.surveyId,
          capturedAt: s.capturedAt,
          label: s.label,
          status: s.status,
          tilesetCount: s.surveyId === activeSurveyId ? activeTilesets.length : s.assets.tilesets.length,
          bookmarkCount: s.surveyId === activeSurveyId ? cameraBookmarks.length : s.bookmarks.length,
          hasSplat: Boolean(s.assets.splat),
        })),
      },
      uiState,
    };
  }

  async function executeTool(
    name: string,
    args: Record<string, unknown> = {}
  ): Promise<CopilotToolResult> {
    try {
      switch (name) {
        case 'flyTo': {
          const current = getCameraState();
          const hasLat = args.lat !== undefined && args.lat !== null && Number.isFinite(Number(args.lat));
          const hasLon = args.lon !== undefined && args.lon !== null && Number.isFinite(Number(args.lon));
          const hasHeight =
            args.height !== undefined && args.height !== null && Number.isFinite(Number(args.height));
          const hasHeading =
            args.heading !== undefined && args.heading !== null && Number.isFinite(Number(args.heading));
          const hasPitch =
            args.pitch !== undefined && args.pitch !== null && Number.isFinite(Number(args.pitch));
          const hasRoll =
            args.roll !== undefined && args.roll !== null && Number.isFinite(Number(args.roll));

          const lat = hasLat ? Number(args.lat) : (current?.lat ?? NaN);
          const lon = hasLon ? Number(args.lon) : (current?.lon ?? NaN);
          const height = hasHeight ? Number(args.height) : (current?.ellipsoidalHeight ?? 650);
          const heading = hasHeading ? Number(args.heading) : (current?.heading ?? 0);
          const pitch = hasPitch ? Number(args.pitch) : (current?.pitch ?? -35);
          const roll = hasRoll ? Number(args.roll) : (current?.roll ?? 0);

          const sameSpot =
            current !== null &&
            Math.abs(lat - current.lat) < 0.002 &&
            Math.abs(lon - current.lon) < 0.002;
          const orientationOnly = !hasLat && !hasLon && !hasHeight;
          const ok = flyToWGS84(lat, lon, height, pitch, heading, roll, {
            keepAltitudeFlat: sameSpot,
            preserveExactPosition: orientationOnly,
            duration: sameSpot ? 0.8 : 2.0,
          });
          return ok
            ? { ok: true, lat, lon, height, heading, pitch, roll }
            : { ok: false, error: 'Invalid WGS84 coordinates or viewer not ready.' };
        }

        case 'searchAddress': {
          const query = String(args.query || '').trim();
          return await searchGlobalAddress(query);
        }

        case 'loadIonAsset': {
          const assetId = Number(args.assetId);
          const label = typeof args.name === 'string' ? args.name : '';
          return await loadIonTileset(assetId, label);
        }

        case 'setTilesetVisible': {
          const assetId = Number(args.assetId);
          const visible = Boolean(args.visible);
          return setTilesetVisibleById(assetId, visible);
        }

        case 'removeTileset': {
          const assetId = Number(args.assetId);
          return removeTilesetById(assetId);
        }

        case 'setLayer': {
          const layer = String(args.layer || '');
          const on = Boolean(args.on);
          if (layer === 'worldTerrain') {
            if (on !== worldTerrainEnabled) {
              await toggleWorldTerrain();
            }
            const ok = worldTerrainEnabled === on;
            return {
              ok,
              layer: 'worldTerrain',
              enabled: worldTerrainEnabled,
              requiresToken: !ionConnected && on,
              message: ok
                ? `World Terrain is now ${worldTerrainEnabled ? 'on' : 'off'}.`
                : 'Cesium ion token is required to enable World Terrain. Opened the ion Token modal.',
            };
          }
          if (layer === 'google3DTiles') {
            if (on !== google3DEnabled) {
              await toggleGoogle3DTiles();
            }
            const ok = google3DEnabled === on;
            return {
              ok,
              layer: 'google3DTiles',
              enabled: google3DEnabled,
              requiresToken: !ionConnected && on,
              message: ok
                ? `Google Photorealistic 3D Tiles is now ${google3DEnabled ? 'on' : 'off'}.`
                : 'Cesium ion token is required to enable Google Photorealistic 3D Tiles. Opened the ion Token modal.',
            };
          }
          return { ok: false, error: `Unknown layer "${layer}". Use "worldTerrain" or "google3DTiles".` };
        }

        case 'setSSE': {
          const val = Number(args.value);
          if (!Number.isFinite(val)) return { ok: false, error: 'Numeric SSE value (1-32) required.' };
          const applied = applySSE(val);
          return { ok: true, sse: applied, updatedTilesets: activeTilesets.length };
        }

        case 'setHeightNudge': {
          const meters = Number(args.meters);
          if (!Number.isFinite(meters)) return { ok: false, error: 'Numeric height offset in metres required.' };
          const applied = applyHeightNudge(meters);
          return { ok: true, verticalOffsetMeters: applied, updatedTilesets: activeTilesets.length };
        }

        case 'setFlightMode': {
          const mode = String(args.mode || '') as FlightMode;
          if (!['explore', 'wasd', 'orbit', 'tour'].includes(mode)) {
            return { ok: false, error: 'Invalid flight mode. Use explore, wasd, orbit, or tour.' };
          }
          setFlightMode(mode);
          const ok = flightMode === mode;
          return {
            ok,
            mode: flightMode,
            error: ok
              ? undefined
              : mode === 'tour'
                ? 'Save at least one camera bookmark before starting Tour Views.'
                : 'Could not switch flight mode.',
          };
        }

        case 'setAirspeed': {
          const mps = Number(args.mps);
          if (!Number.isFinite(mps)) return { ok: false, error: 'Numeric airspeed in m/s required.' };
          const applied = applyAirspeed(mps);
          return { ok: true, airspeedMps: applied };
        }

        case 'setLens': {
          const mm = Number(args.mm);
          if (![18, 24, 35, 50].includes(mm)) {
            return { ok: false, error: 'Lens focal length must be 18, 24, 35, or 50 mm.' };
          }
          applyLensPreset(mm);
          return { ok: true, lensMm: activeLensMm };
        }

        case 'startRecording': {
          if (isRecording) {
            return { ok: true, recording: true, alreadyRecording: true, mode: recordingModeLabel };
          }
          const modeLabel =
            flightMode === 'wasd'
              ? 'WASD Pilot'
              : flightMode === 'orbit'
                ? '360° Orbit'
                : 'Free Flight';
          const started = startRecording(modeLabel);
          return {
            ok: started,
            recording: isRecording,
            mode: recordingModeLabel,
            error: started ? undefined : 'Browser could not start WebGL MediaRecorder capture.',
          };
        }

        case 'stopRecording': {
          const wasRecording = isRecording;
          stopRecording();
          return { ok: true, wasRecording, recording: false };
        }

        case 'record360Lap': {
          return startRecord360Lap();
        }

        case 'takeSnapshot': {
          const ok = await capturePngSnapshot();
          return {
            ok,
            message: ok ? 'High-resolution PNG snapshot downloaded.' : 'Snapshot capture failed.',
          };
        }

        case 'addBookmark': {
          const nameArg = typeof args.name === 'string' ? args.name.trim() : '';
          const bm = saveCurrentCameraBookmark(nameArg || undefined);
          return bm
            ? { ok: true, bookmark: bm, totalBookmarks: cameraBookmarks.length }
            : { ok: false, error: 'Camera not ready to save bookmark.' };
        }

        case 'listBookmarks': {
          return { ok: true, count: cameraBookmarks.length, bookmarks: cameraBookmarks };
        }

        case 'flyToBookmark': {
          const query = String(args.name || '').trim().toLowerCase();
          if (!query) return { ok: false, error: 'Bookmark name required.' };
          const bm =
            cameraBookmarks.find((b) => b.name.toLowerCase() === query) ||
            cameraBookmarks.find((b) => b.name.toLowerCase().includes(query));
          if (!bm) {
            return {
              ok: false,
              error: `Bookmark "${args.name}" not found.`,
              available: cameraBookmarks.map((b) => b.name),
            };
          }
          flyToBookmark(bm);
          return { ok: true, bookmark: bm };
        }

        case 'measure': {
          const mode = String(args.mode || '') as MeasureMode;
          if (mode !== 'distance' && mode !== 'area') {
            return { ok: false, error: 'Measurement mode must be "distance" or "area".' };
          }
          setMeasureMode(mode);
          return {
            ok: true,
            mode: measureMode,
            instruction: 'Left-click points on the 3D globe or tileset; right-click to finish.',
          };
        }

        case 'getWeather': {
          let lat = lastWeatherLat;
          let lon = lastWeatherLon;
          const target = pickViewportTarget();
          if (target) {
            const carto = Cesium.Cartographic.fromCartesian(target);
            if (carto) {
              lat = Cesium.Math.toDegrees(carto.latitude);
              lon = Cesium.Math.toDegrees(carto.longitude);
            }
          } else if (viewer?.camera?.positionCartographic) {
            lat = Cesium.Math.toDegrees(viewer.camera.positionCartographic.latitude);
            lon = Cesium.Math.toDegrees(viewer.camera.positionCartographic.longitude);
          }

          const data = await fetchAndRenderSiteWeather(lat, lon, false);
          if (!data) {
            return { ok: false, error: 'Live weather service temporarily unavailable.' };
          }
          return {
            ok: true,
            stationName: data.stationName,
            country: data.country,
            condition: data.description || data.condition,
            tempC: data.tempC,
            tempF: Math.round((data.tempC * 9) / 5 + 32),
            windSpeedMps: data.windSpeedMps,
            windSpeedMph: Number((data.windSpeedMps * 2.23694).toFixed(1)),
            windGustMps: data.windGustMps,
            windCardinal: data.windCardinal,
            windDeg: data.windDeg,
            cloudCoverPct: data.cloudCoverPct,
            humidityPct: data.humidityPct,
            pressureHpa: data.pressureHpa,
            flightAdvisory: data.flightAdvisory,
            flightAdvisoryLabel: data.flightAdvisoryLabel,
          };
        }

        case 'getCameraState': {
          const state = getCameraState();
          return state ? { ok: true, ...state } : { ok: false, error: 'Camera state unavailable.' };
        }

        case 'exportManifest': {
          const manifest = buildSiteManifest();
          exportSiteManifest();
          return { ok: true, manifest };
        }

        case 'loadManifest': {
          const raw = args.json;
          const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
          await applySiteManifest(parsed, {
            requestedSurveyId: typeof args.surveyId === 'string' ? args.surveyId : null,
            requestedCompareId: typeof args.compareSurveyId === 'string' ? args.compareSurveyId : null,
          });
          return {
            ok: true,
            title: parsed?.title || parsed?.siteId || 'Site',
            activeSurveyId,
            compareSurveyId,
            surveyCount: surveyCatalog.length,
            tilesetsLoaded: activeTilesets.length,
            bookmarksLoaded: cameraBookmarks.length,
          };
        }

        case 'selectSurvey': {
          const surveyId = String(args.surveyId || '').trim();
          const ok = await selectSurvey(surveyId, { flyToFirst: args.flyToFirst !== false });
          if (typeof args.compareSurveyId === 'string') {
            setCompareSurvey(args.compareSurveyId.trim() || null, true);
          }
          return ok
            ? { ok: true, activeSurveyId, compareSurveyId }
            : { ok: false, error: `Survey "${surveyId}" not found.` };
        }

        case 'createSurvey': {
          const created = await createNewSurveyEpoch({
            capturedAt: typeof args.capturedAt === 'string' ? args.capturedAt : undefined,
            label: typeof args.label === 'string' ? args.label : undefined,
            status: typeof args.status === 'string' ? normalizeSurveyStatus(args.status) : undefined,
            splatInput: typeof args.splat === 'string' ? args.splat : undefined,
          });
          return { ok: true, survey: created };
        }

        case 'openPanel': {
          const panel = String(args.panel || '').toLowerCase();
          if (panel === 'summon') {
            toggleSummonAll();
            return { ok: true, panel: 'summon', activeCard: null };
          }
          if (panel === 'none' || panel === 'close') {
            setActiveCard(null);
            return { ok: true, panel: 'none', activeCard: null };
          }
          if (ALL_CARDS.includes(panel as Exclude<ActiveCard, null>)) {
            setActiveCard(panel as Exclude<ActiveCard, null>);
            return { ok: true, panel, activeCard: panel };
          }
          return { ok: false, error: `Unknown panel "${panel}".` };
        }

        case 'highlightControl': {
          const controlId = String(args.controlId || '');
          const note = typeof args.note === 'string' ? args.note : undefined;
          return highlightControl(controlId, note);
        }

        case 'setGeoBox': {
          const snap = dropGeoBoxAtView({
            name: typeof args.name === 'string' ? args.name : undefined,
            centerLat: args.centerLat !== undefined ? Number(args.centerLat) : undefined,
            centerLon: args.centerLon !== undefined ? Number(args.centerLon) : undefined,
            widthMeters: args.widthMeters !== undefined ? Number(args.widthMeters) : undefined,
            depthMeters: args.depthMeters !== undefined ? Number(args.depthMeters) : undefined,
            south: args.south !== undefined ? Number(args.south) : undefined,
            north: args.north !== undefined ? Number(args.north) : undefined,
            west: args.west !== undefined ? Number(args.west) : undefined,
            east: args.east !== undefined ? Number(args.east) : undefined,
            heightMeters: args.heightMeters !== undefined ? Number(args.heightMeters) : undefined,
            baseOffsetMeters: args.baseOffsetMeters !== undefined ? Number(args.baseOffsetMeters) : undefined,
            frame: args.frame !== false,
          });
          if (!snap) return { ok: false, error: 'Could not determine 3D surface coordinates for Geo-Box.' };
          setActiveCard(null);
          return { ok: true, geoBox: snap };
        }

        case 'clearGeoBox': {
          clearGeoBox();
          return { ok: true };
        }

        case 'webSearch': {
          const query = String(args.query || '').trim();
          if (!query) return { ok: false, error: 'Search query is required.' };
          const res = await fetch('/api/copilot/search', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ query }),
          });
          const data = await res.json();
          if (!res.ok || !data?.ok) {
            return { ok: false, query, error: data?.error || `Web search HTTP ${res.status}` };
          }
          logEvent(`Co-Pilot web search: "${query}" (${data.sources?.length ?? 0} sources).`, 'info');
          return {
            ok: true,
            query: data.query || query,
            summary: data.summary || '',
            sources: Array.isArray(data.sources) ? data.sources : [],
            engine: data.engine || 'google-search',
          };
        }

        default:
          return { ok: false, error: `Unknown tool "${name}".` };
      }
    } catch (err: any) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  const controller: NoDroneController = {
    getContextSnapshot,
    executeTool,
    hideControlPanel: () => {
      setActiveCard(null);
    },
  };

  // Wire Bottom Command Rail, Summon-All, Card Done, and Zen Mode synchronously on boot
  document.querySelectorAll<HTMLButtonElement>('[data-rail-card]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const card = btn.dataset.railCard as Exclude<ActiveCard, null>;
      if (!card) return;
      if (hudMode === 'rail' && activeCard === card) {
        setActiveCard(null);
      } else {
        setActiveCard(card);
      }
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-summon-card]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const card = btn.dataset.summonCard as Exclude<ActiveCard, null>;
      if (card) setActiveCard(card);
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-card-done]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      setActiveCard(null);
    });
  });

  el<HTMLButtonElement>('btn-summon-all')?.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    toggleSummonAll();
  });

  el<HTMLButtonElement>('btn-tuck-hud')?.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    setHudTucked(true);
  });

  el<HTMLButtonElement>('btn-recall-hud')?.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    setHudTucked(false);
  });

  // Chronograph Altimeter + Airspeedometer Cluster Gauge Controls
  applyClusterUnitLabels();
  el<HTMLButtonElement>('btn-cluster-units')?.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    clusterUnits = clusterUnits === 'imperial' ? 'metric' : 'imperial';
    applyClusterUnitLabels();
    lastClusterSampleMs = 0;
    updateFlightClusterGauge(performance.now());
  });
  el<HTMLButtonElement>('btn-toggle-cluster')?.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    clusterCollapsed = !clusterCollapsed;
    const body = el<HTMLDivElement>('cluster-dials-body');
    const btn = el<HTMLButtonElement>('btn-toggle-cluster');
    const hdr = flightClusterGauge?.querySelector('div:first-child') as HTMLElement | null;
    if (body) body.classList.toggle('hidden', clusterCollapsed);
    if (btn) btn.textContent = clusterCollapsed ? '+' : '−';
    if (hdr) {
      hdr.classList.toggle('border-b', !clusterCollapsed);
      hdr.classList.toggle('pb-1.5', !clusterCollapsed);
      hdr.classList.toggle('mb-2', !clusterCollapsed);
    }
  });

  // Clean unobstructed 3D globe on initial launch (no cards open; bottom rail + top-left brand pill + cluster gauge)
  setActiveCard(null);
  initCesium();
  return controller;
}
