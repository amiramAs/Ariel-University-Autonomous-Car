/**
 * Output Layer:
 * 1. Visual Debug Overlay on Canvas (Virtual LiDAR rays, obstacle hits, stop line, floor sample)
 * 2. Giant Human-in-the-Loop Operator HUD (arrow, color border, Hebrew label, optional sound)
 * 3. Phase-2 Ready ESP32 Web Bluetooth Transport (Nordic UART Service)
 */

import { COMMANDS, COMMAND_META } from './config.js';
import { projectTargetToScreenX } from './sensors.js';

/**
 * Draws the Tap-to-Go AR target reticle (or off-screen edge arrow) inside `viewRect`.
 */
function drawTargetReticle(ctx, viewRect, headingState, config) {
  if (!headingState || headingState.targetHeadingDeg === null) return;
  const relDeg = headingState.targetRelativeAngleDeg;
  if (relDeg === null || relDeg === undefined) return;

  const { dx, dy, dw, dh } = viewRect;
  const fovDeg = config.cameraFovDeg || 68;
  const normX = projectTargetToScreenX(relDeg, fovDeg);
  const normY = headingState.targetNormY ?? 0.44;
  const cy = dy + Math.max(0.16, Math.min(0.84, normY)) * dh;

  ctx.save();

  // Off-screen indicator on left or right edge
  if (normX < 0.06 || normX > 0.94) {
    const isRight = normX > 0.94;
    const edgeX = isRight ? dx + dw - 14 : dx + 14;
    const label = isRight
      ? `🎯 ${Math.round(Math.abs(relDeg))}° ▶`
      : `◀ ${Math.round(Math.abs(relDeg))}° 🎯`;

    ctx.font = '700 14px system-ui, sans-serif';
    const textW = ctx.measureText(label).width;
    const padX = 12;
    const boxW = textW + padX * 2;
    const boxH = 32;
    const boxX = isRight ? edgeX - boxW : edgeX;
    const boxY = cy - boxH / 2;

    ctx.fillStyle = 'rgba(14, 116, 144, 0.88)';
    ctx.strokeStyle = '#38bdf8';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.roundRect(boxX, boxY, boxW, boxH, 16);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, boxX + boxW / 2, cy);
    ctx.restore();
    return;
  }

  // On-screen AR target crosshair
  const cx = dx + normX * dw;
  const pulse = 1 + Math.sin(performance.now() * 0.006) * 0.1;

  // Vertical guide line down toward the floor ROI
  ctx.setLineDash([4, 5]);
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.55)';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(cx, cy + 20);
  ctx.lineTo(cx, dy + dh * (config.roiBottom ?? 0.96));
  ctx.stroke();
  ctx.setLineDash([]);

  // Outer pulsing ring
  ctx.strokeStyle = '#38bdf8';
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  ctx.arc(cx, cy, 20 * pulse, 0, Math.PI * 2);
  ctx.stroke();

  // Inner ring + center dot
  ctx.fillStyle = 'rgba(56, 189, 248, 0.22)';
  ctx.beginPath();
  ctx.arc(cx, cy, 12, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = '#ffffff';
  ctx.beginPath();
  ctx.arc(cx, cy, 3.5, 0, Math.PI * 2);
  ctx.fill();

  // Crosshair ticks
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 2;
  const tickIn = 14;
  const tickOut = 26;
  ctx.beginPath();
  ctx.moveTo(cx - tickOut, cy);
  ctx.lineTo(cx - tickIn, cy);
  ctx.moveTo(cx + tickIn, cy);
  ctx.lineTo(cx + tickOut, cy);
  ctx.moveTo(cx, cy - tickOut);
  ctx.lineTo(cx, cy - tickIn);
  ctx.moveTo(cx, cy + tickIn);
  ctx.lineTo(cx, cy + tickOut);
  ctx.stroke();

  // Target badge above crosshair
  ctx.font = '700 13px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'bottom';
  ctx.fillStyle = '#e0f2fe';
  ctx.fillText('🎯 יעד', cx, cy - 28);

  ctx.restore();
}

