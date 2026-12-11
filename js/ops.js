// Werkzeugweg-Berechnung für 2.5D-Operationen: Planen, Tasche, Kontur, Bohren.
// Alle Koordinaten im Modellsystem (mm). Die Umrechnung ins WKS erfolgt im G-Code-Generator.
import * as G from './geom.js';

export const OP_TYPES = {
  facing: 'Planen',
  pocket: 'Tasche',
  contour: 'Kontur',
  drill: 'Bohren',
};

export function defaultParams(type, tool) {
  const sd = tool ? tool.stepdown : 1;
  switch (type) {
    case 'facing':
      return { stepdown: sd, stepover: 70, amount: null, direction: 'x' };
    case 'pocket':
      return { stepdown: sd, stepover: 40, leaveXY: 0, leaveZ: 0, direction: 'climb', entry: 'ramp', rampAngle: 3, zEnd: null };
    case 'contour':
      return { source: 'faces', side: 'auto', includeInner: true, stepdown: sd, leaveXY: 0, extraDepth: 0, zEnd: null,
        direction: 'climb', entry: 'ramp', rampAngle: 5, tabs: false, tabCount: 4, tabWidth: 5, tabHeight: 1.5 };
    case 'drill':
      return { source: 'faces', diameter: 5, mode: 'drill', peck: 0, extraDepth: 0.5, startAtHoleTop: false,
        stepdown: sd, leaveXY: 0, dwell: 0 };
  }
  return {};
}

// Gleichmäßige Zustellungen von top bis bottom (exklusive top, inklusive bottom)
export function levels(top, bottom, stepdown) {
  if (bottom >= top - 1e-6) return [];
  const n = Math.max(1, Math.ceil((top - bottom) / Math.max(0.01, stepdown) - 1e-9));
  const out = [];
  for (let i = 1; i <= n; i++) out.push(top - ((top - bottom) * i) / n);
  out[out.length - 1] = bottom;
  return out;
}

class PathBuilder {
  constructor(ctx, tool) {
    this.ctx = ctx;
    this.tool = tool;
    this.moves = [];
    this.pos = null;
  }
  _push(g, x, y, z, f) {
    const p = this.pos || { x: NaN, y: NaN, z: NaN };
    const m = { g, x: x ?? p.x, y: y ?? p.y, z: z ?? p.z };
    if (g === 1) m.f = f;
    if (this.pos && Math.abs(m.x - p.x) < 1e-6 && Math.abs(m.y - p.y) < 1e-6 && Math.abs(m.z - p.z) < 1e-6) return;
    this.moves.push(m);
    this.pos = { x: m.x, y: m.y, z: m.z };
  }
  rapid(x, y, z) { this._push(0, x, y, z); }
  feed(x, y, z, f) { this._push(1, x, y, z, f ?? this.tool.feed); }
  plunge(z) { this._push(1, this.pos.x, this.pos.y, z, this.tool.plunge); }
  retract() {
    if (this.pos && this.pos.z < this.ctx.safeZ - 1e-6) this.rapid(this.pos.x, this.pos.y, this.ctx.safeZ);
  }
  // An (x,y) heranfahren und im Eilgang bis zApproach absenken
  approach(x, y, zApproach) {
    if (!this.pos) {
      this.moves.push({ g: 0, x, y, z: this.ctx.safeZ });
      this.pos = { x, y, z: this.ctx.safeZ };
    } else if (Math.hypot(this.pos.x - x, this.pos.y - y) > 1e-4) {
      this.retract();
      this.rapid(x, y, this.ctx.safeZ);
    }
    if (this.pos.z > zApproach) this.rapid(x, y, zApproach);
  }
  near(x, y, tol = 0.01) {
    return this.pos && Math.hypot(this.pos.x - x, this.pos.y - y) < tol;
  }
}

// ---------- Schleifen-Bearbeitung mit Rampe und Haltestegen ----------

function loopWithS(pts) {
  const n = pts.length, s = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    const a = pts[i], b = pts[(i + 1) % n];
    s[i + 1] = s[i] + Math.hypot(b[0] - a[0], b[1] - a[1]);
  }
  return { pts, s, P: s[n] };
}

