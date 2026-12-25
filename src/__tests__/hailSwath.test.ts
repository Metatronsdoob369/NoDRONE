/**
 * Offline unit & regression tests for Stage 1 Hail Swath geometry, MRMS product
 * metadata & product-specific archive timestamp handling, strict batch queue
 * selection, height provenance, and GeoJSON export.
 *
 * NOTE: All geometry/storm objects below are synthetic OFFLINE FIXTURES for
 * deterministic regression testing only and do NOT satisfy live acceptance tests.
 */
import { describe, expect, it } from 'vitest';
import {
  buildRoofTargetQueueGeoJson,
  clampRoofQueryBBox,
  classifyHailSeverity,
  classifyRoofsAgainstHail,
  computeAutoSnappedGeoBoxForRoof,
  computeBBoxGroundMetrics,
  ensureClosedLonLatRing,
  haversineDistanceMeters,
  isStrictIsoDate,
  MRMS_PRODUCT_SPECS,
  parseStrictUtcTimestamp,
  pointInRing,
  pointInSwathPolygon,
  resolveMrmsTimestampForProduct,
  selectRoofsForBatchQueue,
  type HailReportItem,
  type HailSwathPolygonItem,
  type OsmRoofFootprint,
} from '../hailSwath';

const OFFLINE_FIXTURE_SWATH: HailSwathPolygonItem = {
  id: 'fixture-sbw-BMX-SV-70',
  wfo: 'BMX',
  eventId: '70',
  maxHailInches: 1.75,
  hailTagInches: 1.75,
  windTagMph: 60,
  beginUtc: '2025-04-02T22:45:00Z',
  endUtc: '2025-04-02T23:15:00Z',
  label: 'BMX 1.75" Hail Swath (#70) [OFFLINE FIXTURE]',
  rings: [
    [
      [-86.82, 33.51],
      [-86.80, 33.51],
      [-86.80, 33.53],
      [-86.82, 33.53],
      [-86.82, 33.51],
    ],
  ],
  bbox: { west: -86.82, south: 33.51, east: -86.80, north: 33.53 },
  center: { lat: 33.52, lon: -86.81 },
};

const OFFLINE_FIXTURE_REPORT: HailReportItem = {
  id: 'fixture-lsr-1',
  lat: 33.518,
  lon: -86.811,
  sizeInches: 2.0,
  validUtc: '2025-04-02T22:50:00Z',
  city: 'Birmingham',
  county: 'Jefferson',
  state: 'AL',
  wfo: 'BMX',
  source: 'Trained Spotter',
  remark: 'Hen egg size hail (offline fixture)',
  provider: 'iem-lsr',
};

function makeOfflineFixtureRoof(
  id: string,
  lon: number,
  lat: number,
  areaSqMeters = 240,
  overrides: Partial<OsmRoofFootprint> = {}
): OsmRoofFootprint {
  const d = 0.0001;
  return {
    id,
    osmId: Number(id.replace(/\D/g, '')) || 1,
    name: `Fixture Roof ${id}`,
    address: '100 Main St',
    buildingType: 'house',
    levels: 2,
    heightMeters: null,
    estimatedHeightMeters: 9,
    heightSource: 'osm-levels',
    heightIsEstimated: true,
    ring: [
      [lon - d, lat - d],
      [lon + d, lat - d],
      [lon + d, lat + d],
      [lon - d, lat + d],
      [lon - d, lat - d],
    ],
    bbox: { west: lon - d, south: lat - d, east: lon + d, north: lat + d },
    center: { lat, lon },
    areaSqMeters,
    ...overrides,
  };
}

