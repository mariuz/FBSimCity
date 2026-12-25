/* FBSimCity — optional Three.js WebGPU backend (roadmap items 25, 26 and 27).
 *
 * Off by default. The page stays a dependency-free static page that makes no
 * network calls; this file only does anything when the visitor opts in with
 * ?renderer=webgpu, and then it lazy-loads the vendored Three.js bundle from
 * js/vendor/ (same origin, nothing fetched from a CDN).
 *
 * Layers (bottom to top), all the same size:
 *   #city          2D canvas  — ground, roads and the excavation pits
 *   #city-3d       WebGPU     — buildings, version towers and query particles
 *   #city-overlay  2D canvas  — roof micro-visualisations and labels
 * Only #city takes pointer events, so Render.pick() and Render.pickTower()
 * keep working unchanged: the 3D camera is built so that a world point lands
 * on exactly the pixel Render.proj() gives it.
 *
 * Everything drawn here is instanced: all boxes (buildings, tower plinths and
 * every record-version slab) are one InstancedMesh, and each particle shape is
 * another, so a frame is four draw calls however many slabs and queries
 * exist. Per-instance matrices and colours are written straight into the
 * typed arrays, so a frame allocates nothing.
 *
 * WebGPURenderer falls back to its WebGL 2 backend on its own when
 * navigator.gpu is missing. If Three.js cannot load or initialise at all,
 * init() resolves to null and the Canvas2D renderer carries on untouched.
 */
