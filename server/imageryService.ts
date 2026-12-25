/**
 * Server-side High-Resolution Historical & Post-Storm Aerial Imagery Service.
 *
 * Proxies public, zero-API-key aerial ortho imagery sources for Stage 2
 * (High-Resolution Pre/Post Aerial Imagery & Roof Inspection):
 *  - Esri World Imagery Wayback (200+ dated historical releases with exact
 *    local-change discovery via `tilemap` and per-location capture date + GSD
 *    resolution from `metadata.maptiles.arcgis.com`)
 *  - USGS The National Map High-Res Ortho Imagery (`USGSImageryOnly`)
 *
 * Security:
 *  - Fixed HTTPS host allowlist (no arbitrary URL fetching).
 *  - Strict numeric validation on lat/lon, zoom, tile indices, and releaseId.
 *  - Bounded in-memory caches and upstream fetch timeouts.
 */

const UPSTREAM_USER_AGENT = 'NoDRONE-Geospatial-Imagery/1.0 (+https://nodrone.local)';
const UPSTREAM_TIMEOUT_MS = 9_000;
const WAYBACK_CONFIG_URL = 'https://s3-us-west-2.amazonaws.com/config.maptiles.arcgis.com/waybackconfig.json';
const WAYBACK_TILE_BASE = 'https://wayback.maptiles.arcgis.com/arcgis/rest/services/World_Imagery/WMTS/1.0.0/default028mm/MapServer/tile';
const WAYBACK_TILEMAP_BASE = 'https://wayback.maptiles.arcgis.com/arcgis/rest/services/World_Imagery/MapServer/tilemap';
const USGS_TILE_BASE = 'https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile';
const ALLOWED_METADATA_HOST = 'metadata.maptiles.arcgis.com';

const TRANSPARENT_PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64'
);

interface RawWaybackRelease {
  releaseId: string;
  releaseDate: string; // YYYY-MM-DD from itemTitle
  title: string;
  metadataLayerUrl: string | null;
}

export interface LocalWaybackRelease {
  releaseId: string;
  releaseDate: string; // Esri release publish date YYYY-MM-DD
  captureDate: string | null; // Actual aerial acquisition date SRC_DATE2 YYYY-MM-DD
  resolutionMeters: number | null; // Ground sample distance in meters (e.g. 0.069 = 6.9 cm/px)
  accuracyMeters: number | null;
  sourceName: string; // e.g. "Nearmap Metro", "Vexcel", "Maxar"
  title: string;
  tileUrlTemplate: string; // Same-origin proxy URL template
}

export interface WaybackCatalogResponse {
  lat: number;
  lon: number;
  probeZoom: number;
  stormDate: string | null;
  releases: LocalWaybackRelease[];
  recommendedBeforeReleaseId: string | null;
  recommendedAfterReleaseId: string | null;
  totalArchiveReleases: number;
  fetchedAt: string;
}

let cachedConfig: { ts: number; ordered: RawWaybackRelease[]; byId: Map<string, RawWaybackRelease> } | null = null;
const CONFIG_TTL_MS = 6 * 3600_000;

const localCatalogCache = new Map<string, { ts: number; data: WaybackCatalogResponse }>();
const CATALOG_CACHE_TTL_MS = 30 * 60_000;
const MAX_CATALOG_CACHE = 120;

const tileCache = new Map<string, { ts: number; contentType: string; buffer: Buffer; isPlaceholder: boolean }>();
const TILE_CACHE_TTL_MS = 10 * 60_000;
const MAX_TILE_CACHE = 600;

