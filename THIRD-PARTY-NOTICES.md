# Third-Party Notices

The CAM-Prozessor's own code (`index.html`, `css/`, `js/`) is licensed under the MIT License (see `LICENSE`).
The `vendor/` directory contains the following unmodified third-party libraries under their own licenses.

---

## three.js 0.160.0

- Files: `vendor/three.module.js`, `vendor/OrbitControls.js`
- License: MIT
- Source: https://github.com/mrdoob/three.js (tag r160), npm package `three@0.160.0`

```
The MIT License

Copyright © 2010-2023 three.js authors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

---

## Clipper 6.4.2 (JavaScript port)

- File: `vendor/clipper.js`
- Copyright: Angus Johnson 2010-2017 (JavaScript port by Timo; includes jsbn by Tom Wu, see file header)
- License: Boost Software License 1.0, full text in `licenses/BSL-1.0.txt`
- Source: http://www.angusj.com, npm package `clipper-lib@6.4.2`

---

## occt-import-js 0.0.23 (includes Open CASCADE Technology)

- Files: `vendor/occt-import-js.js`, `vendor/occt-import-js.wasm`
- License: GNU Lesser General Public License v2.1 (LGPL-2.1), full text in `licenses/LGPL-2.1.txt`
- occt-import-js: Copyright Viktor Kovacs, https://github.com/kovacsv/occt-import-js
- Open CASCADE Technology (OCCT): Copyright Open CASCADE SAS, https://github.com/Open-Cascade-SAS/OCCT,
  licensed under LGPL-2.1 with the Open CASCADE exception

These files are an unmodified copy of the npm package `occt-import-js@0.0.23`
(https://www.npmjs.com/package/occt-import-js/v/0.0.23). The complete corresponding source code is
available from the repositories linked above (occt-import-js together with the OCCT version it builds against).

The CAM-Prozessor only uses this library: it is loaded at runtime as a separate file and is not
compiled into the project's code. You may replace `vendor/occt-import-js.js` and
`vendor/occt-import-js.wasm` with your own compatible, possibly modified, build of the library.
