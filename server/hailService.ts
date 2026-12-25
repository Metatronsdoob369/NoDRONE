/**
 * Server-side Hail Swath (NOAA SPC / IEM LSR & SBW / NEXRAD / MRMS) and
 * OpenStreetMap Building Footprint (Overpass) Proxy Service for NoDRONE.
 *
 * Security & Reliability:
 * - All upstream hostnames are hardcoded allowlisted public GIS services.
 * - All query parameters (dates, hail sizes, tile coords, bounding boxes) are
 *   strictly validated and clamped before any outbound request.
 * - Multi-mirror Overpass failover + bounded in-memory TTL caches prevent
 *   browser CORS failures and reduce upstream load.
 */

import {
  computeBBoxGroundMetrics,
  isStrictIsoDate,
  MRMS_PRODUCT_SPECS,
  resolveMrmsTimestampForProduct,
  type BuildingHeightSource,
  type MrmsProductKey,
  type MrmsProductTimestampInfo,
} from '../src/hailSwath.ts';

export interface HailBBox {
  west: number;
  south: number;
  east: number;
  north: number;
}

export type StormHazardFilter = 'all' | 'hail' | 'wind';

export interface ServerHailReport {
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

export interface ServerHailSwathPolygon {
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
  /** Array of outer polygon rings, each an array of `[lon, lat]` coordinates */
  rings: Array<Array<[number, number]>>;
  bbox: HailBBox;
  center: { lat: number; lon: number };
}

export interface ServerLiveHailCell {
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

export interface ServerHailSwathResponse {
  startDate: string;
  endDate: string;
  minHailInches: number;
  minWindMph?: number;
  hazard?: StormHazardFilter;
  bbox: HailBBox | null;
  reports: ServerHailReport[];
  swaths: ServerHailSwathPolygon[];
  liveCells: ServerLiveHailCell[];
  recommendedBeforeDate: string;
  recommendedAfterDate: string;
  mrmsRequestedUtc: string;
  mrmsRecommendedTimestamp: string;
  mrmsTimestamps: Record<MrmsProductKey, MrmsProductTimestampInfo>;
  fetchedAt: string;
  sources: string[];
}

export interface ServerOsmRoofFootprint {
  id: string;
  osmId: number;
  name: string;
  address: string;
  buildingType: string;
  levels: number | null;
  heightMeters: number | null;
  estimatedHeightMeters: number;
  heightSource: BuildingHeightSource;
  heightIsEstimated: boolean;
  /** Closed outer ring of `[lon, lat]` coordinates */
  ring: Array<[number, number]>;
  bbox: HailBBox;
  center: { lat: number; lon: number };
  areaSqMeters: number;
}

export interface ServerOsmBuildingsResponse {
  bbox: HailBBox;
  queriedAreaSqKm: number;
  queriedWidthMeters: number;
  queriedHeightMeters: number;
  roofs: ServerOsmRoofFootprint[];
  loadedCount: number;
  totalWaysReturned: number;
  capLimit: number;
  truncated: boolean;
  mirror: string;
  attempts: Array<{ mirror: string; status: string; durationMs: number }>;
  durationMs: number;
  fetchedAt: string;
}

export type MrmsSwathLayer = MrmsProductKey;

export const ALLOWED_MRMS_LAYERS = new Set<MrmsSwathLayer>(['mrms_lcref', 'mrms_p24h']);

const UPSTREAM_USER_AGENT = 'NoDRONE-Geospatial/2.4 (https://nodrone.app)';
const UPSTREAM_TIMEOUT_MS = 12_000;
const OVERPASS_QL_TIMEOUT_SEC = 10;
const OVERPASS_HTTP_TIMEOUT_MS = 14_500;
const OVERPASS_MAXSIZE_BYTES = 8 * 1024 * 1024;
const HAIL_CACHE_TTL_MS = 5 * 60 * 1000;
const OSM_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_CACHE_ENTRIES = 80;
const MAX_OSM_BBOX_SPAN_DEG = 0.018; // ~2.0 km max per axis to keep Overpass fast & prevent 504 timeouts
const MAX_ROOFS_RETURNED = 350;

const OVERPASS_MIRRORS = [
  'https://overpass-api.de/api/interpreter',
  'https://lz4.overpass-api.de/api/interpreter',
  'https://z.overpass-api.de/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
] as const;

const TRANSPARENT_PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64'
);

const hailCache = new Map<string, { ts: number; data: ServerHailSwathResponse }>();
const osmCache = new Map<string, { ts: number; data: ServerOsmBuildingsResponse }>();

function setBoundedCache<T>(map: Map<string, { ts: number; data: T }>, key: string, data: T): void {
  if (map.size >= MAX_CACHE_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest) map.delete(oldest);
  }
  map.set(key, { ts: Date.now(), data });
}

export function isValidIsoDate(s: string): boolean {
  return isStrictIsoDate(s);
}

