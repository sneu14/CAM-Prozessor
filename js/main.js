// CAM-Prozessor – Hauptanwendung: Zustand, Bedienoberfläche, Ablauf.
import { Model } from './model.js';
import { Viewer } from './viewer.js';
import { OP_TYPES, defaultParams, computeOperation, holesForOp } from './ops.js';
import { generateGCode, fmt, toolLabel } from './gcode.js';
import { StockSim, buildTimeline } from './sim.js';

const $ = (id) => document.getElementById(id);

// ---------------- Zustand ----------------
const DEFAULT_TOOLS = [
  { id: 't1', number: 1, name: 'VHM 6 mm 2-Schn.', type: 'flat', diameter: 6, rpm: 18000, feed: 800, plunge: 200, stepdown: 1.5 },
  { id: 't2', number: 2, name: 'VHM 3 mm 2-Schn.', type: 'flat', diameter: 3, rpm: 20000, feed: 500, plunge: 150, stepdown: 0.8 },
  { id: 't3', number: 3, name: 'HSS-Bohrer 5 mm', type: 'drill', diameter: 5, rpm: 8000, feed: 300, plunge: 120, stepdown: 1 },
];

const state = {
  model: null,
  stock: { xy: 2, top: 1, bottom: 0 },
  wcs: { mode: 'preset', ref: 'stock', x: 'min', y: 'min', z: 'top', point: null },
  machine: { safeAbove: 5, clearance: 1, rapidRate: 2000, spindleDelay: 3, toolChange: 'pause', parkXY: false },
  tools: JSON.parse(JSON.stringify(DEFAULT_TOOLS)),
  ops: [],
  selOp: null,
  selection: [],
  pickMode: null,
  results: new Map(),
  pendingOrientation: null,
};
let opCounter = 1;

const viewer = new Viewer($('viewport'));

// ---------------- Hilfen ----------------
function setStatus(text, cls = '') {
  const s = $('status');
  s.textContent = text;
  s.className = 'status ' + cls;
}
const tick = () => new Promise((r) => setTimeout(r, 30));
const n3 = (v) => (Math.round(v * 1000) / 1000).toLocaleString('de-DE', { minimumFractionDigits: 0, maximumFractionDigits: 3 });
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const uid = () => Math.random().toString(36).slice(2, 9);

function stockBox() {
  const m = state.model;
  if (!m) return null;
  const s = state.stock;
  return {
    x0: m.bbox.min[0] - s.xy, y0: m.bbox.min[1] - s.xy,
    x1: m.bbox.max[0] + s.xy, y1: m.bbox.max[1] + s.xy,
    zBot: m.bbox.min[2] - s.bottom, zTop: m.bbox.max[2] + s.top,
  };
}

function origin() {
  const m = state.model;
  if (!m) return [0, 0, 0];
  const w = state.wcs;
  if (w.mode === 'point' && w.point) return w.point.slice();
  const sb = stockBox();
  const b = w.ref === 'part'
    ? { x0: m.bbox.min[0], x1: m.bbox.max[0], y0: m.bbox.min[1], y1: m.bbox.max[1], zBot: m.bbox.min[2], zTop: m.bbox.max[2] }
    : sb;
  const pick = (a, c, k) => (k === 'min' ? a : k === 'max' ? c : (a + c) / 2);
  return [pick(b.x0, b.x1, w.x), pick(b.y0, b.y1, w.y), w.z === 'bottom' ? b.zBot : b.zTop];
}

function ctx() {
  const sb = stockBox();
  return { stock: sb, safeZ: sb.zTop + state.machine.safeAbove, clearance: state.machine.clearance };
}

const toolById = (id) => state.tools.find((t) => t.id === id);
const opById = (id) => state.ops.find((o) => o.id === id);

// ---------------- Persistenz ----------------
function serialize() {
  return {
    version: 1,
    fileName: state.model ? state.model.fileName : state.pendingOrientation?.fileName ?? null,
    orientation: state.model ? Array.from(state.model.orientation.elements) : state.pendingOrientation?.matrix ?? null,
    stock: state.stock, wcs: state.wcs, machine: state.machine, tools: state.tools,
    ops: state.ops.map((o) => ({ id: o.id, type: o.type, name: o.name, enabled: o.enabled, toolId: o.toolId, faces: o.faces, params: o.params })),
  };
}

function save() {
  try { localStorage.setItem('cam-prozessor.project', JSON.stringify(serialize())); } catch (e) { /* voll */ }
}

function restore(data) {
  if (!data) return;
  Object.assign(state.stock, data.stock || {});
  Object.assign(state.wcs, data.wcs || {});
  Object.assign(state.machine, data.machine || {});
  if (Array.isArray(data.tools) && data.tools.length) state.tools = data.tools;
  state.ops = (data.ops || []).map((o) => ({ ...o, faces: o.faces || [] }));
  opCounter = state.ops.length + 1;
  state.results.clear();
  if (data.fileName && data.orientation) state.pendingOrientation = { fileName: data.fileName, matrix: data.orientation };
  if (state.model && state.pendingOrientation && state.pendingOrientation.fileName === state.model.fileName) {
    state.model.orientation.fromArray(state.pendingOrientation.matrix);
    state.model.applyOrientation();
    viewer.setModel(state.model);
  }
  syncSetupInputs();
}

