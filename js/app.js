/**
 * Main Application Controller (Feature Branch: Visual Target Lock + Depth Anything V2 Small).
 *
 * Pipeline:
 * Camera / Simulator
 *   -> FloorPerception (30 FPS Method B)
 *   -> DepthEstimatorManager (async Web Worker: Depth Anything V2 Small)
 *   -> Hybrid Fusion (`fusion.js`)
 *   -> VisualTargetTracker (30 FPS NCC) + HeadingSensor (3D Gyro Fusion)
 *   -> NavigationPlanner (VFH + Smoothing + Reverse Mode)
 *   -> OutputController (Giant HUD + LiDAR + AR Reticle + Depth Heatmap PIP + BLE)
 */

import { DEFAULT_CONFIG, COMMANDS, loadConfig, saveConfig } from './config.js';
import { FloorPerception } from './perception.js';
import { HeadingSensor, computeTapAngleOffsetDeg, projectTargetToScreenX } from './sensors.js';
import { VisualTargetTracker } from './tracker.js';
import { DepthEstimatorManager } from './depth.js';
import { fusePerceptionSectors } from './fusion.js';
import { NavigationPlanner } from './planner.js';
import { OutputController, drawPerceptionOverlay } from './output.js';
import { CameraManager, CAMERA_FOV } from './camera.js';
import { RoomSimulator } from './simulator.js';

const dom = {
  hudFrame: document.getElementById('hudFrame'),
  video: document.getElementById('cameraVideo'),
  stageCanvas: document.getElementById('stageCanvas'),
  overlayCanvas: document.getElementById('overlayCanvas'),
  headingBadge: document.getElementById('headingBadge'),
  floorSwatch: document.getElementById('floorSwatch'),
  fpsBadge: document.getElementById('fpsBadge'),
  depthToggleBtn: document.getElementById('depthToggleBtn'),
  lensToggleBtn: document.getElementById('lensToggleBtn'),
  commandCard: document.getElementById('commandCard'),
  arrowIcon: document.getElementById('arrowIcon'),
  commandLabel: document.getElementById('commandLabel'),
  commandReason: document.getElementById('commandReason'),
  toast: document.getElementById('toast'),
  reversePromptBtn: document.getElementById('reversePromptBtn'),
  startOverlay: document.getElementById('startOverlay'),
  startCameraBtn: document.getElementById('startCameraBtn'),
  startSimBtn: document.getElementById('startSimBtn'),
  startError: document.getElementById('startError'),
  lockHeadingBtn: document.getElementById('lockHeadingBtn'),
  reverseBtn: document.getElementById('reverseBtn'),
  calibrateBtn: document.getElementById('calibrateBtn'),
  pauseBtn: document.getElementById('pauseBtn'),
  settingsBtn: document.getElementById('settingsBtn'),
  closeSettingsBtn: document.getElementById('closeSettingsBtn'),
  settingsDrawer: document.getElementById('settingsDrawer'),
  switchModeBtn: document.getElementById('switchModeBtn'),
  fullscreenBtn: document.getElementById('fullscreenBtn'),
  connectBleBtn: document.getElementById('connectBleBtn'),
  bleStatus: document.getElementById('bleStatus'),
  resetConfigBtn: document.getElementById('resetConfigBtn'),
  simBar: document.getElementById('simBar'),
  simHeadingSlider: document.getElementById('simHeadingSlider'),
  simHeadingVal: document.getElementById('simHeadingVal'),
  simScenarioCenter: document.getElementById('simScenarioCenter'),
  simScenarioLeft: document.getElementById('simScenarioLeft'),
  simScenarioBlocked: document.getElementById('simScenarioBlocked'),
  simScenarioClear: document.getElementById('simScenarioClear'),
  // Settings inputs
  optPerceptionMode: document.getElementById('optPerceptionMode'),
  depthDiagText: document.getElementById('depthDiagText'),
  optDepthPip: document.getElementById('optDepthPip'),
  optDepthWeight: document.getElementById('optDepthWeight'),
  valDepthWeight: document.getElementById('valDepthWeight'),
  optDepthNear: document.getElementById('optDepthNear'),
  valDepthNear: document.getElementById('valDepthNear'),
  optRearLens: document.getElementById('optRearLens'),
  cameraDiagText: document.getElementById('cameraDiagText'),
  optFov: document.getElementById('optFov'),
  valFov: document.getElementById('valFov'),
  optDebugOverlay: document.getElementById('optDebugOverlay'),
  optSound: document.getElementById('optSound'),
  optChroma: document.getElementById('optChroma'),
  optLuma: document.getElementById('optLuma'),
  optEdge: document.getElementById('optEdge'),
  optSectors: document.getElementById('optSectors'),
  optVehicleWidth: document.getElementById('optVehicleWidth'),
  optStop: document.getElementById('optStop'),
  optHeading: document.getElementById('optHeading'),
  optSmooth: document.getElementById('optSmooth'),
  valChroma: document.getElementById('valChroma'),
  valLuma: document.getElementById('valLuma'),
  valEdge: document.getElementById('valEdge'),
  valSectors: document.getElementById('valSectors'),
  valStop: document.getElementById('valStop'),
  valHeading: document.getElementById('valHeading'),
  valSmooth: document.getElementById('valSmooth'),
};

