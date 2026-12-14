/**
 * Method B Perception Engine: Pure-JS "Free-Floor Virtual LiDAR".
 *
 * How it works:
 * 1. Downscales the camera frame to a compact buffer (default 160x120) for 30 FPS on mobile.
 * 2. Calibrates the floor appearance in YCbCr space (separating luminance from chroma so
 *    indoor shadows are much less likely to look like obstacles).
 * 3. Casts N vertical "virtual LiDAR rays" upward from the bottom of the frame (near the car)
 *    toward the horizon.
 * 4. Marks a pixel as non-floor if its chroma, luminance, or local gradient differs strongly
 *    from the calibrated floor.
 * 5. Requires `minObstacleRun` consecutive obstacle rows before declaring a hit — this
 *    naturally ignores thin 1-2px floor tile grout lines while reliably catching chairs,
 *    backpacks, walls, and table legs.
 */

export function rgbToYCbCr(r, g, b) {
  const y = 0.299 * r + 0.587 * g + 0.114 * b;
  const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
  const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
  return { y, cb, cr };
}

/**
 * Calibrates the floor model from an RGBA pixel buffer inside a normalized rectangle.
 */
export function calibrateFloorFromBuffer(data, width, height, normRect = null) {
  const rect = normRect || { x0: 0.38, y0: 0.84, x1: 0.62, y1: 0.95 };
  const xStart = Math.max(0, Math.floor(rect.x0 * width));
  const xEnd = Math.min(width - 1, Math.ceil(rect.x1 * width));
  const yStart = Math.max(0, Math.floor(rect.y0 * height));
  const yEnd = Math.min(height - 1, Math.ceil(rect.y1 * height));

  let sumY = 0;
  let sumCb = 0;
  let sumCr = 0;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let count = 0;

  for (let y = yStart; y <= yEnd; y++) {
    for (let x = xStart; x <= xEnd; x++) {
      const idx = (y * width + x) * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      const ycc = rgbToYCbCr(r, g, b);
      sumY += ycc.y;
      sumCb += ycc.cb;
      sumCr += ycc.cr;
      sumR += r;
      sumG += g;
      sumB += b;
      count++;
    }
  }

  if (count === 0) {
    return {
      y: 160,
      cb: 128,
      cr: 128,
      stdY: 12,
      stdCb: 6,
      stdCr: 6,
      sampleRgb: [160, 160, 160],
      patch: rect,
      calibratedAt: Date.now(),
    };
  }

  const meanY = sumY / count;
  const meanCb = sumCb / count;
  const meanCr = sumCr / count;

  let varY = 0;
  let varCb = 0;
  let varCr = 0;

  for (let y = yStart; y <= yEnd; y++) {
    for (let x = xStart; x <= xEnd; x++) {
      const idx = (y * width + x) * 4;
      const ycc = rgbToYCbCr(data[idx], data[idx + 1], data[idx + 2]);
      const dy = ycc.y - meanY;
      const dcb = ycc.cb - meanCb;
      const dcr = ycc.cr - meanCr;
      varY += dy * dy;
      varCb += dcb * dcb;
      varCr += dcr * dcr;
    }
  }

  return {
    y: meanY,
    cb: meanCb,
    cr: meanCr,
    stdY: Math.sqrt(varY / count),
    stdCb: Math.sqrt(varCb / count),
    stdCr: Math.sqrt(varCr / count),
    sampleRgb: [
      Math.round(sumR / count),
      Math.round(sumG / count),
      Math.round(sumB / count),
    ],
    patch: rect,
    calibratedAt: Date.now(),
  };
}

/**
 * Pure pixel-buffer analyzer (works identically in Browser and Node unit tests).
 * Returns an array of sector readings with normalized clearances [0..1] and hit points.
 */