// ---------------- STEP laden ----------------
let worker = null;
async function loadStep(file) {
  setStatus(`Lese ${file.name} … (OpenCascade)`, 'busy');
  const buffer = await file.arrayBuffer();
  if (!worker) worker = new Worker('js/occt-worker.js');
  const deflection = +$('selDeflection').value;
  const t0 = performance.now();
  const result = await new Promise((resolve) => {
    worker.onmessage = (e) => resolve(e.data);
    worker.onerror = (e) => resolve({ error: e.message || 'Worker-Fehler (Seite über HTTP-Server geöffnet?)' });
    worker.postMessage({ buffer, deflection }, [buffer]);
  });
  if (result.error) { setStatus(result.error, 'err'); return; }
  if (!result.meshes.length) { setStatus('Die Datei enthält keine Körper.', 'err'); return; }
  setStatus('Analysiere Geometrie …', 'busy');
  await tick();
  const prevName = state.model?.fileName ?? state.pendingOrientation?.fileName;
  const model = new Model(result, file.name);
  if (state.pendingOrientation && state.pendingOrientation.fileName === file.name) {
    model.orientation.fromArray(state.pendingOrientation.matrix);
    model.applyOrientation();
  }
  if (prevName && prevName !== file.name) {
    // Andere Datei: Flächenbezüge der Operationen sind ungültig
    for (const o of state.ops) o.faces = [];
  }
  state.model = model;
  state.pendingOrientation = null;
  state.selection = [];
  state.results.clear();
  $('dropHint').classList.add('hidden');
  viewer.setModel(model);
  viewer.fit(model.bbox, 'iso');
  onGeometryChanged();
  setStatus(`${file.name}: ${model.faces.length} Flächen, ${model.nTri.toLocaleString('de-DE')} Dreiecke, ${model.holes.length} Bohrungen (${Math.round(performance.now() - t0)} ms)`);
}

function onGeometryChanged() {
  state.results.clear();
  updateModelInfo();
  updateStockAndWcs();
  renderHoles();
  renderOps();
  renderOpEditor();
  refreshPaths();
  resetSim();
  save();
}

// ---------------- Setup-Panel ----------------
function updateModelInfo() {
  const m = state.model;
  if (!m) { $('modelInfo').textContent = '–'; return; }
  const b = m.bbox.max;
  $('modelInfo').innerHTML = `<b>${esc(m.fileName)}</b><br>Abmessungen: ${n3(b[0])} × ${n3(b[1])} × ${n3(b[2])} mm<br>${m.faces.length} Flächen · ${m.holes.length} Bohrungen`;
}

function updateStockAndWcs() {
  const m = state.model;
  if (!m) return;
  const sb = stockBox();
  viewer.setStock(sb);
  $('stockInfo').textContent = `Rohteil: ${n3(sb.x1 - sb.x0)} × ${n3(sb.y1 - sb.y0)} × ${n3(sb.zTop - sb.zBot)} mm`;
  const o = origin();
  const size = Math.max(sb.x1 - sb.x0, sb.y1 - sb.y0, sb.zTop - sb.zBot);
  viewer.setWCS(o, size);
  const rel = (v, a) => n3(v - a);
  const w = state.wcs;
  const desc = w.mode === 'point' ? 'gewählter Punkt' : `${w.ref === 'stock' ? 'Rohteil' : 'Bauteil'}: ${{ min: 'links', mid: 'Mitte', max: 'rechts' }[w.x]} / ${{ min: 'vorne', mid: 'Mitte', max: 'hinten' }[w.y]} / ${w.z === 'top' ? 'Oberkante' : 'Unterkante'}`;
  $('wcsInfo').innerHTML = `Nullpunkt: ${desc}<br>Rohteil im WKS: X ${rel(sb.x0, o[0])} … ${rel(sb.x1, o[0])}, Y ${rel(sb.y0, o[1])} … ${rel(sb.y1, o[1])}, Z ${rel(sb.zBot, o[2])} … ${rel(sb.zTop, o[2])}<br>Sicherheitshöhe: Z ${n3(ctx().safeZ - o[2])}`;
  $('btnOriginPreset').classList.toggle('active', w.mode === 'preset');
}

function syncSetupInputs() {
  $('stockXY').value = state.stock.xy; $('stockTop').value = state.stock.top; $('stockBottom').value = state.stock.bottom;
  $('wcsRef').value = state.wcs.ref; $('wcsX').value = state.wcs.x; $('wcsY').value = state.wcs.y; $('wcsZ').value = state.wcs.z;
  $('safeAbove').value = state.machine.safeAbove; $('clearance').value = state.machine.clearance;
  $('rapidRate').value = state.machine.rapidRate; $('spindleDelay').value = state.machine.spindleDelay;
  $('toolChange').value = state.machine.toolChange; $('parkXY').checked = !!state.machine.parkXY;
  renderTools(); renderOps(); renderOpEditor();
  if (state.model) updateStockAndWcs();
}

for (const id of ['stockXY', 'stockTop', 'stockBottom']) {
  $(id).addEventListener('change', () => {
    state.stock = { xy: Math.max(0, +$('stockXY').value), top: Math.max(0, +$('stockTop').value), bottom: Math.max(0, +$('stockBottom').value) };
    if (state.model) { state.results.clear(); updateStockAndWcs(); renderOps(); refreshPaths(); resetSim(); }
    save();
  });
}
for (const id of ['wcsRef', 'wcsX', 'wcsY', 'wcsZ']) {
  $(id).addEventListener('change', () => {
    Object.assign(state.wcs, { mode: 'preset', ref: $('wcsRef').value, x: $('wcsX').value, y: $('wcsY').value, z: $('wcsZ').value });
    updateStockAndWcs(); renderOpEditor(); save();
  });
}
$('btnOriginPreset').onclick = () => { state.wcs.mode = 'preset'; updateStockAndWcs(); renderOpEditor(); save(); };
$('btnPickOrigin').onclick = () => setPickMode(state.pickMode === 'origin' ? null : 'origin');
for (const id of ['safeAbove', 'clearance', 'rapidRate', 'spindleDelay']) {
  $(id).addEventListener('change', () => {
    state.machine[id] = +$(id).value;
    if (id === 'safeAbove' || id === 'clearance') { state.results.clear(); renderOps(); refreshPaths(); }
    if (state.model) updateStockAndWcs();
    save();
  });
}
$('toolChange').onchange = () => { state.machine.toolChange = $('toolChange').value; save(); };
$('parkXY').onchange = () => { state.machine.parkXY = $('parkXY').checked; save(); };