const stageCtx = dom.stageCanvas.getContext('2d');
const overlayCtx = dom.overlayCanvas.getContext('2d');

let config = loadConfig();
const camera = new CameraManager(dom.video);
const perception = new FloorPerception(config);
const sensors = new HeadingSensor();
const tracker = new VisualTargetTracker();
const planner = new NavigationPlanner(config);
const simulator = new RoomSimulator(640, 480);

const depthAI = new DepthEstimatorManager((st) => {
  updateDepthUI(st);
  if (st.status === 'ready') {
    showToast(`🧠 Depth Anything V2 מוכן! (${st.backend})`, 2600);
  } else if (st.status === 'error') {
    showToast(`שגיאה בטעינת עומק AI: ${st.errorMsg}`, 3500);
    if (config.perceptionMode !== 'floor') {
      config.perceptionMode = 'floor';
      saveConfig(config);
      syncSettingsUI();
    }
  }
});

const output = new OutputController(
  {
    hudFrame: dom.hudFrame,
    commandLabel: dom.commandLabel,
    commandReason: dom.commandReason,
    arrowIcon: dom.arrowIcon,
    headingBadge: dom.headingBadge,
  },
  (statusText) => {
    dom.bleStatus.textContent = statusText;
    showToast(statusText);
  }
);

let running = false;
let paused = false;
let reverseMode = false;
let simUltrawide = false;
let wakeLock = null;
let rafId = null;
let lastFrameTime = performance.now();
let fpsEma = 30;
let toastTimer = null;
let stuckStopSince = null;
let activeViewRect = { dx: 0, dy: 0, dw: 1, dh: 1 };

function showToast(msg, durationMs = 2200) {
  dom.toast.textContent = msg;
  dom.toast.classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    dom.toast.classList.remove('visible');
  }, durationMs);
}

function resizeCanvases() {
  const rect = dom.hudFrame.getBoundingClientRect();
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = Math.max(1, Math.round(rect.width * dpr));
  const h = Math.max(1, Math.round(rect.height * dpr));
  if (dom.stageCanvas.width !== w || dom.stageCanvas.height !== h) {
    dom.stageCanvas.width = w;
    dom.stageCanvas.height = h;
    dom.overlayCanvas.width = w;
    dom.overlayCanvas.height = h;
  }
}

function drawContainFrame(source, srcW, srcH, mirrorX = false) {
  const dstW = dom.stageCanvas.width;
  const dstH = dom.stageCanvas.height;
  if (!srcW || !srcH || !dstW || !dstH) return null;

  const srcAspect = srcW / srcH;
  const dstAspect = dstW / dstH;
  let dw = dstW;
  let dh = dstH;
  let dx = 0;
  let dy = 0;

  if (srcAspect > dstAspect) {
    dw = dstW;
    dh = dstW / srcAspect;
    dx = 0;
    dy = Math.max(0, (dstH - dh) * 0.56);
  } else {
    dh = dstH;
    dw = dstH * srcAspect;
    dx = (dstW - dw) / 2;
    dy = 0;
  }

  stageCtx.fillStyle = '#0b0f17';
  stageCtx.fillRect(0, 0, dstW, dstH);

  stageCtx.save();
  if (mirrorX) {
    stageCtx.translate(dx + dw, dy);
    stageCtx.scale(-1, 1);
    stageCtx.drawImage(source, 0, 0, srcW, srcH, 0, 0, dw, dh);
  } else {
    stageCtx.drawImage(source, 0, 0, srcW, srcH, dx, dy, dw, dh);
  }
  stageCtx.restore();

  activeViewRect = { dx, dy, dw, dh };
  return activeViewRect;
}

async function requestWakeLock() {
  try {
    if ('wakeLock' in navigator) {
      wakeLock = await navigator.wakeLock.request('screen');
    }
  } catch {
    // Non-fatal
  }
}

