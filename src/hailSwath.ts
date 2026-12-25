/**
 * Hail Swath Geometry, MRMS Archive Timestamp Resolution, Roof Footprint
 * Classification & Auto-Snap Geo-Box Engine.
 *
 * Pure TypeScript (zero DOM / Cesium runtime dependencies) so calendar
 * validation, product-specific MRMS archive cadences, spatial filtering,
 * strict queue selection, auto-snapped Geo-Box sizing, and GeoJSON export
 * are directly verified under Vitest.
 */

export interface HailGeoBBox {
  west: number;
  south: number;
  east: number;
  north: number;
}

export type StormHazardMode = 'all' | 'hail' | 'wind';
export type WarningOverlayMode = 'off' | 'outline' | 'fill';
export type MrmsOverlayMode = 'off' | 'mrms_lcref' | 'mrms_p24h';
export type MrmsProductKey = 'mrms_lcref' | 'mrms_p24h';

export type BuildingHeightSource =
  | 'osm-height'
  | 'osm-levels'
  | 'estimated-default'
  | 'scene-3d-sampled';

export type StormAssociationType = 'warning-polygon' | 'report-proximity' | 'none';

export interface MrmsLegendStop {
  label: string;
  color: string;
}

export interface MrmsProductSpec {
  id: MrmsProductKey;
  shortLabel: string;
  fullName: string;
  units: string;
  iemBaseLayer: 'lcref' | 'p24h';
  liveTmsLayer: string;
  cadenceMinutes: number;
  requiresTopOfHour: boolean;
  archiveStartUtc: string;
  provenance: string;
  legend: MrmsLegendStop[];
}

export const MRMS_ARCHIVE_START_MS = Date.UTC(2015, 0, 1, 0, 0, 0);

/**
 * Verified against https://mesonet.agron.iastate.edu/GIS/rasters.php and
 * https://mesonet.agron.iastate.edu/ogc/ (IEM MRMS OGC/TMS service).
 *
 * Note on MESH hail rasters: IEM OGC/TMS does not publish an MRMS MESH hail
 * size tile product. Hail swath coverage in NoDRONE comes from verified NWS
 * Storm-Based Warning (SBW) hail-tag polygons, NOAA/IEM Local Storm Reports
 * (LSR), and live NEXRAD hail cells.
 */
export const MRMS_PRODUCT_SPECS: Record<MrmsProductKey, MrmsProductSpec> = {
  mrms_lcref: {
    id: 'mrms_lcref',
    shortLabel: 'Reflectivity (dBZ)',
    fullName: 'MRMS Lowest-Elevation Composite Reflectivity (SeamlessHSR)',
    units: 'dBZ',
    iemBaseLayer: 'lcref',
    liveTmsLayer: 'q2-hsr',
    cadenceMinutes: 2,
    requiresTopOfHour: false,
    archiveStartUtc: '2015-01-01T00:00:00Z',
    provenance: 'NOAA NCEP MRMS SeamlessHSR via IEM OGC/TMS (2-min even-minute archive)',
    legend: [
      { label: '20', color: '#22d3ee' },
      { label: '35', color: '#22c55e' },
      { label: '45', color: '#facc15' },
      { label: '55', color: '#f97316' },
      { label: '65+ dBZ', color: '#dc2626' },
    ],
  },
  mrms_p24h: {
    id: 'mrms_p24h',
    shortLabel: '24h Precip (mm)',
    fullName: 'MRMS 24-Hour Accumulated Precipitation',
    units: 'mm',
    iemBaseLayer: 'p24h',
    liveTmsLayer: 'q2-p24h',
    cadenceMinutes: 60,
    requiresTopOfHour: true,
    archiveStartUtc: '2015-01-01T00:00:00Z',
    provenance: 'NOAA NCEP MRMS Q2 24h Precip via IEM OGC/TMS (top-of-hour :00 UTC archive)',
    legend: [
      { label: '2', color: '#60a5fa' },
      { label: '10', color: '#22c55e' },
      { label: '25', color: '#facc15' },
      { label: '50', color: '#f97316' },
      { label: '100+ mm', color: '#d946ef' },
    ],
  },
};

