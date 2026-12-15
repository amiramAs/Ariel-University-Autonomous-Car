/**
 * Visual Target Tracker (Normalized Cross-Correlation + Color Verification).
 *
 * Locks directly onto the visual appearance of the point the user tapped on screen!
 * Designed for 30 FPS on mobile (< 0.5ms/frame via 2-stage coarse-to-fine search on the
 * 160x120 processing buffer).
 *
 * Works hand-in-hand with `HeadingSensor`:
 * - Uses gyroscope rotation delta to predict where the patch moved even during quick turns.
 * - While visually locked (`status === 'locked'`), outputs exact `(normX, normY)` and
 *   continuously corrects gyro drift.
 * - If occluded or off-screen (`status === 'lost'`), gracefully hands off to gyro memory
 *   and automatically re-acquires the visual patch when it re-enters view!
 */

const PATCH_HALF = 7; // 15x15 template
const PATCH_SIZE = PATCH_HALF * 2 + 1;

function extractLumaBuffer(rgba, width, height) {
  const luma = new Float32Array(width * height);
  for (let i = 0, p = 0; i < luma.length; i++, p += 4) {
    luma[i] = 0.299 * rgba[p] + 0.587 * rgba[p + 1] + 0.114 * rgba[p + 2];
  }
  return luma;
}

/**
 * Extracts a zero-mean, unit-norm patch + mean RGB color centered at (cx, cy).
 */
export function extractTemplate(rgba, luma, width, height, cx, cy) {
  const clampedX = Math.max(PATCH_HALF, Math.min(width - 1 - PATCH_HALF, Math.round(cx)));
  const clampedY = Math.max(PATCH_HALF, Math.min(height - 1 - PATCH_HALF, Math.round(cy)));

  const values = new Float32Array(PATCH_SIZE * PATCH_SIZE);
  let sum = 0;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let k = 0;

  for (let dy = -PATCH_HALF; dy <= PATCH_HALF; dy++) {
    const row = (clampedY + dy) * width;
    for (let dx = -PATCH_HALF; dx <= PATCH_HALF; dx++) {
      const idx = row + (clampedX + dx);
      const v = luma[idx];
      values[k++] = v;
      sum += v;
      const p = idx * 4;
      sumR += rgba[p];
      sumG += rgba[p + 1];
      sumB += rgba[p + 2];
    }
  }

  const n = values.length;
  const mean = sum / n;
  let normSq = 0;
  for (let i = 0; i < n; i++) {
    values[i] -= mean;
    normSq += values[i] * values[i];
  }

  return {
    values,
    norm: Math.sqrt(normSq),
    // Low texture variance (flat blank wall) makes pure NCC noisier -> trackable flag
    hasTexture: Math.sqrt(normSq / n) >= 4.5,
    meanRgb: [sumR / n, sumG / n, sumB / n],
    cx: clampedX,
    cy: clampedY,
  };
}

/**
 * Evaluates Normalized Cross-Correlation (NCC) + mild RGB similarity at candidate (cx, cy).
 */
function scoreCandidate(rgba, luma, width, tpl, cx, cy, stride = 1) {
  let sum = 0;
  let count = 0;

  // Compute local mean first
  for (let dy = -PATCH_HALF; dy <= PATCH_HALF; dy += stride) {
    const row = (cy + dy) * width;
    for (let dx = -PATCH_HALF; dx <= PATCH_HALF; dx += stride) {
      sum += luma[row + (cx + dx)];
      count++;
    }
  }
  const mean = sum / count;

  let dot = 0;
  let candNormSq = 0;
  let tplNormSq = 0;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;

  for (let dy = -PATCH_HALF; dy <= PATCH_HALF; dy += stride) {
    const row = (cy + dy) * width;
    const tRow = (dy + PATCH_HALF) * PATCH_SIZE;
    for (let dx = -PATCH_HALF; dx <= PATCH_HALF; dx += stride) {
      const idx = row + (cx + dx);
      const cv = luma[idx] - mean;
      const tv = tpl.values[tRow + (dx + PATCH_HALF)];
      dot += cv * tv;
      candNormSq += cv * cv;
      tplNormSq += tv * tv;

      const p = idx * 4;
      sumR += rgba[p];
      sumG += rgba[p + 1];
      sumB += rgba[p + 2];
    }
  }

  const rDiff = sumR / count - tpl.meanRgb[0];
  const gDiff = sumG / count - tpl.meanRgb[1];
  const bDiff = sumB / count - tpl.meanRgb[2];
  // Normalized RGB similarity in [0..1] (1 = identical color)
  const colorDist = Math.sqrt(rDiff * rDiff + gDiff * gDiff + bDiff * bDiff) / 441.67;
  const colorSim = Math.max(0, 1 - colorDist * 2.2);

  if (candNormSq < 1e-3 || tplNormSq < 1e-3) {
    // Flat region fallback: rely on color similarity only
    return colorSim * 0.72;
  }

  const ncc = dot / Math.sqrt(candNormSq * tplNormSq);
  // Combine structural correlation (80%) + color match (20%)
  return ncc * 0.8 + colorSim * 0.2;
}