function setPickMode(mode) {
  state.pickMode = mode;
  $('btnPickOrigin').classList.toggle('active', mode === 'origin');
  const b = $('modeBanner');
  if (mode === 'origin') { b.textContent = 'Nullpunkt wählen: Ecke, Kante oder Bohrung anklicken (Esc = Abbruch)'; b.classList.remove('hidden'); }
  else b.classList.add('hidden');
}

// Orientierung
document.querySelectorAll('[data-rot]').forEach((b) => b.addEventListener('click', () => {
  if (!state.model) return;
  state.model.rotate(b.dataset.rot, 90);
  viewer.setModel(state.model);
  viewer.fit(state.model.bbox, 'iso');
  onGeometryChanged();
}));
$('btnFaceUp').onclick = () => {
  const m = state.model;
  if (!m) return;
  const fid = state.selection.find((f) => m.faces[f].type === 'plane');
  if (fid == null) { setStatus('Bitte zuerst eine ebene Fläche auswählen.', 'err'); return; }
  m.faceUp(fid);
  viewer.setModel(m);
  viewer.fit(m.bbox, 'iso');
  state.selection = [];
  onGeometryChanged();
};
$('btnResetOrient').onclick = () => {
  if (!state.model) return;
  state.model.resetOrientation();
  viewer.setModel(state.model);
  viewer.fit(state.model.bbox, 'iso');
  onGeometryChanged();
};

// ---------------- Werkzeuge ----------------
function renderTools() {
  const t = $('toolTable');
  t.innerHTML = state.tools
    .slice().sort((a, b) => a.number - b.number)
    .map((tl) => `<tr data-id="${tl.id}"><td><b>T${tl.number}</b></td><td>${esc(tl.name)}</td><td>${tl.type === 'drill' ? 'Bohrer' : 'Fräser'} Ø${n3(tl.diameter)}</td><td class="muted">S${tl.rpm} F${tl.feed}</td></tr>`)
    .join('');
  t.querySelectorAll('tr').forEach((tr) => tr.addEventListener('click', () => editTool(tr.dataset.id)));
}

function editTool(id) {
  const isNew = !id;
  const tool = isNew
    ? { id: 't' + uid(), number: Math.max(0, ...state.tools.map((t) => t.number)) + 1, name: 'Neues Werkzeug', type: 'flat', diameter: 4, rpm: 18000, feed: 600, plunge: 150, stepdown: 1 }
    : toolById(id);
  const f = $('toolForm');
  for (const k of ['number', 'name', 'type', 'diameter', 'rpm', 'feed', 'plunge', 'stepdown']) f.elements[k].value = tool[k];
  $('btnToolDelete').classList.toggle('hidden', isNew);
  const dlg = $('dlgTool');
  dlg.returnValue = '';
  dlg.onclose = () => {
    const rv = dlg.returnValue;
    if (rv === 'ok') {
      for (const k of ['number', 'diameter', 'rpm', 'feed', 'plunge', 'stepdown']) tool[k] = +f.elements[k].value;
      tool.name = f.elements.name.value;
      tool.type = f.elements.type.value;
      if (isNew) state.tools.push(tool);
      for (const o of state.ops) if (o.toolId === tool.id) state.results.delete(o.id);
    } else if (rv === 'delete') {
      if (state.ops.some((o) => o.toolId === tool.id)) { setStatus('Werkzeug wird noch von Operationen verwendet.', 'err'); return; }
      state.tools = state.tools.filter((t) => t.id !== tool.id);
    } else return;
    renderTools(); renderOps(); renderOpEditor(); refreshPaths(); save();
  };
  dlg.showModal();
}
$('btnAddTool').onclick = () => editTool(null);

// ---------------- Bohrungen ----------------
function renderHoles() {
  const m = state.model;
  if (!m || !m.holes.length) { $('holeList').textContent = m ? 'Keine zylindrischen Bohrungen gefunden.' : '–'; return; }
  const groups = new Map();
  for (const h of m.holes) {
    const key = h.d.toFixed(2) + (h.through ? 'D' : 'S');
    if (!groups.has(key)) groups.set(key, { d: h.d, through: h.through, holes: [] });
    groups.get(key).holes.push(h);
  }
  const arr = [...groups.values()].sort((a, b) => a.d - b.d);
  $('holeList').innerHTML = arr.map((g, i) => `<div class="hole-row" data-i="${i}"><span>Ø ${n3(g.d)} mm ${g.through ? '(durchgehend)' : `(Sackloch, ${n3(g.holes[0].ztop - g.holes[0].zbot)} tief)`}</span><b>× ${g.holes.length}</b></div>`).join('')
    + '<div class="muted" style="margin-top:4px">Klick wählt alle Bohrungen dieser Gruppe.</div>';
  $('holeList').querySelectorAll('.hole-row').forEach((el) => el.addEventListener('click', () => {
    const g = arr[+el.dataset.i];
    setSelection(g.holes.flatMap((h) => h.faceIds));
  }));
}

// ---------------- Auswahl / Picking ----------------
function setSelection(ids) {
  state.selection = [...new Set(ids)];
  viewer.setSelection(state.selection);
  showSelectionInfo();
  renderOpEditor(true);
}

function showSelectionInfo(hoverFid = null) {
  const m = state.model;
  if (!m) return;
  const oz = origin()[2];
  if (hoverFid != null && hoverFid >= 0) {
    $('selInfo').textContent = `Fläche #${hoverFid}: ${m.describeFace(hoverFid, oz)}` + (state.selection.length ? `  ·  Auswahl: ${state.selection.length} Fläche(n)` : '');
    return;
  }
  if (!state.selection.length) { $('selInfo').textContent = 'Klick: Fläche wählen · Strg/Shift+Klick: mehrere · Linke Maus ziehen: drehen · Rechte/Mittlere Maus: verschieben · Rad: zoomen'; return; }
  const one = state.selection.length === 1 ? ` – ${m.describeFace(state.selection[0], oz)}` : '';
  $('selInfo').textContent = `Auswahl: ${state.selection.length} Fläche(n)${one}`;
}