export interface MrmsTimestampResolution {
  product: MrmsProductKey;
  valid: boolean;
  isLive: boolean;
  requestedInput: string;
  requestedUtc: string | null;
  resolvedUtc: string | null;
  resolvedTimestamp12: string | null;
  tmsLayer: string | null;
  snapped: boolean;
  archiveEligible: boolean;
  unavailableReason: string | null;
}

export interface MrmsProductTimestampInfo {
  requestedUtc: string;
  resolvedUtc: string;
  resolvedTimestamp12: string;
  snapped: boolean;
  archiveEligible: boolean;
  unavailableReason: string | null;
}

export interface HailReportItem {
  id: string;
  lat: number;
  lon: number;
  sizeInches: number;
  windMph?: number | null;
  hazardType?: 'hail' | 'wind' | 'tornado';
  validUtc: string;
  city: string;
  county: string;
  state: string;
  wfo: string;
  source: string;
  remark: string;
  provider: 'iem-lsr' | 'noaa-spc';
}

export interface HailSwathPolygonItem {
  id: string;
  wfo: string;
  eventId: string;
  maxHailInches: number;
  hailTagInches: number;
  windTagMph: number | null;
  hazardType?: 'hail' | 'wind' | 'both';
  beginUtc: string;
  endUtc: string;
  label: string;
  rings: Array<Array<[number, number]>>;
  bbox: HailGeoBBox;
  center: { lat: number; lon: number };
}

export interface LiveHailCellItem {
  id: string;
  nexrad: string;
  stormId: string;
  lat: number;
  lon: number;
  maxSizeInches: number;
  poshPct: number;
  pohPct: number;
  maxDbz: number;
  vil: number;
  validUtc: string;
}

export interface HailSwathPayload {
  startDate: string;
  endDate: string;
  minHailInches: number;
  minWindMph?: number;
  hazard?: StormHazardMode;
  bbox: HailGeoBBox | null;
  reports: HailReportItem[];
  swaths: HailSwathPolygonItem[];
  liveCells: LiveHailCellItem[];
  recommendedBeforeDate: string;
  recommendedAfterDate: string;
  mrmsRequestedUtc: string;
  mrmsRecommendedTimestamp: string;
  mrmsTimestamps?: Record<MrmsProductKey, MrmsProductTimestampInfo>;
  fetchedAt: string;
  sources: string[];
}

export interface OsmRoofFootprint {
  id: string;
  osmId: number;
  name: string;
  address: string;
  buildingType: string;
  levels: number | null;
  heightMeters: number | null;
  estimatedHeightMeters: number;
  heightSource?: BuildingHeightSource;
  heightIsEstimated?: boolean;
  ring: Array<[number, number]>;
  bbox: HailGeoBBox;
  center: { lat: number; lon: number };
  areaSqMeters: number;
}

export interface ClassifiedRoofFootprint extends OsmRoofFootprint {
  inHailSwath: boolean;
  matchType: 'swath-polygon' | 'report-radius' | 'none';
  stormAssociationType: StormAssociationType;
  maxHailInches: number | null;
  matchedEventLabel: string | null;
  matchedStormId: string | null;
  matchedStormSource: string | null;
  matchedStormBeginUtc: string | null;
  matchedStormEndUtc: string | null;
  nearestReportMeters: number | null;
}

export interface AutoSnappedGeoBoxSpec {
  name: string;
  south: number;
  north: number;
  west: number;
  east: number;
  surfaceBaseMeters: number;
  baseOffsetMeters: number;
  heightMeters: number;
  heightSource: BuildingHeightSource;
  heightIsEstimated: boolean;
  visible: boolean;
}

export interface HailSeverityStyle {
  tier: 'extreme' | 'severe' | 'significant' | 'marginal';
  hex: string;
  label: string;
}

const EARTH_RADIUS_M = 6_371_008.8;
const DEG_TO_RAD = Math.PI / 180;

const pad2 = (n: number): string => String(n).padStart(2, '0');