function populateRearLensSelector() {
  const sel = dom.optRearLens;
  sel.innerHTML = '';
  if (dom.cameraDiagText) {
    dom.cameraDiagText.textContent = config.simulationMode
      ? 'מצב סימולציה פעיל'
      : camera.getDiagnosticsText();
  }
  if (camera.rearDevices.length === 0) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = 'מצלמה ראשית (ברירת מחדל)';
    sel.appendChild(opt);
    return;
  }

  camera.rearDevices.forEach((dev, idx) => {
    const opt = document.createElement('option');
    opt.value = dev.deviceId;
    const rawName = dev.label ? dev.label.trim() : `מצלמה אחורית ${idx + 1}`;
    opt.textContent = rawName.length > 30 ? rawName.slice(0, 30) + '…' : rawName;
    if (dev.deviceId === camera.currentDeviceId) {
      opt.selected = true;
    }
    sel.appendChild(opt);
  });
}

function updateDepthUI(st = depthAI.getState()) {
  const mode = config.perceptionMode || 'floor';

  if (st.status === 'loading') {
    dom.depthToggleBtn.textContent = `🧠 ${st.progress}%`;
    dom.depthToggleBtn.classList.add('ai-active');
    dom.depthDiagText.textContent = `טוען Depth Anything V2 Small... ${st.progress}% (יורד פעם אחת ונשמר במטמון)`;
    return;
  }

  if (st.status === 'ready') {
    const labelMap = {
      floor: '⚡ רצפה',
      hybrid: '🧠 היברידי',
      depth: '🗺️ עומק',
    };
    dom.depthToggleBtn.textContent = labelMap[mode] || '🧠 AI';
    dom.depthToggleBtn.classList.toggle('ai-active', mode !== 'floor');
    const ms = st.latencyMs ? `${st.latencyMs}ms` : 'ממתין לפריים';
    dom.depthDiagText.textContent = `פעיל: ${st.backend} | זמן חישוב: ${ms}`;
    return;
  }

  if (st.status === 'error') {
    dom.depthToggleBtn.textContent = '🧠 AI';
    dom.depthToggleBtn.classList.remove('ai-active');
    dom.depthDiagText.textContent = `שגיאה: ${st.errorMsg}`;
    return;
  }

  dom.depthToggleBtn.textContent = '🧠 AI';
  dom.depthToggleBtn.classList.remove('ai-active');
  dom.depthDiagText.textContent = 'סטטוס עומק AI: כבוי (לחץ 🧠 AI להפעלה, ~25MB)';
}

function updateCameraButtonsUI() {
  dom.reverseBtn.classList.toggle('reverse-active', reverseMode);
  dom.reverseBtn.textContent = reverseMode ? '⬆️ קדימה' : '🔄 רוורס';

  const canToggleWide = config.simulationMode || camera.hasUltrawideOption();
  dom.lensToggleBtn.classList.toggle('hidden', reverseMode || !canToggleWide);

  const isWide = config.simulationMode ? simUltrawide : camera.ultrawideActive;
  dom.lensToggleBtn.textContent = isWide ? '0.5x' : '1x';
  dom.lensToggleBtn.classList.toggle('active', !reverseMode && isWide);

  if (reverseMode) {
    dom.reversePromptBtn.classList.add('hidden');
  }
}

async function activatePerceptionMode(mode) {
  config.perceptionMode = mode;
  saveConfig(config);
  syncSettingsUI();

  if (mode !== 'floor' && depthAI.status !== 'ready') {
    showToast('טוען Depth Anything V2 Small ברקע (~25MB)... שיטה ב׳ ממשיכה לרוץ בינתיים', 3200);
    await depthAI.ensureLoaded();
  }
  updateDepthUI();
}

async function startCameraMode() {
  dom.startError.classList.add('hidden');
  config.simulationMode = false;
  reverseMode = false;
  sensors.setVirtualHeading(null);
  tracker.clear();
  dom.simBar.classList.add('hidden');
  dom.switchModeBtn.textContent = 'עבור לסימולציה';

  try {
    const status = await camera.startRear({ preferUltrawide: Boolean(config.preferUltrawide) });
    config.cameraFovDeg = status.estimatedFovDeg;
    populateRearLensSelector();
    syncSettingsUI();

    await sensors.start();
    await requestWakeLock();

    perception.resetCalibration();
    planner.reset();
    dom.startOverlay.classList.add('hidden');
    running = true;
    paused = false;
    dom.pauseBtn.textContent = '⏸️ השהה';
    updateCameraButtonsUI();
    updateLockButtonUI();
    updateDepthUI();

    // Auto-resume AI Depth if user had previously selected hybrid/depth
    if (config.perceptionMode !== 'floor') {
      depthAI.ensureLoaded();
    }

    showToast('המצלמה פועלת — לחץ על אובייקט/נקודה לנעילה ויזואלית 🎯', 2800);
    startLoop();
  } catch (err) {
    dom.startError.textContent = `לא הצלחנו לפתוח מצלמה (${err.name || err.message}). בדוק הרשאות מצלמה או השתמש בסימולציה.`;
    dom.startError.classList.remove('hidden');
  }
}