viewer.onHover = (hit) => { if (state.model) showSelectionInfo(hit ? hit.faceId : null); };

viewer.onPick = (hit, e) => {
  const m = state.model;
  if (!m) return;
  if (state.pickMode === 'origin') {
    if (!hit) return;
    let p = hit.point;
    if (m.faceHole.has(hit.faceId)) {
      const h = m.holes[m.faceHole.get(hit.faceId)];
      p = [h.cx, h.cy, h.ztop];
    } else {
      const v = m.snapVertex(hit.faceId, hit.point, hit.pxMM * 15);
      if (v) p = v;
    }
    state.wcs.mode = 'point';
    state.wcs.point = p.map((v) => Math.round(v * 1e5) / 1e5);
    setPickMode(null);
    viewer.setMarker(null);
    updateStockAndWcs();
    renderOpEditor();
    save();
    return;
  }
  const multi = e.ctrlKey || e.shiftKey || e.metaKey;
  if (!hit) { if (!multi) setSelection([]); return; }
  let ids = [hit.faceId];
  if (m.faceHole.has(hit.faceId)) ids = m.holes[m.faceHole.get(hit.faceId)].faceIds;
  if (multi) {
    const s = new Set(state.selection);
    const allIn = ids.every((i) => s.has(i));
    for (const i of ids) allIn ? s.delete(i) : s.add(i);
    setSelection([...s]);
  } else {
    const same = state.selection.length === ids.length && ids.every((i) => state.selection.includes(i));
    setSelection(same ? [] : ids);
  }
};

$('viewport').addEventListener('pointermove', (e) => {
  if (state.pickMode !== 'origin' || !state.model) return;
  const hit = viewer.pick(e);
  if (!hit) { viewer.setMarker(null); return; }
  const m = state.model;
  let p = hit.point;
  if (m.faceHole.has(hit.faceId)) { const h = m.holes[m.faceHole.get(hit.faceId)]; p = [h.cx, h.cy, h.ztop]; }
  else { const v = m.snapVertex(hit.faceId, hit.point, hit.pxMM * 15); if (v) p = v; }
  viewer.setMarker(p);
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') { setPickMode(null); viewer.setMarker(null); }
});
$('btnClearSel').onclick = () => setSelection([]);

// ---------------- Ansicht ----------------
document.querySelectorAll('[data-view]').forEach((b) => b.addEventListener('click', () => {
  if (state.model) viewer.fit(state.model.bbox, b.dataset.view);
}));
$('showModel').onchange = () => viewer.setVisible('model', $('showModel').checked);
$('xrayModel').onchange = () => viewer.setModelOpacity($('xrayModel').checked ? 0.35 : 1);
$('showStock').onchange = () => viewer.setVisible('stock', $('showStock').checked);
$('showPaths').onchange = () => viewer.setVisible('paths', $('showPaths').checked);
$('showRapids').onchange = () => refreshPaths();

// ---------------- Operationen ----------------
const NEEDS_FACES = { pocket: true, contour: true, drill: true };

function addOp(type) {
  const preferDrill = type === 'drill';
  const tool = state.tools.find((t) => (preferDrill ? t.type === 'drill' : t.type === 'flat')) || state.tools[0];
  const op = {
    id: 'op' + uid(), type, name: `${OP_TYPES[type]} ${opCounter++}`, enabled: true,
    toolId: tool ? tool.id : null, faces: [], params: defaultParams(type, tool),
  };
  if (NEEDS_FACES[type] && state.selection.length) op.faces = state.selection.slice();
  if (type === 'drill' && state.model && !op.faces.length && state.model.holes.length) {
    // ohne Auswahl: kleinsten Bohrungsdurchmesser vorschlagen
    op.params.source = 'diameter';
    op.params.diameter = +Math.min(...state.model.holes.map((h) => h.d)).toFixed(3);
  }
  if (type === 'contour' && !op.faces.length) op.params.source = 'part';
  if (type === 'contour' && op.params.source === 'part') op.params.extraDepth = 0.3;
  state.ops.push(op);
  state.selOp = op.id;
  renderOps();
  renderOpEditor();
  scheduleCompute(op.id, 50);
  save();
}
document.querySelectorAll('[data-addop]').forEach((b) => b.addEventListener('click', () => addOp(b.dataset.addop)));

function opStatus(op) {
  const r = state.results.get(op.id);
  if (!r) return 'dirty';
  return r.warnings.length ? 'warn' : 'ok';
}

function renderOps() {
  const ul = $('opList');
  ul.innerHTML = state.ops.map((o, i) => {
    const t = toolById(o.toolId);
    return `<li data-id="${o.id}" class="${o.id === state.selOp ? 'sel' : ''}">
      <input type="checkbox" data-act="en" ${o.enabled ? 'checked' : ''} title="Aktiv">
      <span class="st ${opStatus(o)}"></span>
      <span class="name">${esc(o.name)}</span>
      <span class="tag">${t ? 'T' + t.number : '–'}</span>
      <button class="btn sm" data-act="up" ${i === 0 ? 'disabled' : ''}>▲</button>
      <button class="btn sm" data-act="down" ${i === state.ops.length - 1 ? 'disabled' : ''}>▼</button>
      <button class="btn sm danger" data-act="del">✕</button></li>`;
  }).join('') || '<li class="muted" style="cursor:default">Noch keine Operationen. Flächen wählen und oben eine Operation hinzufügen.</li>';
  ul.querySelectorAll('li[data-id]').forEach((li) => {
    li.addEventListener('click', (e) => {
      const id = li.dataset.id;
      const act = e.target.dataset.act;
      const idx = state.ops.findIndex((o) => o.id === id);
      if (act === 'en') { state.ops[idx].enabled = e.target.checked; refreshPaths(); save(); return; }
      if (act === 'up' && idx > 0) { [state.ops[idx - 1], state.ops[idx]] = [state.ops[idx], state.ops[idx - 1]]; }
      else if (act === 'down' && idx < state.ops.length - 1) { [state.ops[idx + 1], state.ops[idx]] = [state.ops[idx], state.ops[idx + 1]]; }
      else if (act === 'del') {
        if (!confirm(`Operation „${state.ops[idx].name}“ löschen?`)) return;
        state.ops.splice(idx, 1); state.results.delete(id);
        if (state.selOp === id) state.selOp = null;
      } else state.selOp = state.selOp === id ? null : id;
      renderOps(); renderOpEditor(); refreshPaths(); save();
    });
  });
}

