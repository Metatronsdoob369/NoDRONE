import { describe, expect, it } from 'vitest';
import {
  buildInspectionPlanGeoJson,
  buildInspectionWaypointsCsv,
  computeBBoxTileGrid,
  computeBeforeAfterRoofDelta,
  computeRoofGsd,
  DRONE_SENSOR_PRESETS,
  generateRoofInspectionPlan,
  type GeoBoxBoundsInput,
} from '../roofCapturePlanner';

const SAMPLE_ROOF_BOX: GeoBoxBoundsInput = {
  name: 'Birmingham Commercial Roof #101',
  south: 33.5179,
  north: 33.51825,
  west: -86.8109,
  east: -86.81045,
  baseElevationMeters: 185,
  heightMeters: 12,
};

describe('Stage 2: Roof Capture Planner, Slippy-Tile Grid & Before/After Roof Delta', () => {
  it('computes accurate sub-centimeter GSD and damage-readiness tiers for real drone sensors', () => {
    const p1Low = computeRoofGsd(DRONE_SENSOR_PRESETS['matrice-p1'], 18);
    expect(p1Low.gsdMmPerPx).toBeLessThanOrEqual(3.0);
    expect(p1Low.tier).toBe('hail-bruising');

    const mavicMid = computeRoofGsd(DRONE_SENSOR_PRESETS.mavic3e, 20);
    expect(mavicMid.gsdMmPerPx).toBeGreaterThan(3.0);
    expect(mavicMid.gsdMmPerPx).toBeLessThanOrEqual(8.0);
    expect(mavicMid.tier).toBe('shingle-dent');

    const virtualHigh = computeRoofGsd(DRONE_SENSOR_PRESETS['nodrone-virtual'], 60);
    expect(virtualHigh.gsdMmPerPx).toBeGreaterThan(8.0);
    expect(virtualHigh.tier).toBe('wind-uplift');
  });

  it('generates crosshatch nadir + 45-degree oblique roof inspection waypoints above roof peak', () => {
    const plan = generateRoofInspectionPlan({
      box: SAMPLE_ROOF_BOX,
      sensorId: 'mavic3e',
      aglAboveRoofMeters: 18,
      frontOverlapPct: 80,
      sideOverlapPct: 75,
      pattern: 'crosshatch-oblique',
    });

    expect(plan.roofPeakEllipsoidMeters).toBe(197);
    expect(plan.nadirCount).toBeGreaterThan(4);
    expect(plan.obliqueCount).toBe(16);
    expect(plan.waypoints.length).toBe(plan.nadirCount + plan.obliqueCount);
    expect(plan.totalDistanceMeters).toBeGreaterThan(100);
    expect(plan.estimatedFlightMinutes).toBeGreaterThan(0);

    const nadirWps = plan.waypoints.filter((w) => w.leg !== 'oblique-orbit');
    const obliqueWps = plan.waypoints.filter((w) => w.leg === 'oblique-orbit');
    expect(nadirWps.every((w) => w.altEllipsoidMeters === 215 && w.gimbalPitchDeg <= -85)).toBe(true);
    expect(obliqueWps.every((w) => w.gimbalPitchDeg === -45 && w.altEllipsoidMeters > plan.roofPeakEllipsoidMeters)).toBe(true);
  });

  it('exports valid GeoJSON flight lines/waypoints and Litchi/DJI CSV mission rows', () => {
    const plan = generateRoofInspectionPlan({
      box: SAMPLE_ROOF_BOX,
      sensorId: 'matrice-p1',
      aglAboveRoofMeters: 15,
      frontOverlapPct: 80,
      sideOverlapPct: 75,
      pattern: 'perimeter-oblique',
    });

    const geoJson = buildInspectionPlanGeoJson(plan) as {
      type: string;
      features: Array<{ geometry: { type: string }; properties: Record<string, unknown> }>;
    };
    expect(geoJson.type).toBe('FeatureCollection');
    expect(geoJson.features[0].geometry.type).toBe('LineString');
    expect(geoJson.features.length).toBe(1 + plan.waypoints.length);

    const csvLines = buildInspectionWaypointsCsv(plan).split('\n');
    expect(csvLines[0]).toContain('latitude,longitude,altitude(m),heading(deg)');
    expect(csvLines.length).toBe(1 + plan.waypoints.length);
    const firstRowCols = csvLines[1].split(',');
    expect(firstRowCols.length).toBe(11);
    expect(Number(firstRowCols[7])).toBe(-45);
  });

  it('computes bounded Web Mercator slippy-tile grids and sub-tile crop rectangles', () => {
    const tightGrid = computeBBoxTileGrid(SAMPLE_ROOF_BOX, 19, 4);
    expect(tightGrid.cols).toBeLessThanOrEqual(4);
    expect(tightGrid.rows).toBeLessThanOrEqual(4);
    expect(tightGrid.tiles.length).toBe(tightGrid.cols * tightGrid.rows);
    expect(tightGrid.cropX).toBeGreaterThanOrEqual(0);
    expect(tightGrid.cropY).toBeGreaterThanOrEqual(0);
    expect(tightGrid.cropX + tightGrid.cropWidth).toBeLessThanOrEqual(tightGrid.cols * tightGrid.tileSizePx);
    expect(tightGrid.cropY + tightGrid.cropHeight).toBeLessThanOrEqual(tightGrid.rows * tightGrid.tileSizePx);

    // Wide area steps zoom down cleanly to respect maxTilesPerAxis
    const wideGrid = computeBBoxTileGrid(
      { south: 33.50, north: 33.54, west: -86.83, east: -86.79 },
      19,
      4
    );
    expect(wideGrid.zoom).toBeLessThan(19);
    expect(wideGrid.cols).toBeLessThanOrEqual(4);
    expect(wideGrid.rows).toBeLessThanOrEqual(4);
  });

  it('compensates uniform sun-angle luminance shifts while flagging localized roof changes', () => {
    const pxCount = 100;
    const before = new Uint8ClampedArray(pxCount * 4);
    const afterUniformBright = new Uint8ClampedArray(pxCount * 4);
    const afterDamagedPatch = new Uint8ClampedArray(pxCount * 4);

    for (let i = 0; i < pxCount; i++) {
      const off = i * 4;
      before[off] = 100;
      before[off + 1] = 105;
      before[off + 2] = 110;
      before[off + 3] = 255;

      // Uniform +25 brightness shift across entire roof -> should register ~0% real change
      afterUniformBright[off] = 125;
      afterUniformBright[off + 1] = 130;
      afterUniformBright[off + 2] = 135;
      afterUniformBright[off + 3] = 255;

      // Localized bright blue tarp / torn decking patch covering 25% of roof
      if (i < 25) {
        afterDamagedPatch[off] = 20;
        afterDamagedPatch[off + 1] = 140;
        afterDamagedPatch[off + 2] = 240;
      } else {
        afterDamagedPatch[off] = 100;
        afterDamagedPatch[off + 1] = 105;
        afterDamagedPatch[off + 2] = 110;
      }
      afterDamagedPatch[off + 3] = 255;
    }

    const uniformRes = computeBeforeAfterRoofDelta(before, afterUniformBright);
    expect(uniformRes.changedPixelPct).toBe(0);
    expect(uniformRes.severityLabel).toBe('Minimal Change');

    const mask = new Uint8ClampedArray(pxCount * 4);
    const damageRes = computeBeforeAfterRoofDelta(before, afterDamagedPatch, mask, 34);
    expect(damageRes.changedPixelPct).toBeGreaterThanOrEqual(20);
    expect(damageRes.hotspotScore).toBeGreaterThanOrEqual(45);
    expect(damageRes.severityLabel).toBe('High Roof/Surface Change');
    // Changed pixels receive non-zero alpha in heatmap mask, untouched pixels remain transparent
    expect(mask[3]).toBeGreaterThan(0);
    expect(mask[99 * 4 + 3]).toBe(0);
  });
});
