/**
 * Phone Orientation / Heading Sensor Module.
 *
 * Uses DeviceOrientationEvent (alpha, beta, gamma) and converts them into a 3D rotation
 * matrix to project the rear camera's forward axis onto the horizontal ground plane.
 *
 * Why this matters:
 * Reading `event.alpha` directly suffers from Gimbal Lock jumps when a phone is mounted
 * upright (beta ~ 70°-100°) on the car's roll bar. Projecting the rear camera vector
 * `(0, 0, -1)` avoids those sudden 180° flips completely.
 */

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

/**
 * Wraps an angle in degrees into [-180, 180).
 */
export function wrapAngleDeg(deg) {
  let a = ((deg + 180) % 360 + 360) % 360 - 180;
  if (a === -180) a = 180;
  return a;
}

/**
 * Normalizes an angle in degrees into [0, 360).
 */
export function normalizeHeadingDeg(deg) {
  return ((deg % 360) + 360) % 360;
}

/**
 * Computes clockwise horizontal compass heading [0..360) of the rear camera
 * from W3C DeviceOrientation Euler angles (alpha, beta, gamma in degrees).
 */
export function computeCameraHeadingDeg(alphaDeg, betaDeg, gammaDeg) {
  const a = alphaDeg * DEG_TO_RAD;
  const b = betaDeg * DEG_TO_RAD;
  const g = gammaDeg * DEG_TO_RAD;

  const cZ = Math.cos(a);
  const sZ = Math.sin(a);
  const cX = Math.cos(b);
  const sX = Math.sin(b);
  const cY = Math.cos(g);
  const sY = Math.sin(g);

  // Rear camera points along device -Z = (0, 0, -1).
  // Earth frame: X = East, Y = North, Z = Up.
  const fx = -(cZ * sY + sZ * sX * cY);
  const fy = cZ * sX * cY - sZ * sY;
  const horizMag = Math.hypot(fx, fy);

  // If the phone is almost flat on a table, rear camera points straight down ->
  // fall back to the top edge of the phone (+Y device vector).
  if (horizMag < 0.15) {
    const yx = -sZ * cX;
    const yy = cZ * cX;
    return normalizeHeadingDeg(Math.atan2(yx, yy) * RAD_TO_DEG);
  }

  return normalizeHeadingDeg(Math.atan2(fx, fy) * RAD_TO_DEG);
}

/**
 * Computes signed angle in [-180, 180] from current heading to target heading.
 * Positive => target is to the RIGHT of current heading (turn RIGHT).
 * Negative => target is to the LEFT of current heading (turn LEFT).
 */
export function computeTargetRelativeAngle(targetHeadingDeg, currentHeadingDeg) {
  if (targetHeadingDeg === null || targetHeadingDeg === undefined) return null;
  if (currentHeadingDeg === null || currentHeadingDeg === undefined) return null;
  return wrapAngleDeg(targetHeadingDeg - currentHeadingDeg);
}

/**
 * Converts a normalized horizontal tap position [0..1] on the camera view into
 * a signed angle offset in degrees relative to the camera center (-left, +right).
 */
export function computeTapAngleOffsetDeg(normX, fovDeg = 68) {
  return (normX - 0.5) * fovDeg;
}

/**
 * Projects a relative target angle (degrees) back into a normalized horizontal screen X [0..1].
 * Values < 0 mean the target is currently off-screen to the left; > 1 means off-screen to the right.
 */
export function projectTargetToScreenX(targetRelativeAngleDeg, fovDeg = 68) {
  if (targetRelativeAngleDeg === null || targetRelativeAngleDeg === undefined) return null;
  if (!fovDeg) return 0.5;
  return 0.5 + targetRelativeAngleDeg / fovDeg;
}

export class HeadingSensor {
  constructor() {
    this.supported = typeof window !== 'undefined' && 'DeviceOrientationEvent' in window;
    this.active = false;
    this.currentHeadingDeg = null;
    this.targetHeadingDeg = null;
    this.targetNormY = 0.45; // Visual vertical anchor for Tap-to-Go marker
    this.targetIsFromTap = false;
    this.smoothedSin = null;
    this.smoothedCos = null;
    this.virtualHeadingDeg = null; // Used in simulation/desktop testing
    this._onOrientation = this._handleOrientation.bind(this);
    this._listeners = new Set();
  }