async function startSimulationMode() {
  camera.stop();
  config.simulationMode = true;
  reverseMode = false;
  tracker.clear();
  dom.simBar.classList.remove('hidden');
  dom.switchModeBtn.textContent = 'עבור למצלמה';
  sensors.setVirtualHeading(Number(dom.simHeadingSlider.value) || 0);
  perception.resetCalibration();
  planner.reset();
  dom.startOverlay.classList.add('hidden');
  running = true;
  paused = false;
  dom.pauseBtn.textContent = '⏸️ השהה';
  updateCameraButtonsUI();
  updateLockButtonUI();
  updateDepthUI();

  if (config.perceptionMode !== 'floor') {
    depthAI.ensureLoaded();
  }

  showToast('סימולציה פעילה — לחץ על כל נקודה בתמונה לנעילה ויזואלית 🎯', 2600);
  startLoop();
}

async function toggleReverseMode() {
  if (!running) return;
  const nextReverse = !reverseMode;

  if (config.simulationMode) {
    reverseMode = nextReverse;
    perception.resetCalibration();
    planner.reset();
    updateCameraButtonsUI();
    showToast(reverseMode ? '🔄 מצלמת רוורס (סימולציה)' : '⬆️ חזרה לנסיעה קדימה');
    return;
  }

  try {
    showToast(nextReverse ? 'עובר למצלמת סלפי (רוורס)...' : 'חוזר למצלמה אחורית...', 1400);
    if (nextReverse) {
      const status = await camera.startSelfie();
      reverseMode = true;
      config.cameraFovDeg = status.estimatedFovDeg;
    } else {
      const status = await camera.startRear({ preferUltrawide: Boolean(config.preferUltrawide) });
      reverseMode = false;
      config.cameraFovDeg = status.estimatedFovDeg;
      populateRearLensSelector();
    }
    perception.resetCalibration();
    planner.reset();
    syncSettingsUI();
    updateCameraButtonsUI();
    showToast(
      reverseMode
        ? '🔄 מצלמת רוורס פעילה — שים לב לא לעמוד ישירות מול הסלפי'
        : '⬆️ חזרה לנסיעה קדימה',
      2500
    );
  } catch (err) {
    showToast(`שגיאה בהחלפת מצלמה: ${err.message || err.name}`);
  }
}

async function toggleUltrawideLens() {
  if (!running || reverseMode) return;

  if (config.simulationMode) {
    simUltrawide = !simUltrawide;
    config.preferUltrawide = simUltrawide;
    config.cameraFovDeg = simUltrawide ? CAMERA_FOV.REAR_ULTRAWIDE : CAMERA_FOV.REAR_NORMAL;
    saveConfig(config);
    syncSettingsUI();
    updateCameraButtonsUI();
    showToast(simUltrawide ? 'עדשה רחבה 0.5x (FOV 108°)' : 'עדשה רגילה 1x (FOV 68°)');
    return;
  }

  try {
    const wantWide = !camera.ultrawideActive;
    const status = await camera.setUltrawide(wantWide);
    config.preferUltrawide = status.ultrawideActive;
    config.cameraFovDeg = status.estimatedFovDeg;
    saveConfig(config);
    populateRearLensSelector();
    syncSettingsUI();
    updateCameraButtonsUI();
    perception.resetCalibration();

    if (status.warning) {
      showToast(status.warning, 3400);
    } else {
      showToast(
        status.ultrawideActive
          ? '🔭 עדשה רחבה 0.5x פעילה (FOV ~108°)'
          : '📷 עדשה רגילה 1x פעילה (FOV ~68°)'
      );
    }
  } catch (err) {
    showToast(`שגיאה במעבר עדשה: ${err.message || err.name}`);
  }
}

