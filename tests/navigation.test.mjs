import test from 'node:test';
import assert from 'node:assert/strict';

import { DEFAULT_CONFIG, COMMANDS } from '../js/config.js';
import { calibrateFloorFromBuffer, analyzeFloorBuffer } from '../js/perception.js';
import {
  HeadingSensor,
  computeCameraHeadingDeg,
  computeTargetRelativeAngle,
  computeTapAngleOffsetDeg,
  projectTargetToScreenX,
  wrapAngleDeg,
} from '../js/sensors.js';
import { VisualTargetTracker } from '../js/tracker.js';
import { extractDepthSectors, fusePerceptionSectors } from '../js/fusion.js';
import { decideNavigationFrame, NavigationPlanner } from '../js/planner.js';

function createBuffer(width, height, r, g, b) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = r;
    data[i * 4 + 1] = g;
    data[i * 4 + 2] = b;
    data[i * 4 + 3] = 255;
  }
  return data;
}

function drawRect(data, width, height, x0, y0, x1, y1, r, g, b) {
  for (let y = Math.max(0, y0); y < Math.min(height, y1); y++) {
    for (let x = Math.max(0, x0); x < Math.min(width, x1); x++) {
      const idx = (y * width + x) * 4;
      data[idx] = r;
      data[idx + 1] = g;
      data[idx + 2] = b;
    }
  }
}

test('Perception: uniform floor gives 100% clearance across all sectors', () => {
  const w = 160;
  const h = 120;
  const buf = createBuffer(w, h, 195, 192, 186); // Warm-gray lab floor
  const floor = calibrateFloorFromBuffer(buf, w, h);
  const res = analyzeFloorBuffer(buf, w, h, floor, DEFAULT_CONFIG);

  assert.equal(res.sectors.length, DEFAULT_CONFIG.sectorCount);
  for (const s of res.sectors) {
    assert.ok(s.clearance > 0.95, `Expected clear floor, got ${s.clearance}`);
    assert.equal(s.hitDetected, false);
  }
});

test('Perception: thin 1px tile grout line is ignored (no false obstacle)', () => {
  const w = 160;
  const h = 120;
  const buf = createBuffer(w, h, 195, 192, 186);
  // Draw a thin horizontal tile seam across the middle of the ROI
  drawRect(buf, w, h, 0, 88, w, 89, 80, 80, 80);

  const floor = calibrateFloorFromBuffer(buf, w, h);
  const res = analyzeFloorBuffer(buf, w, h, floor, DEFAULT_CONFIG);

  for (const s of res.sectors) {
    assert.ok(s.clearance > 0.9, `Tile seam should be ignored, got clearance=${s.clearance}`);
  }
});

test('Perception: dark obstacle in center blocks center ray while sides stay clear', () => {
  const w = 160;
  const h = 120;
  const buf = createBuffer(w, h, 195, 192, 186);
  // Draw dark backpack in center from y=65..95
  drawRect(buf, w, h, 64, 65, 96, 95, 25, 30, 40);

  const floor = calibrateFloorFromBuffer(buf, w, h);
  const res = analyzeFloorBuffer(buf, w, h, floor, DEFAULT_CONFIG);

  const center = res.sectors[Math.floor(res.sectors.length / 2)];
  const farLeft = res.sectors[0];
  const farRight = res.sectors[res.sectors.length - 1];

  assert.equal(center.hitDetected, true);
  assert.ok(center.clearance < 0.4, `Expected blocked center, got ${center.clearance}`);
  assert.ok(farLeft.clearance > 0.9, `Expected clear left, got ${farLeft.clearance}`);
  assert.ok(farRight.clearance > 0.9, `Expected clear right, got ${farRight.clearance}`);
});

test('Sensors: upright phone heading avoids gimbal-lock jump across vertical (beta 70° -> 100°)', () => {
  const hTiltDown = computeCameraHeadingDeg(0, 70, 0);
  const hVertical = computeCameraHeadingDeg(0, 90, 0);
  const hTiltUp = computeCameraHeadingDeg(0, 100, 0);

  assert.ok(Math.abs(wrapAngleDeg(hTiltDown - 0)) < 1e-6);
  assert.ok(Math.abs(wrapAngleDeg(hVertical - 0)) < 1e-6);
  assert.ok(Math.abs(wrapAngleDeg(hTiltUp - 0)) < 1e-6);

  // Turning 90° clockwise (alpha = 270° in W3C CCW convention) => heading 90° East
  const hEast = computeCameraHeadingDeg(270, 72, 0);
  assert.ok(Math.abs(wrapAngleDeg(hEast - 90)) < 1e-6);
});