function sanitizeLabel(v: unknown, maxLen = 90): string {
  return String(v ?? '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function validateMetadataBaseUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'https:' || u.hostname !== ALLOWED_METADATA_HOST) return null;
    // Strip any query/hash and trailing slash
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

function extractIsoDateFromTitle(title: string): string {
  const m = title.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  return m ? m[1] : '2014-01-01';
}

function latLonToWebMercatorTile(lat: number, lon: number, zoom: number): { x: number; y: number } {
  const clampedLat = Math.max(-85.05112878, Math.min(85.05112878, lat));
  const n = Math.pow(2, zoom);
  const x = Math.floor(((lon + 180) / 360) * n);
  const latRad = (clampedLat * Math.PI) / 180;
  const y = Math.floor(
    ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n
  );
  return {
    x: Math.max(0, Math.min(n - 1, x)),
    y: Math.max(0, Math.min(n - 1, y)),
  };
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

async function loadWaybackConfig(): Promise<{
  ordered: RawWaybackRelease[];
  byId: Map<string, RawWaybackRelease>;
}> {
  if (cachedConfig && Date.now() - cachedConfig.ts < CONFIG_TTL_MS) {
    return cachedConfig;
  }

  const raw = await fetchJsonWithTimeout(WAYBACK_CONFIG_URL, UPSTREAM_TIMEOUT_MS);
  if (!raw || typeof raw !== 'object') {
    throw new Error('Wayback imagery catalog returned invalid payload.');
  }

  const ordered: RawWaybackRelease[] = [];
  const byId = new Map<string, RawWaybackRelease>();
  for (const [id, entry] of Object.entries<any>(raw)) {
    if (!/^\d{1,8}$/.test(id)) continue;
    const title = sanitizeLabel(entry?.itemTitle || `Wayback ${id}`, 100);
    const releaseDate = extractIsoDateFromTitle(title);
    const release: RawWaybackRelease = {
      releaseId: id,
      releaseDate,
      title,
      metadataLayerUrl: validateMetadataBaseUrl(entry?.metadataLayerUrl),
    };
    ordered.push(release);
    byId.set(id, release);
  }

  // Sort chronological ascending (oldest -> newest)
  ordered.sort((a, b) => a.releaseDate.localeCompare(b.releaseDate) || Number(a.releaseId) - Number(b.releaseId));
  cachedConfig = { ts: Date.now(), ordered, byId };
  return cachedConfig;
}

/**
 * Queries Esri World Imagery metadata service for the actual acquisition date,
 * ground sample distance (SRC_RES in meters), and aerial provider at `(lat, lon)`.
 */
async function queryReleaseLocalMetadata(
  release: RawWaybackRelease,
  lat: number,
  lon: number
): Promise<{
  captureDate: string | null;
  resolutionMeters: number | null;
  accuracyMeters: number | null;
  sourceName: string;
}> {
  if (!release.metadataLayerUrl) {
    return { captureDate: null, resolutionMeters: null, accuracyMeters: null, sourceName: 'Esri Wayback' };
  }

  // Esri metadata layers 0..4 hold progressively wider resolution tiers; layer 3/4 often carries high-res metro aerials
  const layerCandidates = [0, 1, 2, 3, 4];
  for (const layerId of layerCandidates) {
    try {
      const url =
        `${release.metadataLayerUrl}/${layerId}/query?f=json` +
        `&geometry=${encodeURIComponent(`${lon.toFixed(6)},${lat.toFixed(6)}`)}` +
        `&geometryType=esriGeometryPoint&inSR=4326&spatialRel=esriSpatialRelIntersects` +
        `&outFields=SRC_DATE2,SRC_RES,NICE_NAME,SRC_ACC&returnGeometry=false`;
      const data = await fetchJsonWithTimeout(url, 4500);
      const attrs = data?.features?.[0]?.attributes;
      if (attrs && (attrs.SRC_DATE2 || attrs.NICE_NAME || attrs.SRC_RES)) {
        let captureDate: string | null = null;
        if (typeof attrs.SRC_DATE2 === 'number' && Number.isFinite(attrs.SRC_DATE2) && attrs.SRC_DATE2 > 0) {
          const d = new Date(attrs.SRC_DATE2);
          if (!Number.isNaN(d.getTime())) {
            captureDate = d.toISOString().slice(0, 10);
          }
        }
        const resVal = Number(attrs.SRC_RES);
        const accVal = Number(attrs.SRC_ACC);
        return {
          captureDate,
          resolutionMeters: Number.isFinite(resVal) && resVal > 0 ? Number(resVal.toFixed(4)) : null,
          accuracyMeters: Number.isFinite(accVal) && accVal > 0 ? Number(accVal.toFixed(3)) : null,
          sourceName: sanitizeLabel(attrs.NICE_NAME || 'Esri Wayback', 70) || 'Esri Wayback',
        };
      }
    } catch {
      // Try next metadata sublayer
    }
  }

  return { captureDate: null, resolutionMeters: null, accuracyMeters: null, sourceName: 'Esri Wayback' };
}

/**
 * Discovers the distinct local historical aerial imagery releases available at `(lat, lon)`
 * using Esri Wayback's `tilemap` local-change chain, enriched with exact acquisition date
 * and ground sample distance (cm/px) metadata.
 */
export async function fetchLocalWaybackCatalog(params: {
  lat: number;
  lon: number;
  stormDate?: string | null;
}): Promise<WaybackCatalogResponse> {
  const lat = Math.max(-85, Math.min(85, params.lat));
  const lon = Math.max(-180, Math.min(180, params.lon));
  const stormDate = params.stormDate && /^\d{4}-\d{2}-\d{2}$/.test(params.stormDate) ? params.stormDate : null;

  const cacheKey = `${lat.toFixed(3)},${lon.toFixed(3)}|${stormDate || 'none'}`;
  const cached = localCatalogCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < CATALOG_CACHE_TTL_MS) {
    return cached.data;
  }

  const { ordered, byId } = await loadWaybackConfig();
  if (ordered.length === 0) {
    throw new Error('No Wayback aerial releases available.');
  }

  const probeZoom = 16;
  const tile = latLonToWebMercatorTile(lat, lon, probeZoom);

  // Walk backwards along Esri's local-change tilemap chain (max 14 hops)
  const discoveredIds: string[] = [];
  const seen = new Set<string>();
  let cursorIdx = ordered.length - 1;
  let hops = 0;

  while (cursorIdx >= 0 && discoveredIds.length < 10 && hops < 14) {
    hops++;
    const candidate = ordered[cursorIdx];
    try {
      const tmUrl = `${WAYBACK_TILEMAP_BASE}/${candidate.releaseId}/${probeZoom}/${tile.y}/${tile.x}`;
      const tm = await fetchJsonWithTimeout(tmUrl, 4500);
      const selectedId =
        Array.isArray(tm?.select) && tm.select.length > 0 && /^\d{1,8}$/.test(String(tm.select[0]))
          ? String(tm.select[0])
          : candidate.releaseId;

      const resolved = byId.has(selectedId) ? selectedId : candidate.releaseId;
      if (!seen.has(resolved)) {
        seen.add(resolved);
        discoveredIds.push(resolved);
      }

      const resolvedIdx = ordered.findIndex((r) => r.releaseId === resolved);
      if (resolvedIdx <= 0) break;
      cursorIdx = resolvedIdx - 1;
    } catch {
      if (!seen.has(candidate.releaseId)) {
        seen.add(candidate.releaseId);
        discoveredIds.push(candidate.releaseId);
      }
      cursorIdx -= Math.max(1, Math.floor(ordered.length / 8));
    }
  }

  // Fallback if tilemap chain failed completely: sample 6 well-spaced releases including latest
  if (discoveredIds.length === 0) {
    const step = Math.max(1, Math.floor((ordered.length - 1) / 5));
    for (let i = ordered.length - 1; i >= 0 && discoveredIds.length < 6; i -= step) {
      discoveredIds.push(ordered[i].releaseId);
    }
  }

  // Ensure if stormDate is given, we also include the closest release right before stormDate
  if (stormDate) {
    let beforeCandidate: RawWaybackRelease | null = null;
    for (const r of ordered) {
      if (r.releaseDate <= stormDate) beforeCandidate = r;
    }
    if (beforeCandidate && !seen.has(beforeCandidate.releaseId)) {
      seen.add(beforeCandidate.releaseId);
      discoveredIds.push(beforeCandidate.releaseId);
    }
  }

  const selectedRaw = discoveredIds
    .map((id) => byId.get(id))
    .filter((r): r is RawWaybackRelease => Boolean(r))
    .sort((a, b) => b.releaseDate.localeCompare(a.releaseDate))
    .slice(0, 10);

  // Enrich with exact acquisition date & GSD resolution in parallel
  const enriched = await Promise.all(
    selectedRaw.map(async (rel): Promise<LocalWaybackRelease> => {
      const meta = await queryReleaseLocalMetadata(rel, lat, lon);
      return {
        releaseId: rel.releaseId,
        releaseDate: rel.releaseDate,
        captureDate: meta.captureDate,
        resolutionMeters: meta.resolutionMeters,
        accuracyMeters: meta.accuracyMeters,
        sourceName: meta.sourceName,
        title: rel.title,
        tileUrlTemplate: `/api/imagery/wayback/tile/${rel.releaseId}/{z}/{x}/{y}.jpg`,
      };
    })
  );

  // Deduplicate entries that have identical captureDate + sourceName (keep newest releaseId)
  const deduped: LocalWaybackRelease[] = [];
  const seenCapture = new Set<string>();
  for (const item of enriched) {
    const sig = item.captureDate ? `${item.captureDate}|${item.sourceName}` : item.releaseId;
    if (seenCapture.has(sig)) continue;
    seenCapture.add(sig);
    deduped.push(item);
  }

  // Sort newest effective date first
  const effDate = (r: LocalWaybackRelease) => r.captureDate || r.releaseDate;
  deduped.sort((a, b) => effDate(b).localeCompare(effDate(a)));

  // Pick recommended Before & After releases relative to stormDate (or oldest/newest pair)
  let recommendedBeforeReleaseId: string | null = null;
  let recommendedAfterReleaseId: string | null = null;

  if (deduped.length >= 2) {
    if (stormDate) {
      const afterCandidates = deduped.filter((r) => effDate(r) >= stormDate);
      const beforeCandidates = deduped.filter((r) => effDate(r) < stormDate);
      // Closest capture after storm (or latest overall)
      recommendedAfterReleaseId =
        afterCandidates.length > 0
          ? afterCandidates[afterCandidates.length - 1].releaseId
          : deduped[0].releaseId;
      // Closest capture strictly before storm
      recommendedBeforeReleaseId =
        beforeCandidates.length > 0
          ? beforeCandidates[0].releaseId
          : deduped[deduped.length - 1].releaseId;
    } else {
      recommendedAfterReleaseId = deduped[0].releaseId;
      recommendedBeforeReleaseId = deduped[1].releaseId;
    }
    if (recommendedBeforeReleaseId === recommendedAfterReleaseId && deduped.length >= 2) {
      recommendedBeforeReleaseId = deduped[1].releaseId;
    }
  } else if (deduped.length === 1) {
    recommendedAfterReleaseId = deduped[0].releaseId;
    recommendedBeforeReleaseId = deduped[0].releaseId;
  }

  const response: WaybackCatalogResponse = {
    lat,
    lon,
    probeZoom,
    stormDate,
    releases: deduped,
    recommendedBeforeReleaseId,
    recommendedAfterReleaseId,
    totalArchiveReleases: ordered.length,
    fetchedAt: new Date().toISOString(),
  };

  if (localCatalogCache.size >= MAX_CATALOG_CACHE) {
    const oldest = localCatalogCache.keys().next().value;
    if (oldest) localCatalogCache.delete(oldest);
  }
  localCatalogCache.set(cacheKey, { ts: Date.now(), data: response });
  return response;
}

/**
 * Proxies an Esri World Imagery Wayback high-resolution ortho tile.
 * Validates `releaseId` against the official `waybackconfig.json` release ID allowlist.
 */
export async function fetchWaybackTile(
  releaseId: string,
  z: number,
  x: number,
  y: number
): Promise<{ buffer: Buffer; contentType: string; isPlaceholder: boolean }> {
  if (!/^\d{1,8}$/.test(releaseId)) {
    throw new Error('Invalid Wayback releaseId.');
  }

  const cfg = await loadWaybackConfig();
  if (!cfg.byId.has(releaseId)) {
    throw new Error('Unknown Wayback releaseId.');
  }

  const cacheKey = `wb:${releaseId}/${z}/${x}/${y}`;
  const cached = tileCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < TILE_CACHE_TTL_MS) {
    return { buffer: cached.buffer, contentType: cached.contentType, isPlaceholder: cached.isPlaceholder };
  }

  // Note: ArcGIS WMTS tile URL order is /{releaseId}/{z}/{y}/{x} (row = y, col = x)
  const upstreamUrl = `${WAYBACK_TILE_BASE}/${releaseId}/${z}/${y}/${x}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 7000);
  try {
    const resp = await fetch(upstreamUrl, {
      headers: { 'User-Agent': UPSTREAM_USER_AGENT },
      signal: ctrl.signal,
    });
    if (!resp.ok) {
      return { buffer: TRANSPARENT_PNG_1X1, contentType: 'image/png', isPlaceholder: true };
    }
    const ct = resp.headers.get('content-type') || 'image/jpeg';
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length < 100) {
      return { buffer: TRANSPARENT_PNG_1X1, contentType: 'image/png', isPlaceholder: true };
    }
    if (tileCache.size >= MAX_TILE_CACHE) {
      const oldest = tileCache.keys().next().value;
      if (oldest) tileCache.delete(oldest);
    }
    tileCache.set(cacheKey, { ts: Date.now(), contentType: ct, buffer: buf, isPlaceholder: false });
    return { buffer: buf, contentType: ct, isPlaceholder: false };
  } catch {
    return { buffer: TRANSPARENT_PNG_1X1, contentType: 'image/png', isPlaceholder: true };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Proxies USGS The National Map High-Res Ortho Imagery tiles.
 */
export async function fetchUsgsOrthoTile(
  z: number,
  x: number,
  y: number
): Promise<{ buffer: Buffer; contentType: string; isPlaceholder: boolean }> {
  const cacheKey = `usgs:${z}/${x}/${y}`;
  const cached = tileCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < TILE_CACHE_TTL_MS) {
    return { buffer: cached.buffer, contentType: cached.contentType, isPlaceholder: cached.isPlaceholder };
  }

  // ArcGIS MapServer tile order is /{z}/{y}/{x}
  const upstreamUrl = `${USGS_TILE_BASE}/${z}/${y}/${x}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 7000);
  try {
    const resp = await fetch(upstreamUrl, {
      headers: { 'User-Agent': UPSTREAM_USER_AGENT },
      signal: ctrl.signal,
    });
    if (!resp.ok) {
      return { buffer: TRANSPARENT_PNG_1X1, contentType: 'image/png', isPlaceholder: true };
    }
    const ct = resp.headers.get('content-type') || 'image/jpeg';
    const buf = Buffer.from(await resp.arrayBuffer());
    if (buf.length < 100) {
      return { buffer: TRANSPARENT_PNG_1X1, contentType: 'image/png', isPlaceholder: true };
    }
    if (tileCache.size >= MAX_TILE_CACHE) {
      const oldest = tileCache.keys().next().value;
      if (oldest) tileCache.delete(oldest);
    }
    tileCache.set(cacheKey, { ts: Date.now(), contentType: ct, buffer: buf, isPlaceholder: false });
    return { buffer: buf, contentType: ct, isPlaceholder: false };
  } catch {
    return { buffer: TRANSPARENT_PNG_1X1, contentType: 'image/png', isPlaceholder: true };
  } finally {
    clearTimeout(timer);
  }
}