// Felddefinitionen je Operationstyp
const F = {
  stepdown: { key: 'stepdown', label: 'Zustellung (mm)', type: 'number', step: 0.1 },
  stepover: { key: 'stepover', label: 'Seitliche Zustellung (% Ø)', type: 'number', step: 5 },
  leaveXY: { key: 'leaveXY', label: 'Aufmaß Wand (mm)', type: 'number', step: 0.05 },
  leaveZ: { key: 'leaveZ', label: 'Aufmaß Boden (mm)', type: 'number', step: 0.05 },
  direction: { key: 'direction', label: 'Fräsrichtung', type: 'select', options: [['climb', 'Gleichlauf'], ['conventional', 'Gegenlauf']] },
  entry: { key: 'entry', label: 'Eintauchen', type: 'select', options: [['ramp', 'Rampe'], ['plunge', 'Senkrecht']] },
  rampAngle: { key: 'rampAngle', label: 'Rampenwinkel (°)', type: 'number', step: 1, show: (p) => p.entry === 'ramp' },
  zEnd: { key: 'zEnd', label: 'Endtiefe Z im WKS (leer = automatisch)', type: 'zwcs', step: 0.1 },
};
const FIELDS = {
  facing: [
    { key: 'amount', label: 'Abtrag ab Rohteil-OK (leer = bis Bauteil-OK)', type: 'numopt', step: 0.1 },
    F.stepdown, F.stepover,
    { key: 'direction', label: 'Bahnrichtung', type: 'select', options: [['x', 'entlang X'], ['y', 'entlang Y']] },
  ],
  pocket: [F.stepdown, F.stepover, F.leaveXY, F.leaveZ, F.direction, F.entry, F.rampAngle, F.zEnd],
  contour: [
    { key: 'source', label: 'Quelle', type: 'select', options: [['faces', 'Ausgewählte Flächen'], ['part', 'Bauteil-Außenkontur']] },
    { key: 'side', label: 'Werkzeuglage', type: 'select', options: [['auto', 'Neben der Kontur (Materialseite außen)'], ['on', 'Auf der Kontur (Mitte)']] },
    { key: 'includeInner', label: 'Innenkonturen einbeziehen (bei waagrechter Fläche)', type: 'check', show: (p) => p.source === 'faces' },
    F.stepdown, F.leaveXY,
    { key: 'extraDepth', label: 'Zusätzliche Tiefe / Durchstich (mm)', type: 'number', step: 0.1 },
    F.zEnd, F.direction, F.entry, F.rampAngle,
    { key: 'tabs', label: 'Haltestege', type: 'check' },
    { key: 'tabCount', label: 'Anzahl Stege', type: 'number', step: 1, show: (p) => p.tabs },
    { key: 'tabWidth', label: 'Stegbreite (mm)', type: 'number', step: 0.5, show: (p) => p.tabs },
    { key: 'tabHeight', label: 'Steghöhe (mm)', type: 'number', step: 0.1, show: (p) => p.tabs },
  ],
  drill: [
    { key: 'source', label: 'Bohrungen', type: 'select', options: [['faces', 'Ausgewählte Bohrungen'], ['diameter', 'Alle mit Durchmesser …']] },
    { key: 'diameter', label: 'Durchmesser (mm)', type: 'number', step: 0.1, show: (p) => p.source === 'diameter' },
    { key: 'mode', label: 'Strategie', type: 'select', options: [['drill', 'Bohren (Eintauchen)'], ['helix', 'Helix-Fräsen']] },
    { key: 'peck', label: 'Spanbruch-Zustellung (0 = ohne)', type: 'number', step: 0.5, show: (p) => p.mode === 'drill' },
    { key: 'dwell', label: 'Verweilzeit am Grund (s)', type: 'number', step: 0.1, show: (p) => p.mode === 'drill' },
    { key: 'stepdown', label: 'Steigung je Umdrehung (mm)', type: 'number', step: 0.1, show: (p) => p.mode === 'helix' },
    { key: 'leaveXY', label: 'Aufmaß Wand (mm)', type: 'number', step: 0.05, show: (p) => p.mode === 'helix' },
    { key: 'extraDepth', label: 'Durchstich bei Durchgangsbohrung (mm)', type: 'number', step: 0.1 },
    { key: 'startAtHoleTop', label: 'Anfahren auf Bohrungsoberkante statt Rohteil-OK', type: 'check' },
  ],
};