function startLoop() {
  if (rafId) cancelAnimationFrame(rafId);
  lastFrameTime = performance.now();

  const tick = (now) => {
    rafId = requestAnimationFrame(tick);
    if (!running || paused) return;

    const dtMs = Math.max(1, now - lastFrameTime);
    lastFrameTime = now;
    fpsEma = fpsEma * 0.88 + (1000 / dtMs) * 0.12;
    dom.fpsBadge.textContent = `${Math.round(fpsEma)} FPS`;

    resizeCanvases();

    let viewRect = null;
    if (config.simulationMode) {
      const simCanvas = simulator.render(dtMs / 1000, { reverseMode });
      viewRect = drawContainFrame(simCanvas, simCanvas.width, simCanvas.height, false);
    } else if (dom.video.readyState >= 2) {
      viewRect = drawContainFrame(
        dom.video,
        dom.video.videoWidth,
        dom.video.videoHeight,
        reverseMode
      );
    }

    if (!viewRect) return;

    // 1. Fast 30 FPS Perception (Method B Virtual LiDAR on exact uncropped frame)
    const floorResult = perception.processFrame(dom.stageCanvas, config, viewRect);

    if (floorResult.floorModel && floorResult.floorModel.sampleRgb) {
      const [r, g, b] = floorResult.floorModel.sampleRgb;
      dom.floorSwatch.style.backgroundColor = `rgb(${r}, ${g}, ${b})`;
    }

    // 2. Async AI Depth Anything V2 Small (Web Worker — zero blocking!)
    let depthResult = null;
    if (config.perceptionMode !== 'floor' && perception.lastImageData) {
      depthAI.submitFrame(
        perception.lastImageData.data,
        perception.canvas.width,
        perception.canvas.height
      );
      depthResult = depthAI.getLatestSectors(config);
      if (depthAI.status === 'ready') {
        dom.depthDiagText.textContent = `פעיל: ${depthAI.backend} | זמן חישוב: ${depthAI.latencyMs || '...'}ms`;
      }
    }

    const fusedPerception = fusePerceptionSectors(floorResult, depthResult, config);

    // 3. Visual Target Tracking + Gyroscope Sensor Fusion
    const fovDeg = config.cameraFovDeg || 68;
    const gyroDeltaDeg = sensors.consumeHeadingDelta();
    let trackerState = tracker.getState();

    if (!reverseMode && tracker.active && perception.lastImageData) {
      const gyroRelDeg = sensors.getTargetRelativeAngle();
      const gyroProjectedNormX =
        gyroRelDeg !== null ? projectTargetToScreenX(gyroRelDeg, fovDeg) : null;

      trackerState = tracker.update(
        perception.lastImageData.data,
        perception.canvas.width,
        perception.canvas.height,
        { gyroDeltaDeg, fovDeg, gyroProjectedNormX }
      );

      // When visually locked, continuously sync the gyro target heading (zero drift!)
      if (trackerState.isLocked) {
        const visualAngleDeg = computeTapAngleOffsetDeg(trackerState.normX, fovDeg);
        sensors.syncTargetFromVisualAngle(visualAngleDeg, trackerState.normY);
      }
    }

    const headingState = sensors.getState();
    const effectiveTargetAngleDeg =
      !reverseMode && trackerState.isLocked
        ? computeTapAngleOffsetDeg(trackerState.normX, fovDeg)
        : headingState.targetRelativeAngleDeg;

    // 4. Navigation Planner
    const planResult = planner.update(
      fusedPerception.sectors,
      effectiveTargetAngleDeg,
      config,
      { reverseMode }
    );

    // Suggest reverse camera if stuck on STOP in forward mode for > 1.8s
    if (!reverseMode && planResult.command === COMMANDS.STOP) {
      if (stuckStopSince === null) stuckStopSince = now;
      if (now - stuckStopSince > 1800) {
        dom.reversePromptBtn.classList.remove('hidden');
      }
    } else {
      stuckStopSince = null;
      dom.reversePromptBtn.classList.add('hidden');
    }

    // Measure command card bottom edge in canvas coordinates so Portrait Depth PIP never hides behind it
    let pipSafeTopPx = 0;
    if (dom.commandCard && dom.overlayCanvas) {
      const cardRect = dom.commandCard.getBoundingClientRect();
      const canvasRect = dom.overlayCanvas.getBoundingClientRect();
      if (canvasRect.height > 0) {
        const scaleY = dom.overlayCanvas.height / canvasRect.height;
        pipSafeTopPx = Math.max(0, (cardRect.bottom - canvasRect.top) * scaleY);
      }
    }

    // 5. Output (Depth PIP + Visual/Gyro Reticle + LiDAR Overlay + Giant HUD + BLE)
    drawPerceptionOverlay(
      overlayCtx,
      dom.overlayCanvas.width,
      dom.overlayCanvas.height,
      fusedPerception,
      planResult,
      config,
      headingState,
      {
        reverseMode,
        viewRect,
        trackerState,
        depthPipCanvas: depthAI.getPipCanvas(),
        depthState: depthAI.getState(),
        pipSafeTopPx,
      }
    );
    output.renderCommand(planResult, headingState, config, { reverseMode, trackerState });
  };

  rafId = requestAnimationFrame(tick);
}

