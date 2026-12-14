/**
 * Built-in Room Simulator for instant testing on desktop or phone without mounting on the car.
 * Draws a synthetic tiled lab floor (complete with thin grout lines!) and realistic obstacles
 * (backpack, office chair, box) so Method B's floor perception & planner can be verified live.
 */

export class RoomSimulator {
  constructor(width = 640, height = 480) {
    this.canvas = document.createElement('canvas');
    this.canvas.width = width;
    this.canvas.height = height;
    this.ctx = this.canvas.getContext('2d');
    this.scenario = 'center';
    this.time = 0;
  }

  setScenario(name) {
    this.scenario = name;
  }

  render(dtSec = 0.033, options = {}) {
    this.time += dtSec;
    const reverseMode = Boolean(options.reverseMode);
    const { canvas, ctx } = this;
    const w = canvas.width;
    const h = canvas.height;
    const horizonY = h * 0.38;

    // 1. Back wall (lab classroom style; slightly tinted purple-gray in reverse preview)
    const wallGrad = ctx.createLinearGradient(0, 0, 0, horizonY);
    wallGrad.addColorStop(0, reverseMode ? '#b9b4c7' : '#c8c3b8');
    wallGrad.addColorStop(1, reverseMode ? '#d4cfe0' : '#dfd9cc');
    ctx.fillStyle = wallGrad;
    ctx.fillRect(0, 0, w, horizonY);

    // Baseboard trim
    ctx.fillStyle = '#7c756b';
    ctx.fillRect(0, horizonY - 6, w, 6);

    // 2. Tiled lab floor (light warm-gray with subtle lighting gradient)
    const floorGrad = ctx.createLinearGradient(0, horizonY, 0, h);
    floorGrad.addColorStop(0, '#b5b1a7');
    floorGrad.addColorStop(1, '#cbc7be');
    ctx.fillStyle = floorGrad;
    ctx.fillRect(0, horizonY, w, h - horizonY);

    // Subtle thin perspective tile grout lines (tests grout-line rejection!)
    ctx.strokeStyle = 'rgba(95, 92, 86, 0.45)';
    ctx.lineWidth = 1.5;
    for (let i = -4; i <= 4; i++) {
      ctx.beginPath();
      ctx.moveTo(w * 0.5 + i * 28, horizonY);
      ctx.lineTo(w * 0.5 + i * 165, h);
      ctx.stroke();
    }
    for (let r = 1; r <= 5; r++) {
      const t = (r / 5) ** 1.65;
      const y = horizonY + t * (h - horizonY);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(w, y);
      ctx.stroke();
    }

    // 3. Draw scenario obstacles
    const sway = Math.sin(this.time * 0.9) * 14;

    if (reverseMode) {
      // In simulated reverse mode: show an open rear floor unless user picks 'blocked'
      if (this.scenario === 'blocked') {
        this._drawBoxObstacle(w * 0.5, h * 0.88, w * 0.75, 110, '#581c87', '#7e22ce');
      } else {
        // Distant chair far behind on the right — safe to reverse!
        this._drawBoxObstacle(w * 0.78, h * 0.56, 85, 70, '#334155', '#475569');
      }
      return this.canvas;
    }

    if (this.scenario === 'center') {
      // Dark backpack sitting in the center-front of the room
      this._drawBoxObstacle(w * 0.5 + sway, h * 0.72, 115, 110, '#1e2430', '#334155');
    } else if (this.scenario === 'left') {
      // Office chair / bag on the left side
      this._drawBoxObstacle(w * 0.26, h * 0.78, 130, 125, '#292524', '#44403c');
    } else if (this.scenario === 'blocked') {
      // Wide desk / cardboard barrier blocking almost the entire front
      this._drawBoxObstacle(w * 0.5, h * 0.87, w * 0.82, 110, '#7c3f1d', '#9a5428');
    } else if (this.scenario === 'clear') {
      // Only a tiny distant object far near the wall (above stop/caution zone)
      this._drawBoxObstacle(w * 0.82, h * 0.46, 55, 50, '#334155', '#475569');
    }

    return this.canvas;
  }

  _drawBoxObstacle(cx, bottomY, width, height, fill, topFill) {
    const { ctx } = this;
    const x = cx - width / 2;
    const y = bottomY - height;

    // Subtle soft floor shadow
    ctx.fillStyle = 'rgba(0, 0, 0, 0.14)';
    ctx.beginPath();
    ctx.ellipse(cx, bottomY + 4, width * 0.52, 10, 0, 0, Math.PI * 2);
    ctx.fill();

    // Main obstacle body
    ctx.fillStyle = fill;
    ctx.beginPath();
    ctx.roundRect(x, y, width, height, 10);
    ctx.fill();

    // Top highlight
    ctx.fillStyle = topFill;
    ctx.beginPath();
    ctx.roundRect(x + 6, y + 6, width - 12, height * 0.28, 6);
    ctx.fill();
  }
}
