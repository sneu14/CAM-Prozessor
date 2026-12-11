// Web-Worker: STEP-Datei mit OpenCascade (occt-import-js, WebAssembly) tessellieren.
/* global occtimportjs */
importScripts('../vendor/occt-import-js.js');

const occtReady = occtimportjs({ locateFile: (f) => '../vendor/' + f });

self.onmessage = async (e) => {
  try {
    const occt = await occtReady;
    const { buffer, deflection } = e.data;
    const params = {
      linearUnit: 'millimeter',
      linearDeflectionType: 'absolute_value',
      linearDeflection: deflection || 0.01,
      angularDeflection: 0.1,
    };
    const res = occt.ReadStepFile(new Uint8Array(buffer), params);
    if (!res || !res.success) {
      self.postMessage({ error: 'STEP-Datei konnte nicht gelesen werden.' });
      return;
    }
    // Nur benötigte Daten zurückgeben
    const meshes = res.meshes.map((m) => ({
      name: m.name,
      attributes: { position: { array: Float32Array.from(m.attributes.position.array) } },
      index: { array: Uint32Array.from(m.index.array) },
      brep_faces: m.brep_faces,
    }));
    self.postMessage({ meshes }, meshes.flatMap((m) => [m.attributes.position.array.buffer, m.index.array.buffer]));
  } catch (err) {
    self.postMessage({ error: String(err && err.message ? err.message : err) });
  }
};
