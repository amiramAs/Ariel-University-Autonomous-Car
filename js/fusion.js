/**
 * Pure Depth-Map Sector Extraction & Hybrid Sensor Fusion (Method B + Depth Anything V2).
 *
 * Depth Anything V2 outputs relative disparity (`0` = farthest, `255` = nearest).
 * We analyze the obstacle corridor band (`y = 0.36..0.78`) across the exact same N vertical
 * sectors as Method B, convert each sector's 85th-percentile nearness into clearance [0..1],
 * and conservatively fuse both sensors so neither shadows nor white walls fool the car.
 */

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function percentile(arr, p) {
  if (!arr.length) return 0;
  arr.sort((a, b) => a - b);
  const idx = Math.min(arr.length - 1, Math.floor(arr.length * p));
  return arr[idx];
}

/**
 * Extracts N sector clearances [0..1] from a Depth Anything grayscale disparity buffer.
 *
 * Splits each vertical sector into TWO vehicle-height bands:
 * 1. Upper overhang band (`depthBodyTop` .. 0.50): catches overhanging chair seats, desk tops,
 *    and armrests so the tall ride-on jeep NEVER tries to drive underneath a chair or table!
 * 2. Lower obstacle band (0.50 .. 0.80): catches chair legs, backpacks, shoes, and low walls.
 *
 * Takes the closer (more dangerous) reading of the two bands.
 */
export function extractDepthSectors(depthData, width, height, config, channels = 1) {
  const sectorCount = Math.max(3, config.sectorCount || 7);
  const fovDeg = config.cameraFovDeg ?? 68;
  const roiTop = config.roiTop ?? 0.42;
  const roiBottom = config.roiBottom ?? 0.96;

  const upperTopPx = Math.max(0, Math.floor(height * (config.depthBodyTop ?? 0.20)));
  const splitPx = Math.floor(height * 0.50);
  const lowerBottomPx = Math.min(height - 1, Math.floor(height * 0.80));

  const nearThr = config.depthNearThreshold ?? 0.74;
  const farThr = config.depthFarThreshold ?? 0.28;
  const range = Math.max(0.1, nearThr - farThr);

  const xMinNorm = 0.12;
  const xMaxNorm = 0.88;
  const colHalfW = Math.max(2, Math.round(width * 0.04));

  const sectors = [];
  const upperSamples = [];
  const lowerSamples = [];

  for (let i = 0; i < sectorCount; i++) {
    const t = sectorCount === 1 ? 0.5 : i / (sectorCount - 1);
    const normX = xMinNorm + t * (xMaxNorm - xMinNorm);
    const cx = Math.round(normX * width);
    const xStart = Math.max(0, cx - colHalfW);
    const xEnd = Math.min(width - 1, cx + colHalfW);
    const angleDeg = (t - 0.5) * fovDeg;

    upperSamples.length = 0;
    for (let y = upperTopPx; y < splitPx; y += 2) {
      const rowOffset = y * width;
      for (let x = xStart; x <= xEnd; x += 2) {
        upperSamples.push(depthData[(rowOffset + x) * channels]);
      }
    }

    lowerSamples.length = 0;
    for (let y = splitPx; y <= lowerBottomPx; y += 2) {
      const rowOffset = y * width;
      for (let x = xStart; x <= xEnd; x += 2) {
        lowerSamples.push(depthData[(rowOffset + x) * channels]);
      }
    }

    const upperNear = percentile(upperSamples, 0.85) / 255;
    const lowerNear = percentile(lowerSamples, 0.85) / 255;
    const worstNear = Math.max(upperNear, lowerNear);
    const isOverhang = upperNear > lowerNear + 0.08 && upperNear > farThr + 0.15;

    const clearance = clamp((nearThr - worstNear) / range, 0, 1);
    const hitNormY = roiBottom - clearance * (roiBottom - roiTop);

    sectors.push({
      index: i,
      normX,
      angleDeg,
      clearance,
      nearness: worstNear,
      overhang: isOverhang,
      hitDetected: clearance < 0.92,
      hitReason: isOverhang ? 'depth-overhang' : 'depth',
      startNormY: roiBottom,
      hitNormY,
    });
  }

  return {
    sectors,
    roiTop,
    roiBottom,
    source: 'depth',
  };
}

/**
 * Fuses Method B (30 FPS Floor Virtual LiDAR) and Depth Anything V2 sector clearances.
 *
 * Modes:
 * - 'floor':  Method B only
 * - 'depth':  Depth Anything V2 only (falls back to floor if depth frame unavailable)
 * - 'hybrid': Safety-aware fusion combining weighted average + conservative minimum cap
 */
export function fusePerceptionSectors(floorResult, depthResult, config) {
  const mode = config.perceptionMode || 'floor';

  if (mode === 'floor' || !depthResult || !depthResult.sectors) {
    return {
      ...floorResult,
      activeMode: 'floor',
    };
  }

  if (mode === 'depth') {
    return {
      ...depthResult,
      floorModel: floorResult ? floorResult.floorModel : null,
      activeMode: 'depth',
    };
  }

  // Hybrid mode: combine floor & AI depth per sector
  const wDepth = clamp(config.depthWeight ?? 0.55, 0, 1);
  const wFloor = 1 - wDepth;
  const roiTop = floorResult.roiTop;
  const roiBottom = floorResult.roiBottom;
  const roiSpan = Math.max(0.05, roiBottom - roiTop);

  const fusedSectors = floorResult.sectors.map((fs, i) => {
    const ds = depthResult.sectors[i];
    if (!ds) return fs;

    const weighted = wFloor * fs.clearance + wDepth * ds.clearance;
    // Safety cap: if EITHER sensor sees a very close obstacle (e.g. white wall or dark cord),
    // don't let the other sensor completely average away the danger!
    const conservativeCap = Math.min(fs.clearance, ds.clearance) + 0.14;
    const clearance = clamp(Math.min(weighted, conservativeCap), 0, 1);
    const hitNormY = roiBottom - clearance * roiSpan;

    return {
      ...fs,
      clearance,
      floorClearance: fs.clearance,
      depthClearance: ds.clearance,
      hitDetected: clearance < 0.95,
      hitReason: ds.clearance < fs.clearance ? 'depth' : fs.hitReason,
      hitNormY,
    };
  });

  return {
    ...floorResult,
    sectors: fusedSectors,
    activeMode: 'hybrid',
  };
}
