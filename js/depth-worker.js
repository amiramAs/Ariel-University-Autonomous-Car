/**
 * Web Worker running Depth Anything V2 Small (`onnx-community/depth-anything-v2-small`)
 * directly in the browser via Transformers.js v3 (WebGPU with automatic WASM fallback).
 *
 * Offloading inference to a Worker keeps the main camera / Virtual LiDAR / Visual Tracker
 * loop running smoothly at 30 FPS without UI freezes.
 */

import { pipeline, env, RawImage } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3';

env.allowLocalModels = false;
env.useBrowserCache = true;

const MODEL_ID = 'onnx-community/depth-anything-v2-small';

let estimator = null;
let activeBackend = null;

async function hasWebGPUAdapter() {
  try {
    if (typeof navigator === 'undefined' || !('gpu' in navigator)) return false;
    const adapter = await navigator.gpu.requestAdapter();
    return Boolean(adapter);
  } catch {
    return false;
  }
}

async function initModel() {
  if (estimator) return { backend: activeBackend };

  const progressCb = (info) => {
    if (!info) return;
    if (info.status === 'progress' && typeof info.progress === 'number') {
      self.postMessage({
        type: 'progress',
        progress: Math.round(info.progress),
        file: info.file || '',
      });
    } else if (info.status === 'initiate' || info.status === 'done') {
      self.postMessage({
        type: 'status',
        status: info.status,
        file: info.file || '',
      });
    }
  };

  const webgpuOk = await hasWebGPUAdapter();

  // Try fastest / smallest quantized options first, with automatic fallback
  const attempts = webgpuOk
    ? [
        { device: 'webgpu', dtype: 'q8', label: 'WebGPU (q8)' },
        { device: 'webgpu', dtype: 'fp16', label: 'WebGPU (fp16)' },
        { device: 'wasm', dtype: 'q8', label: 'WASM (q8)' },
      ]
    : [{ device: 'wasm', dtype: 'q8', label: 'WASM (q8)' }];

  let lastErr = null;
  for (const cfg of attempts) {
    try {
      self.postMessage({ type: 'status', status: `loading:${cfg.label}` });
      estimator = await pipeline('depth-estimation', MODEL_ID, {
        device: cfg.device,
        dtype: cfg.dtype,
        progress_callback: progressCb,
      });
      activeBackend = cfg.label;
      return { backend: activeBackend };
    } catch (err) {
      lastErr = err;
      estimator = null;
    }
  }

  throw lastErr || new Error('Failed to load Depth Anything V2 Small');
}

self.onmessage = async (event) => {
  const msg = event.data;
  if (!msg) return;

  if (msg.type === 'init') {
    try {
      const info = await initModel();
      self.postMessage({ type: 'ready', backend: info.backend });
    } catch (err) {
      self.postMessage({
        type: 'error',
        error: err?.message || String(err),
      });
    }
    return;
  }

  if (msg.type === 'infer') {
    if (!estimator) {
      self.postMessage({ type: 'infer_error', error: 'Model not initialized' });
      return;
    }

    try {
      const t0 = performance.now();
      const rgba = new Uint8ClampedArray(msg.rgbaBuffer);
      const rawImg = new RawImage(rgba, msg.width, msg.height, 4);
      const out = await estimator(rawImg);
      const latencyMs = Math.round(performance.now() - t0);

      // `out.depth` is a single-channel RawImage (0 = farthest, 255 = nearest)
      const depthImg = out.depth;
      const depthCopy = new Uint8ClampedArray(depthImg.data);

      self.postMessage(
        {
          type: 'result',
          width: depthImg.width,
          height: depthImg.height,
          channels: depthImg.channels || 1,
          latencyMs,
          backend: activeBackend,
          depthBuffer: depthCopy.buffer,
        },
        [depthCopy.buffer]
      );
    } catch (err) {
      self.postMessage({
        type: 'infer_error',
        error: err?.message || String(err),
      });
    }
  }
};
