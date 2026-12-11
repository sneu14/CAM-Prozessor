// 3D-Ansicht (Three.js, Z nach oben): Modell, Rohteil, WKS, Werkzeugwege, Simulation.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

const COL = {
  face: new THREE.Color(0xaab4c0),
  hover: new THREE.Color(0xd6e4ff),
  selected: new THREE.Color(0x2f80ff),
  opFace: new THREE.Color(0xff9a2f),
  hole: new THREE.Color(0x9bb0a4),
};

export class Viewer {
  constructor(container) {
    this.container = container;
    this.renderer = new THREE.WebGLRenderer({ antialias: true });
    this.renderer.setPixelRatio(window.devicePixelRatio);
    container.appendChild(this.renderer.domElement);
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color(0x1e232b);
    this.camera = new THREE.OrthographicCamera(-100, 100, 100, -100, -100000, 100000);
    this.camera.up.set(0, 0, 1);
    this.camera.position.set(200, -200, 200);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = false;
    this.controls.screenSpacePanning = true;
    this.controls.mouseButtons = { LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.PAN, RIGHT: THREE.MOUSE.PAN };
    this.controls.addEventListener('change', () => this.render());

    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x445566, 1.6));
    this.dirLight = new THREE.DirectionalLight(0xffffff, 1.6);
    const lightTarget = new THREE.Object3D();
    lightTarget.position.set(0, 0, -1);
    this.camera.add(this.dirLight, lightTarget);
    this.dirLight.target = lightTarget;
    this.dirLight.position.set(0.3, 0.5, 1);
    this.scene.add(this.camera);

    this.groups = {};
    for (const n of ['model', 'stock', 'wcs', 'paths', 'sim', 'markers']) {
      this.groups[n] = new THREE.Group();
      this.scene.add(this.groups[n]);
    }
    this.raycaster = new THREE.Raycaster();
    this.model = null;
    this.selected = new Set();
    this.opFaces = new Set();
    this.hoverFace = -1;
    this.onPick = null; // (info) => void
    this.onHover = null;

    this._initPointer();
    new ResizeObserver(() => this.resize()).observe(container);
    this.resize();
  }

  resize() {
    const w = this.container.clientWidth, h = this.container.clientHeight;
    if (!w || !h) return;
    this.renderer.setSize(w, h);
    const a = w / h;
    const s = this.viewSize || 200;
    this.camera.left = (-s * a) / 2; this.camera.right = (s * a) / 2;
    this.camera.top = s / 2; this.camera.bottom = -s / 2;
    this.camera.updateProjectionMatrix();
    this.render();
  }

  render() {
    if (this._raf) return;
    this._raf = requestAnimationFrame(() => {
      this._raf = null;
      this.renderer.render(this.scene, this.camera);
    });
  }

  clearGroup(name) {
    const g = this.groups[name];
    for (const c of [...g.children]) {
      g.remove(c);
      c.traverse((o) => { o.geometry?.dispose(); if (o.material) [].concat(o.material).forEach((m) => m.dispose()); });
    }
  }

  // ---------- Modell ----------
  setModel(model) {
    this.model = model;
    this.clearGroup('model');
    this.selected.clear();
    this.opFaces.clear();
    this.hoverFace = -1;
    if (!model) { this.render(); return; }
    const n = model.nTri;
    const pos = new Float32Array(n * 9);
    for (let i = 0; i < n * 9; i++) pos[i] = model.pos[i];
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(n * 9), 3));
    geo.computeVertexNormals();
    const mat = new THREE.MeshStandardMaterial({
      vertexColors: true, side: THREE.DoubleSide, metalness: 0.1, roughness: 0.7,
      polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
      transparent: true, opacity: 1,
    });
    this.mesh = new THREE.Mesh(geo, mat);
    this.groups.model.add(this.mesh);
    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(geo, 25), new THREE.LineBasicMaterial({ color: 0x20262e }));
    this.edges = edges;
    this.groups.model.add(edges);
    this.updateColors();
  }

  setModelOpacity(o) {
    if (!this.mesh) return;
    this.mesh.material.opacity = o;
    this.mesh.material.depthWrite = o >= 1;
    this.render();
  }

  _faceColor(fid) {
    if (fid === this.hoverFace) return COL.hover;
    if (this.selected.has(fid)) return COL.selected;
    if (this.opFaces.has(fid)) return COL.opFace;
    if (this.model.faceHole.has(fid)) return COL.hole;
    return COL.face;
  }

  updateColors(faceIds = null) {
    if (!this.mesh) return;
    const col = this.mesh.geometry.attributes.color;
    const arr = col.array;
    const faces = faceIds ? faceIds.map((i) => this.model.faces[i]).filter(Boolean) : this.model.faces;
    for (const f of faces) {
      const c = this._faceColor(f.id);
      for (let t = f.triStart * 9, e = (f.triStart + f.triCount) * 9; t < e; t += 3) {
        arr[t] = c.r; arr[t + 1] = c.g; arr[t + 2] = c.b;
      }
    }
    col.needsUpdate = true;
    this.render();
  }

  setSelection(ids) {
    const changed = new Set([...this.selected, ...ids]);
    this.selected = new Set(ids);
    this.updateColors([...changed]);
  }

  setOpFaces(ids) {
    const changed = new Set([...this.opFaces, ...ids]);
    this.opFaces = new Set(ids);
    this.updateColors([...changed]);
  }

  // ---------- Rohteil & WKS ----------
  setStock(stock) {
    this.clearGroup('stock');
    if (!stock) return;
    const sx = stock.x1 - stock.x0, sy = stock.y1 - stock.y0, sz = stock.zTop - stock.zBot;
    const box = new THREE.BoxGeometry(sx, sy, sz);
    box.translate(stock.x0 + sx / 2, stock.y0 + sy / 2, stock.zBot + sz / 2);
    const m = new THREE.Mesh(box, new THREE.MeshBasicMaterial({ color: 0xc8a060, transparent: true, opacity: 0.08, depthWrite: false }));
    const e = new THREE.LineSegments(new THREE.EdgesGeometry(box), new THREE.LineBasicMaterial({ color: 0xc8a060 }));
    this.groups.stock.add(m, e);
    this.render();
  }

  setWCS(origin, size) {
    this.clearGroup('wcs');
    const L = Math.max(5, size * 0.15);
    const o = new THREE.Vector3(...origin);
    const mk = (dir, color) => new THREE.ArrowHelper(new THREE.Vector3(...dir), o, L, color, L * 0.18, L * 0.1);
    this.groups.wcs.add(mk([1, 0, 0], 0xff4040), mk([0, 1, 0], 0x40e040), mk([0, 0, 1], 0x4090ff));
    const s = new THREE.Mesh(new THREE.SphereGeometry(L * 0.06, 16, 12), new THREE.MeshBasicMaterial({ color: 0xffffff }));
    s.position.copy(o);
    this.groups.wcs.add(s);
    for (const a of this.groups.wcs.children) a.traverse((c) => { if (c.material) { c.material.depthTest = false; c.renderOrder = 10; } });
    this.render();
  }

  setVisible(name, v) {
    this.groups[name].visible = v;
    this.render();
  }

  // ---------- Werkzeugwege ----------
  setToolpaths(blocks, activeIdx = -1, showRapids = true) {
    this.clearGroup('paths');
    for (let bi = 0; bi < blocks.length; bi++) {
      const b = blocks[bi];
      if (!b.moves.length) continue;
      const feed = [], rapid = [];
      let prev = b.start || null;
      for (const m of b.moves) {
        if (m.g === 4) continue;
        if (prev) (m.g === 0 ? rapid : feed).push(prev.x, prev.y, prev.z, m.x, m.y, m.z);
        prev = m;
      }
      const active = bi === activeIdx;
      const colFeed = active ? 0x00e5ff : activeIdx >= 0 ? 0x3d6f7a : 0x00c8e0;
      if (feed.length) {
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.Float32BufferAttribute(feed, 3));
        const l = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: colFeed }));
        l.renderOrder = 5;
        this.groups.paths.add(l);
      }
      if (rapid.length && showRapids) {
        const g = new THREE.BufferGeometry();
        g.setAttribute('position', new THREE.Float32BufferAttribute(rapid, 3));
        const l = new THREE.LineSegments(g, new THREE.LineDashedMaterial({ color: 0xff5050, dashSize: 2, gapSize: 1.5, transparent: true, opacity: 0.7 }));
        l.computeLineDistances();
        this.groups.paths.add(l);
      }
    }
    this.render();
  }

  // ---------- Simulation ----------
  setTool(tool, pos) {
    if (!tool || !pos) { if (this.toolMesh) this.toolMesh.visible = false; this.render(); return; }
    const key = tool.diameter + ':' + tool.type;
    if (!this.toolMesh || this.toolKey !== key) {
      if (this.toolMesh) { this.groups.sim.remove(this.toolMesh); this.toolMesh.geometry.dispose(); }
      const r = tool.diameter / 2, len = Math.max(20, tool.diameter * 4);
      let geo;
      if (tool.type === 'drill') {
        const pts = [new THREE.Vector2(0, 0), new THREE.Vector2(r, r * 0.6), new THREE.Vector2(r, len), new THREE.Vector2(0, len)];
        geo = new THREE.LatheGeometry(pts, 32);
      } else geo = new THREE.CylinderGeometry(r, r, len, 32).translate(0, len / 2, 0);
      geo.rotateX(Math.PI / 2);
      this.toolMesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: 0xe8c040, metalness: 0.6, roughness: 0.3, transparent: true, opacity: 0.85 }));
      this.toolKey = key;
      this.groups.sim.add(this.toolMesh);
    }
    this.toolMesh.visible = true;
    this.toolMesh.position.set(pos.x, pos.y, pos.z);
    this.render();
  }

  setStockMesh(sim) {
    if (this.stockMesh) { this.groups.sim.remove(this.stockMesh); this.stockMesh.geometry.dispose(); this.stockMesh.material.dispose(); this.stockMesh = null; }
    if (!sim) { this.render(); return; }
    const { nx, ny, x0, y0, cell } = sim;
    const geo = new THREE.BufferGeometry();
    const pos = new Float32Array(nx * ny * 3);
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const k = (j * nx + i) * 3;
      pos[k] = x0 + (i + 0.5) * cell; pos[k + 1] = y0 + (j + 0.5) * cell;
    }
    const idx = [];
    for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) {
      const a = j * nx + i, b = a + 1, c = a + nx, d = c + 1;
      idx.push(a, b, d, a, d, c);
    }
    geo.setIndex(idx);
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    this.stockMesh = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color: 0xc8a060, roughness: 0.8, side: THREE.DoubleSide }));
    this.groups.sim.add(this.stockMesh);
    this.updateStockMesh(sim);
  }

  updateStockMesh(sim) {
    if (!this.stockMesh) return;
    const pos = this.stockMesh.geometry.attributes.position;
    const a = pos.array;
    for (let i = 0, n = sim.nx * sim.ny; i < n; i++) a[i * 3 + 2] = sim.h[i];
    pos.needsUpdate = true;
    this.stockMesh.geometry.computeVertexNormals();
    this.render();
  }

  // ---------- Kamera ----------
  fit(bbox, dir = 'iso') {
    const c = new THREE.Vector3((bbox.min[0] + bbox.max[0]) / 2, (bbox.min[1] + bbox.max[1]) / 2, (bbox.min[2] + bbox.max[2]) / 2);
    const size = Math.max(bbox.max[0] - bbox.min[0], bbox.max[1] - bbox.min[1], bbox.max[2] - bbox.min[2], 1);
    const d = size * 3;
    const dirs = {
      iso: [1, -1, 0.9], top: [0, -0.0001, 1], front: [0, -1, 0.0001], right: [1, 0, 0.0001], back: [0, 1, 0.0001], left: [-1, 0, 0.0001],
    };
    const v = new THREE.Vector3(...dirs[dir]).normalize().multiplyScalar(d);
    this.controls.target.copy(c);
    this.camera.position.copy(c).add(v);
    this.camera.zoom = 1;
    this.viewSize = size * 1.5;
    this.resize();
    this.controls.update();
    this.render();
  }

  // ---------- Picking ----------
  _initPointer() {
    const el = this.renderer.domElement;
    let down = null;
    el.addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY, b: e.button }; });
    el.addEventListener('pointerup', (e) => {
      if (!down || e.button !== 0) return;
      const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y);
      down = null;
      if (moved > 4) return;
      const hit = this.pick(e);
      this.onPick && this.onPick(hit, e);
    });
    el.addEventListener('pointermove', (e) => {
      if (e.buttons) return;
      if (this._hoverPending) return;
      this._hoverPending = true;
      requestAnimationFrame(() => {
        this._hoverPending = false;
        const hit = this.pick(e);
        const fid = hit ? hit.faceId : -1;
        if (fid !== this.hoverFace) {
          const old = this.hoverFace;
          this.hoverFace = fid;
          this.updateColors([old, fid].filter((x) => x >= 0));
        }
        this.onHover && this.onHover(hit, e);
      });
    });
    el.addEventListener('pointerleave', () => {
      if (this.hoverFace >= 0) { const o = this.hoverFace; this.hoverFace = -1; this.updateColors([o]); }
    });
  }

  pick(e) {
    if (!this.mesh || !this.groups.model.visible) return null;
    const r = this.renderer.domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    this.raycaster.setFromCamera(ndc, this.camera);
    const hits = this.raycaster.intersectObject(this.mesh, false);
    if (!hits.length) return null;
    const h = hits[0];
    // Pixelgröße in mm für Fangradius
    const pxMM = (this.camera.right - this.camera.left) / this.camera.zoom / r.width;
    return { faceId: this.model.triFace[h.faceIndex], point: [h.point.x, h.point.y, h.point.z], pxMM };
  }

  setMarker(p) {
    this.clearGroup('markers');
    if (p) {
      const size = (this.camera.right - this.camera.left) / this.camera.zoom / 120;
      const s = new THREE.Mesh(new THREE.SphereGeometry(size, 12, 8), new THREE.MeshBasicMaterial({ color: 0xffff00, depthTest: false }));
      s.renderOrder = 20;
      s.position.set(...p);
      this.groups.markers.add(s);
    }
    this.render();
  }
}
