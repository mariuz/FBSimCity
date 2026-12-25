/**
 * Repository-owned headless CI gate for FBSimCity (Item 34).
 *
 * Runs:
 *   1. /test/index.html unit, accuracy, purity, accessibility & security suite
 *   2. 3D renderer (?renderer=webgpu) instancing, shadows, cache & storage slabs,
 *      and live 2D <-> 3D UI toggle
 *   3. Web Worker simulation (?worker=1), offline Service Worker (?sw=1), and
 *      Content-Security-Policy verification across pages
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const require = createRequire(import.meta.url);

function loadPlaywright() {
  try {
    return require("playwright");
  } catch {
    const fallback = path.resolve(root, "../electric-firebird/node_modules/playwright");
    return require(fallback);
  }
}

const { chromium } = loadPlaywright();

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml"
};

function startServer() {
  const server = http.createServer((req, res) => {
    const rawPath = decodeURIComponent((req.url || "/").split("?")[0]);
    const rel = rawPath.replace(/^\/+/, "");
    let fp = path.resolve(root, rel || "index.html");
    if (!fp.startsWith(root)) {
      res.writeHead(403);
      res.end("Forbidden");
      return;
    }
    if (fs.existsSync(fp) && fs.statSync(fp).isDirectory()) {
      fp = path.join(fp, "index.html");
    }
    if (!fs.existsSync(fp)) {
      res.writeHead(404);
      res.end("Not found");
      return;
    }
    const ext = path.extname(fp).toLowerCase();
    res.writeHead(200, { "Content-Type": MIME[ext] || "application/octet-stream" });
    res.end(fs.readFileSync(fp));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

let failed = false;
function check(name, cond, detail = "") {
  const tag = cond ? "PASS" : "FAIL";
  console.log(`${tag} ${name}${detail ? ` (${detail})` : ""}`);
  if (!cond) failed = true;
}

const server = await startServer();
const base = `http://localhost:${server.address().port}/`;

try {
  // 1. Unit & surface test suite (/test/index.html)
  {
    const browser = await chromium.launch({ headless: true });
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.goto(`${base}test/index.html`, { waitUntil: "networkidle" });
    await page.waitForFunction(() => window.FBTestResults !== undefined, null, { timeout: 60000 });
    const res = await page.evaluate(() => window.FBTestResults);
    check("Unit test suite (/test/index.html)", res.failed === 0 && res.total >= 480, `${res.passed}/${res.total}`);
    if (res.failed > 0) {
      for (const r of res.results.filter((x) => !x.pass)) {
        console.error(`  -> ${r.name}: ${r.detail}`);
      }
    }
    await browser.close();
  }

  // 2. 3D WebGPU/WebGL2 backend + UI toggle
  {
    const browser = await chromium.launch({
      headless: true,
      args: [
        "--enable-unsafe-webgpu",
        "--enable-unsafe-swiftshader",
        "--use-angle=swiftshader",
        "--ignore-gpu-blocklist"
      ]
    });
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    const errs = [];
    page.on("pageerror", (e) => errs.push(e.message));
    await page.goto(`${base}?seed=1&scenario=stuckoit&warp=30&renderer=webgpu`);
    await page.waitForFunction(() => typeof Render3D !== "undefined" && Render3D.isReady(), null, { timeout: 25000 });
    await page.waitForTimeout(500);
    const st = await page.evaluate(() => ({
      backend: Render.getBackend(),
      stats: Render3D.stats()
    }));
    check("3D backend active with boxes, shadows, cache & storage slabs",
      st.backend === "webgpu" && st.stats.boxes > 80 && st.stats.shadows > 10 &&
      st.stats.roofShadows > 0 && st.stats.cacheSlabs >= 16 && st.stats.storageSlabs >= 20,
      JSON.stringify(st.stats));
    await page.click("#btn-3d");
    await page.waitForTimeout(150);
    const afterToggle = await page.evaluate(() => Render.getBackend());
    check("#btn-3d toggles cleanly back to Canvas2D", afterToggle === "canvas2d", afterToggle);
    check("3D E2E had zero page errors", errs.length === 0, errs.join(" | "));
    await browser.close();
  }

  // 3. Web Worker simulation (?worker=1), Service Worker offline reload (?sw=1) & CSP
  {
    const browser = await chromium.launch({ headless: true });
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    const errs = [];
    page.on("pageerror", (e) => errs.push(e.message));
    await page.addInitScript(() => {
      window.__viol = [];
      document.addEventListener("securitypolicyviolation", (e) => {
        window.__viol.push(`${e.violatedDirective} ${e.blockedURI}`);
      });
    });
    await page.goto(`${base}?seed=1&warp=10&worker=1&sw=1`);
    await page.waitForFunction(() => document.body.dataset.simWorker === "active", null, { timeout: 15000 });
    await page.evaluate(() => navigator.serviceWorker.ready);
    const n0 = await page.evaluate(() => Number(document.getElementById("st-next").textContent));
    await page.waitForTimeout(1200);
    const n1 = await page.evaluate(() => Number(document.getElementById("st-next").textContent));
    check("?worker=1 advances simulation off-thread", n1 > n0, `${n0} -> ${n1}`);

    await page.reload();
    await page.waitForTimeout(600);
    await ctx.setOffline(true);
    await page.goto(`${base}?seed=1&sw=1`);
    await page.waitForTimeout(800);
    const offlineOk = await page.evaluate(() => typeof Sim === "object" && document.getElementById("city").width > 0);
    check("Offline Service Worker reload serves city cleanly", offlineOk);
    await ctx.setOffline(false);

    const viol = await page.evaluate(() => window.__viol);
    check("Zero CSP violations and zero page errors", viol.length === 0 && errs.length === 0,
      JSON.stringify({ viol, errs }));
    await browser.close();
  }
} finally {
  server.close();
}

if (failed) {
  console.error("CI GATE: FAILED");
  process.exit(1);
}
console.log("CI GATE: PASSED");