function pointAt(L, sAbs) {
  const s = ((sAbs % L.P) + L.P) % L.P;
  let i = 0;
  // binäre Suche
  let lo = 0, hi = L.pts.length - 1;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (L.s[m] <= s) lo = m; else hi = m - 1; }
  i = lo;
  const a = L.pts[i], b = L.pts[(i + 1) % L.pts.length];
  const seg = L.s[i + 1] - L.s[i];
  const t = seg > 0 ? (s - L.s[i]) / seg : 0;
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
}

// Liefert Stützstellen (absolute s) zwischen s0 und s1 inkl. Ecken und Zusatz-Bruchstellen
function stations(L, s0, s1, breaks) {
  const out = [s0];
  const lap0 = Math.floor(s0 / L.P), lap1 = Math.floor(s1 / L.P);
  for (let lap = lap0; lap <= lap1; lap++) {
    const base = lap * L.P;
    const cand = [];
    for (let i = 0; i <= L.pts.length; i++) cand.push(base + L.s[i]);
    for (const b of breaks) cand.push(base + b);
    cand.sort((a, b) => a - b);
    for (const c of cand) if (c > out[out.length - 1] + 1e-7 && c < s1 - 1e-7) out.push(c);
  }
  out.push(s1);
  return out;
}

/**
 * Eine geschlossene Schleife auf Tiefe z bearbeiten. Werkzeug steht bereits über loop[0] auf zFrom.
 * opts: { entry, rampAngle, tabs: {top, intervals:[[a,b],...]} }
 */
function cutLoop(pb, pts, zFrom, z, opts) {
  const L = loopWithS(pts);
  if (L.P < 1e-4) return;
  const tabs = opts.tabs && z < opts.tabs.top - 1e-6 ? opts.tabs : null;
  const breaks = [];
  if (tabs) for (const [a, b] of tabs.intervals) breaks.push(((a % L.P) + L.P) % L.P, ((b % L.P) + L.P) % L.P);
  const inTab = (s) => {
    if (!tabs) return false;
    const m = ((s % L.P) + L.P) % L.P;
    return tabs.intervals.some(([a, b]) => {
      const aa = ((a % L.P) + L.P) % L.P, bb = ((b % L.P) + L.P) % L.P;
      return aa <= bb ? m > aa && m < bb : m > aa || m < bb;
    });
  };
  const zAt = (s, zz) => (inTab(s) ? Math.max(zz, tabs.top) : zz);

  let sStart = 0;
  const dz = zFrom - z;
  const tan = Math.tan(((opts.rampAngle || 3) * Math.PI) / 180);
  const useRamp = opts.entry === 'ramp' && dz > 1e-6 && L.P > 0.5;
  const segs = []; // [s0, s1, z0, z1]
  if (useRamp) {
    const rampLen = dz / tan;
    const st = stations(L, 0, rampLen, breaks);
    for (let i = 1; i < st.length; i++) {
      segs.push([st[i - 1], st[i], zFrom - (dz * st[i - 1]) / rampLen, zFrom - (dz * st[i]) / rampLen]);
    }
    sStart = rampLen;
  } else if (dz > 1e-6) {
    const z0 = zAt(0.0, z);
    pb.plunge(z0);
  }
  const st = stations(L, sStart, sStart + L.P, breaks);
  for (let i = 1; i < st.length; i++) segs.push([st[i - 1], st[i], z, z]);

  for (const [s0, s1, z0, z1] of segs) {
    const mid = (s0 + s1) / 2;
    const tab = inTab(mid);
    const za = tab ? Math.max(z0, tabs.top) : z0;
    const zb = tab ? Math.max(z1, tabs.top) : z1;
    const a = pointAt(L, s0), b = pointAt(L, s1);
    if (Math.abs(pb.pos.z - za) > 1e-6) {
      if (za < pb.pos.z) pb.feed(a[0], a[1], za, pb.tool.plunge);
      else pb.feed(a[0], a[1], za, pb.tool.feed);
    }
    pb.feed(b[0], b[1], zb);
  }
}

