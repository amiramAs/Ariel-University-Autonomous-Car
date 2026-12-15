/**
 * Default configuration for the Autonomous Car Demo (Method B: Free-Floor Virtual LiDAR).
 * All thresholds are tuned for indoor tiled/uniform floors (like university labs/classrooms)
 * and can be adjusted live from the on-screen settings drawer.
 */
export const DEFAULT_CONFIG = {
  // Processing resolution (downscaled for 30 FPS on any phone)
  processWidth: 160,
  processHeight: 120,

  // Region of Interest (normalized vertical bounds: 0 = top, 1 = bottom)
  roiTop: 0.42,
  roiBottom: 0.96,

  // Virtual LiDAR sectors (odd number recommended so there is an exact center ray)
  sectorCount: 7,
  sectorHalfWidthPx: 4, // Horizontal averaging band around each ray center
  cameraFovDeg: 68,     // Auto-updated when switching 1x (~68°), 0.5x ultrawide (~108°), or selfie (~78°)
  preferUltrawide: false,

  // Floor color & edge detection (YCbCr space — more resilient to shadows than raw RGB)
  chromaTolerance: 22,      // Max Euclidean distance in (Cb, Cr) from calibrated floor
  lumaTolerance: 42,        // Max luminance difference (higher tolerance handles shadows)
  edgeThreshold: 38,        // Gradient magnitude threshold to catch gray-on-gray obstacles
  minObstacleRun: 4,        // Consecutive obstacle rows needed (ignores thin 1-2px tile grout lines!)
  floorEdgeRatio: 0.45,     // Fraction of pixels in a row slice that must look like obstacle

  // Navigation & Safety thresholds (clearances are 0.0 = blocked right ahead .. 1.0 = fully open)
  stopThreshold: 0.22,          // If front corridor clearance < this -> immediate STOP
  cautionThreshold: 0.48,       // Below this, strongly prefer steering away
  minPassableClearance: 0.28,   // Minimum clearance required to consider a sector navigable
  vehicleWidthMargin: 1,        // Obstacle inflation radius in sectors (0=narrow, 1=jeep 3-sector corridor, 2=wide)
  headingWeight: 0.55,          // How strongly the car tries to return to locked target heading (0..1)
  headingDeadbandDeg: 10,       // Within ±10° of target heading, treat as "straight ahead"
  centerBonus: 0.08,            // Slight bias toward going straight when clearances are nearly equal

  // Command smoothing (human-in-the-loop friendly, prevents flickering arrows)
  smoothingFrames: 7,           // Sliding window for majority vote (~0.25s at 30 FPS)
  stopFastFrames: 2,            // STOP reacts faster for safety

  // Perception mode: 'floor' (Method B, 30 FPS) | 'hybrid' (Method B + Depth Anything V2) | 'depth' (Depth AI only)
  perceptionMode: 'floor',
  depthWeight: 0.55,          // Weight of AI Depth in hybrid fusion (0..1)
  depthNearThreshold: 0.74,   // Disparity >= this -> blocked (clearance 0)
  depthFarThreshold: 0.28,    // Disparity <= this -> fully open (clearance 1)
  depthBodyTop: 0.20,         // Upper body height in depth map (catches chair seats / desk overhangs!)
  showDepthPip: true,         // Show live colorized AI depth heatmap in corner

  // UI & Feedback
  showDebugOverlay: true,
  soundEnabled: false,
  simulationMode: false,
};

export const COMMANDS = Object.freeze({
  FORWARD: 'FORWARD',
  LEFT: 'LEFT',
  RIGHT: 'RIGHT',
  REVERSE: 'REVERSE',
  STOP: 'STOP',
});

export const COMMAND_META = Object.freeze({
  [COMMANDS.FORWARD]: {
    label: 'קדימה',
    code: 'F',
    color: '#22c55e',
    bgTint: 'rgba(34, 197, 94, 0.22)',
  },
  [COMMANDS.LEFT]: {
    label: 'שמאלה',
    code: 'L',
    color: '#38bdf8',
    bgTint: 'rgba(56, 189, 248, 0.22)',
  },
  [COMMANDS.RIGHT]: {
    label: 'ימינה',
    code: 'R',
    color: '#f59e0b',
    bgTint: 'rgba(245, 158, 11, 0.22)',
  },
  [COMMANDS.REVERSE]: {
    label: 'רוורס',
    code: 'B',
    color: '#a855f7',
    bgTint: 'rgba(168, 85, 247, 0.26)',
  },
  [COMMANDS.STOP]: {
    label: 'עצור',
    code: 'S',
    color: '#ef4444',
    bgTint: 'rgba(239, 68, 68, 0.28)',
  },
});

const STORAGE_KEY = 'auto_car_demo_config_v1';

export function loadConfig() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { ...DEFAULT_CONFIG };
    const parsed = JSON.parse(raw);
    return { ...DEFAULT_CONFIG, ...parsed };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export function saveConfig(config) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
  } catch {
    // Ignore storage quota or private-mode errors
  }
}
