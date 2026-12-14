/**
 * Main Application Controller.
 * Connects Camera/Simulator -> FloorPerception -> HeadingSensor -> NavigationPlanner -> OutputController.
 */

import { DEFAULT_CONFIG, loadConfig, saveConfig } from './config.js';
import { FloorPerception } from './perception.js';
import { HeadingSensor } from './sensors.js';
import { NavigationPlanner } from './planner.js';
import { OutputController, drawPerceptionOverlay } from './output.js';
import { RoomSimulator } from './simulator.js';

const dom = {
  hudFrame: document.getElementById('hudFrame'),
  video: document.getElementById('cameraVideo'),
  stageCanvas: document.getElementById('stageCanvas'),
  overlayCanvas: document.getElementById('overlayCanvas'),
  headingBadge: document.getElementById('headingBadge'),
  floorSwatch: document.getElementById('floorSwatch'),
  fpsBadge: document.getElementById('fpsBadge'),
  arrowIcon: document.getElementById('arrowIcon'),
  commandLabel: document.getElementById('commandLabel'),
  commandReason: document.getElementById('commandReason'),
  toast: document.getElementById('toast'),
  startOverlay: document.getElementById('startOverlay'),
  startCameraBtn: document.getElementById('startCameraBtn'),
  startSimBtn: document.getElementById('startSimBtn'),
  startError: document.getElementById('startError'),
  lockHeadingBtn: document.getElementById('lockHeadingBtn'),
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

let mediaStream = null;
let running = false;
let paused = false;
let wakeLock = null;
let rafId = null;
let lastFrameTime = performance.now();
let fpsEma = 30;
let toastTimer = null;

function showToast(msg, durationMs = 2000) {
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
 * Draws source (video or simCanvas) to stageCanvas with exact center-crop ("cover"),
 * so perception, overlay rays, and tap-to-calibrate share 100% identical coordinates.
 */
function drawCoverFrame(source, srcW, srcH) {
  const dstW = dom.stageCanvas.width;
  const dstH = dom.stageCanvas.height;
  if (!srcW || !srcH || !dstW || !dstH) return false;

  const srcAspect = srcW / srcH;
  const dstAspect = dstW / dstH;
  let sx = 0;
  let sy = 0;
  let sw = srcW;
  let sh = srcH;

  if (srcAspect > dstAspect) {
    sw = srcH * dstAspect;
    sx = (srcW - sw) / 2;
  } else {
    sh = srcW / dstAspect;
    sy = (srcH - sh) / 2;
  }

  stageCtx.drawImage(source, sx, sy, sw, sh, 0, 0, dstW, dstH);
  return true;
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

function stopCamera() {
  if (mediaStream) {
    for (const track of mediaStream.getTracks()) {
      track.stop();
    }
    mediaStream = null;
  }
  dom.video.srcObject = null;
}

async function startCameraMode() {
  dom.startError.classList.add('hidden');
  config.simulationMode = false;
  sensors.setVirtualHeading(null);
  dom.simBar.classList.add('hidden');
  dom.switchModeBtn.textContent = 'עבור לסימולציה';

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    dom.startError.textContent =
      'גישה למצלמה לא זמינה בדפדפן זה. ודא שהדף פתוח ב-HTTPS (למשל GitHub Pages), או נסה מצב סימולציה.';
    dom.startError.classList.remove('hidden');
    return;
  }

  try {
    stopCamera();
    mediaStream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 640 },
        height: { ideal: 480 },
      },
      audio: false,
    });
    dom.video.srcObject = mediaStream;
    await dom.video.play();

    await sensors.start();
    await requestWakeLock();

    perception.resetCalibration();
    planner.reset();
    dom.startOverlay.classList.add('hidden');
    running = true;
    paused = false;
    dom.pauseBtn.textContent = '⏸️ השהה';
    showToast('המצלמה הופעלה — כוון אל היעד ולחץ "נעל יעד"', 2800);
    startLoop();
  } catch (err) {
    dom.startError.textContent = `לא הצלחנו לפתוח מצלמה (${err.name || err.message}). בדוק הרשאות מצלמה או השתמש בסימולציה.`;
    dom.startError.classList.remove('hidden');
  }
}

