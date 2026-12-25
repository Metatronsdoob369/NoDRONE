/**
 * Stage 2: High-Resolution Pre/Post Aerial Imagery & Roof Inspection Capture Planner.
 *
 * Pure TypeScript (zero DOM / Cesium runtime dependencies) so every formula—GSD,
 * crosshatch + oblique waypoint spacing, slippy-tile bbox stitching, and Before/After
 * pixel-change heatmap scoring—can be unit-tested deterministically under Vitest.
 */

export interface GeoBoxBoundsInput {
  name: string;
  south: number;
  west: number;
  north: number;
  east: number;
  baseElevationMeters: number;
  heightMeters: number;
}

export interface LocalWaybackReleaseClient {
  releaseId: string;
  releaseDate: string;
  captureDate: string | null;
  resolutionMeters: number | null;
  accuracyMeters: number | null;
  sourceName: string;
  title: string;
  tileUrlTemplate: string;
}

export interface WaybackCatalogClientResponse {
  lat: number;
  lon: number;
  probeZoom: number;
  stormDate: string | null;
  releases: LocalWaybackReleaseClient[];
  recommendedBeforeReleaseId: string | null;
  recommendedAfterReleaseId: string | null;
  totalArchiveReleases: number;
  fetchedAt: string;
}

export type DroneSensorId = 'mavic3e' | 'matrice-p1' | 'skydio-x10' | 'nodrone-virtual';
export type InspectionPattern = 'crosshatch-oblique' | 'nadir-grid' | 'perimeter-oblique';

export interface DroneSensorSpec {
  id: DroneSensorId;
  label: string;
  shortLabel: string;
  sensorWidthMm: number;
  sensorHeightMm: number;
  focalLengthMm: number;
  imageWidthPx: number;
  imageHeightPx: number;
  cruiseSpeedMps: number;
}

export const DRONE_SENSOR_PRESETS: Record<DroneSensorId, DroneSensorSpec> = {
  mavic3e: {
    id: 'mavic3e',
    label: 'DJI Mavic 3 Enterprise (4/3" 20MP · 12.29mm)',
    shortLabel: 'Mavic 3E',
    sensorWidthMm: 17.3,
    sensorHeightMm: 13.0,
    focalLengthMm: 12.29,
    imageWidthPx: 5280,
    imageHeightPx: 3956,
    cruiseSpeedMps: 4.5,
  },
  'matrice-p1': {
    id: 'matrice-p1',
    label: 'DJI Matrice + Zenmuse P1 (FF 45MP · 35mm)',
    shortLabel: 'Matrice P1',
    sensorWidthMm: 35.9,
    sensorHeightMm: 24.0,
    focalLengthMm: 35.0,
    imageWidthPx: 8192,
    imageHeightPx: 5460,
    cruiseSpeedMps: 5.5,
  },
  'skydio-x10': {
    id: 'skydio-x10',
    label: 'Skydio X10 VT300-Z Wide (48MP · 7.0mm)',
    shortLabel: 'Skydio X10',
    sensorWidthMm: 9.6,
    sensorHeightMm: 7.2,
    focalLengthMm: 7.0,
    imageWidthPx: 8000,
    imageHeightPx: 6000,
    cruiseSpeedMps: 4.0,
  },
  'nodrone-virtual': {
    id: 'nodrone-virtual',
    label: 'NoDRONE Virtual 35mm Inspection Rig (4K)',
    shortLabel: 'Virtual 35mm',
    sensorWidthMm: 36.0,
    sensorHeightMm: 20.25,
    focalLengthMm: 35.0,
    imageWidthPx: 3840,
    imageHeightPx: 2160,
    cruiseSpeedMps: 5.0,
  },
};

export interface GsdAssessment {
  gsdMmPerPx: number;
  gsdCmPerPx: number;
  groundWidthMeters: number;
  groundHeightMeters: number;
  tier: 'hail-bruising' | 'shingle-dent' | 'wind-uplift' | 'macro-screening';
  tierLabel: string;
}

