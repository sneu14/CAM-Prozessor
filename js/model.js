// 3D-Modell aus STEP (via occt-import-js): Dreiecke, B-Rep-Flächen, Flächenanalyse,
// Bohrungserkennung und Z-Schnitte für die 2.5D-Bearbeitung.
import * as THREE from 'three';
import * as G from './geom.js';

const NORMAL_TOL = Math.cos((0.5 * Math.PI) / 180);

export class Model {
  constructor(occtResult, fileName) {
    this.fileName = fileName;
    // Rohdaten zusammenführen (nicht-indiziert, 9 Werte je Dreieck)
    const meshes = occtResult.meshes || [];
    let nTri = 0;
    for (const m of meshes) nTri += m.index.array.length / 3;
    const raw = new Float64Array(nTri * 9);
    const faces = [];
    let t = 0;
    meshes.forEach((m, mi) => {
      const pos = m.attributes.position.array;
      const idx = m.index.array;
      const mTri = idx.length / 3;
      const base = t;
      for (let i = 0; i < mTri; i++, t++) {
        for (let k = 0; k < 3; k++) {
          const vi = idx[i * 3 + k];
          raw[t * 9 + k * 3] = pos[vi * 3];
          raw[t * 9 + k * 3 + 1] = pos[vi * 3 + 1];
          raw[t * 9 + k * 3 + 2] = pos[vi * 3 + 2];
        }
      }
      // B-Rep-Flächen (Dreiecksbereiche). Nicht abgedeckte Bereiche als eigene Fläche.
      const bf = (m.brep_faces || []).slice().sort((a, b) => a.first - b.first);
      let next = 0;
      const push = (first, last) => {
        if (last >= first) faces.push({ id: faces.length, mesh: mi, triStart: base + first, triCount: last - first + 1 });
      };
      for (const f of bf) {
        if (f.first > next) push(next, f.first - 1);
        push(f.first, f.last);
        next = f.last + 1;
      }
      if (next < mTri) push(next, mTri - 1);
    });
    this.raw = raw;
    this.nTri = nTri;
    this.faces = faces;
    this.triFace = new Int32Array(nTri);
    for (const f of faces) for (let i = 0; i < f.triCount; i++) this.triFace[f.triStart + i] = f.id;
    this.orientation = new THREE.Matrix4(); // vom Benutzer gewählte Drehung
    this.applyOrientation();
  }