/**
 * Draws the Virtual LiDAR overlay aligned exactly to `viewRect` ({ dx, dy, dw, dh })
 * so full uncropped camera frames match pixel-for-pixel.
 */
export function drawPerceptionOverlay(
  ctx,
  width,
  height,
  perceptionResult,
  planResult,
  config,
  headingState = null,
  options = {}
) {
  ctx.clearRect(0, 0, width, height);
  const reverseMode = Boolean(options.reverseMode);
  const viewRect = options.viewRect || { dx: 0, dy: 0, dw: width, dh: height };
  const { dx, dy, dw, dh } = viewRect;

  // Always draw the Tap-to-Go target reticle when driving forward with a locked target
  if (!reverseMode) {
    drawTargetReticle(ctx, viewRect, headingState, config);
  }

  if (!perceptionResult || !config.showDebugOverlay) return;

  const { sectors, roiTop, roiBottom, floorModel } = perceptionResult;
  const topY = dy + roiTop * dh;
  const bottomY = dy + roiBottom * dh;
  const roiH = bottomY - topY;

  // 1. Subtle horizon & danger-threshold lines
  ctx.save();
  ctx.setLineDash([6, 6]);
  ctx.lineWidth = 1.5;

  // Horizon (top of ROI)
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.25)';
  ctx.beginPath();
  ctx.moveTo(dx, topY);
  ctx.lineTo(dx + dw, topY);
  ctx.stroke();

  // Emergency STOP threshold line
  const stopLineY = bottomY - (config.stopThreshold ?? 0.22) * roiH;
  ctx.strokeStyle = 'rgba(239, 68, 68, 0.55)';
  ctx.beginPath();
  ctx.moveTo(dx + dw * 0.1, stopLineY);
  ctx.lineTo(dx + dw * 0.9, stopLineY);
  ctx.stroke();
  ctx.restore();

  // 2. Calibrated floor sample rectangle
  if (floorModel && floorModel.patch) {
    const p = floorModel.patch;
    ctx.save();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.72)';
    ctx.lineWidth = 1.8;
    ctx.strokeRect(
      dx + p.x0 * dw,
      dy + p.y0 * dh,
      (p.x1 - p.x0) * dw,
      (p.y1 - p.y0) * dh
    );
    ctx.restore();
  }

  // 3. Draw a translucent free-floor polygon connecting the ray hit points
  if (sectors.length >= 2) {
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(dx + sectors[0].normX * dw, dy + sectors[0].startNormY * dh);
    for (const s of sectors) {
      ctx.lineTo(dx + s.normX * dw, dy + s.hitNormY * dh);
    }
    const last = sectors[sectors.length - 1];
    ctx.lineTo(dx + last.normX * dw, dy + last.startNormY * dh);
    ctx.closePath();
    ctx.fillStyle = 'rgba(34, 197, 94, 0.14)';
    ctx.fill();
    ctx.restore();
  }

  // 4. Draw each Virtual LiDAR ray
  const bestIdx = planResult ? planResult.bestSectorIndex : -1;
  const barWidth = Math.max(8, Math.min(20, (dw * 0.6) / (sectors.length * 2.5)));

  for (const s of sectors) {
    const x = dx + s.normX * dw;
    const yStart = dy + s.startNormY * dh;
    const yEnd = dy + s.hitNormY * dh;
    const isChosen = s.index === bestIdx;

    let color = '#22c55e'; // Clear
    if (s.clearance < (config.stopThreshold ?? 0.22)) {
      color = '#ef4444'; // Danger
    } else if (s.clearance < (config.cautionThreshold ?? 0.48)) {
      color = '#f59e0b'; // Caution
    }

    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineWidth = isChosen ? barWidth * 0.72 : barWidth * 0.42;
    ctx.strokeStyle = isChosen ? '#ffffff' : color;
    ctx.globalAlpha = isChosen ? 0.95 : 0.72;

    ctx.beginPath();
    ctx.moveTo(x, yStart);
    ctx.lineTo(x, yEnd);
    ctx.stroke();

    // Inner colored core for chosen ray so it really pops
    if (isChosen) {
      ctx.lineWidth = barWidth * 0.38;
      ctx.strokeStyle = color;
      ctx.beginPath();
      ctx.moveTo(x, yStart);
      ctx.lineTo(x, yEnd);
      ctx.stroke();
    }

    // Obstacle hit marker dot
    if (s.hitDetected) {
      ctx.globalAlpha = 0.95;
      ctx.fillStyle = '#ef4444';
      ctx.beginPath();
      ctx.arc(x, yEnd, isChosen ? 6 : 4.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = '#ffffff';
      ctx.stroke();
    }

    // Clearance percentage label near bottom of ray
    ctx.globalAlpha = 0.9;
    ctx.font = '600 11px system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillStyle = '#ffffff';
    ctx.fillText(`${Math.round(s.clearance * 100)}%`, x, yStart + 14);
    ctx.restore();
  }
}