test('Sensors: target relative angle sign matches left (-) / right (+) steering', () => {
  // Target = 0°, car turned right to 30° => must steer LEFT (-30°)
  assert.equal(computeTargetRelativeAngle(0, 30), -30);
  // Target = 10°, car turned left to 350° => must steer RIGHT (+20°)
  assert.equal(computeTargetRelativeAngle(10, 350), 20);
});

test('Planner: goes FORWARD when path is open and aligned with goal', () => {
  const sectors = [-34, -22, -11, 0, 11, 22, 34].map((angleDeg, index) => ({
    index,
    angleDeg,
    clearance: 1.0,
    hitDetected: false,
  }));

  const decision = decideNavigationFrame(sectors, 4, DEFAULT_CONFIG);
  assert.equal(decision.command, COMMANDS.FORWARD);
});

test('Planner: steers back toward locked target heading after avoiding obstacle', () => {
  const sectors = [-34, -22, -11, 0, 11, 22, 34].map((angleDeg, index) => ({
    index,
    angleDeg,
    clearance: 1.0,
    hitDetected: false,
  }));

  // Target is 28° to the LEFT -> should steer LEFT
  const leftTurn = decideNavigationFrame(sectors, -28, DEFAULT_CONFIG);
  assert.equal(leftTurn.command, COMMANDS.LEFT);

  // Target is 32° to the RIGHT -> should steer RIGHT
  const rightTurn = decideNavigationFrame(sectors, 32, DEFAULT_CONFIG);
  assert.equal(rightTurn.command, COMMANDS.RIGHT);
});

test('Planner: steers around obstacle on the left by turning RIGHT', () => {
  const clearances = [0.15, 0.2, 0.25, 0.35, 0.9, 0.95, 1.0];
  const sectors = [-34, -22, -11, 0, 11, 22, 34].map((angleDeg, index) => ({
    index,
    angleDeg,
    clearance: clearances[index],
    hitDetected: clearances[index] < 0.9,
  }));

  const decision = decideNavigationFrame(sectors, 0, DEFAULT_CONFIG);
  assert.equal(decision.command, COMMANDS.RIGHT);
});

test('Planner: issues immediate STOP when front corridor is blocked close to bumper', () => {
  const clearances = [0.5, 0.4, 0.1, 0.12, 0.15, 0.4, 0.5];
  const sectors = [-34, -22, -11, 0, 11, 22, 34].map((angleDeg, index) => ({
    index,
    angleDeg,
    clearance: clearances[index],
    hitDetected: true,
  }));

  const decision = decideNavigationFrame(sectors, 0, DEFAULT_CONFIG);
  assert.equal(decision.command, COMMANDS.STOP);
});

test('Planner smoothing: ignores a single noisy frame but reacts quickly to consecutive STOPs', () => {
  const planner = new NavigationPlanner({
    ...DEFAULT_CONFIG,
    smoothingFrames: 5,
    stopFastFrames: 2,
  });

  const clearSectors = [-34, -22, -11, 0, 11, 22, 34].map((angleDeg, index) => ({
    index,
    angleDeg,
    clearance: 1.0,
    hitDetected: false,
  }));
  const blockedSectors = [-34, -22, -11, 0, 11, 22, 34].map((angleDeg, index) => ({
    index,
    angleDeg,
    clearance: 0.1,
    hitDetected: true,
  }));

  // 5 clear frames -> FORWARD
  let out;
  for (let i = 0; i < 5; i++) {
    out = planner.update(clearSectors, 0);
  }
  assert.equal(out.command, COMMANDS.FORWARD);

  // Single noisy STOP frame -> stays FORWARD (no flicker!)
  out = planner.update(blockedSectors, 0);
  assert.equal(out.command, COMMANDS.FORWARD);

  // Second consecutive STOP frame -> immediate STOP for safety!
  out = planner.update(blockedSectors, 0);
  assert.equal(out.command, COMMANDS.STOP);
});

