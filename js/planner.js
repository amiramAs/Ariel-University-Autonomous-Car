/**
 * Navigation Planner & Command Smoother.
 *
 * Combines:
 * 1. Virtual LiDAR sector clearances [0..1] from `perception.js`
 * 2. Locked target relative angle (degrees) from `sensors.js`
 *
 * Produces a single, human-readable (and ESP32-ready) discrete command:
 * FORWARD | LEFT | RIGHT | STOP
 */

import { COMMANDS } from './config.js';

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

/**
 * Stateless single-frame steering decision (easy to test and reason about).
 * Supports both normal forward driving and `reverseMode` (selfie backup camera).
 */
export function decideNavigationFrame(sectors, targetRelativeAngleDeg, config, options = {}) {
  const reverseMode = Boolean(options.reverseMode);

  if (!sectors || sectors.length === 0) {
    return {
      command: COMMANDS.STOP,
      bestSectorIndex: -1,
      steeringAngleDeg: 0,
      reason: 'אין נתוני מצלמה',
      scores: [],
    };
  }

  const n = sectors.length;
  const centerIdx = Math.floor(n / 2);
  const stopThr = config.stopThreshold ?? 0.22;
  const cautionThr = config.cautionThreshold ?? 0.48;
  const minPassable = config.minPassableClearance ?? 0.28;
  const deadband = config.headingDeadbandDeg ?? 10;
  const centerBonus = config.centerBonus ?? 0.08;

  const centerSector = sectors[centerIdx];
  const leftFront = sectors[Math.max(0, centerIdx - 1)];
  const rightFront = sectors[Math.min(n - 1, centerIdx + 1)];

  // Reverse camera mode (selfie camera looking backward)
  if (reverseMode) {
    const rearBlocked =
      centerSector.clearance < stopThr ||
      (leftFront.clearance < stopThr && rightFront.clearance < stopThr);

    if (rearBlocked) {
      return {
        command: COMMANDS.STOP,
        bestSectorIndex: -1,
        steeringAngleDeg: 0,
        reason: 'עצור — מכשול מאחור!',
        scores: sectors.map((s) => s.clearance),
      };
    }

    // Find safest rear sector to highlight on overlay
    let bestRearIdx = centerIdx;
    let bestRearVal = centerSector.clearance;
    for (let i = 0; i < n; i++) {
      if (sectors[i].clearance > bestRearVal + 0.12) {
        bestRearVal = sectors[i].clearance;
        bestRearIdx = i;
      }
    }

    const sideHint =
      bestRearIdx < centerIdx
        ? 'רוורס פנוי (מרווח יותר משמאל)'
        : bestRearIdx > centerIdx
          ? 'רוורס פנוי (מרווח יותר מימין)'
          : 'הדרך מאחור פנויה — סע ברוורס';

    return {
      command: COMMANDS.REVERSE,
      bestSectorIndex: bestRearIdx,
      steeringAngleDeg: sectors[bestRearIdx].angleDeg,
      reason: sideHint,
      scores: sectors.map((s) => s.clearance),
    };
  }

  // Emergency STOP if the entire front corridor is blocked right in front of the bumper
  const frontBlocked =
    centerSector.clearance < stopThr &&
    leftFront.clearance < stopThr &&
    rightFront.clearance < stopThr;

  if (frontBlocked) {
    return {
      command: COMMANDS.STOP,
      bestSectorIndex: -1,
      steeringAngleDeg: 0,
      reason: 'מכשול קרוב מאוד מקדימה',
      scores: sectors.map(() => -1),
    };
  }

  // Determine desired heading angle relative to camera center
  const hasGoal = targetRelativeAngleDeg !== null && targetRelativeAngleDeg !== undefined;
  let desiredAngleDeg = 0;
  if (hasGoal) {
    desiredAngleDeg =
      Math.abs(targetRelativeAngleDeg) <= deadband
        ? 0
        : clamp(targetRelativeAngleDeg, -60, 60);
  }
  const headingWeight = hasGoal ? (config.headingWeight ?? 0.55) : 0.14;

  // Score each sector using vehicle-width C-space footprint inflation (rejects narrow gaps like between chair legs!)
  const widthMargin = Math.max(0, Math.round(config.vehicleWidthMargin ?? 1));
  const scores = new Array(n).fill(-Infinity);
  let bestIdx = -1;
  let bestScore = -Infinity;

  for (let i = 0; i < n; i++) {
    const s = sectors[i];

    // Compute worst-case clearance across the jeep's real width footprint `[i - widthMargin .. i + widthMargin]`
    const winStart = Math.max(0, i - widthMargin);
    const winEnd = Math.min(n - 1, i + widthMargin);
    let footprintMin = s.clearance;
    let footprintSum = 0;
    let footprintCount = 0;
    for (let j = winStart; j <= winEnd; j++) {
      const c = sectors[j].clearance;
      if (c < footprintMin) footprintMin = c;
      footprintSum += c;
      footprintCount++;
    }

    // Reject sectors where the jeep's body wouldn't physically fit (e.g. gap between chair legs!)
    if (s.clearance < minPassable || footprintMin < minPassable) {
      scores[i] = -Infinity;
      continue;
    }

    const avgCorridor = footprintSum / Math.max(1, footprintCount);
    // Combine minimum bottleneck clearance + average corridor openness
    const corridorClearance = 0.55 * footprintMin + 0.45 * avgCorridor;

    const angleDiffNorm = Math.abs(s.angleDeg - desiredAngleDeg) / 60;
    const straightBias = i === centerIdx && desiredAngleDeg === 0 ? centerBonus : 0;

    // Extra penalty if center is close to obstacle and we're considering going straight
    const centerDangerPenalty =
      i === centerIdx && centerSector.clearance < cautionThr ? 0.25 : 0;

    const score =
      corridorClearance - angleDiffNorm * headingWeight + straightBias - centerDangerPenalty;
    scores[i] = score;

    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }

  if (bestIdx === -1) {
    return {
      command: COMMANDS.STOP,
      bestSectorIndex: -1,
      steeringAngleDeg: 0,
      reason: 'מעבר צר מדי לרכב — עצור',
      scores,
    };
  }

  const best = sectors[bestIdx];
  let command = COMMANDS.FORWARD;
  let reason = 'דרך פנויה קדימה';

  // If the goal is far to one side (> 55°) and the front is clear, turn toward the goal
  if (hasGoal && Math.abs(targetRelativeAngleDeg) > 55 && bestIdx === centerIdx) {
    command = targetRelativeAngleDeg > 0 ? COMMANDS.RIGHT : COMMANDS.LEFT;
    reason = 'פנייה חזרה לכיוון היעד';
  } else if (bestIdx < centerIdx && best.angleDeg < -5) {
    command = COMMANDS.LEFT;
    reason =
      centerSector.clearance < cautionThr
        ? 'עקיפת מכשול משמאל'
        : hasGoal && desiredAngleDeg < 0
          ? 'תיקון כיוון שמאלה ליעד'
          : 'מעבר פנוי יותר משמאל';
  } else if (bestIdx > centerIdx && best.angleDeg > 5) {
    command = COMMANDS.RIGHT;
    reason =
      centerSector.clearance < cautionThr
        ? 'עקיפת מכשול מימין'
        : hasGoal && desiredAngleDeg > 0
          ? 'תיקון כיוון ימינה ליעד'
          : 'מעבר פנוי יותר מימין';
  } else {
    command = COMMANDS.FORWARD;
    reason = hasGoal ? 'על קו היעד — קדימה' : 'דרך פנויה קדימה';
  }

  return {
    command,
    bestSectorIndex: bestIdx,
    steeringAngleDeg: best.angleDeg,
    reason,
    scores,
  };
}