export function shiftIsoDate(isoDate: string, deltaDays: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

function clampDaysRange(startDate: string, endDate: string): { startDate: string; endDate: string } {
  const sMs = new Date(`${startDate}T00:00:00Z`).getTime();
  const eMs = new Date(`${endDate}T00:00:00Z`).getTime();
  if (eMs < sMs) {
    return { startDate: endDate, endDate: startDate };
  }
  const maxSpanMs = 14 * 24 * 60 * 60 * 1000; // cap to 14 days per query to keep IEM responses fast
  if (eMs - sMs > maxSpanMs) {
    const clampedEnd = new Date(sMs + maxSpanMs).toISOString().slice(0, 10);
    return { startDate, endDate: clampedEnd };
  }
  return { startDate, endDate };
}

function sanitizeText(val: unknown, maxLen = 180): string {
  if (val === null || val === undefined) return '';
  return String(val)
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function pointInBBox(lat: number, lon: number, bbox: HailBBox | null): boolean {
  if (!bbox) return true;
  return lat >= bbox.south && lat <= bbox.north && lon >= bbox.west && lon <= bbox.east;
}

function bboxesIntersect(a: HailBBox, b: HailBBox): boolean {
  return !(a.east < b.west || a.west > b.east || a.north < b.south || a.south > b.north);
}

function computeRingsBBoxAndCenter(rings: Array<Array<[number, number]>>): {
  bbox: HailBBox;
  center: { lat: number; lon: number };
} {
  let west = Infinity;
  let east = -Infinity;
  let south = Infinity;
  let north = -Infinity;
  let sumLon = 0;
  let sumLat = 0;
  let count = 0;
  for (const ring of rings) {
    for (const [lon, lat] of ring) {
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
      if (lon < west) west = lon;
      if (lon > east) east = lon;
      if (lat < south) south = lat;
      if (lat > north) north = lat;
      sumLon += lon;
      sumLat += lat;
      count++;
    }
  }
  if (count === 0) {
    return {
      bbox: { west: 0, south: 0, east: 0, north: 0 },
      center: { lat: 0, lon: 0 },
    };
  }
  return {
    bbox: { west, south, east, north },
    center: { lat: sumLat / count, lon: sumLon / count },
  };
}

function extractOuterRingsFromGeoJson(geometry: any): Array<Array<[number, number]>> {
  if (!geometry || !geometry.type || !Array.isArray(geometry.coordinates)) return [];
  const toCleanRing = (raw: any): Array<[number, number]> => {
    if (!Array.isArray(raw)) return [];
    const pts: Array<[number, number]> = [];
    for (const p of raw) {
      if (Array.isArray(p) && p.length >= 2) {
        const lon = Number(p[0]);
        const lat = Number(p[1]);
        if (Number.isFinite(lon) && Number.isFinite(lat) && Math.abs(lat) <= 90 && Math.abs(lon) <= 180) {
          pts.push([lon, lat]);
        }
      }
    }
    return pts.length >= 3 ? pts : [];
  };

  if (geometry.type === 'Polygon') {
    const outer = toCleanRing(geometry.coordinates[0]);
    return outer.length >= 3 ? [outer] : [];
  }
  if (geometry.type === 'MultiPolygon') {
    const out: Array<Array<[number, number]>> = [];
    for (const poly of geometry.coordinates) {
      if (Array.isArray(poly) && poly.length > 0) {
        const outer = toCleanRing(poly[0]);
        if (outer.length >= 3) out.push(outer);
      }
    }
    return out;
  }
  return [];
}

async function fetchJsonWithTimeout(url: string, timeoutMs = UPSTREAM_TIMEOUT_MS): Promise<any> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      headers: { 'User-Agent': UPSTREAM_USER_AGENT },
      signal: ctrl.signal,
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return await resp.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchTextWithTimeout(url: string, timeoutMs = UPSTREAM_TIMEOUT_MS): Promise<string> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      headers: { 'User-Agent': UPSTREAM_USER_AGENT },
      signal: ctrl.signal,
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return await resp.text();
  } finally {
    clearTimeout(timer);
  }
}

function parseSpcHailCsv(
  csvText: string,
  isoDate: string,
  minHailInches: number,
  bbox: HailBBox | null
): ServerHailReport[] {
  const lines = csvText.split(/\r?\n/);
  const out: ServerHailReport[] = [];
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    // Format: Time,Size,Location,County,State,Lat,Lon,Comments
    const parts = line.split(',');
    if (parts.length < 7) continue;
    const hhmm = parts[0].trim().padStart(4, '0');
    const sizeHundredths = Number(parts[1]);
    const sizeInches = Number.isFinite(sizeHundredths) ? Number((sizeHundredths / 100).toFixed(2)) : 0;
    const location = sanitizeText(parts[2], 80);
    const county = sanitizeText(parts[3], 60);
    const state = sanitizeText(parts[4], 12);
    const lat = Number(parts[5]);
    const lon = Number(parts[6]);
    const comments = sanitizeText(parts.slice(7).join(','), 200);

    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    if (sizeInches < minHailInches) continue;
    if (!pointInBBox(lat, lon, bbox)) continue;

    const hh = hhmm.slice(0, 2);
    const mm = hhmm.slice(2, 4);
    const validUtc = `${isoDate}T${hh}:${mm}:00Z`;
    out.push({
      id: `spc-${isoDate}-${i}`,
      lat,
      lon,
      sizeInches,
      validUtc,
      city: location,
      county,
      state,
      wfo: '',
      source: 'NOAA SPC',
      remark: comments,
      provider: 'noaa-spc',
    });
  }
  return out;
}

function buildProductTimestampInfo(product: MrmsProductKey, peakUtc: string): MrmsProductTimestampInfo {
  const res = resolveMrmsTimestampForProduct(product, peakUtc);
  return {
    requestedUtc: res.requestedUtc || peakUtc,
    resolvedUtc: res.resolvedUtc || peakUtc,
    resolvedTimestamp12: res.resolvedTimestamp12 || 'live',
    snapped: res.snapped,
    archiveEligible: res.archiveEligible,
    unavailableReason: res.unavailableReason,
  };
}