export interface InspectionWaypoint {
  index: number;
  leg: 'nadir-ew' | 'nadir-ns' | 'oblique-orbit';
  lat: number;
  lon: number;
  altEllipsoidMeters: number;
  aglAboveRoofMeters: number;
  headingDeg: number;
  gimbalPitchDeg: number; // -90 = straight down nadir, -45 = oblique roof pass
}

export interface RoofInspectionPlan {
  targetName: string;
  sensor: DroneSensorSpec;
  pattern: InspectionPattern;
  aglAboveRoofMeters: number;
  frontOverlapPct: number;
  sideOverlapPct: number;
  roofPeakEllipsoidMeters: number;
  gsd: GsdAssessment;
  waypoints: InspectionWaypoint[];
  nadirCount: number;
  obliqueCount: number;
  totalDistanceMeters: number;
  estimatedFlightMinutes: number;
  footprintWidthMeters: number;
  footprintDepthMeters: number;
}

export interface TileGridSpec {
  zoom: number;
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
  cols: number;
  rows: number;
  tileSizePx: number;
  /** Sub-rectangle inside the stitched tile grid corresponding to the exact Geo-Box */
  cropX: number;
  cropY: number;
  cropWidth: number;
  cropHeight: number;
  approxGsdCmPerPx: number;
  tiles: Array<{ z: number; x: number; y: number; col: number; row: number }>;
}

export interface BeforeAfterDeltaMetrics {
  meanAbsDiff: number; // 0..255
  changedPixelPct: number; // % of pixels exceeding normalized change threshold
  hotspotScore: number; // 0..100 screening indicator for wind/hail/roof anomaly change
  severityLabel: 'Minimal Change' | 'Moderate Change' | 'High Roof/Surface Change';
}

const EARTH_RADIUS_M = 6_371_000;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

/**
 * Computes Ground Sample Distance (GSD) and ground footprint for a camera sensor
 * flown at `aglMeters` above the roof surface.
 */
export function computeRoofGsd(sensor: DroneSensorSpec, aglMeters: number): GsdAssessment {
  const agl = Math.max(3, Math.min(250, aglMeters));
  const groundWidthMeters = (agl * sensor.sensorWidthMm) / sensor.focalLengthMm;
  const groundHeightMeters = (agl * sensor.sensorHeightMm) / sensor.focalLengthMm;
  const gsdMetersPerPx = groundWidthMeters / sensor.imageWidthPx;
  const gsdMmPerPx = Number((gsdMetersPerPx * 1000).toFixed(2));
  const gsdCmPerPx = Number((gsdMetersPerPx * 100).toFixed(2));

  if (gsdMmPerPx <= 3.0) {
    return {
      gsdMmPerPx,
      gsdCmPerPx,
      groundWidthMeters: Number(groundWidthMeters.toFixed(2)),
      groundHeightMeters: Number(groundHeightMeters.toFixed(2)),
      tier: 'hail-bruising',
      tierLabel: 'Hail Bruising & Granule Loss Ready',
    };
  }
  if (gsdMmPerPx <= 8.0) {
    return {
      gsdMmPerPx,
      gsdCmPerPx,
      groundWidthMeters: Number(groundWidthMeters.toFixed(2)),
      groundHeightMeters: Number(groundHeightMeters.toFixed(2)),
      tier: 'shingle-dent',
      tierLabel: 'Shingle Tears, Creasing & Vent Dents',
    };
  }
  if (gsdMmPerPx <= 25.0) {
    return {
      gsdMmPerPx,
      gsdCmPerPx,
      groundWidthMeters: Number(groundWidthMeters.toFixed(2)),
      groundHeightMeters: Number(groundHeightMeters.toFixed(2)),
      tier: 'wind-uplift',
      tierLabel: 'Wind Uplift, Missing Tabs & Tarp Detection',
    };
  }
  return {
    gsdMmPerPx,
    gsdCmPerPx,
    groundWidthMeters: Number(groundWidthMeters.toFixed(2)),
    groundHeightMeters: Number(groundHeightMeters.toFixed(2)),
    tier: 'macro-screening',
    tierLabel: 'Macro Context / Screening Only',
  };
}

