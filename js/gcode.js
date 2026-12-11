// G-Code-Ausgabe für GRBL 1.1 (3 Achsen, mm, nur G0/G1/G4 – keine Zyklen, kein M6)

const UML = { ä: 'ae', ö: 'oe', ü: 'ue', Ä: 'Ae', Ö: 'Oe', Ü: 'Ue', ß: 'ss', Ø: 'D', ø: 'd', '°': 'deg', '–': '-', '…': '...' };

export function comment(text) {
  let s = String(text).replace(/[äöüÄÖÜßØø°–…]/g, (c) => UML[c]).replace(/[()]/g, '').replace(/[^\x20-\x7E]/g, '');
  if (s.length > 70) s = s.slice(0, 70);
  return `(${s})`;
}

export function fmt(v) {
  let s = (Math.round(v * 1000) / 1000).toFixed(3).replace(/\.?0+$/, '');
  if (s === '-0') s = '0';
  return s;
}

class Emitter {
  constructor(origin, settings) {
    this.o = origin;
    this.s = settings;
    this.lines = [];
    this.reset();
    this.stats = { rapid: 0, feed: 0, time: 0 };
  }
  reset() {
    this.g = null; this.x = null; this.y = null; this.z = null; this.f = null;
  }
  line(l) { this.lines.push(l); }
  move(g, x, y, z, f) {
    // Modellkoordinaten -> WKS
    const X = x - this.o[0], Y = y - this.o[1], Z = z - this.o[2];
    const words = [];
    const dx = this.x == null ? 0 : X - this.x, dy = this.y == null ? 0 : Y - this.y, dz = this.z == null ? 0 : Z - this.z;
    if (this.x != null && this.y != null && this.z != null) {
      const len = Math.hypot(dx, dy, dz);
      if (g === 0) { this.stats.rapid += len; this.stats.time += len / this.s.rapidRate; }
      else { this.stats.feed += len; this.stats.time += len / (f || 100); }
    }
    if (g !== this.g) words.push(g === 0 ? 'G0' : 'G1');
    if (this.x == null || fmt(X) !== fmt(this.x)) words.push('X' + fmt(X));
    if (this.y == null || fmt(Y) !== fmt(this.y)) words.push('Y' + fmt(Y));
    if (this.z == null || fmt(Z) !== fmt(this.z)) words.push('Z' + fmt(Z));
    const hasAxis = words.some((w) => /^[XYZ]/.test(w));
    if (!hasAxis) return;
    if (g === 1 && f !== this.f) { words.push('F' + Math.round(f)); this.f = f; }
    this.g = g; this.x = X; this.y = Y; this.z = Z;
    this.line(words.join(' '));
  }
}

/**
 * program: [{ name, tool, moves }]
 * settings: { safeZ (Modell), spindleDelay (s), toolChange: 'pause'|'split', rapidRate, title }
 * Rückgabe: { files: [{name, text}], stats }
 */
export function generateGCode(program, origin, settings) {
  const split = settings.toolChange === 'split';
  const files = [];
  let em = null;
  let curTool = null;
  const total = { rapid: 0, feed: 0, time: 0 };
  const safeW = settings.safeZ - origin[2];

  const header = (e, tool) => {
    e.line(comment(settings.title || 'CAM-Prozessor'));
    e.line(comment('Erstellt ' + new Date().toLocaleString('de-DE')));
    e.line(comment('GRBL 3-Achs, mm, WKS G54'));
    if (tool) e.line(comment(`Werkzeug: ${toolLabel(tool)}`));
    e.line('G90 G94 G17 G21');
    e.line('G54');
  };
  const toSafe = (e) => {
    if (e.z == null || Math.abs(e.z - safeW) > 1e-6) e.line('G0 Z' + fmt(safeW));
    e.z = safeW; e.g = 0;
  };
  const footer = (e) => {
    e.line('M5');
    toSafe(e);
    if (settings.parkXY) e.line('G0 X0 Y0');
    e.line('M30');
  };
  const startSpindle = (e, tool) => {
    e.line(`S${Math.round(tool.rpm)} M3`);
    if (settings.spindleDelay > 0) e.line(`G4 P${fmt(settings.spindleDelay)}`);
  };
  const finishFile = () => {
    if (!em) return;
    footer(em);
    total.rapid += em.stats.rapid; total.feed += em.stats.feed; total.time += em.stats.time;
    files.push({ name: em.fileName, text: em.lines.join('\n') + '\n', stats: em.stats });
  };

  if (split) {
    // Je Werkzeug eine Datei: Blöcke nach Werkzeug gruppieren (Reihenfolge des ersten Auftretens)
    const order = [];
    for (const b of program) if (!order.includes(b.tool.id)) order.push(b.tool.id);
    program = order.flatMap((id) => program.filter((b) => b.tool.id === id));
  }

  for (const block of program) {
    const tool = block.tool;
    if (!block.moves.length) continue;
    if (!em || (split && curTool && curTool.id !== tool.id)) {
      finishFile();
      em = new Emitter(origin, settings);
      em.fileName = split ? `${settings.baseName}_T${tool.number}_${slug(tool.name)}.nc` : `${settings.baseName}.nc`;
      header(em, split ? tool : null);
      em.line('G0 Z' + fmt(safeW));
      em.z = safeW;
      em.line(comment(`T${tool.number} ${toolLabel(tool)}`));
      startSpindle(em, tool);
      curTool = tool;
    } else if (curTool.id !== tool.id) {
      em.line('M5');
      toSafe(em);
      if (settings.parkXY) { em.line('G0 X0 Y0'); em.x = 0; em.y = 0; }
      em.line(comment(`Werkzeugwechsel: T${tool.number} ${toolLabel(tool)}`));
      em.line(comment('Werkzeug einsetzen, Z neu antasten, dann Zyklusstart'));
      em.line('M0');
      em.g = null; em.f = null;
      startSpindle(em, tool);
      curTool = tool;
    }
    em.line(comment(block.name));
    for (const m of block.moves) {
      if (m.g === 4) { em.line(`G4 P${fmt(m.p)}`); continue; }
      // Sicher anfahren: bei kombinierten Eilgängen erst Z hoch, bzw. XY zuerst wenn Z runter
      if (m.g === 0 && em.z != null && (em.x == null || em.x !== m.x - origin[0] || em.y !== m.y - origin[1])) {
        const zW = m.z - origin[2];
        if (zW > em.z + 1e-6) { em.move(0, em.x == null ? m.x : em.x + origin[0], em.y == null ? m.y : em.y + origin[1], m.z); }
        else if (zW < em.z - 1e-6 && em.x != null) { em.move(0, m.x, m.y, em.z + origin[2]); }
      }
      em.move(m.g, m.x, m.y, m.z, m.f);
    }
  }
  finishFile();
  return { files, stats: total };
}

export function toolLabel(t) {
  const typ = t.type === 'drill' ? 'Bohrer' : 'Schaftfraeser';
  return `${t.name} ${typ} D${fmt(t.diameter)}`;
}

function slug(s) {
  return comment(s).slice(1, -1).replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 24) || 'tool';
}