/**
 * Fetches live & historical NOAA/IEM hail reports, NWS severe hail warning
 * swath polygons, and optional live NEXRAD hail storm cells.
 */
export async function fetchHailSwathData(params: {
  startDate: string;
  endDate: string;
  minHailInches: number;
  minWindMph?: number;
  hazard?: StormHazardFilter;
  bbox: HailBBox | null;
  includeLiveNexrad?: boolean;
}): Promise<ServerHailSwathResponse> {
  const clamped = clampDaysRange(params.startDate, params.endDate);
  const minHailInches = Math.max(0.25, Math.min(6.0, Number.isFinite(params.minHailInches) ? params.minHailInches : 1.0));
  const minWindMph = Math.max(40, Math.min(150, Number.isFinite(params.minWindMph) ? Number(params.minWindMph) : 58));
  const hazard: StormHazardFilter =
    params.hazard === 'all' || params.hazard === 'wind' || params.hazard === 'hail' ? params.hazard : 'hail';
  const wantHail = hazard === 'all' || hazard === 'hail';
  const wantWind = hazard === 'all' || hazard === 'wind';

  const bboxKey = params.bbox
    ? `${params.bbox.west.toFixed(2)},${params.bbox.south.toFixed(2)},${params.bbox.east.toFixed(2)},${params.bbox.north.toFixed(2)}`
    : 'conus';
  const cacheKey = `${clamped.startDate}|${clamped.endDate}|${hazard}|${minHailInches.toFixed(2)}|${minWindMph}|${bboxKey}|${params.includeLiveNexrad ? 1 : 0}`;

  const cached = hailCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < HAIL_CACHE_TTL_MS) {
    return cached.data;
  }

  const sts = `${clamped.startDate}T00:00Z`;
  const ets = `${clamped.endDate}T23:59Z`;
  const sources: string[] = [];

  const lsrUrl = `https://mesonet.agron.iastate.edu/geojson/lsr.geojson?sts=${encodeURIComponent(sts)}&ets=${encodeURIComponent(ets)}`;
  const sbwUrl = `https://mesonet.agron.iastate.edu/geojson/sbw.geojson?sts=${encodeURIComponent(sts)}&ets=${encodeURIComponent(ets)}`;

  const [lsrRes, sbwRes, nexradRes] = await Promise.allSettled([
    fetchJsonWithTimeout(lsrUrl, UPSTREAM_TIMEOUT_MS),
    fetchJsonWithTimeout(sbwUrl, UPSTREAM_TIMEOUT_MS),
    params.includeLiveNexrad
      ? fetchJsonWithTimeout('https://mesonet.agron.iastate.edu/geojson/nexrad_attr.geojson', 7000)
      : Promise.resolve(null),
  ]);

  const reports: ServerHailReport[] = [];
  if (lsrRes.status === 'fulfilled' && Array.isArray(lsrRes.value?.features)) {
    sources.push('IEM/NWS LSR');
    for (let i = 0; i < lsrRes.value.features.length; i++) {
      const f = lsrRes.value.features[i];
      const props = f?.properties || {};
      const typeCode = String(props.type || '').toUpperCase();
      const typeText = String(props.typetext || '').toUpperCase();

      const isHail = typeCode === 'H' || typeText.includes('HAIL');
      const isTornado = typeCode === 'T' || typeText.includes('TORNADO');
      const isWindDamage = typeCode === 'D' || typeText.includes('TSTM WND DMG');
      const isWindGust = typeCode === 'G' || typeText.includes('TSTM WND GST') || typeText.includes('HIGH WIND');

      const lat = Number(props.lat ?? f?.geometry?.coordinates?.[1]);
      const lon = Number(props.lon ?? f?.geometry?.coordinates?.[0]);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      if (!pointInBBox(lat, lon, params.bbox)) continue;

      if (isHail && wantHail) {
        const sizeInches = Number(props.magf ?? props.magnitude ?? 0);
        if (!Number.isFinite(sizeInches) || sizeInches < minHailInches) continue;
        reports.push({
          id: `lsr-${sanitizeText(props.product_id || i, 48)}-${i}`,
          lat,
          lon,
          sizeInches: Number(sizeInches.toFixed(2)),
          windMph: null,
          hazardType: 'hail',
          validUtc: sanitizeText(props.valid || `${clamped.startDate}T12:00:00Z`, 40),
          city: sanitizeText(props.city, 80),
          county: sanitizeText(props.county, 60),
          state: sanitizeText(props.state || props.st, 12),
          wfo: sanitizeText(props.wfo, 12),
          source: sanitizeText(props.source || 'NWS', 48),
          remark: sanitizeText(props.remark, 220),
          provider: 'iem-lsr',
        });
      } else if ((isWindDamage || isWindGust || isTornado) && wantWind) {
        const rawMag = Number(props.magf ?? props.magnitude ?? NaN);
        const windMph = Number.isFinite(rawMag) && rawMag > 0 ? Math.round(rawMag) : isTornado ? 95 : isWindDamage ? 60 : null;
        if (!isTornado && !isWindDamage && (windMph === null || windMph < minWindMph)) continue;
        reports.push({
          id: `lsr-w-${sanitizeText(props.product_id || i, 48)}-${i}`,
          lat,
          lon,
          sizeInches: 0,
          windMph,
          hazardType: isTornado ? 'tornado' : 'wind',
          validUtc: sanitizeText(props.valid || `${clamped.startDate}T12:00:00Z`, 40),
          city: sanitizeText(props.city, 80),
          county: sanitizeText(props.county, 60),
          state: sanitizeText(props.state || props.st, 12),
          wfo: sanitizeText(props.wfo, 12),
          source: sanitizeText(props.source || (isTornado ? 'NWS Tornado' : 'NWS Wind'), 48),
          remark: sanitizeText(props.remark || (isWindDamage ? 'Thunderstorm Wind Damage' : ''), 220),
          provider: 'iem-lsr',
        });
      }
    }
  }

  // Fallback / enrichment from NOAA SPC daily CSV if IEM LSR returned 0 hail reports
  if (reports.length === 0 && wantHail) {
    const startDt = new Date(`${clamped.startDate}T00:00:00Z`);
    const endDt = new Date(`${clamped.endDate}T00:00:00Z`);
    const daySpan = Math.min(4, Math.max(0, Math.round((endDt.getTime() - startDt.getTime()) / 86_400_000)));
    const spcPromises: Array<Promise<ServerHailReport[]>> = [];
    for (let d = 0; d <= daySpan; d++) {
      const iso = shiftIsoDate(clamped.startDate, d);
      const yymmdd = iso.slice(2, 4) + iso.slice(5, 7) + iso.slice(8, 10);
      const spcUrl = `https://www.spc.noaa.gov/climo/reports/${yymmdd}_rpts_hail.csv`;
      spcPromises.push(
        fetchTextWithTimeout(spcUrl, 6000)
          .then((csv) => parseSpcHailCsv(csv, iso, minHailInches, params.bbox).map((r) => ({ ...r, hazardType: 'hail' as const, windMph: null })))
          .catch(() => [])
      );
    }
    const spcResults = await Promise.all(spcPromises);
    let addedSpc = 0;
    for (const list of spcResults) {
      for (const item of list) {
        reports.push(item);
        addedSpc++;
      }
    }
    if (addedSpc > 0) sources.push('NOAA SPC CSV');
  }

  // Sort by severity (largest hail or highest wind/tornado), then most recent; cap to 550
  const severityScore = (r: ServerHailReport): number => {
    if (r.hazardType === 'tornado') return 1000 + (r.windMph || 95);
    if (r.hazardType === 'wind') return (r.windMph || 60) * 1.1;
    return r.sizeInches * 45;
  };
  reports.sort((a, b) => severityScore(b) - severityScore(a) || b.validUtc.localeCompare(a.validUtc));
  const cappedReports = reports.slice(0, 550);

  const swaths: ServerHailSwathPolygon[] = [];
  if (sbwRes.status === 'fulfilled' && Array.isArray(sbwRes.value?.features)) {
    sources.push('IEM/NWS SBW');
    const seenSwathKey = new Set<string>();
    for (let i = 0; i < sbwRes.value.features.length; i++) {
      const f = sbwRes.value.features[i];
      const props = f?.properties || {};
      const phen = String(props.phenomena || '').toUpperCase();
      if (phen !== 'SV' && phen !== 'TO') continue;

      const maxHail = Number(props.max_hailtag ?? props.hailtag ?? 0);
      const hailTag = Number(props.hailtag ?? props.max_hailtag ?? 0);
      const effectiveHail = Math.max(
        Number.isFinite(maxHail) ? maxHail : 0,
        Number.isFinite(hailTag) ? hailTag : 0
      );
      const windTagRaw = Number(props.max_windtag ?? props.windtag);
      const windTagMph = Number.isFinite(windTagRaw) && windTagRaw > 0 ? Math.round(windTagRaw) : phen === 'TO' ? 95 : null;

      const matchesHail = wantHail && effectiveHail >= minHailInches;
      const matchesWind = wantWind && ((windTagMph !== null && windTagMph >= minWindMph) || phen === 'TO');
      if (!matchesHail && !matchesWind) continue;

      const rings = extractOuterRingsFromGeoJson(f?.geometry);
      if (rings.length === 0) continue;

      const { bbox, center } = computeRingsBBoxAndCenter(rings);
      if (params.bbox && !bboxesIntersect(bbox, params.bbox)) continue;

      const wfo = sanitizeText(props.wfo, 10);
      const eventId = sanitizeText(props.eventid ?? i, 20);
      const beginUtc = sanitizeText(props.polygon_begin || props.issue || `${clamped.startDate}T12:00:00Z`, 40);
      const endUtc = sanitizeText(props.polygon_end || props.expire || beginUtc, 40);
      const dedupKey = `${wfo}-${phen}-${eventId}-${beginUtc}`;
      if (seenSwathKey.has(dedupKey)) continue;
      seenSwathKey.add(dedupKey);

      const swathHazard: 'hail' | 'wind' | 'both' =
        effectiveHail >= minHailInches && (windTagMph !== null && windTagMph >= minWindMph || phen === 'TO')
          ? 'both'
          : effectiveHail >= minHailInches
            ? 'hail'
            : 'wind';

      const tagParts: string[] = [];
      if (effectiveHail >= 0.75) tagParts.push(`${effectiveHail.toFixed(2)}" Hail`);
      if (phen === 'TO') tagParts.push('Tornado');
      else if (windTagMph !== null && windTagMph >= 50) tagParts.push(`${windTagMph}mph Wind`);

      swaths.push({
        id: `sbw-${dedupKey}`,
        wfo,
        eventId,
        maxHailInches: Number(effectiveHail.toFixed(2)),
        hailTagInches: Number((Number.isFinite(hailTag) ? hailTag : effectiveHail).toFixed(2)),
        windTagMph,
        hazardType: swathHazard,
        beginUtc,
        endUtc,
        label: `${wfo || 'NWS'} ${tagParts.join(' · ') || 'Severe'} Swath (#${eventId})`,
        rings,
        bbox,
        center,
      });
    }
  }

  const swathScore = (s: ServerHailSwathPolygon): number => s.maxHailInches * 45 + (s.windTagMph || 0);
  swaths.sort((a, b) => swathScore(b) - swathScore(a) || b.beginUtc.localeCompare(a.beginUtc));
  const cappedSwaths = swaths.slice(0, 220);

  const liveCells: ServerLiveHailCell[] = [];
  if (nexradRes.status === 'fulfilled' && Array.isArray(nexradRes.value?.features)) {
    sources.push('IEM NEXRAD Hail');
    for (let i = 0; i < nexradRes.value.features.length; i++) {
      const f = nexradRes.value.features[i];
      const props = f?.properties || {};
      const maxSize = Number(props.max_size ?? 0);
      const posh = Number(props.posh ?? 0);
      const poh = Number(props.poh ?? 0);
      if (maxSize < 0.5 && posh < 30) continue;

      const coords = f?.geometry?.coordinates;
      const lon = Number(coords?.[0]);
      const lat = Number(coords?.[1]);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      if (!pointInBBox(lat, lon, params.bbox)) continue;

      liveCells.push({
        id: `nexrad-${sanitizeText(props.nexrad, 8)}-${sanitizeText(props.storm_id, 12)}-${i}`,
        nexrad: sanitizeText(props.nexrad, 12),
        stormId: sanitizeText(props.storm_id, 16),
        lat,
        lon,
        maxSizeInches: Number(maxSize.toFixed(2)),
        poshPct: Math.round(posh),
        pohPct: Math.round(poh),
        maxDbz: Math.round(Number(props.max_dbz ?? 0)),
        vil: Math.round(Number(props.vil ?? 0)),
        validUtc: sanitizeText(props.valid, 40),
      });
    }
    liveCells.sort((a, b) => b.maxSizeInches - a.maxSizeInches || b.poshPct - a.poshPct);
  }

  // Derive recommended Before/After dates & best MRMS archive timestamp from the peak storm event
  const allUtcTimes: string[] = [
    ...cappedReports.map((r) => r.validUtc),
    ...cappedSwaths.map((s) => s.beginUtc),
  ].filter((t) => !Number.isNaN(new Date(t).getTime()));

  let earliestDate = clamped.startDate;
  let latestDate = clamped.endDate;
  let peakUtc = `${clamped.endDate}T21:00:00Z`;

  if (allUtcTimes.length > 0) {
    allUtcTimes.sort();
    earliestDate = allUtcTimes[0].slice(0, 10);
    latestDate = allUtcTimes[allUtcTimes.length - 1].slice(0, 10);
    peakUtc = cappedSwaths[0]?.beginUtc || cappedReports[0]?.validUtc || allUtcTimes[0];
  }

  const mrmsLcrefInfo = buildProductTimestampInfo('mrms_lcref', peakUtc);
  const mrmsP24hInfo = buildProductTimestampInfo('mrms_p24h', peakUtc);

  const response: ServerHailSwathResponse = {
    startDate: clamped.startDate,
    endDate: clamped.endDate,
    minHailInches,
    minWindMph,
    hazard,
    bbox: params.bbox,
    reports: cappedReports,
    swaths: cappedSwaths,
    liveCells: liveCells.slice(0, 150),
    recommendedBeforeDate: shiftIsoDate(earliestDate, -1),
    recommendedAfterDate: shiftIsoDate(latestDate, 1),
    mrmsRequestedUtc: mrmsLcrefInfo.requestedUtc,
    mrmsRecommendedTimestamp: mrmsLcrefInfo.resolvedTimestamp12,
    mrmsTimestamps: {
      mrms_lcref: mrmsLcrefInfo,
      mrms_p24h: mrmsP24hInfo,
    },
    fetchedAt: new Date().toISOString(),
    sources,
  };

  setBoundedCache(hailCache, cacheKey, response);
  return response;
}