export function analyzeFloorBuffer(data, width, height, floorModel, config) {
  const sectorCount = Math.max(3, config.sectorCount || 7);
  const halfW = Math.max(1, config.sectorHalfWidthPx || 4);
  const roiTopPx = Math.max(1, Math.floor((config.roiTop ?? 0.42) * height));
  const roiBottomPx = Math.min(height - 2, Math.floor((config.roiBottom ?? 0.96) * height));
  const roiHeightPx = Math.max(1, roiBottomPx - roiTopPx);

  // Adaptive tolerances combine user slider values with floor texture variance
  const chromaTol = (config.chromaTolerance ?? 22) + Math.min(10, (floorModel.stdCb + floorModel.stdCr) * 0.6);
  const chromaTolSq = chromaTol * chromaTol;
  const lumaTol = (config.lumaTolerance ?? 42) + Math.min(18, floorModel.stdY * 0.8);
  const edgeGradThreshold = (config.edgeThreshold ?? 38) * 2;
  const minRun = Math.max(1, config.minObstacleRun ?? 4);
  const rowHitRatio = config.floorEdgeRatio ?? 0.45;
  const fovDeg = config.cameraFovDeg ?? 68;

  // Precompute luma buffer for ROI rows (+1 padding above and below for gradient)
  const luma = new Float32Array(width * height);
  const yPreStart = Math.max(0, roiTopPx - 1);
  const yPreEnd = Math.min(height - 1, roiBottomPx + 1);
  for (let y = yPreStart; y <= yPreEnd; y++) {
    const rowOffset = y * width;
    for (let x = 0; x < width; x++) {
      const idx = (rowOffset + x) * 4;
      luma[rowOffset + x] = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
    }
  }

  const sectors = [];
  const xMinNorm = 0.12;
  const xMaxNorm = 0.88;

  for (let i = 0; i < sectorCount; i++) {
    const t = sectorCount === 1 ? 0.5 : i / (sectorCount - 1);
    const normX = xMinNorm + t * (xMaxNorm - xMinNorm);
    const cx = Math.round(normX * width);
    const xStart = Math.max(1, cx - halfW);
    const xEnd = Math.min(width - 2, cx + halfW);
    const sliceWidth = Math.max(1, xEnd - xStart + 1);
    const angleDeg = (t - 0.5) * fovDeg;

    let runLength = 0;
    let hitY = roiTopPx;
    let hitDetected = false;
    let hitReason = 'clear';

    for (let y = roiBottomPx; y >= roiTopPx; y--) {
      const rowOffset = y * width;
      let obstaclePixels = 0;
      let colorHits = 0;
      let edgeHits = 0;

      for (let x = xStart; x <= xEnd; x++) {
        const idx = (rowOffset + x) * 4;
        const r = data[idx];
        const g = data[idx + 1];
        const b = data[idx + 2];

        const yVal = luma[rowOffset + x];
        const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
        const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;

        const dcb = cb - floorModel.cb;
        const dcr = cr - floorModel.cr;
        const chromaDistSq = dcb * dcb + dcr * dcr;
        const lumaDiff = Math.abs(yVal - floorModel.y);

        // Fast 2-tap central-difference gradient magnitude
        const gx = Math.abs(luma[rowOffset + x + 1] - luma[rowOffset + x - 1]);
        const gy = Math.abs(luma[(y + 1) * width + x] - luma[(y - 1) * width + x]);
        const grad = gx + gy;

        const isColorMismatch = chromaDistSq > chromaTolSq || lumaDiff > lumaTol;
        const isStrongEdge = grad > edgeGradThreshold;

        if (isColorMismatch || isStrongEdge) {
          obstaclePixels++;
          if (isColorMismatch) colorHits++;
          if (isStrongEdge) edgeHits++;
        }
      }

      if (obstaclePixels / sliceWidth >= rowHitRatio) {
        runLength++;
        if (runLength >= minRun) {
          // Record the bottom-most edge where this obstacle started
          hitY = Math.min(roiBottomPx, y + minRun - 1);
          hitDetected = true;
          hitReason = colorHits >= edgeHits ? 'color' : 'edge';
          break;
        }
      } else {
        // Gentle decay lets us stay resilient to single-row gaps in textured obstacles
        runLength = Math.max(0, runLength - 1);
      }
    }

    const clearance = Math.max(0, Math.min(1, (roiBottomPx - hitY) / roiHeightPx));

    sectors.push({
      index: i,
      normX,
      angleDeg,
      clearance,
      hitDetected,
      hitReason,
      startNormY: roiBottomPx / height,
      hitNormY: hitY / height,
    });
  }

  return {
    sectors,
    roiTop: roiTopPx / height,
    roiBottom: roiBottomPx / height,
    floorModel,
  };
}

/**
 * Browser wrapper managing the offscreen processing canvas and floor calibration state.
 */
export class FloorPerception {
  constructor(config) {
    this.config = config;
    this.canvas = document.createElement('canvas');
    this.canvas.width = config.processWidth;
    this.canvas.height = config.processHeight;
    this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
    this.floorModel = null;
    this.lastImageData = null;
  }

  resetCalibration() {
    this.floorModel = null;
  }

  /**
   * Calibrates floor around a normalized point (nx, ny) in [0..1], e.g. from user tap.
   */
  calibrateAtPoint(nx, ny, radius = 0.06) {
    if (!this.lastImageData) return false;
    const rect = {
      x0: Math.max(0.02, nx - radius),
      y0: Math.max(0.02, ny - radius),
      x1: Math.min(0.98, nx + radius),
      y1: Math.min(0.98, ny + radius),
    };
    this.floorModel = calibrateFloorFromBuffer(
      this.lastImageData.data,
      this.canvas.width,
      this.canvas.height,
      rect
    );
    return true;
  }

  /**
   * Calibrates floor from the default bottom-center patch directly in front of the car.
   */
  calibrateDefaultPatch() {
    if (!this.lastImageData) return false;
    this.floorModel = calibrateFloorFromBuffer(
      this.lastImageData.data,
      this.canvas.width,
      this.canvas.height
    );
    return true;
  }

  /**
   * Processes a video element or canvas source (optionally cropped to `sourceRect`) and returns sector clearances.
   */
  processFrame(source, config = this.config, sourceRect = null) {
    const w = config.processWidth || 160;
    const h = config.processHeight || 120;
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }

    if (sourceRect) {
      this.ctx.drawImage(
        source,
        sourceRect.dx,
        sourceRect.dy,
        sourceRect.dw,
        sourceRect.dh,
        0,
        0,
        w,
        h
      );
    } else {
      this.ctx.drawImage(source, 0, 0, w, h);
    }
    const imageData = this.ctx.getImageData(0, 0, w, h);
    this.lastImageData = imageData;

    if (!this.floorModel) {
      this.floorModel = calibrateFloorFromBuffer(imageData.data, w, h);
    }

    return analyzeFloorBuffer(imageData.data, w, h, this.floorModel, config);
  }
}