test('Tap-to-Go: screen tap converts to target angle offset and projects back accurately', () => {
  // Tapping 75% across a 108° ultrawide frame -> +27° to the right
  const offset = computeTapAngleOffsetDeg(0.75, 108);
  assert.ok(Math.abs(offset - 27) < 1e-6);

  // Projecting +27° back on a 108° FOV lands exactly on x = 0.75
  const screenX = projectTargetToScreenX(27, 108);
  assert.ok(Math.abs(screenX - 0.75) < 1e-6);

  // Off-screen target at -70° on a 68° lens projects < 0 (triggers left edge indicator)
  assert.ok(projectTargetToScreenX(-70, 68) < 0);
});

test('Planner reverse mode: returns REVERSE when rear is clear and STOP when blocked behind', () => {
  const clearRear = [-34, -22, -11, 0, 11, 22, 34].map((angleDeg, index) => ({
    index,
    angleDeg,
    clearance: 0.85,
    hitDetected: false,
  }));
  const revOk = decideNavigationFrame(clearRear, 40, DEFAULT_CONFIG, { reverseMode: true });
  assert.equal(revOk.command, COMMANDS.REVERSE);

  const blockedRear = [-34, -22, -11, 0, 11, 22, 34].map((angleDeg, index) => ({
    index,
    angleDeg,
    clearance: index === 3 ? 0.12 : 0.7,
    hitDetected: true,
  }));
  const revStop = decideNavigationFrame(blockedRear, 0, DEFAULT_CONFIG, { reverseMode: true });
  assert.equal(revStop.command, COMMANDS.STOP);
});

test('Sensors: locking target before first gyro tick resolves on real reading instead of freezing virtual=0', () => {
  const sensor = new HeadingSensor();
  sensor.lockTargetWithOffset(20, 0.5, true);
  assert.equal(sensor.virtualHeadingDeg, null, 'Must not overwrite virtualHeadingDeg!');
  assert.equal(sensor.hasTarget(), true);

  // First real orientation tick arrives facing North (0°): target becomes +20°
  sensor._handleOrientation({ alpha: 0, beta: 75, gamma: 0 }, 'deviceorientation');
  assert.ok(Math.abs(wrapAngleDeg(sensor.targetHeadingDeg - 20)) < 1e-3);

  // Rotate 20° clockwise (alpha = 340°) -> camera now points directly at target (relative ~ 0°)
  for (let i = 0; i < 20; i++) {
    sensor._handleOrientation({ alpha: 340, beta: 75, gamma: 0 }, 'deviceorientation');
  }
  assert.ok(Math.abs(sensor.getTargetRelativeAngle()) < 2);
});

test('Visual Tracker: locks onto a textured object and follows it when it moves in the frame', () => {
  const w = 160;
  const h = 120;

  // Frame 1: bright checkerboard/two-tone target centered at (80, 60)
  const frame1 = createBuffer(w, h, 180, 180, 180);
  drawRect(frame1, w, h, 72, 52, 88, 68, 25, 40, 190);
  drawRect(frame1, w, h, 76, 56, 84, 64, 240, 210, 40);

  const tracker = new VisualTargetTracker();
  const initState = tracker.lockAt(frame1, w, h, 80 / w, 60 / h);
  assert.equal(initState.isLocked, true);
  assert.equal(initState.hasTexture, true);

  // Frame 2: same object shifted right by +12px and down by +4px -> (92, 64)
  const frame2 = createBuffer(w, h, 180, 180, 180);
  drawRect(frame2, w, h, 84, 56, 100, 72, 25, 40, 190);
  drawRect(frame2, w, h, 88, 60, 96, 68, 240, 210, 40);

  // Run 3 frames so smoothing converges closely onto (92, 64)
  let st;
  for (let i = 0; i < 3; i++) {
    st = tracker.update(frame2, w, h, { gyroDeltaDeg: 0, fovDeg: 68 });
  }
  assert.equal(st.isLocked, true);
  assert.ok(Math.abs(st.normX * w - 92) <= 2, `Expected tracked X ~92, got ${st.normX * w}`);
  assert.ok(Math.abs(st.normY * h - 64) <= 2, `Expected tracked Y ~64, got ${st.normY * h}`);

  // Frame 3: target disappears (occluded by blank gray) -> tracker reports lost after 3 frames
  const blank = createBuffer(w, h, 180, 180, 180);
  for (let i = 0; i < 4; i++) {
    st = tracker.update(blank, w, h, { gyroDeltaDeg: 0, fovDeg: 68 });
  }
  assert.equal(st.status, 'lost');
});

