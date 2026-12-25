/* FBSimCity service worker — makes the city installable and usable offline.
 *
 * Scope: same-origin GET requests for the city's own files only. It never
 * touches another origin, and it deliberately leaves /electric-firebird/
 * (the 9 MB WebAssembly engine the machine room loads) alone, so nothing new
 * is fetched and nothing large is stored behind the visitor's back. The city
 * itself still makes no network calls of its own.
 *
 * Strategy: precache the app shell, then stale-while-revalidate: answer from
 * the cache at once and refresh it in the background, so a new release
 * arrives on the next visit. CACHE_VERSION must equal FB.VERSION in
 * js/data.js; the test suite fails if they drift apart.
 */
var CACHE_VERSION = "0.15.0";
var CACHE = "fbsimcity-" + CACHE_VERSION;

var SHELL = [
  "./", "index.html", "lifecycle.html", "engine.html", "manifest.webmanifest",
  "css/style.css", "css/lifecycle.css", "css/engine.css", "js/lifecycle.js",
  "js/data.js", "js/camera.js", "js/sim.js", "js/sim-worker.js",
  "js/render.js", "js/render-webgpu.js",
  "js/ui.js", "js/main.js",
  "icons/icon.svg", "icons/icon-192.png", "icons/icon-512.png"
];

self.addEventListener("install", function (event) {
  event.waitUntil(
    caches.open(CACHE).then(function (c) { return c.addAll(SHELL); })
      .then(function () { return self.skipWaiting(); })
  );
});

self.addEventListener("activate", function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (k) {
        return k.indexOf("fbsimcity-") === 0 && k !== CACHE;
      }).map(function (k) { return caches.delete(k); }));
    }).then(function () { return self.clients.claim(); })
  );
});

function ours(url) {
  if (url.origin !== self.location.origin) return false;
  if (url.pathname.indexOf("/electric-firebird/") !== -1) return false;
  if (url.pathname.indexOf("/test/") !== -1) return false;
  return true;
}

self.addEventListener("fetch", function (event) {
  var req = event.request;
  if (req.method !== "GET") return;
  var url = new URL(req.url);
  if (!ours(url)) return;

  event.respondWith(
    caches.open(CACHE).then(function (cache) {
      return cache.match(req, { ignoreSearch: true }).then(function (hit) {
        var refresh = fetch(req).then(function (res) {
          if (res && res.ok && res.type === "basic") cache.put(req, res.clone());
          return res;
        }).catch(function () { return hit; });
        return hit || refresh;
      });
    })
  );
});