var Render3D = (function () {
  "use strict";

  var SCRIPT_SRC = (document.currentScript && document.currentScript.src) || "";
  var DEPTH_BASE = 1000;   // keeps (wx + wy + wz) depth inside near..far
  var MAX_BOXES = 2048;    // 25 buildings + 12 towers x 28 slabs, with headroom
  var MAX_PARTICLES = 6000; // per shape; the 2D loop caps the city at 260

  var THREE = null, renderer = null, scene = null, camera = null;
  var ready = false, kind = null;
  var width = 0, height = 0, dpr = 1;
  var tmpInv = null;

  var boxes = null;                       // InstancedMesh
  var shapes = {};                        // circle / diamond / xburst
  var boxN = 0;
  var shapeN = { circle: 0, diamond: 0, xburst: 0 };
  var dropped = 0;                        // instances over capacity this frame

  var linCache = {};

  // ---- light and shadow ------------------------------------------------
  // Buildings and version towers cast soft planar shadows along a fixed sun
  // direction, so a tower that has grown tall with record versions throws a
  // proportionally long shadow across its district. Each shadow is the
  // exact outline of the box swept along the sun vector (a convex hexagon),
  // drawn three times with growing padding to fake a penumbra. Query
  // particles get an additive glow pool on the ground beneath them.
  // (Lit materials are avoided on purpose: the isometric view matrix is not
  // orthonormal, so view-space lighting would skew every normal.)
  var SUN_X = 0.35, SUN_Y = -0.35;            // shadow offset per unit of height
  var SHADOW_PAD = [0.28, 0.14, 0.0];         // penumbra rings, outermost first
  var SHADOW_ALPHA = [0.10, 0.10, 0.16];
  var MAX_SHADOWS = 128, MAX_GLOWS = 8000;
  var shadowMeshes = [], shadowCount = [0, 0, 0], shadowTotal = 0, roofShadowTotal = 0;
  var glow = null, glowN = 0, glowTex = null, roadPulseCount = 0;
  var cacheSlabCount = 0, storageSlabCount = 0;
  var hpx = new Float32Array(8), hpy = new Float32Array(8);
  var hord = new Int32Array(8), hull = new Int32Array(16);
  var casterX = new Float32Array(MAX_SHADOWS), casterY = new Float32Array(MAX_SHADOWS);
  var casterW = new Float32Array(MAX_SHADOWS), casterD = new Float32Array(MAX_SHADOWS);
  var casterH = new Float32Array(MAX_SHADOWS), casterN = 0;
  var cax = new Float32Array(24), cay = new Float32Array(24);
  var cbx = new Float32Array(24), cby = new Float32Array(24);

  /* Palette values are sRGB; the shader works in linear light. */
  function srgbToLinear(c) {
    return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  }

  function linear(hex) {
    var c = linCache[hex];
    if (!c) {
      c = linCache[hex] = [
        srgbToLinear(parseInt(hex.slice(1, 3), 16) / 255),
        srgbToLinear(parseInt(hex.slice(3, 5), 16) / 255),
        srgbToLinear(parseInt(hex.slice(5, 7), 16) / 255)
      ];
    }
    return c;
  }

  /* Face order of BoxGeometry: +x, -x, +y, -y, +z, -z, four vertices each.
   * The 2D renderer shades +x (right face) 0.55, +y (front-left face) 0.78 and
   * the top 1.18; the faces the camera never sees do not matter. The factors
   * are baked in as vertex colours (in linear light, so they match the 2D
   * sRGB multiply closely) and multiplied by each instance's colour. */
  function bakeFaceShading(geom) {
    var f = [0.55, 0.55, 0.78, 0.78, 1.18, 1.18];
    var arr = new Float32Array(24 * 3);
    for (var face = 0; face < 6; face++) {
      var v = Math.pow(f[face], 2.2);
      for (var k = 0; k < 4; k++) {
        var o = (face * 4 + k) * 3;
        arr[o] = arr[o + 1] = arr[o + 2] = v;
      }
    }
    geom.setAttribute("color", new THREE.BufferAttribute(arr, 3));
  }

  function makeInstanced(geom, material, cap) {
    var m = new THREE.InstancedMesh(geom, material, cap);
    m.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    m.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(cap * 3), 3);
    m.instanceColor.setUsage(THREE.DynamicDrawUsage);
    m.frustumCulled = false;
    m.count = 0;
    scene.add(m);
    return m;
  }

  /* Write one translate+scale instance (no rotation) with a colour. */
  function put(mesh, i, x, y, z, sx, sy, sz, rgb, k) {
    var a = mesh.instanceMatrix.array, o = i * 16;
    a[o] = sx; a[o + 1] = 0; a[o + 2] = 0; a[o + 3] = 0;
    a[o + 4] = 0; a[o + 5] = sy; a[o + 6] = 0; a[o + 7] = 0;
    a[o + 8] = 0; a[o + 9] = 0; a[o + 10] = sz; a[o + 11] = 0;
    a[o + 12] = x; a[o + 13] = y; a[o + 14] = z; a[o + 15] = 1;
    var c = mesh.instanceColor.array, p = i * 3;
    c[p] = rgb[0] * k; c[p + 1] = rgb[1] * k; c[p + 2] = rgb[2] * k;
  }

  function addBox(x, y, z, w, d, h, hex, glowAmt) {
    if (boxN >= MAX_BOXES) { dropped++; return; }
    var g = Math.round(Math.max(0, Math.min(1, glowAmt || 0)) * 4);
    put(boxes, boxN++, x + w / 2, y + d / 2, z + h / 2, w, d, h, linear(hex), 1 + g * 0.09);
  }

  /* Convex hull of the eight corners (box footprint, and the same footprint
   * shifted along the sun vector), by monotone chain on preallocated arrays. */
  function hullOf8() {
    var i, j, k, t;
    for (i = 0; i < 8; i++) hord[i] = i;
    for (i = 1; i < 8; i++) {                 // insertion sort by x then y
      t = hord[i]; j = i - 1;
      while (j >= 0 && (hpx[hord[j]] > hpx[t] ||
             (hpx[hord[j]] === hpx[t] && hpy[hord[j]] > hpy[t]))) { hord[j + 1] = hord[j]; j--; }
      hord[j + 1] = t;
    }
    k = 0;
    for (i = 0; i < 8; i++) {                 // lower hull
      while (k >= 2 && cross(hull[k - 2], hull[k - 1], hord[i]) <= 1e-9) k--;
      hull[k++] = hord[i];
    }
    var lo = k + 1;
    for (i = 6; i >= 0; i--) {                // upper hull
      while (k >= lo && cross(hull[k - 2], hull[k - 1], hord[i]) <= 1e-9) k--;
      hull[k++] = hord[i];
    }
    return k - 1;
  }

  function cross(a, b, c) {
    return (hpx[b] - hpx[a]) * (hpy[c] - hpy[a]) - (hpy[b] - hpy[a]) * (hpx[c] - hpx[a]);
  }

  function addShadow(x, y, w, d, h) {
    if (h < 0.25 || shadowTotal >= MAX_SHADOWS) { return; }
    if (casterN < MAX_SHADOWS) {
      casterX[casterN] = x; casterY[casterN] = y;
      casterW[casterN] = w; casterD[casterN] = d;
      casterH[casterN] = h; casterN++;
    }
    shadowTotal++;
    var vx = SUN_X * h, vy = SUN_Y * h;
    for (var l = 0; l < 3; l++) {
      var p = SHADOW_PAD[l];
      var x0 = x - p, y0 = y - p, x1 = x + w + p, y1 = y + d + p;
      hpx[0] = x0; hpy[0] = y0; hpx[1] = x1; hpy[1] = y0;
      hpx[2] = x1; hpy[2] = y1; hpx[3] = x0; hpy[3] = y1;
      for (var q = 0; q < 4; q++) { hpx[4 + q] = hpx[q] + vx; hpy[4 + q] = hpy[q] + vy; }
      var m = hullOf8();
      var attr = shadowMeshes[l].geometry.attributes.position, a = attr.array;
      var o = shadowCount[l] * 9;
      for (var i = 1; i < m - 1 && o + 9 <= a.length; i++) {
        a[o] = hpx[hull[0]]; a[o + 1] = hpy[hull[0]]; a[o + 2] = 0.02;
        a[o + 3] = hpx[hull[i]]; a[o + 4] = hpy[hull[i]]; a[o + 5] = 0.02;
        a[o + 6] = hpx[hull[i + 1]]; a[o + 7] = hpy[hull[i + 1]]; a[o + 8] = 0.02;
        o += 9;
      }
      shadowCount[l] = o / 9;
    }
  }

  /* Sutherland-Hodgman half-plane clip on preallocated float buffers.
   * axis: 0 for X, 1 for Y; dir: 1 for >= edge, -1 for <= edge. */
  function clipEdge(ix, iy, n, ox, oy, axis, edge, dir) {
    if (n < 3) return 0;
    var out = 0;
    var px = ix[n - 1], py = iy[n - 1];
    var pv = axis === 0 ? px : py;
    var pin = (pv - edge) * dir >= 0;
    for (var i = 0; i < n; i++) {
      var cx = ix[i], cy = iy[i];
      var cv = axis === 0 ? cx : cy;
      var cin = (cv - edge) * dir >= 0;
      if (cin !== pin) {
        var t = (edge - pv) / ((cv - pv) || 1e-12);
        ox[out] = px + (cx - px) * t;
        oy[out] = py + (cy - py) * t;
        out++;
      }
      if (cin) {
        ox[out] = cx; oy[out] = cy;
        out++;
      }
      px = cx; py = cy; pv = cv; pin = cin;
    }
    return out;
  }

  /* Cast shadows from taller buildings and bloated version towers onto the
   * roofs of shorter neighbours at z = rh + 0.02 (zero allocations). */
  function addRoofShadows() {
    var pMax = SHADOW_PAD[0];
    for (var ci = 0; ci < casterN; ci++) {
      var cx = casterX[ci], cy = casterY[ci], cw = casterW[ci], cd = casterD[ci], ch = casterH[ci];
      for (var ri = 0; ri < casterN; ri++) {
        if (ci === ri) continue;
        var rh = casterH[ri];
        if (ch <= rh + 0.12) continue;
        var dh = ch - rh;
        var vx = SUN_X * dh, vy = SUN_Y * dh;
        var rx = casterX[ri], ry = casterY[ri], rw = casterW[ri], rd = casterD[ri];
        var sx0 = Math.min(cx, cx + vx) - pMax, sx1 = Math.max(cx + cw, cx + cw + vx) + pMax;
        var sy0 = Math.min(cy, cy + vy) - pMax, sy1 = Math.max(cy + cd, cy + cd + vy) + pMax;
        if (sx1 <= rx || sx0 >= rx + rw || sy1 <= ry || sy0 >= ry + rd) continue;
        var hit = false;
        var rz = rh + 0.02;
        for (var l = 0; l < 3; l++) {
          var p = SHADOW_PAD[l];
          var x0 = cx - p, y0 = cy - p, x1 = cx + cw + p, y1 = cy + cd + p;
          hpx[0] = x0; hpy[0] = y0; hpx[1] = x1; hpy[1] = y0;
          hpx[2] = x1; hpy[2] = y1; hpx[3] = x0; hpy[3] = y1;
          for (var q = 0; q < 4; q++) { hpx[4 + q] = hpx[q] + vx; hpy[4 + q] = hpy[q] + vy; }
          var m = hullOf8();
          for (var vi = 0; vi < m; vi++) { cax[vi] = hpx[hull[vi]]; cay[vi] = hpy[hull[vi]]; }
          var n = clipEdge(cax, cay, m, cbx, cby, 0, rx, 1);
          n = clipEdge(cbx, cby, n, cax, cay, 0, rx + rw, -1);
          n = clipEdge(cax, cay, n, cbx, cby, 1, ry, 1);
          n = clipEdge(cbx, cby, n, cax, cay, 1, ry + rd, -1);
          if (n < 3) continue;
          hit = true;
          var attr = shadowMeshes[l].geometry.attributes.position, a = attr.array;
          var o = shadowCount[l] * 9;
          for (var ti = 1; ti < n - 1 && o + 9 <= a.length; ti++) {
            a[o] = cax[0]; a[o + 1] = cay[0]; a[o + 2] = rz;
            a[o + 3] = cax[ti]; a[o + 4] = cay[ti]; a[o + 5] = rz;
            a[o + 6] = cax[ti + 1]; a[o + 7] = cay[ti + 1]; a[o + 8] = rz;
            o += 9;
          }
          shadowCount[l] = o / 9;
        }
        if (hit) roofShadowTotal++;
      }
    }
  }

  /* 3D-instanced Page Cache Plaza buffer cells (s.cache) and Database File
   * page stripes (FB.byId.pio), completing the GPU-instancing coverage from
   * Item 26 & Item 36 with zero extra draw calls. */
  function addCacheAndStorage(s, api) {
    if (!s || typeof FB !== "object" || !FB.byId) return;
    var day = api.theme === "day";
    var bc = FB.byId.cache;
    if (bc && Array.isArray(s.cache) && s.cache.length) {
      var cols = 16;
      var rows = Math.ceil(s.cache.length / cols);
      var cw = (bc.w - 1) / cols, chh = Math.min(0.62, (bc.d - 1) / rows);
      var emptyHex = day ? "#9aa5cc" : "#2f3a60";
      for (var i = 0; i < s.cache.length; i++) {
        var slot = s.cache[i];
        var cx = bc.x + 0.8 + (i % cols) * cw;
        var cy = bc.y + 0.8 + Math.floor(i / cols) * chh;
        var hex = emptyHex, h = 0.05, gl = 0;
        if (slot.page >= 0) {
          var isHot = s.time > 0 && (s.time - slot.lastUse) < 2.5;
          hex = isHot ? "#74c0fc" : "#4c6ef5";
          h = isHot ? 0.18 : 0.12;
        }
        if (slot.dirty) {
          hex = "#fcc419";
          h = 0.26;
          gl = 0.35;
        }
        if (slot.flash > 0) {
          var fl = Math.max(0, Math.min(1, slot.flash));
          if (slot.state === 2) hex = "#e03131";
          else if (slot.state === 3) hex = "#fcc419";
          else hex = "#51cf66";
          h += fl * 0.24;
          gl = fl;
          if (glowN < MAX_GLOWS) {
            put(glow, glowN++, cx, cy, 0.06, 0.85, 0.85, 1, linear(hex), 0.45 * fl);
          }
        }
        addBox(cx - 0.21, cy - 0.21, 0, 0.42, 0.42, h, hex, gl);
        cacheSlabCount++;
      }
    }

    var bp = FB.byId.pio;
    if (bp) {
      var depth = 1.2, stripes = 20;
      var baseHex = day ? "#9b91d4" : "#3a2d6e";
      var activeStripe = s.diskFlash > 0 ? Math.min(stripes - 1, Math.max(0, Math.round((s.diskPos || 0) * (stripes - 1)))) : -1;
      for (var si = 0; si < stripes; si++) {
        var fx = bp.x + 0.6 + (bp.w - 1.2) * (si / stripes);
        var sh = 0.09, shex = baseHex, sgl = 0;
        if (si >= 15 && s.blobFlash > 0) {
          var bf = Math.max(0, Math.min(1, s.blobFlash));
          shex = "#c084fc";
          sh = 0.12 + bf * 0.32;
          sgl = bf * 0.7;
        }
        if (si === activeStripe && s.diskFlash > 0) {
          var df = Math.max(0, Math.min(1, s.diskFlash));
          shex = "#ffd43b";
          sh = 0.12 + df * 0.42;
          sgl = df;
          if (glowN < MAX_GLOWS) {
            put(glow, glowN++, fx + 0.13, bp.y + bp.d / 2, -depth + 0.14, 1.3, 1.3, 1, linear("#ffd43b"), 0.55 * df);
          }
        }
        addBox(fx, bp.y + 0.5, -depth, 0.26, bp.d - 1.0, sh, shex, sgl);
        storageSlabCount++;
      }
    }
  }

  /* Animated data-bus lane pulses along FB.roads and StatementCacheSize
   * expressway pulses between Y-Valve and Execution Hall (suppressed under
   * prefers-reduced-motion / api.calm). */
  function addRoadPulses(s, api) {
    if (api.calm || typeof FB !== "object" || !FB.roads || !FB.stations) return;
    var time = api.time || 0;
    var busRgb = linear("#38bdf8");
    var rateScale = Math.min(1.4, 0.35 + ((s && s.queryRate) || 6) * 0.05);
    for (var ri = 0; ri < FB.roads.length; ri++) {
      var seq = FB.roads[ri];
      for (var si = 0; si < seq.length - 1; si++) {
        if (glowN >= MAX_GLOWS) return;
        var p0 = FB.stations[seq[si]], p1 = FB.stations[seq[si + 1]];
        if (!p0 || !p1) continue;
        var u = ((time * 0.38 * rateScale) + ri * 0.19 + si * 0.31) % 1;
        var px = p0.x + (p1.x - p0.x) * u;
        var py = p0.y + (p1.y - p0.y) * u;
        put(glow, glowN++, px, py, 0.04, 0.65, 0.65, 1, busRgb, 0.42);
        roadPulseCount++;
      }
    }
    if (s && s.stmtCacheRatio > 0 && FB.stations.yvalve && FB.stations.exec) {
      var yv = FB.stations.yvalve, ex = FB.stations.exec;
      var cacheRgb = linear("#c084fc");
      var nPulses = Math.max(2, Math.round(2 + s.stmtCacheRatio * 3));
      var spd = 0.5 + s.stmtCacheRatio * 0.6;
      for (var k = 0; k < nPulses && glowN < MAX_GLOWS; k++) {
        var cu = ((time * spd) + k / nPulses) % 1;
        var cx2 = yv.x + (ex.x - yv.x) * cu;
        var cy2 = yv.y + (ex.y - yv.y) * cu;
        put(glow, glowN++, cx2, cy2, 0.06, 1.05, 1.05, 1, cacheRgb, 0.55 + s.stmtCacheRatio * 0.45);
        roadPulseCount++;
      }
    }
  }

  function makeGlowTexture() {
    var c = document.createElement("canvas");
    c.width = c.height = 64;
    var g = c.getContext("2d");
    var rg = g.createRadialGradient(32, 32, 0, 32, 32, 32);
    rg.addColorStop(0, "rgba(255,255,255,1)");
    rg.addColorStop(0.25, "rgba(255,255,255,0.55)");
    rg.addColorStop(1, "rgba(255,255,255,0)");
    g.fillStyle = rg;
    g.fillRect(0, 0, 64, 64);
    var tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  /* Same stack the 2D drawVersionTower() draws: a plinth, then one slab per
   * record version coloured by its visibility (slabColor). */
  function addTower(dr, s, slabColor) {
    var t = dr.table;
    if (!t || !t.chain || !t.chain.length) {
      addBox(dr.x, dr.y, 0, dr.w, dr.d, dr.h, dr.color, dr.glow);
      addShadow(dr.x, dr.y, dr.w, dr.d, dr.h);
      return;
    }
    addBox(dr.x, dr.y, 0, dr.w, dr.d, 0.46, "#2b3856", 0);
    var chain = t.chain, shown = Math.min(chain.length, 26);
    addShadow(dr.x, dr.y, dr.w, dr.d, 0.5 + (shown - 1) * 0.28 + 0.24);
    var start = chain.length - shown;
    for (var k = 0; k < shown; k++) {
      var idx = start + k, isHead = idx === chain.length - 1;
      addBox(dr.x, dr.y, 0.5 + k * 0.28, dr.w, dr.d, 0.24,
        slabColor(chain[idx], isHead, s), isHead ? dr.glow : 0);
    }
  }

  function addParticle(q, phaseColors, shape) {
    var key = shape === "diamond" || shape === "xburst" ? shape : "circle";
    var mesh = shapes[key], n = shapeN[key];
    if (n >= MAX_PARTICLES) { dropped++; return; }
    var r = q.isBatch ? 0.10 : q.kind === "update" ? 0.19 : 0.15;
    if (q.traced) r *= 1.8;
    if (key === "xburst") r *= 1.2;
    var rgb = linear(phaseColors[q.phase] || "#22d3ee");
    put(mesh, n, q.x, q.y, 0.35, r, r, r, rgb, 1);
    shapeN[key] = n + 1;
    if (glowN < MAX_GLOWS) {          // a pool of light on the ground under it
      var gs = r * 7;
      put(glow, glowN++, q.x, q.y, 0.3, gs, gs, 1, rgb, 1);
    }
  }

  /* Build the camera so a world point (wx, wy, wz) lands on the pixel
   * Render.proj() gives it. The view matrix is the (affine) isometric
   * projection itself; depth is wx + wy + wz, which grows monotonically along
   * every view ray, so the depth buffer orders buildings exactly like the
   * painter's algorithm does in 2D. */
  function setCamera(cam, TW, TH, TZ) {
    var z = cam.zoom;
    var v = new THREE.Matrix4().set(
      z * TW, -z * TW, 0, cam.ox - width / 2,
      -z * TH, -z * TH, z * TZ, -(cam.oy - height / 2),
      1, 1, 1, -DEPTH_BASE,
      0, 0, 0, 1);
    tmpInv.copy(v).invert();
    camera.matrixWorld.copy(tmpInv);
    camera.matrixWorldInverse.copy(v);
    camera.matrixWorldNeedsUpdate = false;
  }

  function resize(w, h, ratio) {
    width = w; height = h; dpr = ratio;
    if (!ready) return;
    renderer.setPixelRatio(dpr);
    renderer.setSize(w, h, false);
    camera.left = -w / 2; camera.right = w / 2;
    camera.top = h / 2; camera.bottom = -h / 2;
    camera.updateProjectionMatrix();
  }

  function flush(mesh, n) {
    mesh.count = n;
    mesh.visible = n > 0;
    mesh.instanceMatrix.needsUpdate = true;
    mesh.instanceColor.needsUpdate = true;
  }

  /* api: { TW, TH, TZ, slabColor, PHASE_COLORS, particleShape, theme, calm, time } from Render */
  function draw(cam, list, s, api) {
    if (!ready) return;
    boxN = 0; dropped = 0; glowN = 0; shadowTotal = 0; roofShadowTotal = 0;
    casterN = 0; roadPulseCount = 0;
    cacheSlabCount = 0; storageSlabCount = 0;
    shapeN.circle = shapeN.diamond = shapeN.xburst = 0;
    shadowCount[0] = shadowCount[1] = shadowCount[2] = 0;
    var day = api.theme === "day";
    var calm = !!api.calm;
    setCamera(cam, api.TW, api.TH, api.TZ);
    for (var i = 0; i < list.length; i++) {
      var d = list[i];
      if (d.type === "box") {
        if (d.mvcc && d.table) addTower(d, s, api.slabColor);
        else {
          addBox(d.x, d.y, 0, d.w, d.d, d.h, d.color, d.glow);
          addShadow(d.x, d.y, d.w, d.d, d.h);
        }
      } else {
        addParticle(d.q, api.PHASE_COLORS, api.particleShape(d.q));
      }
    }
    addCacheAndStorage(s, api);
    addRoofShadows();
    addRoadPulses(s, api);
    flush(boxes, boxN);
    flush(shapes.circle, shapeN.circle);
    flush(shapes.diamond, shapeN.diamond);
    flush(shapes.xburst, shapeN.xburst);
    flush(glow, glowN);
    for (var sl = 0; sl < 3; sl++) {
      var sg = shadowMeshes[sl].geometry;
      sg.setDrawRange(0, shadowCount[sl] * 3);
      sg.attributes.position.needsUpdate = true;
      shadowMeshes[sl].visible = shadowCount[sl] > 0;
      // softer on the light theme, where a black shadow would look heavy
      shadowMeshes[sl].material.opacity = SHADOW_ALPHA[sl] * (day ? 1.6 : 2.6);
    }
    // additive light reads as light on the dark theme and as a smudge on the
    // light one, and is toned down under prefers-reduced-motion
    glow.material.opacity = (day ? 0.22 : 0.85) * (calm ? 0.65 : 1);
    renderer.render(scene, camera);
  }

  /* Resolves to "webgpu" or "webgl2" (the backend actually in use), or null
   * when the 3D layer cannot run and the Canvas2D renderer should stay. */
  function init(canvas, w, h, ratio) {
    var url = new URL("vendor/three.webgpu.min.js", SCRIPT_SRC || location.href).href;
    return import(url).then(function (mod) {
      THREE = mod;
      var r = new THREE.WebGPURenderer({ canvas: canvas, antialias: true, alpha: true });
      return r.init().then(function () {
        renderer = r;
        renderer.setClearColor(0x000000, 0);
        scene = new THREE.Scene();
        camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 1, 2 * DEPTH_BASE);
        camera.matrixAutoUpdate = false;
        camera.matrixWorldAutoUpdate = false;   // the view matrix is set by hand
        tmpInv = new THREE.Matrix4();

        // The isometric view matrix mirrors the scene (its determinant is
        // negative), which flips triangle winding, so cull nothing.
        var boxGeom = new THREE.BoxGeometry(1, 1, 1);
        bakeFaceShading(boxGeom);
        boxes = makeInstanced(boxGeom, new THREE.MeshBasicMaterial({
          vertexColors: true, side: THREE.DoubleSide }), MAX_BOXES);

        var partMat = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide });
        shapes.circle = makeInstanced(new THREE.SphereGeometry(1, 12, 8), partMat, MAX_PARTICLES);
        shapes.diamond = makeInstanced(new THREE.OctahedronGeometry(1, 0), partMat, MAX_PARTICLES);
        shapes.xburst = makeInstanced(new THREE.BoxGeometry(1.6, 0.35, 0.35), partMat, MAX_PARTICLES);

        glowTex = makeGlowTexture();
        glow = makeInstanced(new THREE.PlaneGeometry(1, 1), new THREE.MeshBasicMaterial({
          map: glowTex, transparent: true, blending: THREE.AdditiveBlending,
          depthWrite: false, side: THREE.DoubleSide }), MAX_GLOWS);
        for (var sl = 0; sl < 3; sl++) {
          var sgeo = new THREE.BufferGeometry();
          var spos = new THREE.BufferAttribute(new Float32Array(MAX_SHADOWS * 16 * 9), 3);
          spos.setUsage(THREE.DynamicDrawUsage);
          sgeo.setAttribute("position", spos);
          var sm = new THREE.Mesh(sgeo, new THREE.MeshBasicMaterial({
            color: 0x000000, transparent: true, opacity: SHADOW_ALPHA[sl],
            depthWrite: false, side: THREE.DoubleSide }));
          sm.frustumCulled = false;
          sm.renderOrder = -1;        // under the boxes and particles that share the ground
          scene.add(sm);
          shadowMeshes.push(sm);
        }
        ready = true;
        kind = r.backend && r.backend.isWebGPUBackend ? "webgpu" : "webgl2";
        resize(w, h, ratio);
        return kind;
      });
    }).catch(function (err) {
      ready = false;
      if (window.console) console.warn("FBSimCity: 3D renderer unavailable, staying on Canvas2D.", err);
      return null;
    });
  }

  function dispose() {
    ready = false;
    try { if (renderer) renderer.dispose(); } catch (e) { }
    renderer = null;
  }

  return {
    init: init, draw: draw, resize: resize, dispose: dispose,
    isReady: function () { return ready; },
    stats: function () {
      var info = renderer && renderer.info && renderer.info.render;
      return {
        shadows: shadowTotal, roofShadows: roofShadowTotal,
        roadPulses: roadPulseCount, cacheSlabs: cacheSlabCount,
        storageSlabs: storageSlabCount, glows: glowN,
        boxes: boxN, circles: shapeN.circle, diamonds: shapeN.diamond,
        crosses: shapeN.xburst, dropped: dropped, kind: kind,
        drawCalls: info ? (info.drawCalls !== undefined ? info.drawCalls : info.calls) : null
      };
    },
    _debug: function () { return { renderer: renderer, scene: scene, camera: camera, boxes: boxes, shapes: shapes }; },
    kind: function () { return kind; },
    MAX_BOXES: MAX_BOXES, MAX_PARTICLES: MAX_PARTICLES, DEPTH_BASE: DEPTH_BASE
  };
})();