// Stegpositionen als feste XY-Punkte (gleichmäßig über die Kontur verteilt)
function tabAnchors(pts, tool, p) {
  const L = loopWithS(pts);
  const n = Math.max(1, Math.round(p.tabCount));
  const w = p.tabWidth + tool.diameter;
  if (w * n > L.P * 0.8) return [];
  const out = [];
  for (let k = 0; k < n; k++) out.push(pointAt(L, (L.P * (k + 0.5)) / n));
  return out;
}

// Bogenlänge des nächstgelegenen Punkts auf der Schleife und dessen Abstand
function projectS(L, x, y) {
  let best = Infinity, bs = 0;
  const n = L.pts.length;
  for (let i = 0; i < n; i++) {
    const a = L.pts[i], b = L.pts[(i + 1) % n];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const l2 = dx * dx + dy * dy;
    let t = l2 > 0 ? ((x - a[0]) * dx + (y - a[1]) * dy) / l2 : 0;
    t = Math.max(0, Math.min(1, t));
    const d = Math.hypot(a[0] + dx * t - x, a[1] + dy * t - y);
    if (d < best) { best = d; bs = L.s[i] + t * (L.s[i + 1] - L.s[i]); }
  }
  return { s: bs, d: best };
}

// Steg-Intervalle (Bogenlänge) für eine Schleife aus festen Ankerpunkten.
// So liegen die Stege auf allen Zustellungen übereinander, egal wo die Schleife beginnt.
function tabIntervals(pts, anchors, tool, p, maxDist) {
  const L = loopWithS(pts);
  const w = p.tabWidth + tool.diameter;
  const out = [];
  for (const a of anchors) {
    const { s, d } = projectS(L, a[0], a[1]);
    if (d <= maxDist) out.push([s - w / 2, s + w / 2]);
  }
  return out;
}

// Schleifenrichtung: Clipper-Ausrichtung (außen CCW, Loch CW) entspricht beim Fräsen
// auf der Luftseite (Tasche) dem Gleichlauf bei rechtsdrehender Spindel.
function orient(pts, keepForClimb, direction) {
  const climb = direction !== 'conventional';
  return keepForClimb === climb ? pts : pts.slice().reverse();
}

function nearestOrder(loops, pos) {
  const rest = loops.slice(), out = [];
  let cx = pos ? pos.x : 0, cy = pos ? pos.y : 0;
  while (rest.length) {
    let bi = 0, bd = Infinity;
    rest.forEach((l, i) => {
      const d = G.distPointToPath(cx, cy, l.pts, true);
      if (d < bd) { bd = d; bi = i; }
    });
    const l = rest.splice(bi, 1)[0];
    l.pts = G.rotateLoopToNearest(l.pts, cx, cy);
    out.push(l);
    cx = l.pts[0][0]; cy = l.pts[0][1];
  }
  return out;
}

// ---------- Operationen ----------

function opFacing(model, op, tool, ctx, res) {
  const p = op.params;
  const r = tool.diameter / 2;
  const top = ctx.stock.zTop;
  const amount = p.amount != null && p.amount !== '' ? +p.amount : ctx.stock.zTop - model.bbox.max[2];
  if (amount <= 1e-6) { res.warnings.push('Kein Material zum Planen (Aufmaß oben = 0).'); return; }
  const bottom = top - amount;
  const so = Math.max(0.05, (tool.diameter * p.stepover) / 100);
  const { x0, y0, x1, y1 } = ctx.stock;
  const pb = new PathBuilder(ctx, tool);
  const alongX = p.direction !== 'y';
  const a0 = (alongX ? x0 : y0) - r - 2, a1 = (alongX ? x1 : y1) + r + 2;
  const b0 = alongX ? y0 : x0, b1 = alongX ? y1 : x1;
  const nLines = Math.max(1, Math.ceil((b1 - b0) / so - 1e-9)) + 1;
  const P = (a, b) => (alongX ? [a, b] : [b, a]);
  for (const z of levels(top, bottom, p.stepdown)) {
    const start = P(a0, b0);
    pb.approach(start[0], start[1], ctx.safeZ);
    pb.rapid(start[0], start[1], z); // außerhalb des Rohteils
    for (let i = 0; i < nLines; i++) {
      const b = b0 + ((b1 - b0) * i) / (nLines - 1 || 1);
      const fwd = i % 2 === 0;
      const s = P(fwd ? a0 : a1, b), e = P(fwd ? a1 : a0, b);
      pb.feed(s[0], s[1], z);
      pb.feed(e[0], e[1], z);
    }
    pb.retract();
  }
  res.moves = pb.moves;
  res.zEnd = bottom;
  res.info = `Abtrag ${amount.toFixed(2)} mm in ${levels(top, bottom, p.stepdown).length} Zustellung(en)`;
}