test('Depth Extraction & Hybrid Fusion: close depth obstacle overrides false-clear floor reading', () => {
  const w = 160;
  const h = 120;
  // Grayscale disparity buffer (1 channel): far background = 45, close obstacle in center = 235
  const depthBuf = new Uint8ClampedArray(w * h).fill(45);
  for (let y = 45; y < 95; y++) {
    for (let x = 62; x < 98; x++) {
      depthBuf[y * w + x] = 235;
    }
  }

  const depthRes = extractDepthSectors(depthBuf, w, h, DEFAULT_CONFIG, 1);
  const centerIdx = Math.floor(depthRes.sectors.length / 2);
  assert.ok(depthRes.sectors[centerIdx].clearance < 0.1, 'Center should be blocked in depth map');
  assert.ok(depthRes.sectors[0].clearance > 0.9, 'Far left should be open in depth map');

  // Simulate Method B missing a white wall (floor says 0.95 clear everywhere)
  const fakeFloorRes = {
    roiTop: 0.42,
    roiBottom: 0.96,
    sectors: depthRes.sectors.map((s) => ({ ...s, clearance: 0.95, hitDetected: false })),
  };

  const fused = fusePerceptionSectors(fakeFloorRes, depthRes, {
    ...DEFAULT_CONFIG,
    perceptionMode: 'hybrid',
    depthWeight: 0.55,
  });

  assert.equal(fused.activeMode, 'hybrid');
  assert.ok(
    fused.sectors[centerIdx].clearance < 0.25,
    `Hybrid fusion must catch obstacle missed by floor detector, got ${fused.sectors[centerIdx].clearance}`
  );
  assert.ok(fused.sectors[0].clearance > 0.9);
});

test('Planner vehicle-width inflation: rejects narrow gap between chair legs and steers around chair', () => {
  // Chair legs at sectors 2 & 4 (0.15), open floor UNDER chair at center sector 3 (0.88),
  // wide clear passage on the left (sectors 0 & 1 = 0.95, 0.90)
  const clearances = [0.95, 0.90, 0.15, 0.88, 0.15, 0.22, 0.20];
  const sectors = [-34, -22, -11, 0, 11, 22, 34].map((angleDeg, index) => ({
    index,
    angleDeg,
    clearance: clearances[index],
    hitDetected: clearances[index] < 0.8,
  }));

  const decision = decideNavigationFrame(sectors, 0, {
    ...DEFAULT_CONFIG,
    vehicleWidthMargin: 1,
  });
  assert.equal(decision.command, COMMANDS.LEFT, 'Should steer around chair instead of under it');
  assert.equal(decision.scores[3], -Infinity, 'Narrow center gap between chair legs must be rejected');
});

test('Depth Extraction: catches overhanging chair seat / desk top in upper body band even when floor below is clear', () => {
  const w = 160;
  const h = 120;
  // Clear floor everywhere below y=60 (disparity=40), but close chair seat at y=28..52 in center (disparity=235)
  const depthBuf = new Uint8ClampedArray(w * h).fill(40);
  for (let y = 28; y < 52; y++) {
    for (let x = 60; x < 100; x++) {
      depthBuf[y * w + x] = 235;
    }
  }

  const res = extractDepthSectors(depthBuf, w, h, DEFAULT_CONFIG, 1);
  const centerIdx = Math.floor(res.sectors.length / 2);
  assert.ok(res.sectors[centerIdx].clearance < 0.1, 'Overhanging chair seat must block center sector');
  assert.equal(res.sectors[centerIdx].overhang, true);
  assert.ok(res.sectors[0].clearance > 0.9, 'Open side should remain clear');
});