// --- Settings UI Sync ---
function syncSettingsUI() {
  dom.optPerceptionMode.value = config.perceptionMode || 'floor';
  dom.optDepthPip.checked = Boolean(config.showDepthPip);

  const dwPct = Math.round((config.depthWeight ?? 0.55) * 100);
  dom.optDepthWeight.value = dwPct;
  dom.valDepthWeight.textContent = `${dwPct}%`;

  const dnPct = Math.round((config.depthNearThreshold ?? 0.74) * 100);
  dom.optDepthNear.value = dnPct;
  dom.valDepthNear.textContent = `${dnPct}%`;

  dom.optDebugOverlay.checked = Boolean(config.showDebugOverlay);
  dom.optSound.checked = Boolean(config.soundEnabled);

  dom.optFov.value = Math.round(config.cameraFovDeg || 68);
  dom.valFov.textContent = `${Math.round(config.cameraFovDeg || 68)}°`;

  dom.optChroma.value = config.chromaTolerance;
  dom.valChroma.textContent = config.chromaTolerance;

  dom.optLuma.value = config.lumaTolerance;
  dom.valLuma.textContent = config.lumaTolerance;

  dom.optEdge.value = config.edgeThreshold;
  dom.valEdge.textContent = config.edgeThreshold;

  dom.optSectors.value = config.sectorCount;
  dom.valSectors.textContent = config.sectorCount;

  if (dom.optVehicleWidth) {
    dom.optVehicleWidth.value = String(config.vehicleWidthMargin ?? 1);
  }

  const stopPct = Math.round(config.stopThreshold * 100);
  dom.optStop.value = stopPct;
  dom.valStop.textContent = `${stopPct}%`;

  const headPct = Math.round(config.headingWeight * 100);
  dom.optHeading.value = headPct;
  dom.valHeading.textContent = `${headPct}%`;

  dom.optSmooth.value = config.smoothingFrames;
  dom.valSmooth.textContent = config.smoothingFrames;
}

function updateLockButtonUI() {
  const locked = sensors.hasTarget() || tracker.active;
  dom.lockHeadingBtn.textContent = locked ? '🔓 שחרר יעד' : '🎯 נעל יעד';
  dom.lockHeadingBtn.classList.toggle('locked', locked);
  dom.lockHeadingBtn.classList.toggle('primary', !locked);
}

// --- Event Listeners ---
dom.startCameraBtn.addEventListener('click', startCameraMode);
dom.startSimBtn.addEventListener('click', startSimulationMode);

dom.depthToggleBtn.addEventListener('click', async () => {
  if (depthAI.status === 'loading') {
    showToast(`עדיין טוען את Depth Anything V2 (${depthAI.progress}%)...`);
    return;
  }

  if (depthAI.status !== 'ready') {
    await activatePerceptionMode('hybrid');
    return;
  }

  // Cycle modes once loaded: hybrid -> depth -> floor -> hybrid
  const order = ['hybrid', 'depth', 'floor'];
  const idx = order.indexOf(config.perceptionMode || 'floor');
  const nextMode = order[(idx + 1) % order.length];
  await activatePerceptionMode(nextMode);
  const names = {
    hybrid: '🧠 מצב היברידי (רצפה 30FPS + Depth Anything V2)',
    depth: '🗺️ מצב Depth Anything V2 בלבד',
    floor: '⚡ מצב רצפה בלבד (30FPS)',
  };
  showToast(names[nextMode]);
});

dom.lockHeadingBtn.addEventListener('click', async () => {
  if (!config.simulationMode && !sensors.active) {
    await sensors.start();
  }
  if (sensors.hasTarget() || tracker.active) {
    sensors.clearTargetHeading();
    tracker.clear();
    showToast('היעד שוחרר');
  } else {
    sensors.lockTargetHeading();
    // Also lock visual tracker at center-forward if a frame is available
    if (perception.lastImageData) {
      tracker.lockAt(
        perception.lastImageData.data,
        perception.canvas.width,
        perception.canvas.height,
        0.5,
        0.44
      );
    }
    showToast('כיוון ויעד ננעלו קדימה 🎯');
  }
  updateLockButtonUI();
});