describe('MRMS product definitions & product-specific archive timestamp handling', () => {
  it('labels mrms_p24h as 24h Accumulated Precipitation (mm) and mrms_lcref as Reflectivity (dBZ)', () => {
    expect(MRMS_PRODUCT_SPECS.mrms_p24h.units).toBe('mm');
    expect(MRMS_PRODUCT_SPECS.mrms_p24h.fullName).toMatch(/24-Hour Accumulated Precipitation/i);
    expect(MRMS_PRODUCT_SPECS.mrms_p24h.requiresTopOfHour).toBe(true);
    expect(MRMS_PRODUCT_SPECS.mrms_p24h.legend.length).toBeGreaterThanOrEqual(4);

    expect(MRMS_PRODUCT_SPECS.mrms_lcref.units).toBe('dBZ');
    expect(MRMS_PRODUCT_SPECS.mrms_lcref.fullName).toMatch(/Reflectivity/i);
    expect(MRMS_PRODUCT_SPECS.mrms_lcref.cadenceMinutes).toBe(2);
    expect(MRMS_PRODUCT_SPECS.mrms_lcref.legend.length).toBeGreaterThanOrEqual(4);
  });

  it('strictly validates calendar dates and rejects invalid rollover dates', () => {
    expect(isStrictIsoDate('2025-04-02')).toBe(true);
    expect(isStrictIsoDate('2024-02-29')).toBe(true); // leap year
    expect(isStrictIsoDate('2025-02-29')).toBe(false); // non-leap year
    expect(isStrictIsoDate('2025-02-30')).toBe(false);
    expect(isStrictIsoDate('2025-13-01')).toBe(false);

    expect(parseStrictUtcTimestamp('2025-02-30T12:00:00Z')).toBeNull();
    expect(parseStrictUtcTimestamp('202502301200')).toBeNull();
    expect(parseStrictUtcTimestamp('202504022500')).toBeNull();
    expect(parseStrictUtcTimestamp('2025-04-02T22:45:00Z')?.toISOString()).toBe('2025-04-02T22:45:00.000Z');
  });

  it('snaps mrms_p24h to top-of-hour (:00) and mrms_lcref to even minutes (2-min cadence)', () => {
    const fixedNow = new Date('2026-06-01T00:00:00Z');

    const p24 = resolveMrmsTimestampForProduct('mrms_p24h', '2025-04-02T22:47:00Z', fixedNow);
    expect(p24.valid).toBe(true);
    expect(p24.archiveEligible).toBe(true);
    expect(p24.requestedUtc).toBe('2025-04-02T22:47:00Z');
    expect(p24.resolvedUtc).toBe('2025-04-02T22:00:00Z');
    expect(p24.resolvedTimestamp12).toBe('202504022200');
    expect(p24.tmsLayer).toBe('mrms::p24h-202504022200');
    expect(p24.snapped).toBe(true);

    const lcref = resolveMrmsTimestampForProduct('mrms_lcref', '2025-04-02T22:47:00Z', fixedNow);
    expect(lcref.valid).toBe(true);
    expect(lcref.archiveEligible).toBe(true);
    expect(lcref.requestedUtc).toBe('2025-04-02T22:47:00Z');
    expect(lcref.resolvedUtc).toBe('2025-04-02T22:46:00Z');
    expect(lcref.resolvedTimestamp12).toBe('202504022246');
    expect(lcref.tmsLayer).toBe('mrms::lcref-202504022246');
    expect(lcref.snapped).toBe(true);
  });

  it('marks pre-2015 and invalid timestamps as unavailable with explicit reasons', () => {
    const fixedNow = new Date('2026-06-01T00:00:00Z');

    const invalid = resolveMrmsTimestampForProduct('mrms_p24h', '2025-02-30T12:00:00Z', fixedNow);
    expect(invalid.valid).toBe(false);
    expect(invalid.archiveEligible).toBe(false);
    expect(invalid.unavailableReason).toMatch(/Invalid calendar date/i);

    const preArchive = resolveMrmsTimestampForProduct('mrms_p24h', '2012-04-27T20:00:00Z', fixedNow);
    expect(preArchive.valid).toBe(true);
    expect(preArchive.archiveEligible).toBe(false);
    expect(preArchive.unavailableReason).toMatch(/2015-01-01/);
  });
});