function metersOffsetToLatLon(
  originLat: number,
  originLon: number,
  eastMeters: number,
  northMeters: number
): { lat: number; lon: number } {
  const dLat = (northMeters / EARTH_RADIUS_M) * RAD_TO_DEG;
  const cosLat = Math.max(0.05, Math.cos(originLat * DEG_TO_RAD));
  const dLon = (eastMeters / (EARTH_RADIUS_M * cosLat)) * RAD_TO_DEG;
  return {
    lat: originLat + dLat,
    lon: originLon + dLon,
  };
}

function haversine3DDistanceMeters(a: InspectionWaypoint, b: InspectionWaypoint): number {
  const dLat = (b.lat - a.lat) * DEG_TO_RAD;
  const dLon = (b.lon - a.lon) * DEG_TO_RAD;
  const meanLat = ((a.lat + b.lat) / 2) * DEG_TO_RAD;
  const dx = dLon * Math.cos(meanLat) * EARTH_RADIUS_M;
  const dy = dLat * EARTH_RADIUS_M;
  const dz = b.altEllipsoidMeters - a.altEllipsoidMeters;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

/**
 * Generates a metric low-altitude roof inspection flight plan (nadir crosshatch +
 * 45° oblique roof-perimeter orbit) sized strictly from the selected Geo-Box and
 * desired overlap / AGL height.
 */
export function generateRoofInspectionPlan(params: {
  box: GeoBoxBoundsInput;
  sensorId: DroneSensorId;
  aglAboveRoofMeters: number;
  frontOverlapPct: number;
  sideOverlapPct: number;
  pattern: InspectionPattern;
  maxWaypoints?: number;
}): RoofInspectionPlan {
  const sensor = DRONE_SENSOR_PRESETS[params.sensorId] || DRONE_SENSOR_PRESETS.mavic3e;
  const agl = Math.max(8, Math.min(80, params.aglAboveRoofMeters));
  const frontOverlap = Math.max(50, Math.min(92, params.frontOverlapPct));
  const sideOverlap = Math.max(50, Math.min(92, params.sideOverlapPct));
  const maxWaypoints = Math.max(16, Math.min(260, params.maxWaypoints ?? 160));

  const centerLat = (params.box.south + params.box.north) / 2;
  const centerLon = (params.box.west + params.box.east) / 2;
  const cosLat = Math.max(0.05, Math.cos(centerLat * DEG_TO_RAD));

  const widthMeters = Math.max(6, (params.box.east - params.box.west) * DEG_TO_RAD * EARTH_RADIUS_M * cosLat);
  const depthMeters = Math.max(6, (params.box.north - params.box.south) * DEG_TO_RAD * EARTH_RADIUS_M);
  const roofPeakEllipsoid = params.box.baseElevationMeters + Math.max(3, params.box.heightMeters);
  const flightAltEllipsoid = roofPeakEllipsoid + agl;

  const gsd = computeRoofGsd(sensor, agl);
  const laneStep = Math.max(2.5, gsd.groundWidthMeters * (1 - sideOverlap / 100));
  const shotStep = Math.max(2.0, gsd.groundHeightMeters * (1 - frontOverlap / 100));

  // Pad flight boundary slightly so roof eaves/gutters stay covered at full overlap
  const padM = Math.min(6, Math.max(2, laneStep * 0.45));
  const halfW = widthMeters / 2 + padM;
  const halfD = depthMeters / 2 + padM;

  const waypoints: InspectionWaypoint[] = [];
  let nadirCount = 0;
  let obliqueCount = 0;
  const obliqueRingTarget =
    params.pattern === 'perimeter-oblique' ? 24 : params.pattern === 'crosshatch-oblique' ? 16 : 0;
  const maxNadirWaypoints = Math.max(8, maxWaypoints - obliqueRingTarget);

  const pushWp = (
    leg: InspectionWaypoint['leg'],
    eastM: number,
    northM: number,
    altEllipsoid: number,
    aglM: number,
    headingDeg: number,
    gimbalPitchDeg: number
  ) => {
    const cap = leg === 'oblique-orbit' ? maxWaypoints : maxNadirWaypoints;
    if (waypoints.length >= cap) return;
    const ll = metersOffsetToLatLon(centerLat, centerLon, eastM, northM);
    waypoints.push({
      index: waypoints.length,
      leg,
      lat: Number(ll.lat.toFixed(7)),
      lon: Number(ll.lon.toFixed(7)),
      altEllipsoidMeters: Number(altEllipsoid.toFixed(2)),
      aglAboveRoofMeters: Number(aglM.toFixed(1)),
      headingDeg: ((headingDeg % 360) + 360) % 360,
      gimbalPitchDeg,
    });
    if (leg === 'oblique-orbit') obliqueCount++;
    else nadirCount++;
  };

  // 1. East-West Nadir Lawnmower Pass (for nadir-grid and crosshatch-oblique)
  if (params.pattern === 'nadir-grid' || params.pattern === 'crosshatch-oblique') {
    const laneCountY = Math.min(18, Math.max(2, Math.ceil((2 * halfD) / laneStep) + 1));
    const shotCountX = Math.min(18, Math.max(2, Math.ceil((2 * halfW) / shotStep) + 1));
    for (let li = 0; li < laneCountY; li++) {
      const fracY = laneCountY === 1 ? 0.5 : li / (laneCountY - 1);
      const northM = -halfD + fracY * (2 * halfD);
      const forward = li % 2 === 0;
      const heading = forward ? 90 : 270;
      for (let si = 0; si < shotCountX; si++) {
        const fracX = shotCountX === 1 ? 0.5 : si / (shotCountX - 1);
        const eastM = forward ? -halfW + fracX * (2 * halfW) : halfW - fracX * (2 * halfW);
        pushWp('nadir-ew', eastM, northM, flightAltEllipsoid, agl, heading, -90);
      }
    }
  }

  // 2. North-South Crosshatch Pass (for crosshatch-oblique, capturing shingle edges & ridges orthogonally)
  if (params.pattern === 'crosshatch-oblique') {
    const laneCountX = Math.min(12, Math.max(2, Math.ceil((2 * halfW) / (laneStep * 1.25)) + 1));
    const shotCountY = Math.min(12, Math.max(2, Math.ceil((2 * halfD) / (shotStep * 1.25)) + 1));
    for (let li = 0; li < laneCountX; li++) {
      const fracX = laneCountX === 1 ? 0.5 : li / (laneCountX - 1);
      const eastM = -halfW + fracX * (2 * halfW);
      const forward = li % 2 === 0;
      const heading = forward ? 0 : 180;
      for (let si = 0; si < shotCountY; si++) {
        const fracY = shotCountY === 1 ? 0.5 : si / (shotCountY - 1);
        const northM = forward ? -halfD + fracY * (2 * halfD) : halfD - fracY * (2 * halfD);
        pushWp('nadir-ns', eastM, northM, flightAltEllipsoid, agl, heading, -85);
      }
    }
  }

  // 3. 45° Oblique Roof-Slope Perimeter Ring (essential for lifted shingles, vents, flashing, hail dents on soft metal)
  if (obliqueRingTarget > 0) {
    const obliqueAgl = Math.max(10, agl * 0.85);
    const obliqueAlt = roofPeakEllipsoid + obliqueAgl;
    const radiusE = Math.max(halfW * 1.12, obliqueAgl * 0.9);
    const radiusN = Math.max(halfD * 1.12, obliqueAgl * 0.9);

    for (let i = 0; i < obliqueRingTarget; i++) {
      const azRad = (i / obliqueRingTarget) * Math.PI * 2;
      const eastM = Math.sin(azRad) * radiusE;
      const northM = Math.cos(azRad) * radiusN;
      // Aim inward at the roof center
      const headingToCenter = (Math.atan2(-eastM, -northM) * RAD_TO_DEG + 360) % 360;
      pushWp('oblique-orbit', eastM, northM, obliqueAlt, obliqueAgl, Number(headingToCenter.toFixed(1)), -45);
    }
  }

  let totalDistanceMeters = 0;
  for (let i = 1; i < waypoints.length; i++) {
    totalDistanceMeters += haversine3DDistanceMeters(waypoints[i - 1], waypoints[i]);
  }
  // Include ~1.2s hover/shutter dwell per photo waypoint
  const flightSeconds = totalDistanceMeters / sensor.cruiseSpeedMps + waypoints.length * 1.2;

  return {
    targetName: params.box.name || 'Roof Inspection Target',
    sensor,
    pattern: params.pattern,
    aglAboveRoofMeters: agl,
    frontOverlapPct: frontOverlap,
    sideOverlapPct: sideOverlap,
    roofPeakEllipsoidMeters: Number(roofPeakEllipsoid.toFixed(2)),
    gsd,
    waypoints,
    nadirCount,
    obliqueCount,
    totalDistanceMeters: Math.round(totalDistanceMeters),
    estimatedFlightMinutes: Number((flightSeconds / 60).toFixed(1)),
    footprintWidthMeters: Number(widthMeters.toFixed(1)),
    footprintDepthMeters: Number(depthMeters.toFixed(1)),
  };
}

/**
 * Exports a RoofInspectionPlan as a GeoJSON FeatureCollection (flight path LineString +
 * numbered camera trigger Point features).
 */
export function buildInspectionPlanGeoJson(plan: RoofInspectionPlan): Record<string, unknown> {
  const features: Array<Record<string, unknown>> = [];
  if (plan.waypoints.length >= 2) {
    features.push({
      type: 'Feature',
      geometry: {
        type: 'LineString',
        coordinates: plan.waypoints.map((w) => [w.lon, w.lat, w.altEllipsoidMeters]),
      },
      properties: {
        featureType: 'roof-inspection-path',
        targetName: plan.targetName,
        sensor: plan.sensor.label,
        pattern: plan.pattern,
        aglAboveRoofMeters: plan.aglAboveRoofMeters,
        gsdMmPerPx: plan.gsd.gsdMmPerPx,
        tierLabel: plan.gsd.tierLabel,
        totalDistanceMeters: plan.totalDistanceMeters,
        estimatedFlightMinutes: plan.estimatedFlightMinutes,
      },
    });
  }

  for (const wp of plan.waypoints) {
    features.push({
      type: 'Feature',
      geometry: {
        type: 'Point',
        coordinates: [wp.lon, wp.lat, wp.altEllipsoidMeters],
      },
      properties: {
        featureType: 'camera-waypoint',
        index: wp.index + 1,
        leg: wp.leg,
        aglAboveRoofMeters: wp.aglAboveRoofMeters,
        headingDeg: wp.headingDeg,
        gimbalPitchDeg: wp.gimbalPitchDeg,
      },
    });
  }

  return {
    type: 'FeatureCollection',
    name: `NoDRONE Roof Inspection — ${plan.targetName}`,
    metadata: {
      generator: 'NoDRONE Stage 2 Roof Inspection Planner',
      gsdMmPerPx: plan.gsd.gsdMmPerPx,
      frontOverlapPct: plan.frontOverlapPct,
      sideOverlapPct: plan.sideOverlapPct,
      waypointCount: plan.waypoints.length,
    },
    features,
  };
}

/**
 * Exports a Litchi / DJI-compatible waypoint mission CSV for real-world field execution.
 */
export function buildInspectionWaypointsCsv(plan: RoofInspectionPlan): string {
  const header =
    'latitude,longitude,altitude(m),heading(deg),curvesize(m),rotationdir,gimbalmode,gimbalpitchangle,actiontype1,actionparam1,speed(m/s)';
  const rows = plan.waypoints.map((wp) =>
    [
      wp.lat.toFixed(7),
      wp.lon.toFixed(7),
      wp.aglAboveRoofMeters.toFixed(1),
      wp.headingDeg.toFixed(1),
      '0.2',
      '0',
      '2',
      wp.gimbalPitchDeg.toFixed(1),
      '1', // Take Photo
      '0',
      plan.sensor.cruiseSpeedMps.toFixed(1),
    ].join(',')
  );
  return [header, ...rows].join('\n');
}

/**
 * Converts `(lat, lon)` to exact fractional Web Mercator slippy-tile coordinates at `zoom`.
 */
export function latLonToFractionalTile(lat: number, lon: number, zoom: number): { x: number; y: number } {
  const clampedLat = Math.max(-85.05112878, Math.min(85.05112878, lat));
  const n = Math.pow(2, zoom);
  const x = ((lon + 180) / 360) * n;
  const latRad = clampedLat * DEG_TO_RAD;
  const y = ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n;
  return { x, y };
}

/**
 * Computes the optimal Web Mercator tile grid (capped to <= 6×6 tiles for fast browser
 * canvas stitching) and exact pixel crop rectangle covering a Geo-Box.
 */
export function computeBBoxTileGrid(
  bounds: { south: number; west: number; north: number; east: number },
  preferredZoom = 19,
  maxTilesPerAxis = 5
): TileGridSpec {
  const tileSizePx = 256;
  const padLat = Math.max(0.00004, (bounds.north - bounds.south) * 0.12);
  const padLon = Math.max(0.00004, (bounds.east - bounds.west) * 0.12);
  const south = Math.max(-85, bounds.south - padLat);
  const north = Math.min(85, bounds.north + padLat);
  const west = Math.max(-180, bounds.west - padLon);
  const east = Math.min(180, bounds.east + padLon);

  let zoom = Math.max(14, Math.min(19, Math.round(preferredZoom)));
  let nw = latLonToFractionalTile(north, west, zoom);
  let se = latLonToFractionalTile(south, east, zoom);

  while (
    zoom > 14 &&
    (Math.floor(se.x) - Math.floor(nw.x) + 1 > maxTilesPerAxis ||
      Math.floor(se.y) - Math.floor(nw.y) + 1 > maxTilesPerAxis)
  ) {
    zoom--;
    nw = latLonToFractionalTile(north, west, zoom);
    se = latLonToFractionalTile(south, east, zoom);
  }

  const maxIdx = Math.pow(2, zoom) - 1;
  const xMin = Math.max(0, Math.min(maxIdx, Math.floor(nw.x)));
  const xMax = Math.max(xMin, Math.min(maxIdx, Math.floor(se.x)));
  const yMin = Math.max(0, Math.min(maxIdx, Math.floor(nw.y)));
  const yMax = Math.max(yMin, Math.min(maxIdx, Math.floor(se.y)));

  const cols = xMax - xMin + 1;
  const rows = yMax - yMin + 1;
  const tiles: TileGridSpec['tiles'] = [];
  for (let y = yMin; y <= yMax; y++) {
    for (let x = xMin; x <= xMax; x++) {
      tiles.push({ z: zoom, x, y, col: x - xMin, row: y - yMin });
    }
  }

  const cropX = Math.max(0, Math.floor((nw.x - xMin) * tileSizePx));
  const cropY = Math.max(0, Math.floor((nw.y - yMin) * tileSizePx));
  const cropRight = Math.min(cols * tileSizePx, Math.ceil((se.x - xMin) * tileSizePx));
  const cropBottom = Math.min(rows * tileSizePx, Math.ceil((se.y - yMin) * tileSizePx));
  const cropWidth = Math.max(16, cropRight - cropX);
  const cropHeight = Math.max(16, cropBottom - cropY);

  const centerLat = (south + north) / 2;
  const metersPerPx = (156543.03392 * Math.cos(centerLat * DEG_TO_RAD)) / Math.pow(2, zoom);

  return {
    zoom,
    xMin,
    xMax,
    yMin,
    yMax,
    cols,
    rows,
    tileSizePx,
    cropX,
    cropY,
    cropWidth,
    cropHeight,
    approxGsdCmPerPx: Number((metersPerPx * 100).toFixed(1)),
    tiles,
  };
}

/**
 * Computes normalized brightness-compensated per-pixel change metrics between two
 * co-registered RGBA roof ortho crops (`beforeRgba` vs `afterRgba`).
 * Optionally writes a red/amber change heatmap overlay into `outHeatmapRgba`.
 */
export function computeBeforeAfterRoofDelta(
  beforeRgba: Uint8ClampedArray,
  afterRgba: Uint8ClampedArray,
  outHeatmapRgba?: Uint8ClampedArray,
  threshold = 34
): BeforeAfterDeltaMetrics {
  const pixelCount = Math.floor(Math.min(beforeRgba.length, afterRgba.length) / 4);
  if (pixelCount <= 0) {
    return {
      meanAbsDiff: 0,
      changedPixelPct: 0,
      hotspotScore: 0,
      severityLabel: 'Minimal Change',
    };
  }

  // First pass: estimate global luminance offset between seasonal sun angles
  let sumLumBefore = 0;
  let sumLumAfter = 0;
  for (let i = 0; i < pixelCount; i++) {
    const off = i * 4;
    sumLumBefore += 0.299 * beforeRgba[off] + 0.587 * beforeRgba[off + 1] + 0.114 * beforeRgba[off + 2];
    sumLumAfter += 0.299 * afterRgba[off] + 0.587 * afterRgba[off + 1] + 0.114 * afterRgba[off + 2];
  }
  const lumBias = (sumLumAfter - sumLumBefore) / pixelCount;

  // Second pass: brightness-compensated RGB distance + optional heatmap visualization
  let totalDiff = 0;
  let changedCount = 0;
  for (let i = 0; i < pixelCount; i++) {
    const off = i * 4;
    const dr = Math.abs(afterRgba[off] - lumBias - beforeRgba[off]);
    const dg = Math.abs(afterRgba[off + 1] - lumBias - beforeRgba[off + 1]);
    const db = Math.abs(afterRgba[off + 2] - lumBias - beforeRgba[off + 2]);
    const diff = (dr + dg + db) / 3;
    totalDiff += diff;
    const isChanged = diff >= threshold;
    if (isChanged) changedCount++;

    if (outHeatmapRgba && off + 3 < outHeatmapRgba.length) {
      if (isChanged) {
        const intensity = Math.min(1, (diff - threshold) / 75);
        outHeatmapRgba[off] = 248;
        outHeatmapRgba[off + 1] = Math.round(140 * (1 - intensity));
        outHeatmapRgba[off + 2] = 28;
        outHeatmapRgba[off + 3] = Math.round(95 + intensity * 125);
      } else {
        outHeatmapRgba[off] = 0;
        outHeatmapRgba[off + 1] = 0;
        outHeatmapRgba[off + 2] = 0;
        outHeatmapRgba[off + 3] = 0;
      }
    }
  }

  const meanAbsDiff = Number((totalDiff / pixelCount).toFixed(1));
  const changedPixelPct = Number(((changedCount / pixelCount) * 100).toFixed(1));
  const hotspotScore = Math.min(100, Math.round(changedPixelPct * 2.2 + meanAbsDiff * 0.45));
  const severityLabel: BeforeAfterDeltaMetrics['severityLabel'] =
    hotspotScore >= 45
      ? 'High Roof/Surface Change'
      : hotspotScore >= 18
        ? 'Moderate Change'
        : 'Minimal Change';

  return {
    meanAbsDiff,
    changedPixelPct,
    hotspotScore,
    severityLabel,
  };
}