/**
 * Pure two-stage coarse-to-fine template matcher (unit-testable in Node!).
 */
export function matchTemplateInBuffer(
  rgba,
  width,
  height,
  template,
  predX,
  predY,
  searchRadiusX = 26,
  searchRadiusY = 18
) {
  const luma = extractLumaBuffer(rgba, width, height);

  const minX = Math.max(PATCH_HALF, Math.round(predX - searchRadiusX));
  const maxX = Math.min(width - 1 - PATCH_HALF, Math.round(predX + searchRadiusX));
  const minY = Math.max(PATCH_HALF, Math.round(predY - searchRadiusY));
  const maxY = Math.min(height - 1 - PATCH_HALF, Math.round(predY + searchRadiusY));

  if (minX > maxX || minY > maxY) {
    return { found: false, score: 0, cx: predX, cy: predY };
  }

  // Stage 1: Coarse search (step 2, subsampled patch)
  let bestX = Math.round((minX + maxX) / 2);
  let bestY = Math.round((minY + maxY) / 2);
  let bestCoarse = -Infinity;

  for (let y = minY; y <= maxY; y += 2) {
    for (let x = minX; x <= maxX; x += 2) {
      const s = scoreCandidate(rgba, luma, width, template, x, y, 2);
      if (s > bestCoarse) {
        bestCoarse = s;
        bestX = x;
        bestY = y;
      }
    }
  }

  // Stage 2: Fine search (±2 px around coarse winner, full 15x15 patch)
  const fMinX = Math.max(PATCH_HALF, bestX - 2);
  const fMaxX = Math.min(width - 1 - PATCH_HALF, bestX + 2);
  const fMinY = Math.max(PATCH_HALF, bestY - 2);
  const fMaxY = Math.min(height - 1 - PATCH_HALF, bestY + 2);

  let finalX = bestX;
  let finalY = bestY;
  let finalScore = -Infinity;

  for (let y = fMinY; y <= fMaxY; y++) {
    for (let x = fMinX; x <= fMaxX; x++) {
      const s = scoreCandidate(rgba, luma, width, template, x, y, 1);
      if (s > finalScore) {
        finalScore = s;
        finalX = x;
        finalY = y;
      }
    }
  }

  return {
    found: finalScore >= 0.62,
    score: finalScore,
    cx: finalX,
    cy: finalY,
    luma,
  };
}

export class VisualTargetTracker {
  constructor() {
    this.active = false;
    this.status = 'idle'; // 'idle' | 'locked' | 'lost'
    this.anchorTemplate = null; // Original tapped patch (prevents long-term drift!)
    this.currentTemplate = null; // Gently updated patch
    this.normX = 0.5;
    this.normY = 0.5;
    this.confidence = 0;
    this.lostFrames = 0;
  }

  clear() {
    this.active = false;
    this.status = 'idle';
    this.anchorTemplate = null;
    this.currentTemplate = null;
    this.confidence = 0;
    this.lostFrames = 0;
  }