/**
 * Subtle optional Web Audio tone cues so the operator gets audio feedback on STOP / direction change.
 */
class AudioCue {
  constructor() {
    this.ctx = null;
  }

  play(command) {
    try {
      if (!this.ctx) {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        this.ctx = new AudioCtx();
      }
      if (this.ctx.state === 'suspended') {
        this.ctx.resume();
      }

      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.connect(gain);
      gain.connect(this.ctx.destination);

      const now = this.ctx.currentTime;
      const freqMap = {
        [COMMANDS.FORWARD]: 520,
        [COMMANDS.LEFT]: 660,
        [COMMANDS.RIGHT]: 740,
        [COMMANDS.REVERSE]: 380,
        [COMMANDS.STOP]: 240,
      };
      const dur = command === COMMANDS.STOP ? 0.18 : 0.08;

      osc.type = command === COMMANDS.STOP ? 'sawtooth' : 'sine';
      osc.frequency.setValueAtTime(freqMap[command] || 440, now);
      gain.gain.setValueAtTime(0.08, now);
      gain.gain.exponentialRampToValueAtTime(0.001, now + dur);

      osc.start(now);
      osc.stop(now + dur);
    } catch {
      // Ignore autoplay restrictions
    }
  }
}

/**
 * Phase-2 Ready ESP32 Bluetooth LE Transport (Nordic UART Service).
 *
 * Protocol: sends a single ASCII command character ('F', 'L', 'R', 'S') on change
 * plus a 400ms keepalive heartbeat so the ESP32 can stop safely if Bluetooth drops.
 */
export class Esp32BluetoothTransport {
  static NUS_SERVICE_UUID = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
  static NUS_RX_CHAR_UUID = '6e400002-b5a3-f393-e0a9-e50e24dcca9e';

  constructor(onStatusChange = () => {}) {
    this.supported = typeof navigator !== 'undefined' && 'bluetooth' in navigator;
    this.device = null;
    this.rxChar = null;
    this.connected = false;
    this.lastSentCode = null;
    this.lastSentAt = 0;
    this.sending = false;
    this.onStatusChange = onStatusChange;
  }

  async connect() {
    if (!this.supported) {
      this.onStatusChange('Web Bluetooth לא נתמך בדפדפן זה (עובד ב-Chrome באנדרואיד)');
      return false;
    }

    try {
      this.onStatusChange('מחפש ESP32...');
      this.device = await navigator.bluetooth.requestDevice({
        filters: [{ services: [Esp32BluetoothTransport.NUS_SERVICE_UUID] }],
        optionalServices: [Esp32BluetoothTransport.NUS_SERVICE_UUID],
      });

      this.device.addEventListener('gattserverdisconnected', () => {
        this.connected = false;
        this.rxChar = null;
        this.onStatusChange('ESP32 התנתק');
      });

      const server = await this.device.gatt.connect();
      const service = await server.getPrimaryService(Esp32BluetoothTransport.NUS_SERVICE_UUID);
      this.rxChar = await service.getCharacteristic(Esp32BluetoothTransport.NUS_RX_CHAR_UUID);
      this.connected = true;
      this.onStatusChange(`מחובר ל-${this.device.name || 'ESP32'}`);
      return true;
    } catch (err) {
      this.connected = false;
      this.onStatusChange(`חיבור בוטל (${err.message || 'שגיאה'})`);
      return false;
    }
  }