dom.reverseBtn.addEventListener('click', toggleReverseMode);
dom.reversePromptBtn.addEventListener('click', toggleReverseMode);
dom.lensToggleBtn.addEventListener('click', toggleUltrawideLens);

dom.calibrateBtn.addEventListener('click', () => {
  if (perception.calibrateDefaultPatch()) {
    showToast('הרצפה כוילה מהריבוע הקדמי ✓');
  } else {
    perception.resetCalibration();
    showToast('מכייל רצפה...');
  }
});

// Tap anywhere on the camera view -> Visual Lock + Gyro Target Point (🎯)!
dom.overlayCanvas.addEventListener('click', async (e) => {
  if (!running || paused) return;

  if (reverseMode) {
    showToast('מצב רוורס פעיל — לחץ "⬆️ קדימה" לבחירת יעד');
    return;
  }

  if (!config.simulationMode && !sensors.active) {
    await sensors.start();
  }

  const rect = dom.overlayCanvas.getBoundingClientRect();
  const canvasX = ((e.clientX - rect.left) / rect.width) * dom.overlayCanvas.width;
  const canvasY = ((e.clientY - rect.top) / rect.height) * dom.overlayCanvas.height;

  const nx = Math.max(0.05, Math.min(0.95, (canvasX - activeViewRect.dx) / activeViewRect.dw));
  const ny = Math.max(0.08, Math.min(0.92, (canvasY - activeViewRect.dy) / activeViewRect.dh));

  const offsetDeg = computeTapAngleOffsetDeg(nx, config.cameraFovDeg || 68);
  sensors.lockTargetWithOffset(offsetDeg, ny, true);

  let visualMsg = '';
  if (perception.lastImageData) {
    const tState = tracker.lockAt(
      perception.lastImageData.data,
      perception.canvas.width,
      perception.canvas.height,
      nx,
      ny
    );
    visualMsg = tState.hasTexture
      ? ' (נעילה ויזואלית + ג׳יירו)'
      : ' (אזור חלק — גיבוי ג׳יירו פעיל)';
  }

  updateLockButtonUI();

  const rounded = Math.round(offsetDeg);
  const dirLabel =
    Math.abs(rounded) <= 4
      ? 'ישר קדימה'
      : rounded > 0
        ? `${rounded}° ימינה`
        : `${Math.abs(rounded)}° שמאלה`;
  showToast(`🎯 יעד ננעל: ${dirLabel}${visualMsg}`, 2200);
});

dom.pauseBtn.addEventListener('click', () => {
  if (!running) return;
  paused = !paused;
  dom.pauseBtn.textContent = paused ? '▶️ המשך' : '⏸️ השהה';
  if (paused) {
    output.ble.sendCommand(COMMANDS.STOP);
    showToast('מושהה');
  }
});

dom.settingsBtn.addEventListener('click', () => {
  populateRearLensSelector();
  syncSettingsUI();
  updateDepthUI();
  dom.settingsDrawer.classList.remove('hidden');
});

dom.closeSettingsBtn.addEventListener('click', () => {
  dom.settingsDrawer.classList.add('hidden');
});

dom.optPerceptionMode.addEventListener('change', async () => {
  await activatePerceptionMode(dom.optPerceptionMode.value);
});

dom.optDepthPip.addEventListener('change', () => {
  config.showDepthPip = dom.optDepthPip.checked;
  saveConfig(config);
});

dom.optDepthWeight.addEventListener('input', () => {
  const pct = Number(dom.optDepthWeight.value);
  config.depthWeight = pct / 100;
  dom.valDepthWeight.textContent = `${pct}%`;
  saveConfig(config);
});

dom.optDepthNear.addEventListener('input', () => {
  const pct = Number(dom.optDepthNear.value);
  config.depthNearThreshold = pct / 100;
  dom.valDepthNear.textContent = `${pct}%`;
  saveConfig(config);
});

dom.optRearLens.addEventListener('change', async () => {
  const deviceId = dom.optRearLens.value;
  if (!deviceId || config.simulationMode) return;
  try {
    reverseMode = false;
    const status = await camera.selectRearDevice(deviceId);
    config.cameraFovDeg = status.estimatedFovDeg;
    config.preferUltrawide = status.ultrawideActive;
    saveConfig(config);
    perception.resetCalibration();
    syncSettingsUI();
    updateCameraButtonsUI();
    showToast(`עדשה הוחלפה: ${status.currentLabel || 'אחורית'}`);
  } catch (err) {
    showToast(`לא ניתן לעבור לעדשה: ${err.message || err.name}`);
  }
});

