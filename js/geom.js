// 2D-Geometrie-Hilfsfunktionen auf Basis von ClipperLib (Integer-Koordinaten).
// Regionen werden als Clipper-Pfade ({X,Y} in µm) gehalten; Werkzeugwege als [x,y] in mm.

const CL = window.ClipperLib;
export const SCALE = 1000; // 1 Einheit = 1 µm

export const toInt = (v) => Math.round(v * SCALE);
export const toMM = (v) => v / SCALE;

export function pathToFloat(path) {
  return path.map((p) => [p.X / SCALE, p.Y / SCALE]);
}

export function pathFromFloat(pts) {
  return pts.map((p) => ({ X: toInt(p[0]), Y: toInt(p[1]) }));
}

function exec(clipType, subj, clip, fill) {
  const c = new CL.Clipper();
  if (subj && subj.length) c.AddPaths(subj, CL.PolyType.ptSubject, true);
  if (clip && clip.length) c.AddPaths(clip, CL.PolyType.ptClip, true);
  const out = new CL.Paths();
  c.Execute(clipType, out, fill, fill);
  return out;
}

const FILL = {
  nonzero: () => CL.PolyFillType.pftNonZero,
  positive: () => CL.PolyFillType.pftPositive,
  evenodd: () => CL.PolyFillType.pftEvenOdd,
};

export function union(paths, fill = 'nonzero') {
  return exec(CL.ClipType.ctUnion, paths, null, FILL[fill]());
}

export function difference(subj, clip) {
  if (!clip || !clip.length) return subj.slice();
  return exec(CL.ClipType.ctDifference, subj, clip, CL.PolyFillType.pftNonZero);
}

export function intersection(subj, clip) {
  if (!subj.length || !clip.length) return [];
  return exec(CL.ClipType.ctIntersection, subj, clip, CL.PolyFillType.pftNonZero);
}

// Offset in mm (positiv = vergrößern). Runde Ecken, Bogen-Toleranz 2 µm.
export function offset(paths, deltaMM, arcTolMM = 0.002) {
  if (!paths.length) return [];
  if (Math.abs(deltaMM) < 1e-9) return paths.slice();
  const co = new CL.ClipperOffset(2, Math.max(1, arcTolMM * SCALE));
  co.AddPaths(paths, CL.JoinType.jtRound, CL.EndType.etClosedPolygon);
  const out = new CL.Paths();
  co.Execute(out, deltaMM * SCALE);
  return out;
}

// Kleine Artefakte (Splitter aus Tessellierung) entfernen: erst schließen, dann öffnen.
export function cleanRegion(paths, eps = 0.002) {
  let p = offset(paths, eps, 0.001);
  p = offset(p, -2 * eps, 0.001);
  p = offset(p, eps, 0.001);
  p = CL.Clipper.CleanPolygons(p, 0.5);
  return p.filter((q) => q.length >= 3 && Math.abs(CL.Clipper.Area(q)) > 25); // > 25 µm²
}

export const area = (p) => CL.Clipper.Area(p) / (SCALE * SCALE);
export const isOuter = (p) => CL.Clipper.Orientation(p);

export function outersOnly(paths) {
  return paths.filter((p) => CL.Clipper.Orientation(p));
}

export function reversePath(p) {
  return p.slice().reverse();
}

// Punkt (mm) in Region? Paritätsregel über alle Pfade (Löcher sind verschachtelt).
export function pointInRegion(x, y, paths) {
  const pt = { X: toInt(x), Y: toInt(y) };
  let n = 0;
  for (const p of paths) {
    const r = CL.Clipper.PointInPolygon(pt, p);
    if (r === -1) return true;
    if (r === 1) n++;
  }
  return n % 2 === 1;
}

export function segmentInRegion(a, b, paths, step = 0.25) {
  const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const n = Math.max(2, Math.ceil(len / step));
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    if (!pointInRegion(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, paths)) return false;
  }
  return true;
}