  onUpdate(callback) {
    this._listeners.add(callback);
    return () => this._listeners.delete(callback);
  }

  async start() {
    if (!this.supported) return false;

    // iOS 13+ requires explicit permission inside a user gesture; Android Chrome does not.
    if (
      typeof DeviceOrientationEvent !== 'undefined' &&
      typeof DeviceOrientationEvent.requestPermission === 'function'
    ) {
      try {
        const res = await DeviceOrientationEvent.requestPermission();
        if (res !== 'granted') return false;
      } catch {
        return false;
      }
    }

    if (!this.active) {
      // Prefer relative orientation (`deviceorientation`) over magnetometer-heavy absolute
      // because electric motors & metal desks indoors can distort compass readings.
      window.addEventListener('deviceorientation', this._onOrientation, true);
      this.active = true;
    }
    return true;
  }

  stop() {
    if (this.active) {
      window.removeEventListener('deviceorientation', this._onOrientation, true);
      this.active = false;
    }
  }

  _handleOrientation(event) {
    if (event.alpha === null || event.beta === null || event.gamma === null) return;

    const rawDeg = computeCameraHeadingDeg(event.alpha, event.beta, event.gamma);
    const rad = rawDeg * DEG_TO_RAD;
    const s = Math.sin(rad);
    const c = Math.cos(rad);

    // Circular exponential smoothing avoids jitter and 359° <-> 0° wrap glitches
    const blend = 0.28;
    if (this.smoothedSin === null) {
      this.smoothedSin = s;
      this.smoothedCos = c;
    } else {
      this.smoothedSin = this.smoothedSin * (1 - blend) + s * blend;
      this.smoothedCos = this.smoothedCos * (1 - blend) + c * blend;
    }

    this.currentHeadingDeg = normalizeHeadingDeg(
      Math.atan2(this.smoothedSin, this.smoothedCos) * RAD_TO_DEG
    );

    for (const cb of this._listeners) {
      cb(this.getState());
    }
  }

  setVirtualHeading(deg) {
    this.virtualHeadingDeg = deg === null ? null : normalizeHeadingDeg(deg);
  }

  getEffectiveHeading() {
    if (this.virtualHeadingDeg !== null) return this.virtualHeadingDeg;
    return this.currentHeadingDeg;
  }

  lockTargetHeading() {
    return this.lockTargetWithOffset(0, 0.44, false);
  }

  /**
   * Locks a target heading at `offsetDeg` relative to the phone's current heading
   * (used by Tap-to-Go when the user taps a point anywhere on the screen).
   */
  lockTargetWithOffset(offsetDeg = 0, normY = 0.45, fromTap = true) {
    let heading = this.getEffectiveHeading();
    if (heading === null) {
      // Fallback for desktop testing without sensors: lock virtual 0°
      this.virtualHeadingDeg = 0;
      heading = 0;
    }
    this.targetHeadingDeg = normalizeHeadingDeg(heading + offsetDeg);
    this.targetNormY = Math.max(0.18, Math.min(0.85, normY));
    this.targetIsFromTap = fromTap;
    return this.targetHeadingDeg;
  }

  clearTargetHeading() {
    this.targetHeadingDeg = null;
    this.targetIsFromTap = false;
  }

  getTargetRelativeAngle() {
    return computeTargetRelativeAngle(this.targetHeadingDeg, this.getEffectiveHeading());
  }

  getState() {
    return {
      supported: this.supported,
      active: this.active,
      hasReading: this.getEffectiveHeading() !== null,
      isVirtual: this.virtualHeadingDeg !== null,
      currentHeadingDeg: this.getEffectiveHeading(),
      targetHeadingDeg: this.targetHeadingDeg,
      targetNormY: this.targetNormY,
      targetIsFromTap: this.targetIsFromTap,
      targetRelativeAngleDeg: this.getTargetRelativeAngle(),
    };
  }
}
