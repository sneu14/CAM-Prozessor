// Einfache Materialabtrags-Simulation als Höhenfeld (Dexel in Z).

export class StockSim {
  constructor(stock, maxCells = 360) {
    const sx = stock.x1 - stock.x0, sy = stock.y1 - stock.y0;
    this.cell = Math.max(0.05, Math.max(sx, sy) / maxCells);
    this.nx = Math.max(2, Math.ceil(sx / this.cell) + 1);
    this.ny = Math.max(2, Math.ceil(sy / this.cell) + 1);
    this.x0 = stock.x0; this.y0 = stock.y0;
    this.zTop = stock.zTop; this.zBot = stock.zBot;
    this.h = new Float32Array(this.nx * this.ny);
    this.reset();
  }

  reset() {
    this.h.fill(this.zTop);
  }

  // Werkzeugabdruck an (x,y,z)
  stamp(x, y, z, tool) {
    if (z >= this.zTop) return;
    const r = tool.diameter / 2;
    const c = this.cell;
    const i0 = Math.max(0, Math.floor((x - r - this.x0) / c)), i1 = Math.min(this.nx - 1, Math.ceil((x + r - this.x0) / c));
    const j0 = Math.max(0, Math.floor((y - r - this.y0) / c)), j1 = Math.min(this.ny - 1, Math.ceil((y + r - this.y0) / c));
    const drill = tool.type === 'drill';
    const zz = Math.max(z, this.zBot);
    for (let j = j0; j <= j1; j++) {
      const py = this.y0 + (j + 0.5) * c - y;
      for (let i = i0; i <= i1; i++) {
        const px = this.x0 + (i + 0.5) * c - x;
        const d = Math.hypot(px, py);
        if (d > r) continue;
        const hz = drill ? Math.max(zz + d * 0.6, this.zBot) : zz;
        const k = j * this.nx + i;
        if (this.h[k] > hz) this.h[k] = hz;
      }
    }
  }

  segment(a, b, tool) {
    if (a.z >= this.zTop && b.z >= this.zTop) return;
    const len = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
    const n = Math.max(1, Math.ceil(len / (this.cell * 0.7)));
    for (let i = 1; i <= n; i++) {
      const t = i / n;
      this.stamp(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t, a.z + (b.z - a.z) * t, tool);
    }
  }
}

// Flache Zeitachse über alle Blöcke: [{a, b, tool, len, cum}]
export function buildTimeline(blocks) {
  const segs = [];
  let cum = 0;
  for (const b of blocks) {
    let prev = null;
    for (const m of b.moves) {
      if (m.g === 4) continue;
      if (prev) {
        const len = Math.hypot(m.x - prev.x, m.y - prev.y, m.z - prev.z);
        segs.push({ a: prev, b: m, tool: b.tool, len, cum, g: m.g, block: b });
        cum += len;
      }
      prev = m;
    }
  }
  return { segs, total: cum };
}