  /**
   * Initializes tracking from the RGBA buffer at normalized coordinates (nx, ny).
   */
  lockAt(rgba, width, height, nx, ny) {
    const luma = extractLumaBuffer(rgba, width, height);
    const cx = Math.round(nx * width);
    const cy = Math.round(ny * height);
    const tpl = extractTemplate(rgba, luma, width, height, cx, cy);

    this.anchorTemplate = tpl;
    this.currentTemplate = {
      ...tpl,
      values: new Float32Array(tpl.values),
      meanRgb: [...tpl.meanRgb],
    };
    this.active = true;
    this.status = 'locked';
    this.normX = tpl.cx / width;
    this.normY = tpl.cy / height;
    this.confidence = 1.0;
    this.lostFrames = 0;
    return this.getState();
  }

  /**
   * Tracks the target in the new frame.
   * `gyroDeltaDeg` predicts horizontal pixel shift from camera rotation.
   * `gyroProjectedNormX` is used to re-acquire the object if it went off-screen and returned.
   */
  update(rgba, width, height, { gyroDeltaDeg = 0, fovDeg = 68, gyroProjectedNormX = null } = {}) {
    if (!this.active || !this.anchorTemplate) {
      return this.getState();
    }

    // If the camera turned right (+gyroDeltaDeg), image features shift LEFT (-dx)
    const predictedShiftPx = -(gyroDeltaDeg / Math.max(30, fovDeg)) * width;
    let predX = this.normX * width + predictedShiftPx;
    let predY = this.normY * height;
    let radiusX = 24;
    let radiusY = 16;

    // If lost, attempt re-acquisition around the gyro-predicted X position
    if (this.status === 'lost') {
      if (gyroProjectedNormX !== null && gyroProjectedNormX >= 0.08 && gyroProjectedNormX <= 0.92) {
        predX = gyroProjectedNormX * width;
        radiusX = 34;
        radiusY = 24;
      } else {
        // Still off-screen according to gyro
        this.confidence = 0;
        return this.getState();
      }
    }

    const activeTpl = this.status === 'lost' ? this.anchorTemplate : this.currentTemplate;
    const match = matchTemplateInBuffer(rgba, width, height, activeTpl, predX, predY, radiusX, radiusY);

    // Require slightly stricter confidence to re-acquire after being lost
    const acceptThreshold = this.status === 'lost' ? 0.68 : 0.60;

    if (match.score >= acceptThreshold) {
      // Smooth position slightly to prevent 1px jitter
      const newNormX = match.cx / width;
      const newNormY = match.cy / height;
      const alpha = this.status === 'lost' ? 1.0 : 0.65;
      this.normX = this.normX * (1 - alpha) + newNormX * alpha;
      this.normY = this.normY * (1 - alpha) + newNormY * alpha;
      this.confidence = match.score;
      this.status = 'locked';
      this.lostFrames = 0;

      // Gently adapt template ONLY on high-confidence matches, anchored to original tap
      if (match.score > 0.80 && match.luma) {
        const fresh = extractTemplate(rgba, match.luma, width, height, match.cx, match.cy);
        const adapt = 0.08;
        const anchorPull = 0.04;
        for (let i = 0; i < this.currentTemplate.values.length; i++) {
          this.currentTemplate.values[i] =
            this.currentTemplate.values[i] * (1 - adapt - anchorPull) +
            fresh.values[i] * adapt +
            this.anchorTemplate.values[i] * anchorPull;
        }
        for (let c = 0; c < 3; c++) {
          this.currentTemplate.meanRgb[c] =
            this.currentTemplate.meanRgb[c] * (1 - adapt - anchorPull) +
            fresh.meanRgb[c] * adapt +
            this.anchorTemplate.meanRgb[c] * anchorPull;
        }
      }
    } else {
      this.lostFrames++;
      this.confidence = Math.max(0, match.score);
      if (this.lostFrames >= 3) {
        this.status = 'lost';
      }
    }

    return this.getState();
  }

  getState() {
    return {
      active: this.active,
      status: this.status, // 'idle' | 'locked' | 'lost'
      isLocked: this.active && this.status === 'locked',
      normX: this.normX,
      normY: this.normY,
      confidence: this.confidence,
      hasTexture: this.anchorTemplate ? this.anchorTemplate.hasTexture : false,
    };
  }
}
