/**
 * Main Application Controller.
 * Connects CameraManager / Simulator -> FloorPerception -> HeadingSensor -> NavigationPlanner -> OutputController.
 *
 * Features:
 * - Tap anywhere on screen to set a Tap-to-Go target point (🎯)
 * - 0.5x Ultrawide / 1x Normal rear lens toggle + manual rear lens picker
 * - Selfie camera Reverse Mode (🔄 רוורס) with mirrored preview and obstacle detection behind the car
 */

import { DEFAULT_CONFIG, COMMANDS, loadConfig, saveConfig } from './config.js';
import { FloorPerception } from './perception.js';
import { HeadingSensor, computeTapAngleOffsetDeg } from './sensors.js';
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
  lensToggleBtn: document.getElementById('lensToggleBtn'),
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
const planner = new NavigationPlanner(config);
const simulator = new RoomSimulator(640, 480);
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

/**
 * Draws the FULL uncropped source frame ("contain") onto stageCanvas so we NEVER chop off
 * the left/right edges of the camera in portrait mode (preserving ~2.5x wider FOV on phones!).
 * Returns the exact destination rect `{ dx, dy, dw, dh }` used for pixel-aligned overlay & taps.
 */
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
    // Source is wider than screen (e.g. 4:3 camera on portrait phone): fit full width!
    dw = dstW;
    dh = dstW / srcAspect;
    dx = 0;
    // Place slightly below the top HUD card so the HUD doesn't block the horizon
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
    // Non-fatal if Wake Lock isn't permitted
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

function updateCameraButtonsUI() {
  // Reverse button
  dom.reverseBtn.classList.toggle('reverse-active', reverseMode);
  dom.reverseBtn.textContent = reverseMode ? '⬆️ קדימה' : '🔄 רוורס';

  // Hide the 1x/0.5x lens button when the browser doesn't expose an ultrawide option (or during reverse mode)
  const canToggleWide = config.simulationMode || camera.hasUltrawideOption();
  dom.lensToggleBtn.classList.toggle('hidden', reverseMode || !canToggleWide);

  const isWide = config.simulationMode ? simUltrawide : camera.ultrawideActive;
  dom.lensToggleBtn.textContent = isWide ? '0.5x' : '1x';
  dom.lensToggleBtn.classList.toggle('active', !reverseMode && isWide);

  if (reverseMode) {
    dom.reversePromptBtn.classList.add('hidden');
  }
}

async function startCameraMode() {
  dom.startError.classList.add('hidden');
  config.simulationMode = false;
  reverseMode = false;
  sensors.setVirtualHeading(null);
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
    showToast('המצלמה פועלת — לחץ על נקודה במסך לבחירת יעד 🎯', 2800);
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
  showToast('סימולציה פעילה — לחץ על נקודה בתמונה לבחירת יעד 🎯', 2600);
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
      showToast(`${status.warning} (ניתן לבחור ידנית בהגדרות ⚙️)`, 3200);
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
      // Mirror horizontally when using selfie camera so Left/Right match natural rearview
      viewRect = drawContainFrame(
        dom.video,
        dom.video.videoWidth,
        dom.video.videoHeight,
        reverseMode
      );
    }

    if (!viewRect) return;

    // 1. Perception (Method B Virtual LiDAR — operates strictly on the uncropped camera region!)
    const perceptionResult = perception.processFrame(dom.stageCanvas, config, viewRect);

    if (perceptionResult.floorModel && perceptionResult.floorModel.sampleRgb) {
      const [r, g, b] = perceptionResult.floorModel.sampleRgb;
      dom.floorSwatch.style.backgroundColor = `rgb(${r}, ${g}, ${b})`;
    }

    // 2. Sensors + Navigation Planner
    const headingState = sensors.getState();
    const planResult = planner.update(
      perceptionResult.sectors,
      headingState.targetRelativeAngleDeg,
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

    // 3. Output (AR Target Reticle + LiDAR Overlay + Giant HUD + optional BLE)
    drawPerceptionOverlay(
      overlayCtx,
      dom.overlayCanvas.width,
      dom.overlayCanvas.height,
      perceptionResult,
      planResult,
      config,
      headingState,
      { reverseMode, viewRect }
    );
    output.renderCommand(planResult, headingState, config, { reverseMode });
  };

  rafId = requestAnimationFrame(tick);
}

// --- Settings UI Sync ---
function syncSettingsUI() {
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
  const locked = sensors.targetHeadingDeg !== null;
  dom.lockHeadingBtn.textContent = locked ? '🔓 שחרר יעד' : '🎯 נעל יעד';
  dom.lockHeadingBtn.classList.toggle('locked', locked);
  dom.lockHeadingBtn.classList.toggle('primary', !locked);
}

// --- Event Listeners ---
dom.startCameraBtn.addEventListener('click', startCameraMode);
dom.startSimBtn.addEventListener('click', startSimulationMode);

dom.lockHeadingBtn.addEventListener('click', async () => {
  if (!config.simulationMode && !sensors.active) {
    await sensors.start();
  }
  if (sensors.targetHeadingDeg !== null) {
    sensors.clearTargetHeading();
    showToast('היעד שוחרר');
  } else {
    sensors.lockTargetHeading();
    showToast('כיוון היעד ננעל קדימה 🎯');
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

// Tap anywhere on the camera view -> Tap-to-Go target point (🎯)!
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

  // Map tap into the exact active uncropped camera viewRect
  const nx = Math.max(0, Math.min(1, (canvasX - activeViewRect.dx) / activeViewRect.dw));
  const ny = Math.max(0, Math.min(1, (canvasY - activeViewRect.dy) / activeViewRect.dh));

  const offsetDeg = computeTapAngleOffsetDeg(nx, config.cameraFovDeg || 68);
  sensors.lockTargetWithOffset(offsetDeg, ny, true);
  updateLockButtonUI();

  const rounded = Math.round(offsetDeg);
  const dirLabel =
    Math.abs(rounded) <= 4
      ? 'ישר קדימה'
      : rounded > 0
        ? `${rounded}° ימינה`
        : `${Math.abs(rounded)}° שמאלה`;
  showToast(`🎯 נבחרה נקודת יעד (${dirLabel})`, 2000);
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
  dom.settingsDrawer.classList.remove('hidden');
});

dom.closeSettingsBtn.addEventListener('click', () => {
  dom.settingsDrawer.classList.add('hidden');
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

// Settings change handlers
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
  showToast('ההגדרות אופסו לברירת המחדל');
});

// Phase 2 ESP32 BLE Button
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

// Simulation controls
dom.simHeadingSlider.addEventListener('input', () => {
  const val = Number(dom.simHeadingSlider.value);
  dom.simHeadingVal.textContent = `${val}°`;
  sensors.setVirtualHeading(val);
});

dom.simScenarioCenter.addEventListener('click', () => simulator.setScenario('center'));
dom.simScenarioLeft.addEventListener('click', () => simulator.setScenario('left'));
dom.simScenarioBlocked.addEventListener('click', () => simulator.setScenario('blocked'));
dom.simScenarioClear.addEventListener('click', () => simulator.setScenario('clear'));

// Keep Wake Lock alive if user switches back to tab
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && running && !config.simulationMode) {
    requestWakeLock();
  }
});

window.addEventListener('resize', resizeCanvases);

syncSettingsUI();
updateLockButtonUI();
updateCameraButtonsUI();
resizeCanvases();