describe('hailSwath spatial geometry & severity (offline fixtures)', () => {
  it('classifies hail sizes into deterministic severity tiers', () => {
    expect(classifyHailSeverity(2.25).tier).toBe('extreme');
    expect(classifyHailSeverity(1.5).tier).toBe('severe');
    expect(classifyHailSeverity(1.0).tier).toBe('significant');
    expect(classifyHailSeverity(0.75).tier).toBe('marginal');
  });

  it('performs accurate point-in-polygon and swath containment tests', () => {
    expect(pointInRing(-86.81, 33.52, OFFLINE_FIXTURE_SWATH.rings[0])).toBe(true);
    expect(pointInRing(-86.85, 33.52, OFFLINE_FIXTURE_SWATH.rings[0])).toBe(false);
    expect(pointInSwathPolygon(-86.81, 33.52, OFFLINE_FIXTURE_SWATH)).toBe(true);
    expect(pointInSwathPolygon(-86.79, 33.52, OFFLINE_FIXTURE_SWATH)).toBe(false);
  });

  it('computes haversine surface distances and bbox ground metrics accurately', () => {
    const dist = haversineDistanceMeters(33.51, -86.81, 33.52, -86.81);
    expect(Math.abs(dist - 1111.95)).toBeLessThan(5);

    const metrics = computeBBoxGroundMetrics({ south: 33.51, north: 33.52, west: -86.82, east: -86.81 });
    expect(metrics.heightMeters).toBeGreaterThan(1050);
    expect(metrics.widthMeters).toBeGreaterThan(850);
    expect(metrics.areaSqKm).toBeGreaterThan(0.9);
  });
});

describe('classifyRoofsAgainstHail & strict batch queuing (offline fixtures)', () => {
  it('tags warning-polygon vs report-proximity provenance and keeps in-swath empty when 0 match', () => {
    const roofInSwathAndReport = makeOfflineFixtureRoof('101', -86.812, 33.516, 280);
    const roofNearReportOnly = makeOfflineFixtureRoof('103', -86.824, 33.518, 220);
    const roofInSwathOnly = makeOfflineFixtureRoof('102', -86.801, 33.529, 320);
    const roofOutsideAll = makeOfflineFixtureRoof('104', -86.95, 33.65, 900);

    const classified = classifyRoofsAgainstHail(
      [roofOutsideAll, roofNearReportOnly, roofInSwathOnly, roofInSwathAndReport],
      [OFFLINE_FIXTURE_SWATH],
      [OFFLINE_FIXTURE_REPORT],
      { reportBufferMeters: 1400, minHailInches: 1.0 }
    );

    expect(classified.map((r) => r.id)).toEqual(['101', '103', '102', '104']);

    expect(classified[0].stormAssociationType).toBe('warning-polygon');
    expect(classified[0].matchedStormId).toBe(OFFLINE_FIXTURE_SWATH.id);
    expect(classified[0].maxHailInches).toBe(2.0);

    expect(classified[1].stormAssociationType).toBe('report-proximity');
    expect(classified[1].matchedStormId).toBe(OFFLINE_FIXTURE_REPORT.id);

    expect(classified[2].stormAssociationType).toBe('warning-polygon');
    expect(classified[3].stormAssociationType).toBe('none');
    expect(classified[3].matchedStormId).toBeNull();

    // Strict batch separation: when only outside-swath roofs are loaded, in-swath MUST remain empty
    const onlyOutside = classifyRoofsAgainstHail(
      [roofOutsideAll],
      [OFFLINE_FIXTURE_SWATH],
      [OFFLINE_FIXTURE_REPORT]
    );
    expect(selectRoofsForBatchQueue(onlyOutside, 'in-swath')).toEqual([]);
    expect(selectRoofsForBatchQueue(onlyOutside, 'all-loaded')).toHaveLength(1);
    expect(selectRoofsForBatchQueue(classified, 'single', '102').map((r) => r.id)).toEqual(['102']);
  });
});