function pocketBoundary(model, faceIds) {
  const regions = [];
  for (const fid of faceIds) {
    const f = model.faces[fid];
    if (!f || f.type !== 'plane' || !f.up) continue;
    regions.push(...model.faceRegion(fid));
  }
  if (!regions.length) return null;
  // Löcher füllen: nur äußere Umrisse
  return G.outersOnly(G.union(regions));
}

function opPocket(model, op, tool, ctx, res) {
  const p = op.params;
  const r = tool.diameter / 2;
  const floors = op.faces.filter((fid) => model.faces[fid] && model.faces[fid].type === 'plane' && model.faces[fid].up);
  if (!floors.length) { res.warnings.push('Bitte mindestens eine waagrechte Bodenfläche (nach oben zeigend) auswählen.'); return; }
  const B = pocketBoundary(model, floors);
  const floorZ = Math.max(...floors.map((f) => model.faces[f].zmax));
  const zEnd = p.zEnd != null && p.zEnd !== '' ? +p.zEnd : floorZ + (+p.leaveZ || 0);
  const top = ctx.stock.zTop;
  const so = Math.max(0.05, (tool.diameter * p.stepover) / 100);
  const leave = +p.leaveXY || 0;
  const bb = G.bboxOfPaths(B);
  const m = r + leave + 1;
  const bbox = { x0: bb.x0 - m, y0: bb.y0 - m, x1: bb.x1 + m, y1: bb.y1 + m };
  const BR = G.offset(B, r);
  const pb = new PathBuilder(ctx, tool);
  let zPrev = top;
  let empty = true;
  for (const z of levels(top, zEnd, p.stepdown)) {
    const mat = model.slice(z + 0.001, 'above', bbox);
    const C = G.difference(BR, G.offset(mat, r + leave));
    const Cc = G.cleanRegion(C);
    if (!Cc.length) { zPrev = z; continue; }
    empty = false;
    // konzentrische Ringe
    const rings = [];
    let cur = Cc;
    for (let k = 1; cur.length && k < 2000; k++) {
      rings.push(cur);
      cur = G.cleanRegion(G.offset(Cc, -k * so));
    }
    const zApp = zPrev + ctx.clearance;
    for (let k = rings.length - 1; k >= 0; k--) {
      const loops = rings[k].map((path) => ({ pts: orient(G.pathToFloat(path), true, p.direction) }));
      for (const l of nearestOrder(loops, pb.pos)) {
        const s = l.pts[0];
        const canLink = pb.pos && pb.pos.z <= z + 1e-6 &&
          Math.hypot(pb.pos.x - s[0], pb.pos.y - s[1]) <= so * 1.5 + 0.01 &&
          G.segmentInRegion([pb.pos.x, pb.pos.y], s, Cc);
        if (canLink) {
          pb.feed(s[0], s[1], z);
          cutLoop(pb, l.pts, z, z, {});
        } else {
          pb.approach(s[0], s[1], zApp);
          cutLoop(pb, l.pts, zApp, z, { entry: p.entry, rampAngle: p.rampAngle });
        }
      }
    }
    pb.retract();
    zPrev = z;
  }
  if (empty) res.warnings.push('Werkzeug passt nicht in die Tasche (Durchmesser zu groß?).');
  res.moves = pb.moves;
  res.zEnd = zEnd;
  res.info = `${levels(top, zEnd, p.stepdown).length} Zustellung(en)`;
}