export interface MrmsTileProxyResult {
  statusCode: number;
  buffer: Buffer;
  contentType: string;
  isPlaceholder: boolean;
  product: MrmsSwathLayer;
  requestedUtc: string | null;
  resolvedUtc: string | null;
  resolvedTimestamp12: string | null;
  snapped: boolean;
  tmsLayer: string | null;
  upstreamStatus: number | null;
  unavailableReason: string | null;
}

/**
 * Proxies IEM MRMS raster PNG tiles (`mrms_lcref` lowest-elevation composite
 * reflectivity in dBZ on 2-min even-minute archive cadence, or `mrms_p24h`
 * 24-hour accumulated precipitation in mm on top-of-hour `:00` UTC cadence).
 */
export async function fetchMrmsSwathTile(
  layer: MrmsSwathLayer,
  z: number,
  x: number,
  y: number,
  timestampParam?: string | null
): Promise<MrmsTileProxyResult> {
  const resolved = resolveMrmsTimestampForProduct(layer, timestampParam);

  if (!resolved.valid) {
    return {
      statusCode: 400,
      buffer: TRANSPARENT_PNG_1X1,
      contentType: 'image/png',
      isPlaceholder: true,
      product: layer,
      requestedUtc: resolved.requestedUtc,
      resolvedUtc: resolved.resolvedUtc,
      resolvedTimestamp12: resolved.resolvedTimestamp12,
      snapped: false,
      tmsLayer: null,
      upstreamStatus: null,
      unavailableReason: resolved.unavailableReason || 'Invalid MRMS timestamp.',
    };
  }

  if (!resolved.archiveEligible || !resolved.tmsLayer) {
    return {
      statusCode: 200,
      buffer: TRANSPARENT_PNG_1X1,
      contentType: 'image/png',
      isPlaceholder: true,
      product: layer,
      requestedUtc: resolved.requestedUtc,
      resolvedUtc: resolved.resolvedUtc,
      resolvedTimestamp12: resolved.resolvedTimestamp12,
      snapped: resolved.snapped,
      tmsLayer: resolved.tmsLayer,
      upstreamStatus: null,
      unavailableReason: resolved.unavailableReason || 'Timestamp outside IEM MRMS archive window.',
    };
  }

  const tileUrl = `https://mesonet.agron.iastate.edu/cache/tile.py/1.0.0/${resolved.tmsLayer}/${z}/${x}/${y}.png`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const resp = await fetch(tileUrl, {
      headers: { 'User-Agent': UPSTREAM_USER_AGENT },
      signal: ctrl.signal,
    });
    if (!resp.ok) {
      return {
        statusCode: 200,
        buffer: TRANSPARENT_PNG_1X1,
        contentType: 'image/png',
        isPlaceholder: true,
        product: layer,
        requestedUtc: resolved.requestedUtc,
        resolvedUtc: resolved.resolvedUtc,
        resolvedTimestamp12: resolved.resolvedTimestamp12,
        snapped: resolved.snapped,
        tmsLayer: resolved.tmsLayer,
        upstreamStatus: resp.status,
        unavailableReason: `IEM MRMS archive returned HTTP ${resp.status} for ${resolved.tmsLayer}.`,
      };
    }
    const contentType = resp.headers.get('content-type') || 'image/png';
    if (!contentType.includes('image/')) {
      return {
        statusCode: 200,
        buffer: TRANSPARENT_PNG_1X1,
        contentType: 'image/png',
        isPlaceholder: true,
        product: layer,
        requestedUtc: resolved.requestedUtc,
        resolvedUtc: resolved.resolvedUtc,
        resolvedTimestamp12: resolved.resolvedTimestamp12,
        snapped: resolved.snapped,
        tmsLayer: resolved.tmsLayer,
        upstreamStatus: resp.status,
        unavailableReason: `IEM MRMS did not return image data (${contentType}).`,
      };
    }
    const arr = await resp.arrayBuffer();
    return {
      statusCode: 200,
      buffer: Buffer.from(arr),
      contentType,
      isPlaceholder: false,
      product: layer,
      requestedUtc: resolved.requestedUtc,
      resolvedUtc: resolved.resolvedUtc,
      resolvedTimestamp12: resolved.resolvedTimestamp12,
      snapped: resolved.snapped,
      tmsLayer: resolved.tmsLayer,
      upstreamStatus: resp.status,
      unavailableReason: null,
    };
  } catch (err: any) {
    return {
      statusCode: 200,
      buffer: TRANSPARENT_PNG_1X1,
      contentType: 'image/png',
      isPlaceholder: true,
      product: layer,
      requestedUtc: resolved.requestedUtc,
      resolvedUtc: resolved.resolvedUtc,
      resolvedTimestamp12: resolved.resolvedTimestamp12,
      snapped: resolved.snapped,
      tmsLayer: resolved.tmsLayer,
      upstreamStatus: null,
      unavailableReason:
        err?.name === 'AbortError'
          ? 'IEM MRMS tile server timed out.'
          : `IEM MRMS tile request failed (${err?.message || 'network error'}).`,
    };
  } finally {
    clearTimeout(timer);
  }
}