/**
 * Strictly validates a YYYY-MM-DD calendar date (rejects e.g. 2025-02-30).
 */
export function isStrictIsoDate(value: string): boolean {
  const m = value.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

/**
 * Strictly parses either a 12-digit UTC timestamp (`YYYYMMDDHHMI`) or an ISO-8601
 * UTC timestamp (`YYYY-MM-DDTHH:MM(:SS)?Z`) without silent JS Date rollover.
 */
export function parseStrictUtcTimestamp(raw: string): Date | null {
  const s = raw.trim();
  if (!s) return null;

  let year: number;
  let month: number;
  let day: number;
  let hour: number;
  let minute: number;
  let second = 0;

  const compact = s.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$/);
  if (compact) {
    year = Number(compact[1]);
    month = Number(compact[2]);
    day = Number(compact[3]);
    hour = Number(compact[4]);
    minute = Number(compact[5]);
  } else {
    const iso = s.match(
      /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|\+00:00)?$/i
    );
    if (!iso) return null;
    year = Number(iso[1]);
    month = Number(iso[2]);
    day = Number(iso[3]);
    hour = Number(iso[4]);
    minute = Number(iso[5]);
    second = iso[6] !== undefined ? Number(iso[6]) : 0;
  }

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return null;
  }

  const dt = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day ||
    dt.getUTCHours() !== hour ||
    dt.getUTCMinutes() !== minute ||
    dt.getUTCSeconds() !== second
  ) {
    return null;
  }
  return dt;
}

export function formatUtcDateTo12(dt: Date): string {
  return (
    String(dt.getUTCFullYear()) +
    pad2(dt.getUTCMonth() + 1) +
    pad2(dt.getUTCDate()) +
    pad2(dt.getUTCHours()) +
    pad2(dt.getUTCMinutes())
  );
}

/**
 * Resolves a requested timestamp to the exact archive cadence required by the
 * selected IEM MRMS raster product:
 * - `mrms_p24h`: top-of-hour ONLY (`MM === 00`)
 * - `mrms_lcref`: 2-minute even-minute cadence (`MM % 2 === 0`)
 * - `'live'` / empty: latest live TMS layer (`q2-hsr` or `q2-p24h`)
 */
export function resolveMrmsTimestampForProduct(
  product: MrmsProductKey,
  rawInput?: string | null,
  nowDate: Date = new Date()
): MrmsTimestampResolution {
  const spec = MRMS_PRODUCT_SPECS[product];
  const trimmed = (rawInput ?? '').trim();

  if (!trimmed || trimmed.toLowerCase() === 'live') {
    return {
      product,
      valid: true,
      isLive: true,
      requestedInput: trimmed || 'live',
      requestedUtc: 'live',
      resolvedUtc: 'live',
      resolvedTimestamp12: null,
      tmsLayer: spec.liveTmsLayer,
      snapped: false,
      archiveEligible: true,
      unavailableReason: null,
    };
  }

  const parsed = parseStrictUtcTimestamp(trimmed);
  if (!parsed) {
    return {
      product,
      valid: false,
      isLive: false,
      requestedInput: trimmed,
      requestedUtc: null,
      resolvedUtc: null,
      resolvedTimestamp12: null,
      tmsLayer: null,
      snapped: false,
      archiveEligible: false,
      unavailableReason: `Invalid calendar date or UTC timestamp ("${trimmed}").`,
    };
  }

  const requestedUtc = parsed.toISOString().replace(/\.\d{3}Z$/, 'Z');
  const resolved = new Date(parsed.getTime());

  if (spec.requiresTopOfHour) {
    resolved.setUTCMinutes(0, 0, 0);
  } else {
    const snappedMin = Math.floor(resolved.getUTCMinutes() / spec.cadenceMinutes) * spec.cadenceMinutes;
    resolved.setUTCMinutes(snappedMin, 0, 0);
  }

  const resolvedUtc = resolved.toISOString().replace(/\.\d{3}Z$/, 'Z');
  const resolvedTimestamp12 = formatUtcDateTo12(resolved);
  const snapped = resolved.getTime() !== parsed.getTime();
  const tmsLayer = `mrms::${spec.iemBaseLayer}-${resolvedTimestamp12}`;

  if (resolved.getTime() < MRMS_ARCHIVE_START_MS) {
    return {
      product,
      valid: true,
      isLive: false,
      requestedInput: trimmed,
      requestedUtc,
      resolvedUtc,
      resolvedTimestamp12,
      tmsLayer,
      snapped,
      archiveEligible: false,
      unavailableReason: `${spec.shortLabel} archive begins 2015-01-01 UTC (requested ${requestedUtc}).`,
    };
  }

  const maxFutureMs = nowDate.getTime() + 5 * 60 * 1000;
  if (resolved.getTime() > maxFutureMs) {
    return {
      product,
      valid: true,
      isLive: false,
      requestedInput: trimmed,
      requestedUtc,
      resolvedUtc,
      resolvedTimestamp12,
      tmsLayer,
      snapped,
      archiveEligible: false,
      unavailableReason: `Requested timestamp (${requestedUtc}) is in the future.`,
    };
  }

  return {
    product,
    valid: true,
    isLive: false,
    requestedInput: trimmed,
    requestedUtc,
    resolvedUtc,
    resolvedTimestamp12,
    tmsLayer,
    snapped,
    archiveEligible: true,
    unavailableReason: null,
  };
}