describe('computeAutoSnappedGeoBoxForRoof & GeoJSON export (offline fixtures)', () => {
  it('auto-snaps a padded 3D Geo-Box with explicit height source provenance', () => {
    const roof = makeOfflineFixtureRoof('201', -86.81, 33.52, 260);
    const box = computeAutoSnappedGeoBoxForRoof(roof, 182.4, 193.1, 2.0);

    expect(box.south).toBeLessThan(roof.bbox.south);
    expect(box.north).toBeGreaterThan(roof.bbox.north);
    expect(box.west).toBeLessThan(roof.bbox.west);
    expect(box.east).toBeGreaterThan(roof.bbox.east);
    expect(box.surfaceBaseMeters).toBe(182.4);
    expect(box.heightMeters).toBe(14);
    expect(box.heightSource).toBe('scene-3d-sampled');
    expect(box.heightIsEstimated).toBe(false);
  });

  it('tags estimated default heights explicitly when 3D samples and OSM height are absent', () => {
    const roof = makeOfflineFixtureRoof('202', -86.81, 33.52, 260, {
      levels: null,
      heightMeters: null,
      estimatedHeightMeters: 9,
      heightSource: 'estimated-default',
      heightIsEstimated: true,
    });
    const box = computeAutoSnappedGeoBoxForRoof(roof, null, null);
    expect(box.heightMeters).toBe(9);
    expect(box.heightSource).toBe('estimated-default');
    expect(box.heightIsEstimated).toBe(true);
  });

  it('clamps Overpass query bbox safely to a small neighborhood box', () => {
    const hugeView = { south: 30, north: 36, west: -90, east: -82 };
    const clamped = clampRoofQueryBBox(33.52, -86.81, hugeView, 0.0045);
    expect(clamped.north - clamped.south).toBeLessThanOrEqual(0.0091);
    expect(clamped.east - clamped.west).toBeLessThanOrEqual(0.0105);
  });

  it('exports closed [lon, lat] polygon rings, storm references, height provenance, and planned survey dates', () => {
    const openRingRoof = makeOfflineFixtureRoof('301', -86.81, 33.52, 310, {
      ring: [
        [-86.8101, 33.5199],
        [-86.8099, 33.5199],
        [-86.8099, 33.5201],
        [-86.8101, 33.5201],
      ],
    });
    const closed = ensureClosedLonLatRing(openRingRoof.ring);
    expect(closed[0]).toEqual(closed[closed.length - 1]);

    const roofs = classifyRoofsAgainstHail(
      [openRingRoof],
      [OFFLINE_FIXTURE_SWATH],
      [OFFLINE_FIXTURE_REPORT]
    );
    const geoJson = buildRoofTargetQueueGeoJson(roofs, {
      startDate: '2025-04-02',
      endDate: '2025-04-03',
      beforeDate: '2025-04-01',
      afterDate: '2025-04-04',
      minHailInches: 1.0,
      selectedStormId: OFFLINE_FIXTURE_SWATH.id,
      selectedStormSource: 'IEM/NWS SBW (BMX #70)',
      selectedStormBeginUtc: OFFLINE_FIXTURE_SWATH.beginUtc,
      selectedStormEndUtc: OFFLINE_FIXTURE_SWATH.endUtc,
    }) as any;

    expect(geoJson.type).toBe('FeatureCollection');
    expect(geoJson.properties.roofCount).toBe(1);
    expect(geoJson.properties.plannedSurveyDates).toEqual({
      preStorm: '2025-04-01',
      postStorm: '2025-04-04',
    });
    expect(geoJson.properties.stormWindow.selectedStorm.id).toBe(OFFLINE_FIXTURE_SWATH.id);

    const feat = geoJson.features[0];
    const ring = feat.geometry.coordinates[0];
    expect(ring[0]).toEqual(ring[ring.length - 1]);
    expect(feat.properties.osmId).toBe(301);
    expect(feat.properties.stormAssociationType).toBe('warning-polygon');
    expect(feat.properties.heightIsEstimated).toBe(true);
    expect(feat.properties.autoGeoBox.south).toBeLessThan(33.5199);
    expect(feat.properties.autoGeoBox.north).toBeGreaterThan(33.5201);
    expect(feat.properties.autoGeoBox.west).toBeLessThan(-86.8101);
    expect(feat.properties.autoGeoBox.east).toBeGreaterThan(-86.8099);
  });
});