  // Drehung anwenden, danach so verschieben, dass die Bounding-Box bei (0,0,0) beginnt.
  applyOrientation() {
    const m = this.orientation.elements;
    const n = this.nTri * 9;
    const p = new Float64Array(n);
    for (let i = 0; i < n; i += 3) {
      const x = this.raw[i], y = this.raw[i + 1], z = this.raw[i + 2];
      p[i] = m[0] * x + m[4] * y + m[8] * z;
      p[i + 1] = m[1] * x + m[5] * y + m[9] * z;
      p[i + 2] = m[2] * x + m[6] * y + m[10] * z;
    }
    let min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < n; i += 3) for (let k = 0; k < 3; k++) {
      if (p[i + k] < min[k]) min[k] = p[i + k];
      if (p[i + k] > max[k]) max[k] = p[i + k];
    }
    for (let i = 0; i < n; i += 3) for (let k = 0; k < 3; k++) p[i + k] -= min[k];
    this.pos = p;
    this.bbox = { min: [0, 0, 0], max: [max[0] - min[0], max[1] - min[1], max[2] - min[2]] };
    this._cache = new Map();
    this._prepareTriangles();
    this._analyzeFaces();
    this._detectHoles();
  }

  rotate(axis, deg) {
    const r = new THREE.Matrix4();
    const a = (deg * Math.PI) / 180;
    if (axis === 'x') r.makeRotationX(a);
    else if (axis === 'y') r.makeRotationY(a);
    else r.makeRotationZ(a);
    this.orientation.premultiply(r);
    this.applyOrientation();
  }

  // Ebene Fläche so drehen, dass ihre Normale nach +Z zeigt
  faceUp(faceId) {
    const f = this.faces[faceId];
    if (!f || f.type !== 'plane') return false;
    const n = new THREE.Vector3(...f.normal);
    const q = new THREE.Quaternion().setFromUnitVectors(n, new THREE.Vector3(0, 0, 1));
    this.orientation.premultiply(new THREE.Matrix4().makeRotationFromQuaternion(q));
    // Rundungsfehler entfernen (Rotationen sind meist Vielfache von 90°)
    const e = this.orientation.elements;
    for (let i = 0; i < 16; i++) {
      const r = Math.round(e[i]);
      if (Math.abs(e[i] - r) < 1e-9) e[i] = r;
    }
    this.applyOrientation();
    return true;
  }

  resetOrientation() {
    this.orientation.identity();
    this.applyOrientation();
  }

  _prepareTriangles() {
    const n = this.nTri, p = this.pos;
    this.triNz = new Float64Array(n); // z-Komponente der Einheitsnormalen
    this.triN = new Float64Array(n * 3);
    this.triArea = new Float64Array(n);
    this.triZmin = new Float64Array(n);
    this.triZmax = new Float64Array(n);
    for (let t = 0; t < n; t++) {
      const o = t * 9;
      const ux = p[o + 3] - p[o], uy = p[o + 4] - p[o + 1], uz = p[o + 5] - p[o + 2];
      const vx = p[o + 6] - p[o], vy = p[o + 7] - p[o + 1], vz = p[o + 8] - p[o + 2];
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const l = Math.hypot(nx, ny, nz);
      this.triArea[t] = l / 2;
      if (l > 0) { nx /= l; ny /= l; nz /= l; }
      this.triN[t * 3] = nx; this.triN[t * 3 + 1] = ny; this.triN[t * 3 + 2] = nz;
      this.triNz[t] = nz;
      this.triZmin[t] = Math.min(p[o + 2], p[o + 5], p[o + 8]);
      this.triZmax[t] = Math.max(p[o + 2], p[o + 5], p[o + 8]);
    }
  }

  _analyzeFaces() {
    const p = this.pos;
    for (const f of this.faces) {
      delete f._region; delete f._verts;
      let nx = 0, ny = 0, nz = 0, A = 0;
      let zmin = Infinity, zmax = -Infinity, x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let t = f.triStart; t < f.triStart + f.triCount; t++) {
        const a = this.triArea[t];
        nx += this.triN[t * 3] * a; ny += this.triN[t * 3 + 1] * a; nz += this.triN[t * 3 + 2] * a;
        A += a;
        for (let k = 0; k < 3; k++) {
          const o = t * 9 + k * 3;
          if (p[o] < x0) x0 = p[o]; if (p[o] > x1) x1 = p[o];
          if (p[o + 1] < y0) y0 = p[o + 1]; if (p[o + 1] > y1) y1 = p[o + 1];
          if (p[o + 2] < zmin) zmin = p[o + 2]; if (p[o + 2] > zmax) zmax = p[o + 2];
        }
      }
      const l = Math.hypot(nx, ny, nz) || 1;
      f.normal = [nx / l, ny / l, nz / l];
      f.area = A;
      f.zmin = zmin; f.zmax = zmax;
      f.bbox = { x0, y0, x1, y1 };
      f.cyl = null;
      // eben?
      let planar = true;
      for (let t = f.triStart; t < f.triStart + f.triCount && planar; t++) {
        if (this.triArea[t] < 1e-12) continue;
        const d = this.triN[t * 3] * f.normal[0] + this.triN[t * 3 + 1] * f.normal[1] + this.triN[t * 3 + 2] * f.normal[2];
        if (d < NORMAL_TOL) planar = false;
      }
      if (planar) {
        f.type = 'plane';
        f.horizontal = Math.abs(f.normal[2]) > 0.9999;
        f.up = f.normal[2] > 0.9999;
        f.down = f.normal[2] < -0.9999;
        f.vertical = Math.abs(f.normal[2]) < 1e-3;
        continue;
      }
      // senkrechter Zylinder?
      let vertical = true;
      for (let t = f.triStart; t < f.triStart + f.triCount; t++) {
        if (this.triArea[t] < 1e-12) continue;
        if (Math.abs(this.triNz[t]) > 2e-3) { vertical = false; break; }
      }
      f.type = 'surface';
      f.vertical = vertical;
      if (!vertical) continue;
      const pts = this._faceVerticesXY(f);
      const c = G.fitCircle(pts);
      if (!c || c.r <= 0 || c.err > Math.max(0.01, c.r * 0.005)) continue;
      // konkav (Bohrung) oder konvex (Zapfen)?
      let inward = 0, outward = 0;
      for (let t = f.triStart; t < f.triStart + f.triCount; t++) {
        const o = t * 9;
        const cx = (p[o] + p[o + 3] + p[o + 6]) / 3 - c.cx;
        const cy = (p[o + 1] + p[o + 4] + p[o + 7]) / 3 - c.cy;
        const d = cx * this.triN[t * 3] + cy * this.triN[t * 3 + 1];
        if (d < 0) inward += this.triArea[t]; else outward += this.triArea[t];
      }
      f.type = 'cylinder';
      f.vertical = true;
      f.cyl = { cx: c.cx, cy: c.cy, r: c.r, internal: inward > outward, bins: this._angleBins(f, c) };
    }
  }

  _faceVerticesXY(f) {
    const p = this.pos, seen = new Set(), out = [];
    for (let t = f.triStart; t < f.triStart + f.triCount; t++) for (let k = 0; k < 3; k++) {
      const o = t * 9 + k * 3;
      const key = Math.round(p[o] * 1e4) + ',' + Math.round(p[o + 1] * 1e4);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push([p[o], p[o + 1]]);
    }
    return out;
  }

  faceVertices(faceId) {
    const f = this.faces[faceId];
    if (f._verts) return f._verts;
    const p = this.pos, seen = new Set(), out = [];
    for (let t = f.triStart; t < f.triStart + f.triCount; t++) for (let k = 0; k < 3; k++) {
      const o = t * 9 + k * 3;
      const key = Math.round(p[o] * 1e4) + ',' + Math.round(p[o + 1] * 1e4) + ',' + Math.round(p[o + 2] * 1e4);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push([p[o], p[o + 1], p[o + 2]]);
    }
    f._verts = out;
    return out;
  }

  // Winkelabdeckung in 5°-Schritten (72 Bits) zur Erkennung voller Bohrungen
  _angleBins(f, c) {
    const bins = new Uint8Array(72);
    const p = this.pos;
    for (let t = f.triStart; t < f.triStart + f.triCount; t++) {
      const angs = [];
      for (let k = 0; k < 3; k++) {
        const o = t * 9 + k * 3;
        angs.push(Math.atan2(p[o + 1] - c.cy, p[o] - c.cx));
      }
      // kleinster Bogen, der alle drei Winkel umfasst
      angs.sort((a, b) => a - b);
      const gaps = [angs[1] - angs[0], angs[2] - angs[1], angs[0] + 2 * Math.PI - angs[2]];
      const gi = gaps.indexOf(Math.max(...gaps));
      const start = angs[(gi + 1) % 3];
      const span = 2 * Math.PI - gaps[gi];
      const steps = Math.max(1, Math.ceil(span / (Math.PI / 72)));
      for (let s = 0; s <= steps; s++) {
        let a = start + (span * s) / steps;
        a = ((a % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
        bins[Math.min(71, Math.floor(a / ((2 * Math.PI) / 72)))] = 1;
      }
    }
    return bins;
  }

  _detectHoles() {
    const groups = [];
    for (const f of this.faces) {
      if (f.type !== 'cylinder' || !f.cyl.internal) continue;
      let g = groups.find((g) => Math.hypot(g.cx - f.cyl.cx, g.cy - f.cyl.cy) < 0.02 && Math.abs(g.r - f.cyl.r) < 0.02 &&
        f.zmin <= g.zmax + 0.01 && f.zmax >= g.zmin - 0.01);
      if (!g) {
        g = { cx: f.cyl.cx, cy: f.cyl.cy, r: f.cyl.r, zmin: f.zmin, zmax: f.zmax, faceIds: [], bins: new Uint8Array(72) };
        groups.push(g);
      }
      g.faceIds.push(f.id);
      g.zmin = Math.min(g.zmin, f.zmin);
      g.zmax = Math.max(g.zmax, f.zmax);
      for (let i = 0; i < 72; i++) g.bins[i] |= f.cyl.bins[i];
    }
    const zBottom = this.bbox.min[2];
    this.holes = groups
      .filter((g) => g.bins.reduce((a, b) => a + b, 0) >= 70)
      .map((g, i) => ({
        id: i,
        cx: g.cx, cy: g.cy, r: g.r, d: 2 * g.r,
        ztop: g.zmax, zbot: g.zmin,
        through: g.zmin <= zBottom + 0.01,
        faceIds: g.faceIds,
      }));
    this.faceHole = new Map();
    for (const h of this.holes) for (const fid of h.faceIds) this.faceHole.set(fid, h.id);
  }

  describeFace(fid, oz = 0) {
    const f = this.faces[fid];
    const Z = (v) => (v - oz).toFixed(3);
    if (!f) return '';
    if (this.faceHole.has(fid)) {
      const h = this.holes[this.faceHole.get(fid)];
      return `Bohrung Ø${h.d.toFixed(3)} mm, Tiefe ${(h.ztop - h.zbot).toFixed(3)} mm${h.through ? ' (durchgehend)' : ''}`;
    }
    if (f.type === 'plane') {
      if (f.up) return `Ebene, waagrecht nach oben, Z=${Z(f.zmax)}`;
      if (f.down) return `Ebene, waagrecht nach unten, Z=${Z(f.zmax)}`;
      if (f.vertical) return `Ebene, senkrechte Wand, Z ${Z(f.zmin)} … ${Z(f.zmax)}`;
      return `Ebene, schräg (n=${f.normal.map((v) => v.toFixed(2)).join(', ')})`;
    }
    if (f.type === 'cylinder') return `Zylinder Ø${(2 * f.cyl.r).toFixed(3)} ${f.cyl.internal ? 'innen' : 'außen'}, Z ${Z(f.zmin)} … ${Z(f.zmax)}`;
    return `Freiformfläche, Z ${Z(f.zmin)} … ${Z(f.zmax)}`;
  }

  // Projektion einer Fläche in XY (Region, Clipper-Pfade)
  faceRegion(fid) {
    const f = this.faces[fid];
    if (f._region) return f._region;
    const paths = [];
    for (let t = f.triStart; t < f.triStart + f.triCount; t++) {
      if (Math.abs(this.triNz[t]) < 1e-6) continue;
      const o = t * 9, p = this.pos;
      const tri = [[p[o], p[o + 1]], [p[o + 3], p[o + 4]], [p[o + 6], p[o + 7]]];
      const path = G.pathFromFloat(tri);
      if (this.triNz[t] < 0) path.reverse();
      paths.push(path);
    }
    f._region = G.cleanRegion(G.union(paths, 'nonzero'));
    return f._region;
  }

  /**
   * Projektion von Dreiecken oberhalb einer Höhe z in XY.
   * mode 'above':   Material oberhalb z (Draufsicht-Silhouette aller Teile ≥ z)
   * mode 'section': Materialquerschnitt exakt bei z (Windungszahl auf/ab-Flächen)
   * bbox optional zur Einschränkung (mm).
   */
  slice(z, mode = 'above', bbox = null) {
    const key = mode + ':' + z.toFixed(4) + (bbox ? `:${bbox.x0.toFixed(2)},${bbox.y0.toFixed(2)},${bbox.x1.toFixed(2)},${bbox.y1.toFixed(2)}` : '');
    if (this._cache.has(key)) return this._cache.get(key);
    const p = this.pos, paths = [];
    const poly = [];
    // Ebene Flächen komplett oberhalb z: zwischengespeicherten Umriss statt Einzeldreiecken verwenden
    const used = new Uint8Array(this.faces.length);
    for (const f of this.faces) {
      if (f.type !== 'plane' || f.vertical || f.zmin < z) continue;
      if (mode === 'above' && f.normal[2] < 0) continue;
      if (bbox && (f.bbox.x1 < bbox.x0 || f.bbox.x0 > bbox.x1 || f.bbox.y1 < bbox.y0 || f.bbox.y0 > bbox.y1)) continue;
      used[f.id] = 1;
      for (const path of this.faceRegion(f.id)) paths.push(f.normal[2] < 0 ? path.slice().reverse() : path);
    }
    for (let t = 0; t < this.nTri; t++) {
      const nz = this.triNz[t];
      if (Math.abs(nz) < 1e-6) continue;
      if (used[this.triFace[t]]) continue;
      if (mode === 'above' && nz < 0) continue;
      if (this.triZmax[t] < z) continue;
      const o = t * 9;
      if (bbox) {
        const xa = Math.min(p[o], p[o + 3], p[o + 6]), xb = Math.max(p[o], p[o + 3], p[o + 6]);
        const ya = Math.min(p[o + 1], p[o + 4], p[o + 7]), yb = Math.max(p[o + 1], p[o + 4], p[o + 7]);
        if (xb < bbox.x0 || xa > bbox.x1 || yb < bbox.y0 || ya > bbox.y1) continue;
      }
      poly.length = 0;
      if (this.triZmin[t] >= z) {
        poly.push([p[o], p[o + 1]], [p[o + 3], p[o + 4]], [p[o + 6], p[o + 7]]);
      } else {
        // Dreieck an Ebene z abschneiden (Teil mit z' >= z behalten)
        for (let k = 0; k < 3; k++) {
          const a = o + k * 3, b = o + ((k + 1) % 3) * 3;
          const za = p[a + 2], zb = p[b + 2];
          const ina = za >= z, inb = zb >= z;
          if (ina) poly.push([p[a], p[a + 1]]);
          if (ina !== inb) {
            const s = (z - za) / (zb - za);
            poly.push([p[a] + (p[b] - p[a]) * s, p[a + 1] + (p[b + 1] - p[a + 1]) * s]);
          }
        }
      }
      if (poly.length < 3) continue;
      const path = G.pathFromFloat(poly);
      // Orientierung ergibt sich aus der Normalen: auf = CCW (+1), ab = CW (−1)
      if (mode === 'above' && nz < 0) path.reverse();
      paths.push(path);
    }
    const res = G.cleanRegion(G.union(paths, mode === 'section' ? 'positive' : 'nonzero'));
    this._cache.set(key, res);
    return res;
  }

  // Nächster Eckpunkt einer Fläche zu einem 3D-Punkt
  snapVertex(fid, point, maxDist) {
    const vs = this.faceVertices(fid);
    let best = null, bd = maxDist;
    for (const v of vs) {
      const d = Math.hypot(v[0] - point[0], v[1] - point[1], v[2] - point[2]);
      if (d < bd) { bd = d; best = v; }
    }
    return best;
  }
}
