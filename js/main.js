/* FBSimCity — bootstrap, camera, input, main loop. */
(function () {
  "use strict";

  var canvas = document.getElementById("city");
  var ctx = canvas.getContext("2d");
  var seedParam = null;
  try { seedParam = new URLSearchParams(location.search).get("seed"); } catch (e) { }
  var sim = Sim.create(seedParam !== null ? { seed: seedParam } : undefined);

  // single source of truth for camera range — zoom-related disorientation
  // has one set of numbers to blame
  var ZOOM_MIN = 0.3, ZOOM_MAX = 2.4, ZOOM_FIT_MAX = 1.6;
  var WHEREAMI_ZOOM = 1.45; // identify the building at screen center from here in
  var WARM_SECONDS = 25;    // model seconds run before the first frame is drawn

  var cam = { ox: 0, oy: 0, zoom: 1, target: null };
  var hoverId = null, selectedId = null;
  var dragging = false, dragMoved = false;
  var lastX = 0, lastY = 0;
  var dpr = Math.min(window.devicePixelRatio || 1, 2);

  // optional 3D layers (?renderer=webgpu): see js/render-webgpu.js
  var canvas3d = document.getElementById("city-3d");
  var overlay = document.getElementById("city-overlay");
  var overlayCtx = overlay ? overlay.getContext("2d") : null;
  // ?devtools=1 adds custom tracks to Chrome DevTools Performance recordings
  var devtools = false;
  try { devtools = new URLSearchParams(location.search).get("devtools") === "1"; } catch (e) { }
  var frameCount = 0;

  /* Performance Extensibility API: entries with detail.devtools appear as
   * named tracks in the Performance panel, next to the browser's own. Only
   * runs when asked for, so the default frame loop pays nothing. */
  function traceEntry(name, track, color, start, end, props) {
    try {
      performance.measure(name, {
        start: start, end: end,
        detail: { devtools: {
          dataType: "track-entry", track: track, trackGroup: "FBSimCity",
          color: color, properties: props, tooltipText: name
        } }
      });
    } catch (e) { }
  }

  function traceFrame(t0, t1, t2, s) {
    traceEntry("Sim.tick", "Simulation", "primary", t0, t1, [
      ["particles", String(s.particles.length)], ["qps", s.qps.toFixed(1)],
      ["paused", String(!!s.paused)]
    ]);
    traceEntry("Render.draw", "Isometric Render", "secondary", t1, t2, [
      ["backend", Render.getBackend()], ["drawables", String(s.particles.length)]
    ]);
    if (++frameCount % 1800 === 0) performance.clearMeasures();
  }

  var want3d = false;
  var wantWorker = false;
  try {
    var bootParams = new URLSearchParams(location.search);
    want3d = bootParams.get("renderer") === "webgpu";
    wantWorker = bootParams.get("worker") === "1";
  } catch (e) { }

  // Optional Web Worker simulation mode (?worker=1, roadmap item 29):
  // Steps Sim.tick and runs long decision fast-forwards off the main thread.
  var simWorker = null, workerReady = false, workerBusy = false;
  var workerMutatorsWrapped = false;
  var workerCallSeq = 0, workerCallbacks = {};
  var WORKER_KNOB_KEYS = [
    "queryRate", "updateRatio", "sweepEnabled", "sweepInterval",
    "tempCacheLimit", "speed", "paused"
  ];
  var WORKER_MUTATORS = [
    "setCacheSize", "setServerMode", "setStmtCacheRatio",
    "spawnExplainedQuery", "spawnCursorStream", "spawnBlobStream",
    "setWriteQueueMode", "enqueueWrite", "flushWriteQueue", "ingestTelemetry",
    "cancelStatement",
    "setParallelWorkers", "setActiveSchema", "recomputeStatistics",
    "degradeStatistics", "setIsolationMode", "setLockMode", "setForcedWrites",
    "setGcPolicy", "setLongTxn", "startSweep", "burst",
    "startTrace", "tracePrev", "traceNext", "traceAuto", "tracePause", "endTrace",
    "startGbak", "startNbackup", "toggleLock", "restoreChain",
    "startChallenge", "endChallenge",
    "setReplMode", "setReplHealth", "replPruneAcked", "toggleLaggingSlot",
    "replPromote", "replRewind", "setReplPoison", "replRetryDlq",
    "setReplEncryption", "replCompactJournal", "replCheckSchema"
  ];

  function readWorkerKnobs() {
    var out = {};
    for (var i = 0; i < WORKER_KNOB_KEYS.length; i++) {
      var k = WORKER_KNOB_KEYS[i];
      out[k] = sim[k];
    }
    return out;
  }

  function mergeWorkerState(st, includeKnobs) {
    if (!st) return;
    var keys = Object.keys(st);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (!includeKnobs && WORKER_KNOB_KEYS.indexOf(k) !== -1) continue;
      sim[k] = st[k];
    }
  }

  function syncWorkerToggleUi() {
    var el = document.getElementById("ctl-worker");
    if (el) el.checked = !!(workerReady && simWorker);
  }

  function wrapWorkerMutatorsOnce() {
    if (workerMutatorsWrapped) return;
    workerMutatorsWrapped = true;
    WORKER_MUTATORS.forEach(function (fnName) {
      var orig = Sim[fnName];
      if (typeof orig !== "function") return;
      Sim[fnName] = function (target) {
        var args = Array.prototype.slice.call(arguments, 1);
        var res = orig.apply(Sim, arguments);
        if (workerReady && simWorker && target === sim) {
          var id = ++workerCallSeq;
          simWorker.postMessage({
            type: "call", id: id, fn: fnName, args: args, knobs: readWorkerKnobs()
          });
        }
        return res;
      };
    });
    Sim.isWorkerActive = function () { return !!(workerReady && simWorker); };
    Sim.callWorker = function (fnName, args, done) {
      if (!workerReady || !simWorker) {
        var r = Sim[fnName].apply(Sim, [sim].concat(args || []));
        if (done) done(r);
        return;
      }
      var id = ++workerCallSeq;
      if (done) workerCallbacks[id] = done;
      simWorker.postMessage({
        type: "call", id: id, fn: fnName, args: args || [], knobs: readWorkerKnobs()
      });
    };
  }

  function enableSimWorker() {
    if (!wantWorker || typeof Worker !== "function" || simWorker) return;
    try {
      var w = new Worker("js/sim-worker.js");
      w.onmessage = function (ev) {
        var msg = ev.data;
        if (!msg) return;
        if (msg.type === "ready") {
          workerReady = true;
          workerBusy = false;
          document.body.dataset.simWorker = "active";
          syncWorkerToggleUi();
        } else if (msg.type === "state") {
          workerBusy = false;
          if (msg.seq === workerCallSeq) mergeWorkerState(msg.state, false);
        } else if (msg.type === "callResult") {
          workerBusy = false;
          if (msg.id === workerCallSeq) mergeWorkerState(msg.state, true);
          var cb = workerCallbacks[msg.id];
          if (cb) {
            delete workerCallbacks[msg.id];
            cb(msg.result);
          }
        }
      };
      w.onerror = function () {
        workerReady = false;
        workerBusy = false;
        simWorker = null;
        delete document.body.dataset.simWorker;
        syncWorkerToggleUi();
      };
      simWorker = w;
      wrapWorkerMutatorsOnce();
      w.postMessage({ type: "init", json: Sim.serialize(sim) });
    } catch (e) {
      simWorker = null;
      workerReady = false;
      syncWorkerToggleUi();
    }
  }

  function setWorkerEnabled(on) {
    if (on) {
      wantWorker = true;
      enableSimWorker();
    } else {
      wantWorker = false;
      if (simWorker) {
        try { simWorker.terminate(); } catch (e) { }
      }
      simWorker = null;
      workerReady = false;
      workerBusy = false;
      workerCallbacks = {};
      delete document.body.dataset.simWorker;
      syncWorkerToggleUi();
    }
  }

  /* Canvas size comes from a ResizeObserver, never from the frame loop.
   * Reading clientWidth / clientHeight inside requestAnimationFrame forces a
   * synchronous layout every frame; the observer delivers the size once per
   * change, and devicePixelContentBoxSize (Chrome) gives the exact number of
   * device pixels, so the backing store matches the screen pixel for pixel at
   * any zoom level or fractional devicePixelRatio. */
  var viewW = 0, viewH = 0;        // CSS pixels, kept current by the observer
  var devW = 0, devH = 0;          // device pixels when the browser reports them
  var sizeObserver = null;

  function applySize() {
    if (viewW <= 0 || viewH <= 0) return;
    var cap = 2;                    // never render above 2x, as before
    var r = Math.min(window.devicePixelRatio || 1, cap);
    var w = Math.floor(viewW * r), h = Math.floor(viewH * r);
    // Trust the browser's exact device-pixel size only when it agrees with
    // devicePixelRatio to within snapping error: it differs by a pixel or two
    // on fractional zoom, which is the point, but device emulation can report
    // CSS pixels, and a backing store that small would be drawn blurry.
    if (devW > 0 && devH > 0 &&
        Math.abs(devW - viewW * r) <= 2 && Math.abs(devH - viewH * r) <= 2) {
      w = devW; h = devH;
    }
    dpr = w / viewW;
    if (canvas.width !== w) canvas.width = w;
    if (canvas.height !== h) canvas.height = h;
    if (overlay) {
      if (overlay.width !== w) overlay.width = w;
      if (overlay.height !== h) overlay.height = h;
    }
    if (typeof Render3D !== "undefined" && Render3D.isReady()) {
      Render3D.resize(viewW, viewH, dpr);
    }
  }

  function onObserved(entries) {
    var e = entries[entries.length - 1];
    var cs = e.contentBoxSize && (e.contentBoxSize[0] || e.contentBoxSize);
    viewW = cs ? cs.inlineSize : e.contentRect.width;
    viewH = cs ? cs.blockSize : e.contentRect.height;
    var ds = e.devicePixelContentBoxSize && e.devicePixelContentBoxSize[0];
    devW = ds ? ds.inlineSize : 0;
    devH = ds ? ds.blockSize : 0;
    applySize();
    if (!fitted && viewW > 0) { fitCamera(); fitted = true; }
  }

  // One measured read at boot (the observer fires after first layout and
  // keeps it current from then on); the fallback covers browsers without it.
  function resize() {
    viewW = canvas.clientWidth;
    viewH = canvas.clientHeight;
    devW = devH = 0;
    applySize();
  }

  function observeSize() {
    if (typeof ResizeObserver === "function") {
      sizeObserver = new ResizeObserver(onObserved);
      try {
        sizeObserver.observe(canvas, { box: "device-pixel-content-box" });
      } catch (e) {
        sizeObserver.observe(canvas);
      }
    } else {
      window.addEventListener("resize", resize);
    }
  }

  /* Offline + installable. Registered over https only (and on localhost with
   * ?sw=1, so day-to-day development is never served from a cache), never in
   * the test page, and a failure is silent: the city works without it. */
  function registerServiceWorker() {
    if (!("serviceWorker" in navigator)) return;
    if (location.pathname.indexOf("/test/") !== -1) return;
    var local = location.hostname === "localhost" || location.hostname === "127.0.0.1";
    var optIn = false;
    try { optIn = new URLSearchParams(location.search).get("sw") === "1"; } catch (e) { }
    if (location.protocol !== "https:" && !(local && optIn)) return;
    navigator.serviceWorker.register("sw.js").catch(function () { });
  }

  function sync3dToggleUi(stateText, pressed) {
    var btn = document.getElementById("btn-3d");
    if (!btn) return;
    btn.textContent = stateText;
    btn.setAttribute("aria-pressed", pressed ? "true" : "false");
    btn.classList.toggle("primary", !!pressed);
  }

  function set3dEnabled(on) {
    want3d = !!on;
    if (!want3d) {
      Render.setBackend("canvas2d");
      if (canvas3d) canvas3d.classList.add("hidden");
      if (overlay) overlay.classList.add("hidden");
      delete document.body.dataset.renderer;
      sync3dToggleUi("3D: Off", false);
      return Promise.resolve("canvas2d");
    }
    if (!canvas3d || !overlayCtx || typeof Render3D === "undefined") {
      sync3dToggleUi("3D: Off", false);
      return Promise.resolve("canvas2d");
    }
    if (Render3D.isReady()) {
      canvas3d.classList.remove("hidden");
      overlay.classList.remove("hidden");
      resize();
      Render.setBackend("webgpu", Render3D, overlayCtx);
      document.body.dataset.renderer = Render3D.kind() || "webgpu";
      sync3dToggleUi("3D: On", true);
      return Promise.resolve("webgpu");
    }
    sync3dToggleUi("3D…", false);
    return Render3D.init(canvas3d, viewW, viewH, dpr).then(function (kind) {
      if (!kind || !want3d) {
        sync3dToggleUi("3D: Off", false);
        return "canvas2d";
      }
      canvas3d.classList.remove("hidden");
      overlay.classList.remove("hidden");
      resize();
      Render.setBackend("webgpu", Render3D, overlayCtx);
      document.body.dataset.renderer = kind;
      sync3dToggleUi("3D: On", true);
      return "webgpu";
    });
  }

  // Backend choice: Canvas2D unless the visitor opted in and the 3D layer
  // came up. Any failure leaves Canvas2D running, so this never blocks boot.
  function enable3d() {
    if (!want3d) return;
    set3dEnabled(true);
  }

  function fitCamera() {
    var b = FB.bounds;
    // project world corners at zoom 1, offset 0
    var pts = [
      [(b.x0 - b.y0) * Render.TW, (b.x0 + b.y0) * Render.TH],
      [(b.x1 - b.y0) * Render.TW, (b.x1 + b.y0) * Render.TH],
      [(b.x1 - b.y1) * Render.TW, (b.x1 + b.y1) * Render.TH],
      [(b.x0 - b.y1) * Render.TW, (b.x0 + b.y1) * Render.TH]
    ];
    var x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
    pts.forEach(function (p) {
      x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]);
      y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]);
    });
    var cw = viewW, ch = viewH;
    var pad = 60;
    var z = Math.min((cw - pad) / (x1 - x0), (ch - pad) / (y1 - y0));
    cam.zoom = Math.max(ZOOM_MIN, Math.min(z, ZOOM_FIT_MAX));
    cam.ox = cw / 2 - (x0 + x1) / 2 * cam.zoom;
    cam.oy = ch / 2 - (y0 + y1) / 2 * cam.zoom - 20;
  }

  // The city can never be lost: invert the projection for the screen
  // center and clamp that world point into the (slightly padded) world
  // rectangle. The ground occupies exactly the world rect, so whatever
  // pan or zoom did, there is always city under the screen center.
  function clampCamera() {
    var b = FB.bounds, z = cam.zoom;
    var cx = viewW / 2, cy = viewH / 2;
    var A = (cx - cam.ox) / (Render.TW * z); // = wx - wy
    var B = (cy - cam.oy) / (Render.TH * z); // = wx + wy
    var wx = (A + B) / 2, wy = (B - A) / 2;
    var px = (b.x1 - b.x0) * 0.1, py = (b.y1 - b.y0) * 0.1;
    var kx = Math.min(Math.max(wx, b.x0 + px), b.x1 - px);
    var ky = Math.min(Math.max(wy, b.y0 + py), b.y1 - py);
    if (kx !== wx || ky !== wy) {
      cam.ox = cx - (kx - ky) * Render.TW * z;
      cam.oy = cy - (kx + ky) * Render.TH * z;
    }
  }

  function focusOn(id, zoom) {
    var b = FB.byId[id];
    if (!b) return;
    var wx = b.x + b.w / 2, wy = b.y + b.d / 2, wz = (b.h || 0) / 2;
    var z = zoom || 1.3;
    cam.target = {
      zoom: z,
      ox: viewW / 2 - (wx - wy) * Render.TW * z,
      oy: viewH / 2 -
        ((wx + wy) * Render.TH - wz * Render.TZ) * z
    };
  }

  // ---- input -----------------------------------------------------------

  canvas.addEventListener("mousedown", function (e) {
    dragging = true; dragMoved = false;
    lastX = e.clientX; lastY = e.clientY;
  });
  window.addEventListener("mouseup", function () { dragging = false; });
  window.addEventListener("mousemove", function (e) {
    if (dragging) {
      var dx = e.clientX - lastX, dy = e.clientY - lastY;
      if (Math.abs(dx) + Math.abs(dy) > 3) dragMoved = true;
      cam.ox += dx; cam.oy += dy;
      cam.target = null;
      lastX = e.clientX; lastY = e.clientY;
    } else {
      var r = canvas.getBoundingClientRect();
      hoverId = Render.pick(cam, e.clientX - r.left, e.clientY - r.top, sim);
      canvas.style.cursor = hoverId ? "pointer" : "grab";
    }
  });
  canvas.addEventListener("click", function (e) {
    if (dragMoved) return;
    var r = canvas.getBoundingClientRect();
    var id = Render.pick(cam, e.clientX - r.left, e.clientY - r.top, sim);
    if (id) {
      selectedId = id;
      var tw = id === "mvcc" ? Render.getHoveredTower() : null;
      Render.setSelectedTower(tw);
      UI.showBuilding(id, tw);
    } else {
      selectedId = null;
      Render.setSelectedTower(null);
    }
  });
  // camera arithmetic lives in js/camera.js so it can be tested without a
  // canvas or a touchscreen; these wrappers just supply the zoom range
  function zoomAt(mx, my, factor) {
    Camera.zoomAt(cam, mx, my, factor, ZOOM_MIN, ZOOM_MAX);
  }

  canvas.addEventListener("wheel", function (e) {
    e.preventDefault();
    var r = canvas.getBoundingClientRect();
    zoomAt(e.clientX - r.left, e.clientY - r.top, e.deltaY < 0 ? 1.12 : 1 / 1.12);
  }, { passive: false });

  /* Touch: pan and pinch, from a snapshot of every contact at once. The
   * arithmetic — and the reason it is done this way — is in js/camera.js. */
  var gesture = null;
  canvas.addEventListener("touchstart", function (e) {
    gesture = Camera.gestureOf(e.touches);
  }, { passive: true });
  canvas.addEventListener("touchmove", function (e) {
    e.preventDefault();
    var cur = Camera.gestureOf(e.touches);
    // a false return means the contact count changed: re-baseline, commit
    // nothing, so a landing or lifting finger cannot read as a pinch
    Camera.applyGesture(cam, gesture, cur, canvas.getBoundingClientRect(),
      ZOOM_MIN, ZOOM_MAX);
    gesture = cur;
  }, { passive: false });
  function endTouch(e) { gesture = Camera.gestureOf(e.touches); }
  canvas.addEventListener("touchend", endTouch, { passive: true });
  // Without this, an OS-cancelled gesture (a notification, palm rejection)
  // leaves the last positions behind and the next touch jumps.
  canvas.addEventListener("touchcancel", endTouch, { passive: true });

  /* Keyboard selection of buildings. The city is a canvas, so without this
   * every subsystem is reachable only by aiming a mouse at it. Tab/Shift+Tab
   * walk the districts in pipeline order and open each one's panel. */
  var kbIndex = -1;

  function kbOrder() {
    // pipeline order, then the outlying districts
    var order = ["harbor", "yvalve", "lexer", "parser", "blrgen", "security",
                 "met", "cmp", "exec", "btr", "sort", "cache", "pio", "lock",
                 "mvcc", "tra", "gc", "delta", "gbak", "nbackup",
                 "journal", "replicator", "replica"];
    return order.filter(function (id) { return !!FB.byId[id]; });
  }

  function kbSelect(dir) {
    var order = kbOrder();
    kbIndex = (kbIndex + dir + order.length) % order.length;
    var id = order[kbIndex];
    selectedId = id;
    focusOn(id, 1.35);
    UI.showBuilding(id);
    UI.announce(FB.byId[id].name + ", " + FB.byId[id].code + ". " +
      (kbIndex + 1) + " of " + order.length + ".");
  }

  window.addEventListener("keydown", function (e) {
    var tag = (e.target && e.target.tagName) || "";
    if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA" ||
        tag === "BUTTON" || tag === "A") return;

    if (e.key === "Tab") {
      kbSelect(e.shiftKey ? -1 : 1);
      e.preventDefault();
      return;
    }
    if (e.key === "Enter" && selectedId) {
      UI.showBuilding(selectedId);
      e.preventDefault();
      return;
    }
    var step = 40;
    if (e.key === "ArrowLeft") cam.ox += step;
    else if (e.key === "ArrowRight") cam.ox -= step;
    else if (e.key === "ArrowUp") cam.oy += step;
    else if (e.key === "ArrowDown") cam.oy -= step;
    else if (e.key === "+" || e.key === "=" || e.key === "-") {
      // about the screen centre, for the same reason the wheel zooms about
      // the cursor: whatever you were looking at stays where it was
      zoomAt(viewW / 2, viewH / 2,
        e.key === "-" ? 1 / 1.1 : 1.1);
      return;
    } else {
      if (UI.handleKey(e.key)) e.preventDefault();
      return;
    }
    cam.target = null;
  });


  // ---- loop ------------------------------------------------------------

  var last = performance.now();
  var statTick = 0;

  var fitted = false;

  function frame(now) {
    var dt = (now - last) / 1000;
    last = now;

    // no layout reads here: size changes arrive through the ResizeObserver

    var pt0 = devtools ? performance.now() : 0;
    if (workerReady && simWorker) {
      if (!workerBusy) {
        workerBusy = true;
        simWorker.postMessage({
          type: "tick", dt: dt, knobs: readWorkerKnobs(), seq: workerCallSeq
        });
      }
    } else if (!sim.paused) {
      Sim.tick(sim, dt * sim.speed);
    }
    var pt1 = devtools ? performance.now() : 0;

    // camera follows a traced query
    if (sim.tracedQ && !dragging) {
      var tq = sim.tracedQ, tz = 1.5;
      cam.target = {
        zoom: tz,
        ox: viewW / 2 - (tq.x - tq.y) * Render.TW * tz,
        oy: viewH / 2 -
          ((tq.x + tq.y) * Render.TH - 0.35 * Render.TZ) * tz
      };
    }

    if (cam.target) {
      var t = cam.target, k = Math.min(1, dt * 5);
      cam.ox += (t.ox - cam.ox) * k;
      cam.oy += (t.oy - cam.oy) * k;
      cam.zoom += (t.zoom - cam.zoom) * k;
      if (Math.abs(t.ox - cam.ox) < 1 && Math.abs(t.zoom - cam.zoom) < 0.01) {
        cam.target = null;
      }
    }
    if (!cam.target) clampCamera();

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (overlayCtx) overlayCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    Render.draw(ctx, cam, sim, viewW, viewH,
      hoverId, selectedId, now / 1000);
    if (devtools) traceFrame(pt0, pt1, performance.now(), sim);

    statTick += dt;
    if (statTick > 0.25) {
      UI.updateStats(sim);
      updateWhereAmI();
      statTick = 0;
    }
    requestAnimationFrame(frame);
  }

  // close-range orientation: name the building nearest the screen center
  var whereEl = document.getElementById("whereami");

  function updateWhereAmI() {
    if (cam.zoom < WHEREAMI_ZOOM) {
      whereEl.classList.add("hidden");
      return;
    }
    var z = cam.zoom;
    var A = (viewW / 2 - cam.ox) / (Render.TW * z);
    var B = (viewH / 2 - cam.oy) / (Render.TH * z);
    var wx = (A + B) / 2, wy = (B - A) / 2;
    var best = null, bestD = 49; // within 7 world units
    FB.buildings.forEach(function (b) {
      var dx = b.x + b.w / 2 - wx, dy = b.y + b.d / 2 - wy;
      var d = dx * dx + dy * dy;
      if (d < bestD) { bestD = d; best = b; }
    });
    if (best) {
      whereEl.textContent = "You are at: " + best.name + " · " + best.code;
      whereEl.classList.remove("hidden");
    } else {
      whereEl.classList.add("hidden");
    }
  }

  registerServiceWorker();
  window.FBRuntime = {
    set3dEnabled: set3dEnabled,
    is3dEnabled: function () { return Render.getBackend() === "webgpu"; },
    setWorkerEnabled: setWorkerEnabled,
    isWorkerEnabled: function () { return !!(workerReady && simWorker); }
  };
  UI.init(sim, focusOn);
  resize();
  fitCamera();
  fitted = viewW > 0;   // if the canvas was not laid out yet, the observer fits it
  observeSize();
  enable3d();

  // The city is never empty on load: 25 model seconds before the first frame.
  Sim.warm(sim, WARM_SECONDS);

  // deep link: ?warp=45 fast-forwards the simulation 45 seconds at load.
  // parseInt gives NaN for junk and every comparison against NaN is false,
  // so "?warp=soon" and "?warp=-1" both land on the ordinary warm city.
  try {
    var warp = parseInt(new URLSearchParams(location.search).get("warp"), 10);
    if (warp > 0) {
      warp = Math.min(warp, 300);
      for (var wi = 0; wi < warp * 60; wi++) {
        Sim.tick(sim, 1 / 60);
        if (wi % 60 === 59) UI.updateStats(sim); // feed the sparklines
      }
    }
  } catch (e) { }

  enableSimWorker();
  requestAnimationFrame(frame);

  // debug/test hook (not part of the public surface)
  window.FBDebug = {
    cam: cam, clampCamera: clampCamera, fitCamera: fitCamera,
    zoomAt: zoomAt, WARM_SECONDS: WARM_SECONDS,
    ZOOM_MIN: ZOOM_MIN, ZOOM_MAX: ZOOM_MAX,
    isWorkerActive: function () { return !!(workerReady && simWorker); }
  };
})();