export function polyLength(pts, closed = true) {
  let L = 0;
  for (let i = 1; i < pts.length; i++) L += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  if (closed && pts.length > 1) {
    const a = pts[pts.length - 1], b = pts[0];
    L += Math.hypot(b[0] - a[0], b[1] - a[1]);
  }
  return L;
}

// Geschlossene Schleife so rotieren, dass sie am Punkt nächst zu (x,y) beginnt.
// Fügt bei Bedarf einen Punkt auf der nächstgelegenen Kante ein.
export function rotateLoopToNearest(pts, x, y) {
  let best = Infinity, bi = 0, bp = null;
  const n = pts.length;
  for (let i = 0; i < n; i++) {
    const a = pts[i], b = pts[(i + 1) % n];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const l2 = dx * dx + dy * dy;
    let t = l2 > 0 ? ((x - a[0]) * dx + (y - a[1]) * dy) / l2 : 0;
    t = Math.max(0, Math.min(1, t));
    const px = a[0] + dx * t, py = a[1] + dy * t;
    const d = (px - x) ** 2 + (py - y) ** 2;
    if (d < best) { best = d; bi = i; bp = t < 1e-6 ? null : t > 1 - 1e-6 ? 'next' : [px, py]; }
  }
  let out;
  if (bp === null) out = pts.slice(bi).concat(pts.slice(0, bi));
  else if (bp === 'next') { const k = (bi + 1) % n; out = pts.slice(k).concat(pts.slice(0, k)); }
  else out = [bp].concat(pts.slice(bi + 1), pts.slice(0, bi + 1));
  return out;
}

export function distPointToPath(x, y, pts, closed = true) {
  let best = Infinity;
  const n = pts.length;
  const m = closed ? n : n - 1;
  for (let i = 0; i < m; i++) {
    const a = pts[i], b = pts[(i + 1) % n];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const l2 = dx * dx + dy * dy;
    let t = l2 > 0 ? ((x - a[0]) * dx + (y - a[1]) * dy) / l2 : 0;
    t = Math.max(0, Math.min(1, t));
    const d = Math.hypot(a[0] + dx * t - x, a[1] + dy * t - y);
    if (d < best) best = d;
  }
  return best;
}

export function bboxOfPaths(paths) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of paths) for (const q of p) {
    if (q.X < x0) x0 = q.X; if (q.X > x1) x1 = q.X;
    if (q.Y < y0) y0 = q.Y; if (q.Y > y1) y1 = q.Y;
  }
  return { x0: x0 / SCALE, y0: y0 / SCALE, x1: x1 / SCALE, y1: y1 / SCALE };
}

export function rectPath(x0, y0, x1, y1) {
  return pathFromFloat([[x0, y0], [x1, y0], [x1, y1], [x0, y1]]);
}

// Kreisanpassung (Kasa) für Punkte [[x,y],...]: liefert {cx, cy, r, err}
export function fitCircle(pts) {
  const n = pts.length;
  if (n < 3) return null;
  let mx = 0, my = 0;
  for (const p of pts) { mx += p[0]; my += p[1]; }
  mx /= n; my /= n;
  let suu = 0, svv = 0, suv = 0, suuu = 0, svvv = 0, suvv = 0, svuu = 0;
  for (const p of pts) {
    const u = p[0] - mx, v = p[1] - my;
    suu += u * u; svv += v * v; suv += u * v;
    suuu += u * u * u; svvv += v * v * v; suvv += u * v * v; svuu += v * u * u;
  }
  const det = suu * svv - suv * suv;
  if (Math.abs(det) < 1e-12) return null;
  const a = 0.5 * (suuu + suvv), b = 0.5 * (svvv + svuu);
  const uc = (a * svv - b * suv) / det;
  const vc = (b * suu - a * suv) / det;
  const cx = uc + mx, cy = vc + my;
  const r = Math.sqrt(uc * uc + vc * vc + (suu + svv) / n);
  let err = 0;
  for (const p of pts) err = Math.max(err, Math.abs(Math.hypot(p[0] - cx, p[1] - cy) - r));
  return { cx, cy, r, err };
}
