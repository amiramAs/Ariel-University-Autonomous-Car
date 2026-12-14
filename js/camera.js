/**
 * Camera Manager for Android Chrome (Pixel 9a) and Desktop.
 *
 * Supports:
 * 1. Rear main camera (1x, ~68° FOV)
 * 2. Rear Ultrawide camera (0.5x, ~108° FOV) via BOTH:
 *    - Logical Multi-Camera `zoom < 1.0` constraint (if exposed by Chrome)
 *    - Separate rear `videoinput` deviceId from `enumerateDevices()` (common on Pixel devices)
 *    - Plus a manual rear-lens picker in Settings if the device uses generic labels
 * 3. Front selfie camera (`facingMode: 'user'`) as a Reverse / Backup Camera
 */

export const CAMERA_FOV = Object.freeze({
  REAR_NORMAL: 68,
  REAR_ULTRAWIDE: 108,
  SELFIE: 78,
});

function isFrontLabel(label) {
  return /front|user|selfie|קדם|סלפי/i.test(label || '');
}

function isBackLabel(label) {
  return /back|rear|environment|אחור/i.test(label || '');
}

function isUltrawideLabel(label) {
  return /ultra|0\.5|wide\s*angle|super\s*wide/i.test(label || '');
}

export class CameraManager {
  constructor(videoEl) {
    this.videoEl = videoEl;
    this.stream = null;
    this.mode = 'rear'; // 'rear' | 'selfie'
    this.ultrawideActive = false;
    this.currentDeviceId = null;
    this.currentLabel = '';
    this.allVideoDevices = [];
    this.rearDevices = [];
    this.frontDevices = [];
    this.supportsZoomUltrawide = false;
    this.zoomMin = 1.0;
    this.zoomMax = 1.0;
    this.zoomReported = false;
    this.estimatedFovDeg = CAMERA_FOV.REAR_NORMAL;
  }

  get isReverseCamera() {
    return this.mode === 'selfie';
  }