function latLonToWebMercatorTile(lat: number, lon: number, zoom: number): { z: number; x: number; y: number } {
  const clampedLat = Math.max(-85, Math.min(85, lat));
  const clampedLon = Math.max(-180, Math.min(180, lon));
  const n = Math.pow(2, zoom);
  const x = Math.max(0, Math.min(n - 1, Math.floor(((clampedLon + 180) / 360) * n)));
  const latRad = (clampedLat * Math.PI) / 180;
  const y = Math.max(
    0,
    Math.min(
      n - 1,
      Math.floor(((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n)
    )
  );
  return { z: zoom, x, y };
}

/**
 * Probes an actual CONUS tile for the requested MRMS product & timestamp so the
 * UI can explicitly display availability, requested vs actual data timestamps,
 * and missing-imagery warnings instead of silently rendering transparent tiles.
 */
export async function checkMrmsProductAvailability(
  layer: MrmsSwathLayer,
  timestampParam?: string | null,
  lat = 35.0,
  lon = -90.0
): Promise<{
  available: boolean;
  valid: boolean;
  product: MrmsSwathLayer;
  shortLabel: string;
  fullName: string;
  units: string;
  provenance: string;
  legend: Array<{ label: string; color: string }>;
  requestedUtc: string | null;
  resolvedUtc: string | null;
  resolvedTimestamp12: string | null;
  snapped: boolean;
  tmsLayer: string | null;
  upstreamStatus: number | null;
  unavailableReason: string | null;
  checkedTile: { z: number; x: number; y: number };
}> {
  const spec = MRMS_PRODUCT_SPECS[layer];
  const tileCoords = latLonToWebMercatorTile(lat, lon, 6);
  const probe = await fetchMrmsSwathTile(layer, tileCoords.z, tileCoords.x, tileCoords.y, timestampParam);

  return {
    available: probe.statusCode === 200 && !probe.isPlaceholder,
    valid: probe.statusCode !== 400,
    product: layer,
    shortLabel: spec.shortLabel,
    fullName: spec.fullName,
    units: spec.units,
    provenance: spec.provenance,
    legend: spec.legend,
    requestedUtc: probe.requestedUtc,
    resolvedUtc: probe.resolvedUtc,
    resolvedTimestamp12: probe.resolvedTimestamp12,
    snapped: probe.snapped,
    tmsLayer: probe.tmsLayer,
    upstreamStatus: probe.upstreamStatus,
    unavailableReason: probe.unavailableReason,
    checkedTile: tileCoords,
  };
}

function estimatePolygonAreaSqMeters(ring: Array<[number, number]>, centerLat: number): number {
  if (ring.length < 3) return 0;
  const latRad = (centerLat * Math.PI) / 180;
  const mPerDegLat = 111_132.92;
  const mPerDegLon = 111_412.84 * Math.cos(latRad);
  let area2 = 0;
  for (let i = 0; i < ring.length; i++) {
    const [lon1, lat1] = ring[i];
    const [lon2, lat2] = ring[(i + 1) % ring.length];
    area2 += lon1 * mPerDegLon * (lat2 * mPerDegLat) - lon2 * mPerDegLon * (lat1 * mPerDegLat);
  }
  return Math.abs(area2) * 0.5;
}

function parseHeightMeters(rawHeight: unknown): number | null {
  if (rawHeight === null || rawHeight === undefined) return null;
  const s = String(rawHeight).trim().toLowerCase();
  if (!s) return null;
  const ftMatch = s.match(/^([\d.]+)\s*(?:ft|'|feet)$/);
  if (ftMatch) {
    const v = Number(ftMatch[1]) * 0.3048;
    return Number.isFinite(v) && v > 1 && v < 800 ? Number(v.toFixed(2)) : null;
  }
  const mMatch = s.match(/^([\d.]+)\s*m?$/);
  if (mMatch) {
    const v = Number(mMatch[1]);
    return Number.isFinite(v) && v > 1 && v < 800 ? Number(v.toFixed(2)) : null;
  }
  return null;
}

/**
 * Fetches OpenStreetMap building footprints (`way["building"]`) inside a
 * validated bounding box with multi-mirror Overpass failover and caching.
 */
export async function fetchOsmBuildingFootprints(
  rawBbox: HailBBox
): Promise<ServerOsmBuildingsResponse> {
  const south = Math.max(-85, Math.min(85, Math.min(rawBbox.south, rawBbox.north)));
  const north = Math.max(-85, Math.min(85, Math.max(rawBbox.south, rawBbox.north)));
  const west = Math.max(-180, Math.min(180, Math.min(rawBbox.west, rawBbox.east)));
  const east = Math.max(-180, Math.min(180, Math.max(rawBbox.west, rawBbox.east)));

  if (north - south <= 0.00005 || east - west <= 0.00005) {
    throw new Error('Bounding box is too small to query building footprints.');
  }
  if (north - south > MAX_OSM_BBOX_SPAN_DEG || east - west > MAX_OSM_BBOX_SPAN_DEG) {
    throw new Error(
      `Zoom in closer before loading OSM roofs (max span ${(MAX_OSM_BBOX_SPAN_DEG * 111).toFixed(1)} km).`
    );
  }

  const startedMs = Date.now();
  const bbox: HailBBox = {
    south: Number(south.toFixed(6)),
    west: Number(west.toFixed(6)),
    north: Number(north.toFixed(6)),
    east: Number(east.toFixed(6)),
  };
  const groundMetrics = computeBBoxGroundMetrics(bbox);

  const cacheKey = `${bbox.south.toFixed(4)},${bbox.west.toFixed(4)},${bbox.north.toFixed(4)},${bbox.east.toFixed(4)}`;
  const cached = osmCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < OSM_CACHE_TTL_MS) {
    return cached.data;
  }

  // Safe numeric-only Overpass QL query (strictly formatted finite floats).
  // Overpass QL timeout (10s) is intentionally below HTTP AbortController timeout (14.5s)
  // so mirrors return clean responses instead of triggering upstream 504 gateway timeouts.
  const query = `[out:json][timeout:${OVERPASS_QL_TIMEOUT_SEC}][maxsize:${OVERPASS_MAXSIZE_BYTES}];way["building"](${bbox.south.toFixed(6)},${bbox.west.toFixed(6)},${bbox.north.toFixed(6)},${bbox.east.toFixed(6)});out geom;`;

  let overpassData: any = null;
  let usedMirror = '';
  let lastErr: unknown = null;
  const attempts: Array<{ mirror: string; status: string; durationMs: number }> = [];

  for (let mIdx = 0; mIdx < OVERPASS_MIRRORS.length; mIdx++) {
    const mirror = OVERPASS_MIRRORS[mIdx];
    if (mIdx > 0) {
      await new Promise((r) => setTimeout(r, 450));
    }
    const mirrorHost = new URL(mirror).hostname;
    const attemptStart = Date.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), OVERPASS_HTTP_TIMEOUT_MS);
    try {
      const resp = await fetch(mirror, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': UPSTREAM_USER_AGENT,
        },
        body: `data=${encodeURIComponent(query)}`,
        signal: ctrl.signal,
      });
      clearTimeout(timer);
      const attemptMs = Date.now() - attemptStart;
      if (!resp.ok) {
        attempts.push({ mirror: mirrorHost, status: `HTTP ${resp.status}`, durationMs: attemptMs });
        lastErr = new Error(`${mirrorHost} returned HTTP ${resp.status}`);
        continue;
      }
      const parsed = await resp.json();
      if (!parsed || !Array.isArray(parsed.elements)) {
        attempts.push({ mirror: mirrorHost, status: 'invalid-payload', durationMs: attemptMs });
        lastErr = new Error(`${mirrorHost} returned unexpected payload`);
        continue;
      }
      attempts.push({ mirror: mirrorHost, status: 'ok', durationMs: attemptMs });
      overpassData = parsed;
      usedMirror = mirrorHost;
      break;
    } catch (err: any) {
      clearTimeout(timer);
      const attemptMs = Date.now() - attemptStart;
      const reason = err?.name === 'AbortError' ? 'timeout' : err?.message || 'network-error';
      attempts.push({ mirror: mirrorHost, status: reason, durationMs: attemptMs });
      lastErr = err;
    }
  }

  if (!overpassData || !Array.isArray(overpassData.elements)) {
    const summary = attempts.map((a) => `${a.mirror}: ${a.status}`).join('; ');
    throw new Error(
      `OpenStreetMap Overpass mirrors failed (${summary || (lastErr instanceof Error ? lastErr.message : 'timeout')}). Zoom in tighter or retry.`
    );
  }

  const elements: any[] = overpassData.elements;
  const roofs: ServerOsmRoofFootprint[] = [];

  for (const el of elements) {
    if (el?.type !== 'way' || !Array.isArray(el.geometry) || el.geometry.length < 3) continue;
    const ring: Array<[number, number]> = [];
    for (const pt of el.geometry) {
      const lon = Number(pt?.lon);
      const lat = Number(pt?.lat);
      if (Number.isFinite(lon) && Number.isFinite(lat)) {
        ring.push([lon, lat]);
      }
    }
    if (ring.length < 3) continue;

    // Ensure strictly closed `[lon, lat]` ring
    const first = ring[0];
    const last = ring[ring.length - 1];
    if (first[0] !== last[0] || first[1] !== last[1]) {
      ring.push([first[0], first[1]]);
    }

    const { bbox: roofBBox, center } = computeRingsBBoxAndCenter([ring]);
    const areaSqMeters = Math.round(estimatePolygonAreaSqMeters(ring, center.lat));
    if (areaSqMeters < 12) continue; // skip tiny sheds/artifacts

    const tags = el.tags || {};
    const houseNum = sanitizeText(tags['addr:housenumber'], 24);
    const street = sanitizeText(tags['addr:street'], 72);
    const address = [houseNum, street].filter(Boolean).join(' ');
    const buildingType = sanitizeText(tags.building || 'yes', 32);
    const rawName = sanitizeText(tags.name, 80);
    const name = rawName || address || `Roof #${el.id}`;

    const levelsRaw = Number(tags['building:levels']);
    const levels = Number.isFinite(levelsRaw) && levelsRaw > 0 && levelsRaw < 200 ? levelsRaw : null;
    const heightMeters = parseHeightMeters(tags.height);
    const heightSource: BuildingHeightSource =
      heightMeters !== null
        ? 'osm-height'
        : levels !== null
          ? 'osm-levels'
          : 'estimated-default';
    const heightIsEstimated = heightSource !== 'osm-height';
    const estimatedHeightMeters =
      heightMeters !== null
        ? Math.max(4, Math.round(heightMeters))
        : levels !== null
          ? Math.max(6, Math.round(levels * 3.4 + 2.5))
          : buildingType === 'commercial' || buildingType === 'industrial' || buildingType === 'warehouse'
            ? 12
            : 9;

    roofs.push({
      id: `osm-way-${el.id}`,
      osmId: Number(el.id),
      name,
      address,
      buildingType,
      levels,
      heightMeters,
      estimatedHeightMeters,
      heightSource,
      heightIsEstimated,
      ring,
      bbox: roofBBox,
      center,
      areaSqMeters,
    });
  }

  // Sort larger / named roofs first for crisp prioritization if truncated
  roofs.sort((a, b) => b.areaSqMeters - a.areaSqMeters);
  const truncated = roofs.length > MAX_ROOFS_RETURNED;
  const slicedRoofs = roofs.slice(0, MAX_ROOFS_RETURNED);
  const response: ServerOsmBuildingsResponse = {
    bbox,
    queriedAreaSqKm: groundMetrics.areaSqKm,
    queriedWidthMeters: groundMetrics.widthMeters,
    queriedHeightMeters: groundMetrics.heightMeters,
    roofs: slicedRoofs,
    loadedCount: slicedRoofs.length,
    totalWaysReturned: roofs.length,
    capLimit: MAX_ROOFS_RETURNED,
    truncated,
    mirror: usedMirror,
    attempts,
    durationMs: Date.now() - startedMs,
    fetchedAt: new Date().toISOString(),
  };

  setBoundedCache(osmCache, cacheKey, response);
  return response;
}