function contourLoopsFromFaces(model, op, tool, p, res) {
  const faces = op.faces.map((id) => model.faces[id]).filter(Boolean);
  if (!faces.length) { res.warnings.push('Bitte Flächen auswählen (Wände oder waagrechte Fläche) oder Quelle „Bauteil-Außenkontur“ wählen.'); return null; }
  const nonH = faces.filter((f) => !(f.type === 'plane' && f.horizontal));
  let zs, zEndAuto;
  if (nonH.length) {
    const zmin = Math.min(...nonH.map((f) => f.zmin)), zmax = Math.max(...nonH.map((f) => f.zmax));
    zs = Math.min(zmin + 0.05, (zmin + zmax) / 2);
    zEndAuto = zmin;
  } else {
    const f = faces[0];
    zs = f.up ? f.zmax - 0.02 : f.zmax + 0.02;
    zEndAuto = model.bbox.min[2];
  }
  const sec = model.slice(zs, 'section');
  const probe = [];
  for (const f of faces) {
    const vs = model.faceVertices(f.id);
    const step = Math.max(1, Math.floor(vs.length / 200));
    for (let i = 0; i < vs.length; i += step) probe.push(vs[i]);
  }
  // Wände, die zu einer Schleife gehören: bestimmen die Tiefe dieser Schleife
  const vertFaces = model.faces.filter((f) => f.vertical);
  const sample = (f) => { const vs = model.faceVertices(f.id); const st = Math.max(1, Math.floor(vs.length / 40)); return vs.filter((_, i) => i % st === 0); };
  const loops = [];
  for (const path of sec) {
    const pts = G.pathToFloat(path);
    if (!probe.some((v) => G.distPointToPath(v[0], v[1], pts) < 0.05)) continue;
    const outer = G.isOuter(path);
    if (!outer && !p.includeInner && !nonH.length) continue;
    let walls;
    if (nonH.length) walls = nonH.filter((f) => sample(f).some((v) => G.distPointToPath(v[0], v[1], pts) < 0.05));
    else walls = vertFaces.filter((f) => f.zmax >= zs && f.zmin <= zs && sample(f).every((v) => G.distPointToPath(v[0], v[1], pts) < 0.05));
    const zEnd = walls.length ? Math.min(...walls.map((f) => f.zmin)) : zEndAuto;
    loops.push({ path, outer, zEnd });
  }
  if (!loops.length) { res.warnings.push('Keine Kontur zu den gewählten Flächen gefunden.'); return null; }
  const r = tool.diameter / 2, leave = +p.leaveXY || 0;
  const dist = p.side === 'on' ? 0 : r + leave;
  const out = [];
  for (const l of loops) {
    if (l.outer) {
      const o = G.outersOnly(G.offset([l.path], dist));
      for (const q of o) out.push({ pts: orient(G.pathToFloat(q), false, p.direction), zEnd: l.zEnd });
    } else {
      const H = G.reversePath(l.path);
      const o = G.offset([H], -dist);
      if (!o.length) res.warnings.push('Werkzeug zu groß für eine Innenkontur – übersprungen.');
      for (const q of G.outersOnly(o)) out.push({ pts: orient(G.pathToFloat(q), true, p.direction), zEnd: l.zEnd });
    }
  }
  return { loops: out };
}