  stop() {
    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        track.stop();
      }
      this.stream = null;
    }
    if (this.videoEl) {
      this.videoEl.srcObject = null;
    }
  }

  async refreshDevices() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
      return [];
    }
    const devices = await navigator.mediaDevices.enumerateDevices();
    this.allVideoDevices = devices.filter((d) => d.kind === 'videoinput');

    this.rearDevices = this.allVideoDevices.filter(
      (d) => isBackLabel(d.label) && !isFrontLabel(d.label)
    );
    this.frontDevices = this.allVideoDevices.filter((d) => isFrontLabel(d.label));

    // If labels didn't classify rear cameras (e.g. desktop webcam), treat non-front as rear
    if (this.rearDevices.length === 0) {
      this.rearDevices = this.allVideoDevices.filter((d) => !isFrontLabel(d.label));
    }
    return this.allVideoDevices;
  }

  /**
   * Starts rear camera (optionally trying ultrawide immediately if requested).
   */
  async startRear({ preferUltrawide = false, deviceId = null } = {}) {
    this.mode = 'rear';

    const baseConstraint = deviceId
      ? {
          deviceId: { exact: deviceId },
          width: { ideal: 800 },
          height: { ideal: 600 },
        }
      : {
          facingMode: { ideal: 'environment' },
          width: { ideal: 800 },
          height: { ideal: 600 },
        };

    // Request `zoom: true` (PTZ capability) so Chrome on Android exposes full zoom range (incl. < 1.0 if supported)
    try {
      await this._openStream({ ...baseConstraint, zoom: true });
    } catch {
      await this._openStream(baseConstraint);
    }
    await this.refreshDevices();

    const activeTrack = this._getVideoTrack();
    this._inspectTrackCapabilities(activeTrack);

    // Determine if the opened device itself is already ultrawide
    this.ultrawideActive = isUltrawideLabel(this.currentLabel);

    if (preferUltrawide && !deviceId && !this.ultrawideActive) {
      await this.setUltrawide(true);
    } else {
      this.estimatedFovDeg = this.ultrawideActive
        ? CAMERA_FOV.REAR_ULTRAWIDE
        : CAMERA_FOV.REAR_NORMAL;
    }

    return this.getStatus();
  }

  /**
   * Switches cleanly to the front selfie camera (used as Reverse Camera).
   */
  async startSelfie() {
    this.mode = 'selfie';
    this.ultrawideActive = false;

    await this._openStream({
      facingMode: { ideal: 'user' },
      width: { ideal: 640 },
      height: { ideal: 480 },
    });
    await this.refreshDevices();
    this._inspectTrackCapabilities(this._getVideoTrack());
    this.estimatedFovDeg = CAMERA_FOV.SELFIE;

    return this.getStatus();
  }

  /**
   * Enables or disables Ultrawide (0.5x) on the rear camera.
   * Strategy 1: Optical zoom < 1.0 via MediaTrackCapabilities (seamless, no stream restart).
   * Strategy 2: Switch to an ultrawide / secondary rear videoinput deviceId.
   */
  async setUltrawide(enable) {
    if (this.mode !== 'rear') {
      await this.startRear({ preferUltrawide: enable });
      return this.getStatus();
    }

    const track = this._getVideoTrack();

    // Strategy 1: Logical camera zoom (< 1.0)
    if (track && this.supportsZoomUltrawide) {
      try {
        const targetZoom = enable ? this.zoomMin : 1.0;
        await track.applyConstraints({ advanced: [{ zoom: targetZoom }] });
        this.ultrawideActive = enable;
        this.estimatedFovDeg = enable
          ? CAMERA_FOV.REAR_ULTRAWIDE
          : CAMERA_FOV.REAR_NORMAL;
        return this.getStatus();
      } catch {
        // Fall through to deviceId switching
      }
    }

    // Strategy 2: Switch between rear camera devices exposed by Android Chrome
    await this.refreshDevices();
    if (this.rearDevices.length > 1) {
      if (enable) {
        // Prefer explicitly labeled ultrawide lens; otherwise pick a different rear lens
        const explicitUltra = this.rearDevices.find((d) => isUltrawideLabel(d.label));
        const candidate =
          explicitUltra ||
          this.rearDevices.find((d) => d.deviceId !== this.currentDeviceId);

        if (candidate && candidate.deviceId !== this.currentDeviceId) {
          await this._openStream({
            deviceId: { exact: candidate.deviceId },
            width: { ideal: 640 },
            height: { ideal: 480 },
          });
          this._inspectTrackCapabilities(this._getVideoTrack());
          this.ultrawideActive = true;
          this.estimatedFovDeg = CAMERA_FOV.REAR_ULTRAWIDE;
          return this.getStatus();
        }
      } else {
        // Return to the primary rear lens (usually index 0)
        const primary =
          this.rearDevices.find((d) => !isUltrawideLabel(d.label)) || this.rearDevices[0];
        if (primary && primary.deviceId !== this.currentDeviceId) {
          await this._openStream({
            deviceId: { exact: primary.deviceId },
            width: { ideal: 640 },
            height: { ideal: 480 },
          });
          this._inspectTrackCapabilities(this._getVideoTrack());
        }
        this.ultrawideActive = false;
        this.estimatedFovDeg = CAMERA_FOV.REAR_NORMAL;
        return this.getStatus();
      }
    }

    // Neither optical 0.5x zoom nor multiple rear devices exposed
    this.ultrawideActive = false;
    this.estimatedFovDeg = CAMERA_FOV.REAR_NORMAL;
    return {
      ...this.getStatus(),
      warning: enable
        ? `Chrome בפיקסל נועל את הזום ל-${this.zoomMin}x (מגבלת אנדרואיד בדפדפן). טיפ: סובב את הטלפון לרוחב לשדה ראייה מרבי`
        : null,
    };
  }

  /**
   * Selects a specific rear camera by deviceId (from the Settings lens selector).
   */
  async selectRearDevice(deviceId, treatAsUltrawide = null) {
    this.mode = 'rear';
    await this._openStream({
      deviceId: { exact: deviceId },
      width: { ideal: 640 },
      height: { ideal: 480 },
    });
    this._inspectTrackCapabilities(this._getVideoTrack());
    const idx = this.rearDevices.findIndex((d) => d.deviceId === deviceId);
    this.ultrawideActive =
      treatAsUltrawide !== null
        ? treatAsUltrawide
        : isUltrawideLabel(this.currentLabel) || idx > 0;
    this.estimatedFovDeg = this.ultrawideActive
      ? CAMERA_FOV.REAR_ULTRAWIDE
      : CAMERA_FOV.REAR_NORMAL;
    return this.getStatus();
  }

  async _openStream(videoConstraints) {
    // Always stop existing stream first so Android Camera2 HAL releases hardware cleanly
    this.stop();

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error('getUserMedia לא זמין (ודא חיבור HTTPS)');
    }

    this.stream = await navigator.mediaDevices.getUserMedia({
      video: videoConstraints,
      audio: false,
    });

    const track = this._getVideoTrack();
    if (track) {
      const settings = track.getSettings ? track.getSettings() : {};
      this.currentDeviceId = settings.deviceId || null;
      this.currentLabel = track.label || '';
    }

    if (this.videoEl) {
      this.videoEl.srcObject = this.stream;
      await this.videoEl.play();
    }
  }

  _getVideoTrack() {
    if (!this.stream) return null;
    const tracks = this.stream.getVideoTracks();
    return tracks.length > 0 ? tracks[0] : null;
  }

  _inspectTrackCapabilities(track) {
    this.supportsZoomUltrawide = false;
    this.zoomMin = 1.0;
    this.zoomMax = 1.0;
    this.zoomReported = false;
    if (!track || typeof track.getCapabilities !== 'function') return;
    try {
      const caps = track.getCapabilities();
      if (caps && caps.zoom && typeof caps.zoom.min === 'number') {
        this.zoomReported = true;
        this.zoomMin = Number(caps.zoom.min.toFixed(2));
        this.zoomMax = Number((caps.zoom.max ?? 1).toFixed(2));
        if (caps.zoom.min < 0.95) {
          this.supportsZoomUltrawide = true;
        }
      }
    } catch {
      // Ignore capability inspection failures
    }
  }

  hasUltrawideOption() {
    return this.supportsZoomUltrawide || this.rearDevices.length > 1;
  }

  getDiagnosticsText() {
    const zoomStr = this.zoomReported
      ? `זום מדווח: ${this.zoomMin}x–${this.zoomMax}x`
      : 'זום לא מדווח ע"י הדפדפן';
    return `מצלמות אחוריות שזוהו: ${this.rearDevices.length} | ${zoomStr}`;
  }

  getStatus() {
    return {
      mode: this.mode,
      isReverseCamera: this.isReverseCamera,
      ultrawideActive: this.ultrawideActive,
      hasUltrawideOption: this.hasUltrawideOption(),
      currentDeviceId: this.currentDeviceId,
      currentLabel: this.currentLabel,
      rearDevices: this.rearDevices,
      zoomMin: this.zoomMin,
      zoomMax: this.zoomMax,
      zoomReported: this.zoomReported,
      estimatedFovDeg: this.estimatedFovDeg,
    };
  }
}
