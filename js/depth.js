/**
 * Browser Manager for Depth Anything V2 Small (Web Worker + Inferno Heatmap PIP Renderer).
 */

import { extractDepthSectors } from './fusion.js';

// Precomputed 256-entry Inferno-inspired LUT (dark purple = far, orange/yellow = near obstacle)
const COLORMAP_LUT = (() => {
  const stops = [
    [0, [18, 12, 54]],
    [64, [87, 16, 110]],
    [128, [188, 55, 84]],
    [192, [249, 142, 9]],
    [255, [252, 255, 164]],
  ];
  const lut = new Uint8ClampedArray(256 * 3);
  for (let i = 0; i < 256; i++) {
    let s0 = stops[0];
    let s1 = stops[stops.length - 1];
    for (let k = 0; k < stops.length - 1; k++) {
      if (i >= stops[k][0] && i <= stops[k + 1][0]) {
        s0 = stops[k];
        s1 = stops[k + 1];
        break;
      }
    }
    const t = s1[0] === s0[0] ? 0 : (i - s0[0]) / (s1[0] - s0[0]);
    lut[i * 3] = Math.round(s0[1][0] + t * (s1[1][0] - s0[1][0]));
    lut[i * 3 + 1] = Math.round(s0[1][1] + t * (s1[1][1] - s0[1][1]));
    lut[i * 3 + 2] = Math.round(s0[1][2] + t * (s1[1][2] - s0[1][2]));
  }
  return lut;
})();

export class DepthEstimatorManager {
  constructor(onStatusChange = () => {}) {
    this.worker = null;
    this.status = 'idle'; // 'idle' | 'loading' | 'ready' | 'error'
    this.progress = 0;
    this.backend = '';
    this.errorMsg = '';
    this.busy = false;
    this.latencyMs = 0;
    this.lastFrameAt = 0;
    this.lastDepth = null; // { data, width, height, channels, timestamp }
    this.onStatusChange = onStatusChange;

    // Offscreen canvas used to render the colorized heatmap PIP
    this.pipCanvas = document.createElement('canvas');
    this.pipCtx = this.pipCanvas.getContext('2d');
  }

  async ensureLoaded() {
    if (this.status === 'ready') return true;
    if (this.status === 'loading') return false;

    this.status = 'loading';
    this.progress = 0;
    this.errorMsg = '';
    this._emit();

    return new Promise((resolve) => {
      try {
        this.worker = new Worker(new URL('./depth-worker.js', import.meta.url), {
          type: 'module',
        });

        this.worker.onmessage = (event) => {
          const msg = event.data;
          if (!msg) return;

          if (msg.type === 'progress') {
            this.progress = msg.progress;
            this._emit();
          } else if (msg.type === 'ready') {
            this.status = 'ready';
            this.backend = msg.backend || 'AI';
            this.progress = 100;
            this._emit();
            resolve(true);
          } else if (msg.type === 'error') {
            this.status = 'error';
            this.errorMsg = msg.error || 'שגיאה בטעינת מודל העומק';
            this._emit();
            resolve(false);
          } else if (msg.type === 'result') {
            this.busy = false;
            this.latencyMs = msg.latencyMs || 0;
            this.backend = msg.backend || this.backend;
            const data = new Uint8ClampedArray(msg.depthBuffer);
            this.lastDepth = {
              data,
              width: msg.width,
              height: msg.height,
              channels: msg.channels || 1,
              timestamp: performance.now(),
            };
            this._updatePipCanvas(this.lastDepth);
          } else if (msg.type === 'infer_error') {
            this.busy = false;
          }
        };

        this.worker.onerror = (err) => {
          this.status = 'error';
          this.busy = false;
          this.errorMsg = err?.message || 'שגיאת Web Worker';
          this._emit();
          resolve(false);
        };

        this.worker.postMessage({ type: 'init' });
      } catch (err) {
        this.status = 'error';
        this.errorMsg = err?.message || String(err);
        this._emit();
        resolve(false);
      }
    });
  }

  /**
   * Submits the latest downscaled RGBA buffer to the worker if idle (non-blocking!).
   */
  submitFrame(rgbaUint8, width, height) {
    if (this.status !== 'ready' || this.busy || !this.worker) return;
    const now = performance.now();
    // Avoid back-to-back saturation on mobile thermals (cap at ~10 Hz max)
    if (now - this.lastFrameAt < 90) return;

    this.busy = true;
    this.lastFrameAt = now;
    const copy = new Uint8ClampedArray(rgbaUint8);
    this.worker.postMessage(
      {
        type: 'infer',
        width,
        height,
        rgbaBuffer: copy.buffer,
      },
      [copy.buffer]
    );
  }

  /**
   * Computes sector clearances from the latest available depth map (if fresh < 2.5s).
   */
  getLatestSectors(config) {
    if (!this.lastDepth) return null;
    if (performance.now() - this.lastDepth.timestamp > 2500) return null;
    return extractDepthSectors(
      this.lastDepth.data,
      this.lastDepth.width,
      this.lastDepth.height,
      config,
      this.lastDepth.channels
    );
  }

  _updatePipCanvas(depth) {
    const { data, width, height, channels } = depth;
    if (this.pipCanvas.width !== width || this.pipCanvas.height !== height) {
      this.pipCanvas.width = width;
      this.pipCanvas.height = height;
    }
    const imgData = this.pipCtx.createImageData(width, height);
    const dst = imgData.data;
    const total = width * height;
    for (let i = 0; i < total; i++) {
      const v = data[i * channels];
      const lutIdx = v * 3;
      const p = i * 4;
      dst[p] = COLORMAP_LUT[lutIdx];
      dst[p + 1] = COLORMAP_LUT[lutIdx + 1];
      dst[p + 2] = COLORMAP_LUT[lutIdx + 2];
      dst[p + 3] = 255;
    }
    this.pipCtx.putImageData(imgData, 0, 0);
  }

  getPipCanvas() {
    if (!this.lastDepth || this.status !== 'ready') return null;
    return this.pipCanvas;
  }

  getState() {
    return {
      status: this.status,
      progress: this.progress,
      backend: this.backend,
      latencyMs: this.latencyMs,
      errorMsg: this.errorMsg,
      hasFrame: Boolean(this.lastDepth),
    };
  }

  _emit() {
    this.onStatusChange(this.getState());
  }
}