  disconnect() {
    if (this.device && this.device.gatt && this.device.gatt.connected) {
      this.device.gatt.disconnect();
    }
    this.connected = false;
    this.rxChar = null;
  }

  async sendCommand(command) {
    if (!this.connected || !this.rxChar || this.sending) return;
    const meta = COMMAND_META[command] || COMMAND_META[COMMANDS.STOP];
    const now = performance.now();
    // Send on change OR every 400ms keepalive
    if (meta.code === this.lastSentCode && now - this.lastSentAt < 400) return;

    this.sending = true;
    try {
      const payload = new TextEncoder().encode(meta.code + '\n');
      if (this.rxChar.writeValueWithoutResponse) {
        await this.rxChar.writeValueWithoutResponse(payload);
      } else {
        await this.rxChar.writeValue(payload);
      }
      this.lastSentCode = meta.code;
      this.lastSentAt = now;
    } catch {
      // Drop transient write errors gracefully
    } finally {
      this.sending = false;
    }
  }
}

/**
 * Coordinates HUD visual updates, audio cues, and optional ESP32 BLE forwarding.
 */
export class OutputController {
  constructor(domElements, onBleStatus) {
    this.dom = domElements;
    this.audio = new AudioCue();
    this.ble = new Esp32BluetoothTransport(onBleStatus);
    this.lastCommand = null;
  }

  renderCommand(planResult, headingState, config, options = {}) {
    const cmd = planResult.command;
    const meta = COMMAND_META[cmd] || COMMAND_META[COMMANDS.STOP];
    const reverseMode = Boolean(options.reverseMode);

    // Update giant HUD state
    if (this.dom.hudFrame) {
      this.dom.hudFrame.dataset.command = cmd;
      this.dom.hudFrame.style.setProperty('--cmd-color', meta.color);
      this.dom.hudFrame.style.setProperty('--cmd-tint', meta.bgTint);
    }

    if (this.dom.commandLabel) {
      this.dom.commandLabel.textContent = meta.label;
    }

    if (this.dom.commandReason) {
      this.dom.commandReason.textContent = planResult.reason || '';
    }

    if (this.dom.arrowIcon) {
      this.dom.arrowIcon.dataset.command = cmd;
    }

    // Update heading / goal pill
    if (this.dom.headingBadge && headingState) {
      if (reverseMode) {
        this.dom.headingBadge.textContent = '🔄 מצלמת רוורס (סלפי)';
        this.dom.headingBadge.classList.add('locked');
      } else if (headingState.targetHeadingDeg !== null && headingState.targetRelativeAngleDeg !== null) {
        const rel = Math.round(headingState.targetRelativeAngleDeg);
        const dir = Math.abs(rel) <= 5 ? 'על הקו' : rel > 0 ? `ימינה ${rel}°` : `שמאלה ${Math.abs(rel)}°`;
        const prefix = headingState.targetIsFromTap ? '🎯 נקודה' : 'יעד נעול';
        this.dom.headingBadge.textContent = `${prefix}: ${dir}`;
        this.dom.headingBadge.classList.add('locked');
      } else if (headingState.hasReading) {
        this.dom.headingBadge.textContent = `כיוון: ${Math.round(headingState.currentHeadingDeg)}° (לחץ לבחירת יעד)`;
        this.dom.headingBadge.classList.remove('locked');
      } else {
        this.dom.headingBadge.textContent = 'לחץ על המסך לבחירת יעד 🎯';
        this.dom.headingBadge.classList.remove('locked');
      }
    }

    // Play short sound cue on command change if enabled
    if (cmd !== this.lastCommand) {
      if (config.soundEnabled && this.lastCommand !== null) {
        this.audio.play(cmd);
      }
      this.lastCommand = cmd;
    }

    // Forward to ESP32 if connected (Phase 2)
    this.ble.sendCommand(cmd);
  }
}