export function classifyHailSeverity(sizeInches: number): HailSeverityStyle {
  if (sizeInches >= 2.0) {
    return { tier: 'extreme', hex: '#ef4444', label: '2.00"+ Giant Hail' };
  }
  if (sizeInches >= 1.5) {
    return { tier: 'severe', hex: '#f97316', label: '1.50"+ Ping-Pong/Golf' };
  }
  if (sizeInches >= 1.0) {
    return { tier: 'significant', hex: '#facc15', label: '1.00"+ Quarter Hail' };
  }
  return { tier: 'marginal', hex: '#38bdf8', label: '<1.00" Sub-Severe' };
}

export function haversineDistanceMeters(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const dLat = (lat2 - lat1) * DEG_TO_RAD;
  const dLon = (lon2 - lon1) * DEG_TO_RAD;
  const a =
    Math.sin(dLat * 0.5) * Math.sin(dLat * 0.5) +
    Math.cos(lat1 * DEG_TO_RAD) *
      Math.cos(lat2 * DEG_TO_RAD) *
      Math.sin(dLon * 0.5) *
      Math.sin(dLon * 0.5);
  return 2 * EARTH_RADIUS_M * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

/**
 * Computes approximate rectangular ground dimensions and area (km²) of a geographic bbox.
 */
export function computeBBoxGroundMetrics(bbox: HailGeoBBox): {
  widthMeters: number;
  heightMeters: number;
  areaSqKm: number;
} {
  const midLat = (bbox.south + bbox.north) * 0.5;
  const heightMeters = Math.max(
    0,
    haversineDistanceMeters(bbox.south, bbox.west, bbox.north, bbox.west)
  );
  const widthMeters = Math.max(
    0,
    haversineDistanceMeters(midLat, bbox.west, midLat, bbox.east)
  );
  return {
    widthMeters: Math.round(widthMeters),
    heightMeters: Math.round(heightMeters),
    areaSqKm: Number(((widthMeters * heightMeters) / 1_000_000).toFixed(3)),
  };
}

/**
 * Ray-casting point-in-polygon test on a `[lon, lat]` ring.
 */
export function pointInRing(
  lon: number,
  lat: number,
  ring: ReadonlyArray<readonly [number, number]>
): boolean {
  if (ring.length < 3) return false;
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    const intersects =
      yi > lat !== yj > lat &&
      lon < ((xj - xi) * (lat - yi)) / (yj - yi + 1e-15) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

/**
 * Checks whether `(lon, lat)` falls inside any outer polygon ring of a hail swath.
 */
export function pointInSwathPolygon(
  lon: number,
  lat: number,
  swath: HailSwathPolygonItem
): boolean {
  if (
    lon < swath.bbox.west ||
    lon > swath.bbox.east ||
    lat < swath.bbox.south ||
    lat > swath.bbox.north
  ) {
    return false;
  }
  for (const ring of swath.rings) {
    if (pointInRing(lon, lat, ring)) return true;
  }
  return false;
}

/**
 * Ensures a polygon coordinate ring is explicitly closed (`first === last`)
 * and contains finite `[lon, lat]` pairs.
 */
export function ensureClosedLonLatRing(
  ring: ReadonlyArray<readonly [number, number]>
): Array<[number, number]> {
  const clean: Array<[number, number]> = [];
  for (const pt of ring) {
    const lon = Number(pt[0]);
    const lat = Number(pt[1]);
    if (Number.isFinite(lon) && Number.isFinite(lat) && Math.abs(lon) <= 180 && Math.abs(lat) <= 90) {
      clean.push([lon, lat]);
    }
  }
  if (clean.length < 3) return clean;
  const first = clean[0];
  const last = clean[clean.length - 1];
  if (first[0] !== last[0] || first[1] !== last[1]) {
    clean.push([first[0], first[1]]);
  }
  return clean;
}

export function inferRoofHeightProvenance(
  roof: Pick<OsmRoofFootprint, 'heightMeters' | 'levels' | 'heightSource'>
): { heightSource: BuildingHeightSource; heightIsEstimated: boolean } {
  if (roof.heightSource) {
    return {
      heightSource: roof.heightSource,
      heightIsEstimated: roof.heightSource !== 'osm-height' && roof.heightSource !== 'scene-3d-sampled',
    };
  }
  if (roof.heightMeters !== null && Number.isFinite(roof.heightMeters)) {
    return { heightSource: 'osm-height', heightIsEstimated: false };
  }
  if (roof.levels !== null && Number.isFinite(roof.levels)) {
    return { heightSource: 'osm-levels', heightIsEstimated: true };
  }
  return { heightSource: 'estimated-default', heightIsEstimated: true };
}

/**
 * Tags each OpenStreetMap roof footprint with whether it lies inside an active
 * NWS hail warning polygon (`warning-polygon`) or within `reportBufferMeters`
 * of a NOAA/IEM storm report (`report-proximity`), preserving full storm ID
 * and source provenance.
 */
export function classifyRoofsAgainstHail(
  roofs: readonly OsmRoofFootprint[],
  swaths: readonly HailSwathPolygonItem[],
  reports: readonly HailReportItem[],
  options?: {
    reportBufferMeters?: number;
    minHailInches?: number;
  }
): ClassifiedRoofFootprint[] {
  const reportBufferMeters = Math.max(250, options?.reportBufferMeters ?? 3500);
  const minHail = options?.minHailInches ?? 0.75;

  const eligibleSwaths = swaths.filter((s) => s.maxHailInches >= minHail);
  const eligibleReports = reports.filter((r) => r.sizeInches >= minHail);

  const classified: ClassifiedRoofFootprint[] = roofs.map((roof) => {
    const heightProv = inferRoofHeightProvenance(roof);
    let bestSwath: HailSwathPolygonItem | null = null;

    for (const swath of eligibleSwaths) {
      if (bestSwath && swath.maxHailInches <= bestSwath.maxHailInches) continue;
      if (pointInSwathPolygon(roof.center.lon, roof.center.lat, swath)) {
        bestSwath = swath;
      }
    }

    let nearestReportMeters: number | null = null;
    let bestReport: HailReportItem | null = null;

    for (const rep of eligibleReports) {
      const dist = haversineDistanceMeters(roof.center.lat, roof.center.lon, rep.lat, rep.lon);
      if (nearestReportMeters === null || dist < nearestReportMeters) {
        nearestReportMeters = Math.round(dist);
      }
      if (dist <= reportBufferMeters && (!bestReport || rep.sizeInches > bestReport.sizeInches)) {
        bestReport = rep;
      }
    }

    const bestReportLabel = bestReport
      ? `${bestReport.sizeInches.toFixed(2)}" Hail @ ${bestReport.city || bestReport.county || 'NWS Report'}`
      : null;

    if (bestSwath) {
      const maxHailInches = Math.max(bestSwath.maxHailInches, bestReport?.sizeInches ?? 0);
      return {
        ...roof,
        heightSource: heightProv.heightSource,
        heightIsEstimated: heightProv.heightIsEstimated,
        inHailSwath: true,
        matchType: 'swath-polygon',
        stormAssociationType: 'warning-polygon',
        maxHailInches: Number(maxHailInches.toFixed(2)),
        matchedEventLabel:
          bestReport && bestReport.sizeInches > bestSwath.maxHailInches && bestReportLabel
            ? bestReportLabel
            : bestSwath.label,
        matchedStormId: bestSwath.id,
        matchedStormSource: `IEM/NWS SBW (${bestSwath.wfo || 'NWS'} #${bestSwath.eventId})`,
        matchedStormBeginUtc: bestSwath.beginUtc,
        matchedStormEndUtc: bestSwath.endUtc,
        nearestReportMeters,
      };
    }

    if (bestReport) {
      return {
        ...roof,
        heightSource: heightProv.heightSource,
        heightIsEstimated: heightProv.heightIsEstimated,
        inHailSwath: true,
        matchType: 'report-radius',
        stormAssociationType: 'report-proximity',
        maxHailInches: Number(bestReport.sizeInches.toFixed(2)),
        matchedEventLabel: bestReportLabel,
        matchedStormId: bestReport.id,
        matchedStormSource: bestReport.provider === 'noaa-spc' ? 'NOAA SPC CSV' : `IEM/NWS LSR (${bestReport.source || 'NWS'})`,
        matchedStormBeginUtc: bestReport.validUtc,
        matchedStormEndUtc: bestReport.validUtc,
        nearestReportMeters,
      };
    }

    return {
      ...roof,
      heightSource: heightProv.heightSource,
      heightIsEstimated: heightProv.heightIsEstimated,
      inHailSwath: false,
      matchType: 'none',
      stormAssociationType: 'none',
      maxHailInches: null,
      matchedEventLabel: null,
      matchedStormId: null,
      matchedStormSource: null,
      matchedStormBeginUtc: null,
      matchedStormEndUtc: null,
      nearestReportMeters,
    };
  });

  classified.sort((a, b) => {
    if (a.inHailSwath !== b.inHailSwath) return a.inHailSwath ? -1 : 1;
    const hDiff = (b.maxHailInches ?? 0) - (a.maxHailInches ?? 0);
    if (Math.abs(hDiff) > 0.001) return hDiff;
    return b.areaSqMeters - a.areaSqMeters;
  });

  return classified;
}

/**
 * Strict, explicit roof queue selection:
 * - `'in-swath'`: ONLY roofs matched to a warning polygon or report radius.
 *   When 0 roofs match, returns an empty array `[]` (never falls back to all).
 * - `'all-loaded'`: explicitly queues all loaded footprints.
 * - `'single'`: queues only the specified active roof ID.
 */
export function selectRoofsForBatchQueue(
  loadedRoofs: readonly ClassifiedRoofFootprint[],
  mode: 'in-swath' | 'all-loaded' | 'single',
  activeRoofId?: string | null
): ClassifiedRoofFootprint[] {
  if (mode === 'in-swath') {
    return loadedRoofs.filter((r) => r.inHailSwath);
  }
  if (mode === 'single') {
    if (!activeRoofId) return [];
    const match = loadedRoofs.find((r) => r.id === activeRoofId);
    return match ? [match] : [];
  }
  return [...loadedRoofs];
}

/**
 * Computes a padded 3D Geo-Box specification auto-snapped to an OSM roof
 * footprint, using sampled Cesium ground/roof elevations when available and
 * explicitly tagging whether the height was measured or estimated.
 */
export function computeAutoSnappedGeoBoxForRoof(
  roof: Pick<
    OsmRoofFootprint,
    'name' | 'address' | 'bbox' | 'center' | 'estimatedHeightMeters' | 'heightMeters' | 'levels' | 'heightSource'
  >,
  sampledGroundMeters: number | null,
  sampledRoofPeakMeters?: number | null,
  paddingMeters = 1.8
): AutoSnappedGeoBoxSpec {
  const padM = Math.max(0.5, Math.min(15, paddingMeters));
  const cosLat = Math.max(0.2, Math.cos(roof.center.lat * DEG_TO_RAD));
  const padLat = padM / 111_132.92;
  const padLon = padM / (111_412.84 * cosLat);

  let south = roof.bbox.south - padLat;
  let north = roof.bbox.north + padLat;
  let west = roof.bbox.west - padLon;
  let east = roof.bbox.east + padLon;

  // Enforce a sensible minimum 8m span so tiny footprints still frame cleanly
  const minSpanLat = 8 / 111_132.92;
  const minSpanLon = 8 / (111_412.84 * cosLat);
  if (north - south < minSpanLat) {
    const mid = (south + north) * 0.5;
    south = mid - minSpanLat * 0.5;
    north = mid + minSpanLat * 0.5;
  }
  if (east - west < minSpanLon) {
    const mid = (west + east) * 0.5;
    west = mid - minSpanLon * 0.5;
    east = mid + minSpanLon * 0.5;
  }

  const baseMeters =
    sampledGroundMeters !== null && Number.isFinite(sampledGroundMeters)
      ? Number(sampledGroundMeters.toFixed(2))
      : 0;

  const osmProv = inferRoofHeightProvenance(roof);
  let heightMeters = Math.max(6, Math.min(250, Math.round(roof.estimatedHeightMeters || 10)));
  let heightSource: BuildingHeightSource = osmProv.heightSource;
  let heightIsEstimated = osmProv.heightIsEstimated;

  if (
    sampledGroundMeters !== null &&
    sampledRoofPeakMeters !== null &&
    sampledRoofPeakMeters !== undefined &&
    Number.isFinite(sampledGroundMeters) &&
    Number.isFinite(sampledRoofPeakMeters)
  ) {
    const measuredDelta = sampledRoofPeakMeters - sampledGroundMeters;
    if (measuredDelta >= 2.5 && measuredDelta <= 300) {
      // Add 2.5 m roof headroom above sampled ridge/parapet for crisp orbit clearance
      heightMeters = Math.max(6, Math.min(300, Math.ceil(measuredDelta + 2.5)));
      heightSource = 'scene-3d-sampled';
      heightIsEstimated = false;
    }
  }

  const cleanName = (roof.name || roof.address || 'Roof Target').trim().slice(0, 64);

  return {
    name: cleanName,
    south: Number(south.toFixed(7)),
    north: Number(north.toFixed(7)),
    west: Number(west.toFixed(7)),
    east: Number(east.toFixed(7)),
    surfaceBaseMeters: baseMeters,
    baseOffsetMeters: 0,
    heightMeters,
    heightSource,
    heightIsEstimated,
    visible: true,
  };
}

/**
 * Clamps a requested viewport bbox around a center point so Overpass queries
 * stay within a fast, reliable neighborhood box (~1.0 km × 1.0 km default,
 * max ~1.8 km per axis to prevent Overpass 504 timeouts).
 */
export function clampRoofQueryBBox(
  centerLat: number,
  centerLon: number,
  rawBbox?: HailGeoBBox | null,
  maxHalfSpanDeg = 0.003
): HailGeoBBox {
  const cap = Math.max(0.0008, Math.min(0.0085, maxHalfSpanDeg));
  if (!rawBbox) {
    return {
      south: Number((centerLat - cap * 0.7).toFixed(6)),
      north: Number((centerLat + cap * 0.7).toFixed(6)),
      west: Number((centerLon - cap * 0.85).toFixed(6)),
      east: Number((centerLon + cap * 0.85).toFixed(6)),
    };
  }
  const latHalf = Math.min(cap, Math.max(0.001, (rawBbox.north - rawBbox.south) * 0.5));
  const lonHalf = Math.min(cap * 1.15, Math.max(0.0012, (rawBbox.east - rawBbox.west) * 0.5));
  return {
    south: Number((centerLat - latHalf).toFixed(6)),
    north: Number((centerLat + latHalf).toFixed(6)),
    west: Number((centerLon - lonHalf).toFixed(6)),
    east: Number((centerLon + lonHalf).toFixed(6)),
  };
}

export interface RoofQueueExportStormContext {
  startDate?: string;
  endDate?: string;
  beforeDate?: string;
  afterDate?: string;
  minHailInches?: number;
  selectedStormId?: string | null;
  selectedStormSource?: string | null;
  selectedStormBeginUtc?: string | null;
  selectedStormEndUtc?: string | null;
  selectedStormLabel?: string | null;
  sources?: string[];
  snappedGeoBoxByRoofId?: Record<string, AutoSnappedGeoBoxSpec>;
}

/**
 * Exports a selected roof target queue + storm provenance + planned survey dates
 * as a clean GeoJSON FeatureCollection with guaranteed closed `[lon, lat]` rings.
 */
export function buildRoofTargetQueueGeoJson(
  roofs: readonly ClassifiedRoofFootprint[],
  stormContext?: RoofQueueExportStormContext
): Record<string, unknown> {
  return {
    type: 'FeatureCollection',
    properties: {
      schema: 'nodrone-hail-roof-queue/1.1',
      exportedAt: new Date().toISOString(),
      roofCount: roofs.length,
      plannedSurveyDates: {
        preStorm: stormContext?.beforeDate ?? null,
        postStorm: stormContext?.afterDate ?? null,
      },
      stormWindow: stormContext
        ? {
            startDate: stormContext.startDate ?? null,
            endDate: stormContext.endDate ?? null,
            recommendedBeforeDate: stormContext.beforeDate ?? null,
            recommendedAfterDate: stormContext.afterDate ?? null,
            minHailInches: stormContext.minHailInches ?? null,
            sources: stormContext.sources ?? [],
            selectedStorm: stormContext.selectedStormId
              ? {
                  id: stormContext.selectedStormId,
                  source: stormContext.selectedStormSource ?? null,
                  label: stormContext.selectedStormLabel ?? null,
                  beginUtc: stormContext.selectedStormBeginUtc ?? null,
                  endUtc: stormContext.selectedStormEndUtc ?? null,
                }
              : null,
          }
        : null,
    },
    features: roofs.map((r, idx) => {
      const closedRing = ensureClosedLonLatRing(r.ring);
      const heightProv = inferRoofHeightProvenance(r);
      const autoGeoBox =
        stormContext?.snappedGeoBoxByRoofId?.[r.id] ?? computeAutoSnappedGeoBoxForRoof(r, null);

      return {
        type: 'Feature',
        id: r.id,
        properties: {
          queueIndex: idx + 1,
          osmId: r.osmId,
          name: r.name,
          address: r.address || null,
          buildingType: r.buildingType,
          areaSqMeters: r.areaSqMeters,
          levels: r.levels,
          osmHeightMeters: r.heightMeters,
          estimatedHeightMeters: r.estimatedHeightMeters,
          heightSource: autoGeoBox.heightSource ?? heightProv.heightSource,
          heightIsEstimated: autoGeoBox.heightIsEstimated ?? heightProv.heightIsEstimated,
          inHailSwath: r.inHailSwath,
          matchType: r.matchType,
          stormAssociationType: r.stormAssociationType,
          maxHailInches: r.maxHailInches,
          matchedEventLabel: r.matchedEventLabel,
          matchedStormId: r.matchedStormId,
          matchedStormSource: r.matchedStormSource,
          matchedStormBeginUtc: r.matchedStormBeginUtc,
          matchedStormEndUtc: r.matchedStormEndUtc,
          nearestReportMeters: r.nearestReportMeters,
          footprintBbox: r.bbox,
          plannedSurveyDates: {
            preStorm: stormContext?.beforeDate ?? null,
            postStorm: stormContext?.afterDate ?? null,
          },
          autoGeoBox,
        },
        geometry: {
          type: 'Polygon',
          coordinates: [closedRing],
        },
      };
    }),
  };
}