async function startSimulationMode() {
  stopCamera();
  config.simulationMode = true;
  dom.simBar.classList.remove('hidden');
  dom.switchModeBtn.textContent = 'עבור למצלמה';
  sensors.setVirtualHeading(Number(dom.simHeadingSlider.value) || 0);
  perception.resetCalibration();
  planner.reset();
  dom.startOverlay.classList.add('hidden');
  running = true;
  paused = false;
  dom.pauseBtn.textContent = '⏸️ השהה';
  showToast('מצב סימולציה פעיל — בדוק מכשולים ונעילת יעד', 2400);
  startLoop();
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

    let drawn = false;
    if (config.simulationMode) {
      const simCanvas = simulator.render(dtMs / 1000);
      drawn = drawCoverFrame(simCanvas, simCanvas.width, simCanvas.height);
    } else if (dom.video.readyState >= 2) {
      drawn = drawCoverFrame(dom.video, dom.video.videoWidth, dom.video.videoHeight);
    }

    if (!drawn) return;

    // 1. Perception (Method B Virtual LiDAR)
    const perceptionResult = perception.processFrame(dom.stageCanvas, config);

    if (perceptionResult.floorModel && perceptionResult.floorModel.sampleRgb) {
      const [r, g, b] = perceptionResult.floorModel.sampleRgb;
      dom.floorSwatch.style.backgroundColor = `rgb(${r}, ${g}, ${b})`;
    }

    // 2. Sensors + Navigation Planner
    const headingState = sensors.getState();
    const planResult = planner.update(
      perceptionResult.sectors,
      headingState.targetRelativeAngleDeg,
      config
    );

    // 3. Output (Canvas Debug Overlay + Giant HUD + optional BLE)
    drawPerceptionOverlay(
      overlayCtx,
      dom.overlayCanvas.width,
      dom.overlayCanvas.height,
      perceptionResult,
      planResult,
      config
    );
    output.renderCommand(planResult, headingState, config);
  };

  rafId = requestAnimationFrame(tick);
}

// --- Settings UI Sync ---
function syncSettingsUI() {
  dom.optDebugOverlay.checked = Boolean(config.showDebugOverlay);
  dom.optSound.checked = Boolean(config.soundEnabled);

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
    showToast('נעילת כיוון היעד שוחררה');
  } else {
    sensors.lockTargetHeading();
    showToast('כיוון היעד ננעל! הרכב יחזור לכיוון זה אחרי עקיפות');
  }
  updateLockButtonUI();
});

dom.calibrateBtn.addEventListener('click', () => {
  if (perception.calibrateDefaultPatch()) {
    showToast('הרצפה כוילה מחדש מהאזור הקדמי');
  } else {
    perception.resetCalibration();
    showToast('מכייל רצפה...');
  }
});

// Tap anywhere on the camera canvas to sample floor color at that exact spot
dom.overlayCanvas.addEventListener('click', (e) => {
  if (!running || paused) return;
  const rect = dom.overlayCanvas.getBoundingClientRect();
  const nx = (e.clientX - rect.left) / rect.width;
  const ny = (e.clientY - rect.top) / rect.height;
  // Only calibrate on taps in the lower 60% of the screen (where floor lives)
  if (ny < 0.35) return;
  if (perception.calibrateAtPoint(nx, ny)) {
    showToast('צבע הרצפה כויל לפי הנקודה שבחרת ✓');
  }
});

dom.pauseBtn.addEventListener('click', () => {
  if (!running) return;
  paused = !paused;
  dom.pauseBtn.textContent = paused ? '▶️ המשך' : '⏸️ השהה';
  if (paused) {
    output.ble.sendCommand('STOP');
    showToast('מושהה');
  }
});

dom.settingsBtn.addEventListener('click', () => {
  syncSettingsUI();
  dom.settingsDrawer.classList.remove('hidden');
});

dom.closeSettingsBtn.addEventListener('click', () => {
  dom.settingsDrawer.classList.add('hidden');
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
resizeCanvases();