/**
 * Temporal command smoother using majority vote + fast emergency STOP reaction.
 * Prevents the on-screen arrow from flickering 30 times/sec for a human RC operator.
 */
export class NavigationPlanner {
  constructor(config) {
    this.config = config;
    this.history = [];
    this.currentCommand = COMMANDS.STOP;
  }

  reset() {
    this.history = [];
    this.currentCommand = COMMANDS.STOP;
  }

  update(sectors, targetRelativeAngleDeg, config = this.config, options = {}) {
    const raw = decideNavigationFrame(sectors, targetRelativeAngleDeg, config, options);
    const winSize = Math.max(1, Math.round(config.smoothingFrames ?? 7));
    const stopFast = Math.max(1, Math.round(config.stopFastFrames ?? 2));

    this.history.push(raw.command);
    if (this.history.length > winSize) {
      this.history.shift();
    }

    // Fast safety override: if the last `stopFast` consecutive frames say STOP, stop immediately
    let fastStop = this.history.length >= stopFast;
    if (fastStop) {
      for (let i = this.history.length - stopFast; i < this.history.length; i++) {
        if (this.history[i] !== COMMANDS.STOP) {
          fastStop = false;
          break;
        }
      }
    }

    let smoothed = this.currentCommand;
    if (fastStop) {
      smoothed = COMMANDS.STOP;
    } else {
      const counts = {
        [COMMANDS.FORWARD]: 0,
        [COMMANDS.LEFT]: 0,
        [COMMANDS.RIGHT]: 0,
        [COMMANDS.REVERSE]: 0,
        [COMMANDS.STOP]: 0,
      };
      for (const cmd of this.history) {
        counts[cmd] = (counts[cmd] || 0) + 1;
      }

      // Tie-break in favor of the current command (hysteresis)
      let bestCmd = this.currentCommand;
      let bestCount = counts[this.currentCommand] || 0;
      for (const [cmd, count] of Object.entries(counts)) {
        if (count > bestCount) {
          bestCount = count;
          bestCmd = cmd;
        }
      }
      smoothed = bestCmd;
    }

    this.currentCommand = smoothed;

    return {
      ...raw,
      rawCommand: raw.command,
      command: smoothed,
    };
  }
}