function renderOpEditor(selectionOnly = false) {
  const box = $('opEditor');
  const op = opById(state.selOp);
  if (!op) {
    box.classList.add('hidden');
    viewer.setOpFaces([]);
    return;
  }
  if (selectionOnly && box.dataset.op === op.id) { updateGeomBox(op); return; }
  box.dataset.op = op.id;
  box.classList.remove('hidden');
  const oz = origin()[2];
  const p = op.params;
  const toolOpts = state.tools.map((t) => `<option value="${t.id}" ${t.id === op.toolId ? 'selected' : ''}>T${t.number} – ${esc(t.name)} (Ø${n3(t.diameter)})</option>`).join('');
  let html = `<h2>${OP_TYPES[op.type]} bearbeiten</h2>
    <div class="grid2">
      <label class="full">Name <input type="text" data-k="name" value="${esc(op.name)}"></label>
      <label class="full">Werkzeug <select data-k="toolId">${toolOpts}</select></label>
    </div>`;
  if (NEEDS_FACES[op.type]) html += `<div id="geomBox" class="geom-box"></div>`;
  html += '<div class="grid2">';
  for (const f of FIELDS[op.type]) {
    if (f.show && !f.show(p)) continue;
    const v = p[f.key];
    if (f.type === 'select') {
      html += `<label>${f.label}<select data-p="${f.key}">${f.options.map(([val, lab]) => `<option value="${val}" ${val === v ? 'selected' : ''}>${lab}</option>`).join('')}</select></label>`;
    } else if (f.type === 'check') {
      html += `<label class="chk full"><input type="checkbox" data-p="${f.key}" ${v ? 'checked' : ''}> ${f.label}</label>`;
    } else if (f.type === 'zwcs') {
      const shown = v == null || v === '' ? '' : +(v - oz).toFixed(4);
      html += `<label class="full">${f.label}<input type="number" data-p="${f.key}" data-z="1" step="${f.step}" value="${shown}" placeholder="automatisch"></label>`;
    } else if (f.type === 'numopt') {
      html += `<label class="full">${f.label}<input type="number" data-p="${f.key}" data-opt="1" step="${f.step}" value="${v == null ? '' : v}" placeholder="automatisch"></label>`;
    } else {
      html += `<label>${f.label}<input type="number" data-p="${f.key}" step="${f.step}" value="${v}"></label>`;
    }
  }
  html += '</div><div id="opMsg" class="op-msg"></div>';
  box.innerHTML = html;

  box.querySelector('[data-k="name"]').addEventListener('input', (e) => { op.name = e.target.value; renderOps(); save(); });
  box.querySelector('[data-k="toolId"]').addEventListener('change', (e) => { op.toolId = e.target.value; changed(op); renderOps(); });
  box.querySelectorAll('[data-p]').forEach((el) => {
    el.addEventListener('change', () => {
      const k = el.dataset.p;
      if (el.type === 'checkbox') p[k] = el.checked;
      else if (el.tagName === 'SELECT') p[k] = el.value;
      else if (el.dataset.z) p[k] = el.value === '' ? null : +el.value + origin()[2];
      else if (el.dataset.opt) p[k] = el.value === '' ? null : +el.value;
      else p[k] = +el.value;
      const rerender = el.tagName === 'SELECT' || el.type === 'checkbox';
      changed(op);
      if (rerender) renderOpEditor();
    });
  });
  updateGeomBox(op);
  showOpResult(op);
}

function updateGeomBox(op) {
  const gb = $('geomBox');
  viewer.setOpFaces(op.faces);
  if (!gb) return;
  const m = state.model;
  let desc = `${op.faces.length} Fläche(n) zugeordnet`;
  if (m && op.type === 'drill') {
    const holes = holesForOp(m, op);
    desc = op.params.source === 'diameter' ? `${holes.length} Bohrung(en) mit Ø ${n3(+op.params.diameter)} mm` : `${holes.length} Bohrung(en) zugeordnet`;
  } else if (op.type === 'contour' && op.params.source === 'part') desc = 'Bauteil-Außenkontur (keine Flächen nötig)';
  const hint = {
    pocket: 'Bodenfläche(n) der Tasche wählen (waagrecht, nach oben).',
    contour: 'Wandflächen oder eine waagrechte Fläche wählen.',
    drill: 'Bohrungswände anklicken.',
  }[op.type];
  gb.innerHTML = `<div>${desc}</div><div class="muted">${hint}</div>
    <div class="row wrap">
      <button class="btn sm" data-g="set" ${state.selection.length ? '' : 'disabled'}>Auswahl übernehmen (${state.selection.length})</button>
      <button class="btn sm" data-g="add" ${state.selection.length ? '' : 'disabled'}>+ hinzufügen</button>
      <button class="btn sm" data-g="show" ${op.faces.length ? '' : 'disabled'}>Anzeigen</button>
      <button class="btn sm" data-g="clear" ${op.faces.length ? '' : 'disabled'}>Leeren</button>
    </div>`;
  gb.querySelectorAll('[data-g]').forEach((b) => b.addEventListener('click', () => {
    const g = b.dataset.g;
    if (g === 'set') op.faces = state.selection.slice();
    else if (g === 'add') op.faces = [...new Set([...op.faces, ...state.selection])];
    else if (g === 'clear') op.faces = [];
    else if (g === 'show') { setSelection(op.faces); return; }
    if (op.type === 'drill' && (g === 'set' || g === 'add')) op.params.source = 'faces';
    if (op.type === 'contour' && (g === 'set' || g === 'add')) op.params.source = 'faces';
    changed(op);
    renderOpEditor();
  }));
}

function showOpResult(op) {
  const el = $('opMsg');
  if (!el) return;
  const r = state.results.get(op.id);
  if (!r) { el.innerHTML = '<span class="muted">Noch nicht berechnet.</span>'; return; }
  const oz = origin()[2];
  let html = `<div class="okc">${esc(r.info || '')}${r.zEnd != null ? ` · Endtiefe Z ${n3(r.zEnd - oz)} (WKS)` : ''} · ${r.moves.length} Sätze · ${Math.round(r.ms)} ms</div>`;
  html += r.warnings.map((w) => `<div class="warn">${esc(w)}</div>`).join('');
  el.innerHTML = html;
}

function changed(op) {
  state.results.delete(op.id);
  renderOps();
  save();
  scheduleCompute(op.id);
}

let computeTimer = null;
function scheduleCompute(opId, delay = 350) {
  clearTimeout(computeTimer);
  computeTimer = setTimeout(async () => {
    const op = opById(opId);
    if (!op || !state.model) return;
    setStatus(`Berechne ${op.name} …`, 'busy');
    await tick();
    computeOne(op);
    setStatus(`${op.name} berechnet.`);
    renderOps();
    if (state.selOp === op.id) showOpResult(op);
    refreshPaths();
  }, delay);
}