function opContour(model, op, tool, ctx, res) {
  const p = op.params;
  const r = tool.diameter / 2;
  const top = ctx.stock.zTop;
  const leave = +p.leaveXY || 0;
  const extra = +p.extraDepth || 0;
  const override = p.zEnd != null && p.zEnd !== '' ? +p.zEnd : null;
  const pb = new PathBuilder(ctx, tool);
  let fixed = null;
  if (p.source !== 'part') {
    fixed = contourLoopsFromFaces(model, op, tool, p, res);
    if (!fixed) return;
    for (const l of fixed.loops) { l.zEnd = (override ?? l.zEnd) - extra; l.lastZ = top; }
  }
  const zEnd = fixed ? Math.min(...fixed.loops.map((l) => l.zEnd)) : (override ?? model.bbox.min[2]) - extra;
  const lv = levels(top, zEnd, p.stepdown);
  const partAnchors = [];
  let zPrev = top;
  for (const z of lv) {
    let loops;
    if (fixed) {
      loops = [];
      for (const l of fixed.loops) {
        const zl = Math.max(z, l.zEnd);
        if (l.lastZ <= zl + 1e-6) continue; // diese Kontur ist bereits auf Endtiefe
        loops.push({ pts: l.pts, z: zl, zPrev: l.lastZ, zEnd: l.zEnd, ref: l });
      }
    } else {
      const mat = model.slice(Math.max(z, model.bbox.min[2] + 0.001), 'above');
      const dist = p.side === 'on' ? 0 : r + leave;
      loops = G.outersOnly(G.offset(mat, dist)).map((q) => ({ pts: orient(G.pathToFloat(q), false, p.direction), z, zPrev, zEnd }));
    }
    for (const l of nearestOrder(loops, pb.pos)) {
      const s = l.pts[0];
      let tabs = null;
      if (p.tabs) {
        const tabTop = l.zEnd + (+p.tabHeight || 0);
        let anchors;
        if (l.ref) anchors = l.ref.tabAnchors || (l.ref.tabAnchors = tabAnchors(l.pts, tool, p));
        else {
          // Bauteilkontur: Anker einmalig aus der ersten Ebene unterhalb der Steg-Oberkante
          if (l.z < tabTop - 1e-6 && !partAnchors.some((a) => projectS(loopWithS(l.pts), a[0], a[1]).d <= tool.diameter)) {
            partAnchors.push(...tabAnchors(l.pts, tool, p));
          }
          anchors = partAnchors;
        }
        tabs = { top: tabTop, intervals: tabIntervals(l.pts, anchors, tool, p, l.ref ? 0.01 : tool.diameter) };
      }
      const o = { entry: p.entry, rampAngle: p.rampAngle, tabs };
      if (pb.near(s[0], s[1]) && pb.pos.z <= l.zPrev + 1e-6) {
        cutLoop(pb, l.pts, pb.pos.z, l.z, o);
      } else {
        const zApp = l.zPrev + ctx.clearance;
        pb.approach(s[0], s[1], zApp);
        cutLoop(pb, l.pts, zApp, l.z, o);
      }
      if (l.ref) l.ref.lastZ = l.z;
    }
    zPrev = z;
  }
  pb.retract();
  res.moves = pb.moves;
  res.zEnd = zEnd;
  res.info = `${fixed ? fixed.loops.length + ' Kontur(en), ' : ''}${lv.length} Zustellung(en)`;
}

export function holesForOp(model, op) {
  const p = op.params;
  if (p.source === 'diameter') {
    const d = +p.diameter;
    return model.holes.filter((h) => Math.abs(h.d - d) < 0.05);
  }
  const ids = new Set();
  for (const fid of op.faces) if (model.faceHole.has(fid)) ids.add(model.faceHole.get(fid));
  return [...ids].map((i) => model.holes[i]);
}

