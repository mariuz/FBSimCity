/* FBSimCity — optional Three.js WebGPU backend (roadmap item 25).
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
 * WebGPURenderer falls back to its WebGL 2 backend on its own when
 * navigator.gpu is missing. If Three.js cannot load or initialise at all,
 * init() resolves to null and the Canvas2D renderer carries on untouched.
 */
var Render3D = (function () {
  "use strict";

  var SCRIPT_SRC = (document.currentScript && document.currentScript.src) || "";
  var DEPTH_BASE = 1000;   // keeps (wx + wy + wz) depth inside near..far

  var THREE = null, renderer = null, scene = null, camera = null;
  var ready = false, kind = null;
  var width = 0, height = 0, dpr = 1;

  var boxGeom = null, sphereGeom = null, octaGeom = null, crossGeom = null;
  var boxMatCache = {}, partMatCache = {};
  var pool = [], used = 0;
  var tmpInv = null;

  function hexParts(hex) {
    return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16),
            parseInt(hex.slice(5, 7), 16)];
  }

  function shadedMaterial(hex, f) {
    var p = hexParts(hex);
    // palette values are sRGB, so say so: new Color(r, g, b) would read
    // them as linear and wash every colour out
    var c = new THREE.Color().setRGB(
      Math.min(1, p[0] * f / 255), Math.min(1, p[1] * f / 255),
      Math.min(1, p[2] * f / 255), THREE.SRGBColorSpace);
    // The isometric view matrix mirrors the scene (its determinant is
    // negative), which flips triangle winding, so cull nothing.
    return new THREE.MeshBasicMaterial({ color: c, side: THREE.DoubleSide });
  }

  /* Face order of BoxGeometry: +x, -x, +y, -y, +z, -z. The 2D renderer shades
   * +x (right face) 0.55, +y (front-left face) 0.78 and the top 1.18, and
   * the faces the camera never sees do not matter. `glow` brightens all. */
  function boxMaterials(hex, glow) {
    var g = Math.round(Math.max(0, Math.min(1, glow || 0)) * 4);
    var key = hex + "|" + g;
    var m = boxMatCache[key];
    if (m) return m;
    var lift = 1 + g * 0.09;
    var right = shadedMaterial(hex, 0.55 * lift),
        front = shadedMaterial(hex, 0.78 * lift),
        top = shadedMaterial(hex, 1.18 * lift);
    m = [right, right, front, front, top, top];
    boxMatCache[key] = m;
    return m;
  }

  function particleMaterial(hex) {
    var m = partMatCache[hex];
    if (!m) {
      var p = hexParts(hex);
      m = new THREE.MeshBasicMaterial({
        color: new THREE.Color().setRGB(p[0] / 255, p[1] / 255, p[2] / 255, THREE.SRGBColorSpace),
        side: THREE.DoubleSide
      });
      partMatCache[hex] = m;
    }
    return m;
  }

  function nextMesh() {
    var m = pool[used];
    if (!m) {
      m = new THREE.Mesh(boxGeom, null);
      m.frustumCulled = false;
      m.matrixAutoUpdate = true;
      scene.add(m);
      pool[used] = m;
    }
    used++;
    m.visible = true;
    return m;
  }

  function placeBox(x, y, z, w, d, h, hex, glow) {
    var m = nextMesh();
    m.geometry = boxGeom;
    m.material = boxMaterials(hex, glow);
    m.position.set(x + w / 2, y + d / 2, z + h / 2);
    m.scale.set(w, d, h);
    m.rotation.set(0, 0, 0);
  }

  /* Same stack the 2D drawVersionTower() draws: a plinth, then one slab per
   * record version coloured by its visibility (slabColor). */
  function placeTower(dr, s, slabColor) {
    var t = dr.table;
    if (!t || !t.chain || !t.chain.length) {
      placeBox(dr.x, dr.y, 0, dr.w, dr.d, dr.h, dr.color, dr.glow);
      return;
    }
    placeBox(dr.x, dr.y, 0, dr.w, dr.d, 0.46, "#2b3856", 0);
    var chain = t.chain, shown = Math.min(chain.length, 26);
    var start = chain.length - shown;
    for (var k = 0; k < shown; k++) {
      var idx = start + k, isHead = idx === chain.length - 1;
      placeBox(dr.x, dr.y, 0.5 + k * 0.28, dr.w, dr.d, 0.24,
        slabColor(chain[idx], isHead, s), isHead ? dr.glow : 0);
    }
  }

  function placeParticle(q, phaseColors, shape) {
    var hex = phaseColors[q.phase] || "#22d3ee";
    var m = nextMesh();
    var r = q.isBatch ? 0.10 : q.kind === "update" ? 0.19 : 0.15;
    if (q.traced) r *= 1.8;
    m.material = particleMaterial(hex);
    if (shape === "diamond") {
      m.geometry = octaGeom;
    } else if (shape === "xburst") {
      m.geometry = crossGeom;
      r *= 1.2;
    } else {
      m.geometry = sphereGeom;
    }
    m.position.set(q.x, q.y, 0.35);
    m.scale.set(r, r, r);
    m.rotation.set(0, 0, 0);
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

  /* api: { proj constants, slabColor, PHASE_COLORS, particleShape } from Render */
  function draw(cam, list, s, api) {
    if (!ready) return;
    used = 0;
    setCamera(cam, api.TW, api.TH, api.TZ);
    for (var i = 0; i < list.length; i++) {
      var d = list[i];
      if (d.type === "box") {
        if (d.mvcc && d.table) placeTower(d, s, api.slabColor);
        else placeBox(d.x, d.y, 0, d.w, d.d, d.h, d.color, d.glow);
      } else {
        placeParticle(d.q, api.PHASE_COLORS, api.particleShape(d.q));
      }
    }
    for (var j = used; j < pool.length; j++) pool[j].visible = false;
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
        boxGeom = new THREE.BoxGeometry(1, 1, 1);
        sphereGeom = new THREE.SphereGeometry(1, 12, 8);
        octaGeom = new THREE.OctahedronGeometry(1, 0);
        crossGeom = new THREE.BoxGeometry(1.6, 0.35, 0.35);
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
    _debug: function () { return { renderer: renderer, scene: scene, camera: camera, pool: pool, used: used }; },
    stats: function () { return { meshes: used, pooled: pool.length, kind: kind }; },
    kind: function () { return kind; },
    // test hooks: pure maths, no Three.js needed
    DEPTH_BASE: DEPTH_BASE
  };
})();