function computeOne(op) {
  const res = computeOperation(state.model, op, toolById(op.toolId), ctx());
  state.results.set(op.id, res);
  return res;
}

async function computeAll(force = false) {
  if (!state.model) { setStatus('Kein Modell geladen.', 'err'); return false; }
  for (const op of state.ops) {
    if (!op.enabled || (!force && state.results.has(op.id))) continue;
    setStatus(`Berechne ${op.name} …`, 'busy');
    await tick();
    computeOne(op);
  }
  renderOps();
  if (state.selOp) showOpResult(opById(state.selOp));
  refreshPaths();
  const warn = state.ops.filter((o) => o.enabled && state.results.get(o.id)?.warnings.length).length;
  setStatus(warn ? `Berechnet – ${warn} Operation(en) mit Hinweisen.` : 'Alle Operationen berechnet.', warn ? 'err' : '');
  return true;
}

function programBlocks() {
  return state.ops
    .filter((o) => o.enabled && state.results.has(o.id))
    .map((o) => ({ op: o, name: `${o.name} - ${OP_TYPES[o.type]}`, tool: toolById(o.toolId), moves: state.results.get(o.id).moves }))
    .filter((b) => b.tool && b.moves.length);
}

function refreshPaths() {
  const blocks = programBlocks();
  const active = blocks.findIndex((b) => b.op.id === state.selOp);
  viewer.setToolpaths(blocks, active, $('showRapids').checked);
  resetSim();
}

// ---------------- G-Code ----------------
function buildGCode() {
  const blocks = programBlocks();
  if (!blocks.length) return null;
  const base = (state.model.fileName || 'programm').replace(/\.(step|stp)$/i, '').replace(/[^A-Za-z0-9_-]+/g, '_');
  return generateGCode(blocks, origin(), {
    safeZ: ctx().safeZ, spindleDelay: state.machine.spindleDelay, toolChange: state.machine.toolChange,
    rapidRate: state.machine.rapidRate, parkXY: state.machine.parkXY, title: state.model.fileName, baseName: base,
  });
}

function fmtTime(min) {
  const s = Math.round(min * 60);
  return `${Math.floor(s / 3600) ? Math.floor(s / 3600) + ' h ' : ''}${Math.floor((s % 3600) / 60)} min ${s % 60} s`;
}

async function prepareGCode() {
  if (!(await computeAll())) return null;
  const g = buildGCode();
  if (!g) { setStatus('Keine Werkzeugwege vorhanden.', 'err'); return null; }
  const lines = g.files.reduce((a, f) => a + f.text.split('\n').length - 1, 0);
  $('gcodeInfo').innerHTML = `${g.files.length} Datei(en), ${lines.toLocaleString('de-DE')} Zeilen<br>Vorschubweg ${n3(g.stats.feed / 1000)} m · Eilweg ${n3(g.stats.rapid / 1000)} m<br>Geschätzte Laufzeit ≈ ${fmtTime(g.stats.time)}`;
  return g;
}

$('btnCompute').onclick = () => computeAll(true);
$('btnPreview').onclick = async () => {
  const g = await prepareGCode();
  if (!g) return;
  const sel = $('gcodeFileSel');
  sel.innerHTML = g.files.map((f, i) => `<option value="${i}">${esc(f.name)}</option>`).join('');
  const show = () => { $('gcodeText').textContent = g.files[+sel.value].text; };
  sel.onchange = show;
  show();
  $('dlgGcode').showModal();
};
$('btnCloseGcode').onclick = () => $('dlgGcode').close();
$('btnDownload').onclick = async () => {
  const g = await prepareGCode();
  if (!g) return;
  g.files.forEach((f, i) => setTimeout(() => download(f.name, f.text), i * 400));
};

function download(name, text, type = 'text/plain') {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

// ---------------- Simulation ----------------
const sim = { timeline: null, pos: 0, playing: false, stock: null, doneIdx: 0 };

function resetSim() {
  sim.timeline = null;
  sim.playing = false;
  $('simPlay').textContent = '▶';
  if (sim.stock) {
    sim.stock = null;
    viewer.setStockMesh(null);
    $('showStock').checked = true;
    viewer.setVisible('stock', true);
  }
  $('simMaterial').checked = false;
  $('simSlider').value = 1000;
  viewer.setTool(null);
  $('simInfo').textContent = '';
}

function ensureTimeline() {
  if (!sim.timeline) {
    sim.timeline = buildTimeline(programBlocks());
    sim.pos = sim.timeline.total;
    sim.doneIdx = 0;
  }
  return sim.timeline;
}

function simUpdate() {
  const tl = ensureTimeline();
  if (!tl.segs.length) return;
  const d = Math.max(0, Math.min(tl.total, sim.pos));
  // Segment suchen
  let lo = 0, hi = tl.segs.length - 1;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (tl.segs[m].cum <= d) lo = m; else hi = m - 1; }
  const s = tl.segs[lo];
  const t = s.len > 0 ? Math.min(1, (d - s.cum) / s.len) : 1;
  const p = { x: s.a.x + (s.b.x - s.a.x) * t, y: s.a.y + (s.b.y - s.a.y) * t, z: s.a.z + (s.b.z - s.a.z) * t };
  viewer.setTool(s.tool, p);
  const o = origin();
  $('simInfo').textContent = `${s.block.name} · X${fmt(p.x - o[0])} Y${fmt(p.y - o[1])} Z${fmt(p.z - o[2])}`;
  if (sim.stock) {
    if (lo < sim.doneIdx) { sim.stock.reset(); sim.doneIdx = 0; }
    for (let i = sim.doneIdx; i < lo; i++) { const g = tl.segs[i]; if (g.g === 1) sim.stock.segment(g.a, g.b, g.tool); }
    sim.doneIdx = lo;
    if (s.g === 1 && t > 0) {
      // Teilsegment (nicht als erledigt markieren)
      sim.stock.segment(s.a, p, s.tool);
    }
    viewer.updateStockMesh(sim.stock);
  }
  $('simSlider').value = Math.round((d / tl.total) * 1000);
}