function opDrill(model, op, tool, ctx, res) {
  const p = op.params;
  const holes = holesForOp(model, op);
  if (!holes.length) { res.warnings.push('Keine Bohrungen ausgewählt (Bohrungswand anklicken oder Durchmesser-Filter nutzen).'); return; }
  const r = tool.diameter / 2;
  const pb = new PathBuilder(ctx, tool);
  // Reihenfolge: nächster Nachbar
  const rest = holes.slice(), order = [];
  let cx = 0, cy = 0;
  while (rest.length) {
    let bi = 0, bd = Infinity;
    rest.forEach((h, i) => { const d = Math.hypot(h.cx - cx, h.cy - cy); if (d < bd) { bd = d; bi = i; } });
    const h = rest.splice(bi, 1)[0];
    order.push(h); cx = h.cx; cy = h.cy;
  }
  let n = 0;
  for (const h of order) {
    const zStart = (p.startAtHoleTop ? h.ztop : ctx.stock.zTop) + ctx.clearance;
    let zEnd = h.zbot;
    if (h.through) {
      zEnd -= +p.extraDepth || 0;
      if (tool.type === 'drill' && p.mode === 'drill') zEnd -= 0.3 * tool.diameter; // Bohrerspitze 118°
    }
    const surfaceZ = p.startAtHoleTop ? h.ztop : ctx.stock.zTop;
    if (p.mode === 'helix') {
      const hr = h.r - r - (+p.leaveXY || 0);
      if (hr < 0.01) {
        if (Math.abs(h.r - r) < 0.05) {
          pb.approach(h.cx, h.cy, zStart);
          pb.plunge(zEnd);
          pb.rapid(h.cx, h.cy, zStart);
          n++;
        } else res.warnings.push(`Bohrung Ø${h.d.toFixed(2)}: Werkzeug zu groß für Helix.`);
        continue;
      }
      if (!h.through && hr > r * 0.95) res.warnings.push(`Bohrung Ø${h.d.toFixed(2)} (Sackloch): Helix lässt einen Kern stehen – besser „Tasche“ verwenden.`);
      const pitch = Math.max(0.05, +p.stepdown);
      const segs = Math.max(24, Math.min(180, Math.ceil((2 * Math.PI * hr) / 0.3)));
      pb.approach(h.cx + hr, h.cy, zStart);
      pb.feed(h.cx + hr, h.cy, surfaceZ, tool.plunge);
      const total = surfaceZ - zEnd;
      const turns = Math.max(1, Math.ceil(total / pitch));
      const N = turns * segs;
      for (let i = 1; i <= N; i++) {
        const a = (2 * Math.PI * i) / segs; // CCW = Gleichlauf in Bohrung
        pb.feed(h.cx + hr * Math.cos(a), h.cy + hr * Math.sin(a), surfaceZ - (total * i) / N);
      }
      for (let i = 1; i <= segs; i++) {
        const a = (2 * Math.PI * i) / segs;
        pb.feed(h.cx + hr * Math.cos(a), h.cy + hr * Math.sin(a), zEnd);
      }
      pb.feed(h.cx, h.cy, zEnd);
      pb.rapid(h.cx, h.cy, zStart);
      n++;
    } else {
      pb.approach(h.cx, h.cy, zStart);
      const q = +p.peck > 0 ? +p.peck : Infinity;
      let cur = surfaceZ;
      let first = true;
      while (cur > zEnd + 1e-6) {
        const next = Math.max(zEnd, cur - q);
        if (!first) pb.rapid(h.cx, h.cy, cur + 0.3);
        pb.feed(h.cx, h.cy, next, tool.plunge);
        if (+p.dwell > 0 && next <= zEnd + 1e-6) pb.moves.push({ g: 4, p: +p.dwell, x: h.cx, y: h.cy, z: next });
        pb.rapid(h.cx, h.cy, zStart);
        cur = next;
        first = false;
      }
      n++;
    }
  }
  pb.retract();
  res.moves = pb.moves;
  res.info = `${n} Bohrung(en)`;
}

export function computeOperation(model, op, tool, ctx) {
  const res = { moves: [], warnings: [], info: '' };
  if (!tool) { res.warnings.push('Kein Werkzeug zugeordnet.'); return res; }
  const t0 = performance.now();
  try {
    if (op.type === 'facing') opFacing(model, op, tool, ctx, res);
    else if (op.type === 'pocket') opPocket(model, op, tool, ctx, res);
    else if (op.type === 'contour') opContour(model, op, tool, ctx, res);
    else if (op.type === 'drill') opDrill(model, op, tool, ctx, res);
  } catch (e) {
    console.error(e);
    res.warnings.push('Fehler bei der Berechnung: ' + e.message);
  }
  res.ms = performance.now() - t0;
  return res;
}