dom.optFov.addEventListener('input', () => {
  config.cameraFovDeg = Number(dom.optFov.value);
  dom.valFov.textContent = `${config.cameraFovDeg}°`;
  saveConfig(config);
});

dom.switchModeBtn.addEventListener('click', () => {
  dom.settingsDrawer.classList.add('hidden');
  if (config.simulationMode) {
    startCameraMode();
  } else {
    startSimulationMode();
  }
});

dom.fullscreenBtn.addEventListener('click', async () => {
  try {
    if (!document.fullscreenElement) {
      await document.documentElement.requestFullscreen();
    } else {
      await document.exitFullscreen();
    }
  } catch {
    showToast('מסך מלא לא נתמך כאן');
  }
});

dom.optDebugOverlay.addEventListener('change', () => {
  config.showDebugOverlay = dom.optDebugOverlay.checked;
  saveConfig(config);
});

dom.optSound.addEventListener('change', () => {
  config.soundEnabled = dom.optSound.checked;
  saveConfig(config);
});

dom.optChroma.addEventListener('input', () => {
  config.chromaTolerance = Number(dom.optChroma.value);
  dom.valChroma.textContent = config.chromaTolerance;
  saveConfig(config);
});

dom.optLuma.addEventListener('input', () => {
  config.lumaTolerance = Number(dom.optLuma.value);
  dom.valLuma.textContent = config.lumaTolerance;
  saveConfig(config);
});

dom.optEdge.addEventListener('input', () => {
  config.edgeThreshold = Number(dom.optEdge.value);
  dom.valEdge.textContent = config.edgeThreshold;
  saveConfig(config);
});

dom.optSectors.addEventListener('input', () => {
  config.sectorCount = Number(dom.optSectors.value);
  dom.valSectors.textContent = config.sectorCount;
  saveConfig(config);
});

if (dom.optVehicleWidth) {
  dom.optVehicleWidth.addEventListener('change', () => {
    config.vehicleWidthMargin = Number(dom.optVehicleWidth.value);
    saveConfig(config);
  });
}

dom.optStop.addEventListener('input', () => {
  const pct = Number(dom.optStop.value);
  config.stopThreshold = pct / 100;
  dom.valStop.textContent = `${pct}%`;
  saveConfig(config);
});

dom.optHeading.addEventListener('input', () => {
  const pct = Number(dom.optHeading.value);
  config.headingWeight = pct / 100;
  dom.valHeading.textContent = `${pct}%`;
  saveConfig(config);
});

dom.optSmooth.addEventListener('input', () => {
  config.smoothingFrames = Number(dom.optSmooth.value);
  dom.valSmooth.textContent = config.smoothingFrames;
  saveConfig(config);
});

dom.resetConfigBtn.addEventListener('click', () => {
  const sim = config.simulationMode;
  config = { ...DEFAULT_CONFIG, simulationMode: sim };
  saveConfig(config);
  syncSettingsUI();
  updateDepthUI();
  showToast('ההגדרות אופסו לברירת המחדל');
});

dom.connectBleBtn.addEventListener('click', async () => {
  if (output.ble.connected) {
    output.ble.disconnect();
    dom.connectBleBtn.textContent = '📡 חבר ESP32';
  } else {
    const ok = await output.ble.connect();
    if (ok) {
      dom.connectBleBtn.textContent = '🔌 נתק ESP32';
    }
  }
});

dom.simHeadingSlider.addEventListener('input', () => {
  const val = Number(dom.simHeadingSlider.value);
  dom.simHeadingVal.textContent = `${val}°`;
  sensors.setVirtualHeading(val);
});

dom.simScenarioCenter.addEventListener('click', () => simulator.setScenario('center'));
dom.simScenarioLeft.addEventListener('click', () => simulator.setScenario('left'));
dom.simScenarioBlocked.addEventListener('click', () => simulator.setScenario('blocked'));
dom.simScenarioClear.addEventListener('click', () => simulator.setScenario('clear'));

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && running && !config.simulationMode) {
    requestWakeLock();
  }
});

window.addEventListener('resize', resizeCanvases);

syncSettingsUI();
updateLockButtonUI();
updateCameraButtonsUI();
updateDepthUI();
resizeCanvases();