$('simSlider').addEventListener('input', () => {
  const tl = ensureTimeline();
  sim.pos = (+$('simSlider').value / 1000) * tl.total;
  simUpdate();
});
$('simMaterial').addEventListener('change', () => {
  if ($('simMaterial').checked) {
    if (!state.model) { $('simMaterial').checked = false; return; }
    ensureTimeline();
    sim.stock = new StockSim(stockBox());
    sim.doneIdx = 0;
    viewer.setStockMesh(sim.stock);
    $('showStock').checked = false; viewer.setVisible('stock', false);
    simUpdate();
  } else {
    sim.stock = null;
    viewer.setStockMesh(null);
  }
});
$('simPlay').addEventListener('click', () => {
  const tl = ensureTimeline();
  if (!tl.segs.length) return;
  sim.playing = !sim.playing;
  $('simPlay').textContent = sim.playing ? '⏸' : '▶';
  if (sim.playing) {
    if (sim.pos >= tl.total - 1e-6) { sim.pos = 0; if (sim.stock) { sim.stock.reset(); sim.doneIdx = 0; } }
    let last = performance.now();
    const step = (now) => {
      if (!sim.playing || !sim.timeline) return;
      const dt = (now - last) / 1000; last = now;
      const speed = +$('simSpeed').value;
      // aktuelle Geschwindigkeit: Vorschub bzw. Eilgang
      const segIdx = sim.timeline.segs.findIndex((s) => s.cum + s.len >= sim.pos);
      const seg = sim.timeline.segs[Math.max(0, segIdx)];
      const rate = seg.g === 0 ? state.machine.rapidRate : (seg.b.f || 500);
      sim.pos += (rate / 60) * dt * speed;
      if (sim.pos >= sim.timeline.total) { sim.pos = sim.timeline.total; sim.playing = false; $('simPlay').textContent = '▶'; }
      simUpdate();
      if (sim.playing) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }
});

// ---------------- Dateien / Projekt ----------------
$('fileStep').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) loadStep(f); e.target.value = ''; });
const vp = $('viewport');
vp.addEventListener('dragover', (e) => { e.preventDefault(); vp.classList.add('dragover'); });
vp.addEventListener('dragleave', () => vp.classList.remove('dragover'));
vp.addEventListener('drop', (e) => {
  e.preventDefault();
  vp.classList.remove('dragover');
  const f = e.dataTransfer.files[0];
  if (!f) return;
  if (/\.json$/i.test(f.name)) loadProjectFile(f);
  else loadStep(f);
});

$('btnSaveProject').onclick = () => {
  const name = (state.model?.fileName || 'projekt').replace(/\.(step|stp)$/i, '');
  download(`${name}.cam.json`, JSON.stringify(serialize(), null, 2), 'application/json');
};
$('fileProject').addEventListener('change', (e) => { const f = e.target.files[0]; if (f) loadProjectFile(f); e.target.value = ''; });

async function loadProjectFile(f) {
  try {
    const data = JSON.parse(await f.text());
    restore(data);
    if (state.model) onGeometryChanged();
    setStatus(`Projekt geladen${data.fileName && (!state.model || state.model.fileName !== data.fileName) ? ` – bitte STEP-Datei „${data.fileName}“ öffnen` : ''}.`);
    save();
  } catch (err) {
    setStatus('Projektdatei ungültig: ' + err.message, 'err');
  }
}

// ---------------- Mausrad auf Eingabefeldern ----------------
// Zahlenfelder: Rad über dem Feld ändert den Wert um einen Schritt (Shift = ×10).
// Auswahllisten: Rad wählt den vorherigen/nächsten Eintrag.
// Das change-Ereignis für Zahlen wird gebündelt, damit nicht bei jedem Rastschritt neu gerechnet wird.
const wheelTimers = new WeakMap();
document.addEventListener('wheel', (e) => {
  const el = e.target.closest?.('input[type=number], select');
  if (!el || el.disabled || el.readOnly) return;
  const delta = e.deltaY || e.deltaX;
  if (!delta) return;
  e.preventDefault();
  const up = delta < 0;
  if (el.tagName === 'SELECT') {
    const i = Math.max(0, Math.min(el.options.length - 1, el.selectedIndex + (up ? -1 : 1)));
    if (i === el.selectedIndex) return;
    el.selectedIndex = i;
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return;
  }
  const n = e.shiftKey ? 10 : 1;
  const before = el.value;
  try {
    if (el.value === '') el.value = el.placeholder && isFinite(+el.placeholder) ? el.placeholder : (el.min || '0');
    up ? el.stepUp(n) : el.stepDown(n);
  } catch (err) {
    // ungültiger step: Schritt 1 annehmen
    el.value = String(+el.value + (up ? n : -n));
  }
  if (el.value === before) return;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  clearTimeout(wheelTimers.get(el));
  wheelTimers.set(el, setTimeout(() => el.dispatchEvent(new Event('change', { bubbles: true })), 300));
}, { passive: false });

// ---------------- Start ----------------
try {
  const saved = JSON.parse(localStorage.getItem('cam-prozessor.project') || 'null');
  if (saved) restore(saved);
} catch (e) { /* ignorieren */ }
syncSetupInputs();
if (location.protocol === 'file:') {
  setStatus('Bitte über einen lokalen Webserver öffnen (siehe README) – WebAssembly funktioniert nicht über file://', 'err');
} else if (state.pendingOrientation) {
  setStatus(`Letztes Projekt wiederhergestellt – STEP-Datei „${state.pendingOrientation.fileName}“ öffnen.`);
}
