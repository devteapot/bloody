#!/usr/bin/env node
// Reusable headless Chromium WebGPU smoke runner for Bloody Wasm modules.
// Serves a local HTTP static server for a built `.wasm` and `pkg/platform_wasm/web/` host page,
// launches Chromium with WebGPU flags via `playwright` or `playwright-core`, and asserts:
//   - zero uncaught page errors
//   - zero console errors
//   - canvas dimensions > 0
//   - frame counter advancement
//   - real WebGPU draw and submission progress (draws > 0 || submits > 0 || cmdBytes > 0)
//   - non-blank PNG capture from `canvas.toBlob` inside `BloodyWebHost.onFrame`
// Exits 0 with a clear SKIP message when Playwright is not installed unless `--require` is passed.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const PLATFORM_WEB_DIR = path.join(REPO_ROOT, "pkg", "platform_wasm", "web");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".svg": "image/svg+xml",
};

function parseArgs(argv) {
  let requirePlaywright = false;
  let wasmPath = null;
  let pagePath = null;
  let minFrames = 10;
  let timeoutMs = 20000;
  let executablePath = process.env.CHROMIUM_PATH || null;
  let selfTest = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--require") {
      requirePlaywright = true;
    } else if (arg === "--self-test") {
      selfTest = true;
    } else if (arg === "--wasm" && i + 1 < argv.length) {
      wasmPath = path.resolve(argv[++i]);
    } else if (arg.startsWith("--wasm=")) {
      wasmPath = path.resolve(arg.slice("--wasm=".length));
    } else if (arg === "--page" && i + 1 < argv.length) {
      pagePath = path.resolve(argv[++i]);
    } else if (arg.startsWith("--page=")) {
      pagePath = path.resolve(arg.slice("--page=".length));
    } else if (arg === "--frames" && i + 1 < argv.length) {
      minFrames = Number.parseInt(argv[++i], 10);
    } else if (arg.startsWith("--frames=")) {
      minFrames = Number.parseInt(arg.slice("--frames=".length), 10);
    } else if (arg === "--timeout-ms" && i + 1 < argv.length) {
      timeoutMs = Number.parseInt(argv[++i], 10);
    } else if (arg.startsWith("--timeout-ms=")) {
      timeoutMs = Number.parseInt(arg.slice("--timeout-ms=".length), 10);
    } else if (arg === "--executable-path" && i + 1 < argv.length) {
      executablePath = path.resolve(argv[++i]);
    } else if (arg.startsWith("--executable-path=")) {
      executablePath = path.resolve(arg.slice("--executable-path=".length));
    } else if (arg === "-h" || arg === "--help") {
      console.log(
        [
          "usage: node scripts/verify_browser_webgpu.mjs [--wasm PATH] [--page PATH] [--frames N] [--timeout-ms MS] [--executable-path PATH] [--require] [--self-test]",
          "  --wasm PATH             Built .wasm module to load (default: target/wasm/pong.wasm or builds pong_wasm)",
          "  --page PATH             Optional custom HTML file to serve at /index.html",
          "  --frames N              Minimum frame advancement to assert (default 10)",
          "  --timeout-ms MS         Browser smoke timeout in milliseconds (default 20000)",
          "  --executable-path PATH  Override Chromium executable path (or set CHROMIUM_PATH)",
          "  --require               Fail with exit code 1 instead of skipping when Playwright is unavailable",
          "  --self-test             Verify local static HTTP serving and MIME headers without launching Chromium",
        ].join("\n"),
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!Number.isInteger(minFrames) || minFrames <= 0) {
    throw new Error(`--frames must be a positive integer, got ${minFrames}`);
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`--timeout-ms must be a positive integer, got ${timeoutMs}`);
  }
  return { requirePlaywright, wasmPath, pagePath, minFrames, timeoutMs, executablePath, selfTest };
}

async function resolvePlaywright() {
  const searchRoots = new Set();
  searchRoots.add(process.cwd());
  searchRoots.add(REPO_ROOT);

  if (process.env.NODE_PATH) {
    for (const entry of process.env.NODE_PATH.split(path.delimiter)) {
      if (entry) searchRoots.add(path.resolve(entry));
    }
  }

  const npmRoot = spawnSync("npm", ["root", "-g"], { encoding: "utf8" });
  if (npmRoot.status === 0 && npmRoot.stdout.trim()) {
    searchRoots.add(npmRoot.stdout.trim());
  }

  for (const fallback of [
    path.join(os.homedir(), ".local", "lib", "node_modules"),
    "/usr/local/lib/node_modules",
    "/usr/lib/node_modules",
  ]) {
    if (fs.existsSync(fallback)) searchRoots.add(fallback);
  }

  const candidates = ["playwright", "playwright-core"];
  for (const pkgName of candidates) {
    for (const root of searchRoots) {
      const anchor = path.join(root, "__bloody_resolve__.cjs");
      const req = createRequire(anchor);
      try {
        const resolved = req.resolve(pkgName);
        const mod = await import(pathToFileURL(resolved).href);
        const chromium = mod.chromium || mod.default?.chromium;
        if (chromium) {
          return { pkgName, resolved, chromium };
        }
      } catch {
        // Try next search root or package name.
      }
      // Also check when `root` itself is a node_modules directory.
      const directPkg = path.join(root, pkgName, "package.json");
      if (fs.existsSync(directPkg)) {
        const directReq = createRequire(directPkg);
        try {
          const resolved = directReq.resolve(".");
          const mod = await import(pathToFileURL(resolved).href);
          const chromium = mod.chromium || mod.default?.chromium;
          if (chromium) {
            return { pkgName, resolved, chromium };
          }
        } catch {
          // Keep searching.
        }
      }
    }
  }
  return null;
}

function defaultSmokeHtml() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Bloody Browser WebGPU Smoke</title>
  <style>
    body { margin: 0; background: #090d19; }
    canvas { width: 640px; height: 360px; display: block; }
  </style>
</head>
<body>
  <canvas id="gpu" width="640" height="360"></canvas>
  <script type="module">
    import { createBloodyWebHost } from "/pkg/platform_wasm/web/bloody_webhost.js";
    import { BloodyWebAudio } from "/pkg/platform_wasm/web/bloody_webaudio.js";

    const state = {
      ready: false,
      frames: 0,
      width: 0,
      height: 0,
      draws: 0,
      submits: 0,
      renderPasses: 0,
      cmdBytes: 0,
      capture: {
        done: false,
        isPng: false,
        blobBytes: 0,
        width: 0,
        height: 0,
        nonZeroAlphaPixels: 0,
        nonBlankPixels: 0,
        distinctColors: 0,
        error: null,
      },
      errors: [],
    };
    window.__bloodySmoke = state;
    const canvas = document.getElementById("gpu");
    let capturePending = true;
    let captureInFlight = false;

    function captureCurrentFrame(targetCanvas) {
      capturePending = false;
      captureInFlight = true;
      targetCanvas.toBlob(async (blob) => {
        try {
          if (!blob || blob.size === 0) {
            throw new Error("canvas.toBlob produced an empty PNG blob");
          }
          const header = new Uint8Array(await blob.slice(0, 8).arrayBuffer());
          const pngSig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
          const isPng = header.length === 8 && pngSig.every((byte, idx) => header[idx] === byte);
          if (!isPng) {
            throw new Error("canvas.toBlob did not return a valid PNG header");
          }
          const bitmap = await createImageBitmap(blob);
          try {
            const readback = document.createElement("canvas");
            readback.width = bitmap.width;
            readback.height = bitmap.height;
            const ctx2d = readback.getContext("2d", { willReadFrequently: true });
            if (!ctx2d) {
              throw new Error("2D canvas context unavailable for PNG decode");
            }
            ctx2d.drawImage(bitmap, 0, 0);
            const { data } = ctx2d.getImageData(0, 0, bitmap.width, bitmap.height);
            let nonZeroAlphaPixels = 0;
            let nonBlankPixels = 0;
            const colors = new Set();
            for (let i = 0; i < data.length; i += 4) {
              const r = data[i];
              const g = data[i + 1];
              const b = data[i + 2];
              const a = data[i + 3];
              if (a > 0) {
                nonZeroAlphaPixels += 1;
                if (r !== 0 || g !== 0 || b !== 0) {
                  nonBlankPixels += 1;
                }
              }
              if (colors.size < 16) {
                colors.add((((r << 24) | (g << 16) | (b << 8) | a) >>> 0));
              }
            }
            state.capture = {
              done: true,
              isPng,
              blobBytes: blob.size,
              width: bitmap.width,
              height: bitmap.height,
              nonZeroAlphaPixels,
              nonBlankPixels,
              distinctColors: colors.size,
              error: null,
            };
          } finally {
            if (typeof bitmap.close === "function") bitmap.close();
          }
        } catch (err) {
          const msg = err?.message || String(err);
          state.capture = {
            done: true,
            isPng: false,
            blobBytes: blob ? blob.size : 0,
            width: 0,
            height: 0,
            nonZeroAlphaPixels: 0,
            nonBlankPixels: 0,
            distinctColors: 0,
            error: msg,
          };
          state.errors.push("capture: " + msg);
        } finally {
          captureInFlight = false;
        }
      }, "image/png");
    }

    try {
      const host = await createBloodyWebHost({
        canvas,
        wasm: "/game.wasm",
        gpu: true,
        audio: new BloodyWebAudio(),
        onFrame(activeHost) {
          state.frames += 1;
          state.width = activeHost.canvas.width;
          state.height = activeHost.canvas.height;
          const gpuStats = activeHost.gpu && activeHost.gpu.stats ? activeHost.gpu.stats : null;
          if (gpuStats) {
            state.draws = Number(gpuStats.draws || 0);
            state.submits = Number(gpuStats.submits || 0);
            state.renderPasses = Number(gpuStats.renderPasses || 0);
          }
          if (activeHost.exports && typeof activeHost.exports.cmd_len === "function") {
            state.cmdBytes += activeHost.exports.cmd_len() >>> 0;
          }
          if (
            capturePending &&
            !captureInFlight &&
            activeHost.canvas.width > 0 &&
            activeHost.canvas.height > 0 &&
            state.submits > 0 &&
            (state.draws > 0 || state.renderPasses > 0)
          ) {
            captureCurrentFrame(activeHost.canvas);
          }
        },
        onError(err, phase) {
          state.errors.push(phase + ": " + (err?.message || String(err)));
        },
      });
      state.ready = true;
      state.width = host.canvas.width;
      state.height = host.canvas.height;
    } catch (err) {
      state.errors.push("boot: " + (err?.message || String(err)));
    }
  </script>
</body>
</html>
`;
}

function safeSubpath(baseDir, relPath) {
  const normalized = path.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, "");
  const full = path.resolve(baseDir, normalized);
  if (!full.startsWith(path.resolve(baseDir) + path.sep) && full !== path.resolve(baseDir)) {
    return null;
  }
  return full;
}

function startStaticServer({ wasmPath, pagePath }) {
  const customPageDir = pagePath ? path.dirname(pagePath) : null;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = decodeURIComponent(url.pathname);

    if (pathname === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (pathname === "/" || pathname === "/index.html") {
      const html = pagePath ? fs.readFileSync(pagePath, "utf8") : defaultSmokeHtml();
      res.writeHead(200, { "Content-Type": MIME_TYPES[".html"] });
      res.end(html);
      return;
    }

    if (pathname === "/game.wasm" && wasmPath && fs.existsSync(wasmPath)) {
      res.writeHead(200, { "Content-Type": MIME_TYPES[".wasm"] });
      fs.createReadStream(wasmPath).pipe(res);
      return;
    }

    if (pathname.startsWith("/pkg/platform_wasm/web/")) {
      const rel = pathname.slice("/pkg/platform_wasm/web/".length);
      const target = safeSubpath(PLATFORM_WEB_DIR, rel);
      if (target && fs.existsSync(target) && fs.statSync(target).isFile()) {
        const ext = path.extname(target).toLowerCase();
        res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream" });
        fs.createReadStream(target).pipe(res);
        return;
      }
    }

    if (customPageDir) {
      const rel = pathname.replace(/^\/+/, "");
      const target = safeSubpath(customPageDir, rel);
      if (target && fs.existsSync(target) && fs.statSync(target).isFile()) {
        const ext = path.extname(target).toLowerCase();
        res.writeHead(200, { "Content-Type": MIME_TYPES[ext] || "application/octet-stream" });
        fs.createReadStream(target).pipe(res);
        return;
      }
    }

    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not found");
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function ensureWasmFile(requestedPath) {
  if (requestedPath) {
    if (!fs.existsSync(requestedPath)) {
      throw new Error(`Wasm file not found: ${requestedPath}`);
    }
    return { wasmPath: requestedPath, cleanup: () => {} };
  }
  const existing = path.join(REPO_ROOT, "target", "wasm", "pong.wasm");
  if (fs.existsSync(existing)) {
    return { wasmPath: existing, cleanup: () => {} };
  }
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bloody-browser-wasm-"));
  const outPath = path.join(tempDir, "pong.wasm");
  const res = spawnSync(
    "blood",
    ["build", "pong_wasm", "--release", "--target", "wasm32-unknown-unknown", "--emit", "cdylib", "-o", outPath],
    { cwd: REPO_ROOT, encoding: "utf8" },
  );
  if (res.status !== 0) {
    fs.rmSync(tempDir, { recursive: true, force: true });
    const out = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
    throw new Error(`Failed to build pong_wasm for browser smoke test:\n${out}`);
  }
  return {
    wasmPath: outPath,
    cleanup: () => fs.rmSync(tempDir, { recursive: true, force: true }),
  };
}

function hasRealWebGpuWork(report) {
  return (
    Number(report.submits || 0) > 0 &&
    (Number(report.draws || 0) > 0 || Number(report.renderPasses || 0) > 0) &&
    Number(report.cmdBytes || 0) > 0
  );
}

function hasNonBlankCapture(capture) {
  if (!capture || !capture.done || capture.error || !capture.isPng) {
    return false;
  }
  return (
    Number(capture.blobBytes || 0) > 0 &&
    Number(capture.width || 0) > 0 &&
    Number(capture.height || 0) > 0 &&
    Number(capture.nonZeroAlphaPixels || 0) > 0 &&
    Number(capture.nonBlankPixels || 0) > 0 &&
    Number(capture.distinctColors || 0) >= 2
  );
}

async function runSelfTest() {
  const srv = await startStaticServer({ wasmPath: null, pagePath: null });
  try {
    const rIndex = await fetch(`${srv.baseUrl}/index.html`);
    if (rIndex.status !== 200 || !rIndex.headers.get("content-type")?.includes("text/html")) {
      throw new Error(`Unexpected /index.html response: ${rIndex.status}`);
    }
    const indexBody = await rIndex.text();
    if (!indexBody.includes("state.draws") || !indexBody.includes("state.submits") || !indexBody.includes("state.cmdBytes")) {
      throw new Error("Default smoke page is missing GPU draw/submission instrumentation");
    }
    if (
      !indexBody.includes("toBlob") ||
      !indexBody.includes("createImageBitmap") ||
      !indexBody.includes("getImageData") ||
      !indexBody.includes("state.capture")
    ) {
      throw new Error("Default smoke page is missing onFrame canvas.toBlob capture verification");
    }
    const rFavicon = await fetch(`${srv.baseUrl}/favicon.ico`);
    if (rFavicon.status !== 204) {
      throw new Error(`Expected 204 No Content for /favicon.ico, got ${rFavicon.status}`);
    }
    const rHost = await fetch(`${srv.baseUrl}/pkg/platform_wasm/web/bloody_webhost.js`);
    if (rHost.status !== 200 || !rHost.headers.get("content-type")?.includes("javascript")) {
      throw new Error(`Unexpected bloody_webhost.js response: ${rHost.status}`);
    }
    if (hasRealWebGpuWork({ draws: 0, submits: 0, renderPasses: 0, cmdBytes: 129690 })) {
      throw new Error("hasRealWebGpuWork must reject cmdBytes-only reports with zero submits/draws");
    }
    if (!hasRealWebGpuWork({ draws: 4, submits: 1, renderPasses: 1, cmdBytes: 1024 })) {
      throw new Error("hasRealWebGpuWork must accept reports with submits, draws, and cmdBytes");
    }
    if (
      hasNonBlankCapture({
        done: true,
        isPng: true,
        blobBytes: 256,
        width: 640,
        height: 360,
        nonZeroAlphaPixels: 0,
        nonBlankPixels: 0,
        distinctColors: 1,
        error: null,
      })
    ) {
      throw new Error("hasNonBlankCapture must reject all-transparent captures");
    }
    if (
      hasNonBlankCapture({
        done: true,
        isPng: true,
        blobBytes: 256,
        width: 640,
        height: 360,
        nonZeroAlphaPixels: 230400,
        nonBlankPixels: 0,
        distinctColors: 1,
        error: null,
      })
    ) {
      throw new Error("hasNonBlankCapture must reject uniform opaque-black captures");
    }
    if (
      hasNonBlankCapture({
        done: true,
        isPng: true,
        blobBytes: 256,
        width: 640,
        height: 360,
        nonZeroAlphaPixels: 230400,
        nonBlankPixels: 230400,
        distinctColors: 1,
        error: null,
      })
    ) {
      throw new Error("hasNonBlankCapture must reject uniform non-black clear-color captures");
    }
    if (
      !hasNonBlankCapture({
        done: true,
        isPng: true,
        blobBytes: 4096,
        width: 640,
        height: 360,
        nonZeroAlphaPixels: 230400,
        nonBlankPixels: 8192,
        distinctColors: 4,
        error: null,
      })
    ) {
      throw new Error("hasNonBlankCapture must accept valid non-blank PNG captures");
    }
    console.log(
      "verify_browser_webgpu: self-test OK (static server, /favicon.ico 204, GPU execution gate, onFrame capture gate, MIME headers)",
    );
  } finally {
    await srv.close();
  }
}

async function main() {
  const { requirePlaywright, wasmPath: argWasm, pagePath, minFrames, timeoutMs, executablePath, selfTest } =
    parseArgs(process.argv.slice(2));

  if (selfTest) {
    await runSelfTest();
    return;
  }

  const pw = await resolvePlaywright();
  if (!pw) {
    const msg =
      "playwright/playwright-core not found in local node_modules or NODE_PATH (install playwright or pass --require to fail)";
    if (requirePlaywright) {
      console.error(`verify_browser_webgpu: FAILED (${msg})`);
      process.exit(1);
    }
    console.log(`verify_browser_webgpu: SKIP (${msg})`);
    return;
  }

  const { wasmPath, cleanup } = ensureWasmFile(argWasm);
  const srv = await startStaticServer({ wasmPath, pagePath });
  let browser = null;
  try {
    const launchArgs = [
      "--enable-unsafe-webgpu",
      "--ignore-gpu-blocklist",
      "--enable-gpu-rasterization",
    ];
    if (process.platform === "linux") {
      launchArgs.push(
        "--use-angle=vulkan",
        "--enable-features=Vulkan",
        "--use-vulkan=swiftshader",
        "--enable-unsafe-swiftshader",
        "--disable-vulkan-surface",
      );
    } else {
      launchArgs.push("--use-angle=swiftshader");
    }

    const launchOptions = { headless: true, args: launchArgs };
    if (executablePath) launchOptions.executablePath = executablePath;

    try {
      browser = await pw.chromium.launch(launchOptions);
    } catch (err) {
      const msg = `Chromium failed to launch via ${pw.pkgName}: ${err.message}`;
      if (requirePlaywright) {
        throw new Error(msg);
      }
      console.log(`verify_browser_webgpu: SKIP (${msg})`);
      return;
    }

    const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
    const pageErrors = [];
    const consoleErrors = [];

    page.on("pageerror", (err) => {
      pageErrors.push(err?.message || String(err));
    });
    page.on("console", (msg) => {
      if (msg.type() === "error") {
        consoleErrors.push(msg.text());
      }
    });

    await page.goto(`${srv.baseUrl}/index.html`, { waitUntil: "domcontentloaded", timeout: timeoutMs });

    await page.waitForFunction(
      ({ targetFrames, requireCapture }) => {
        const s = window.__bloodySmoke || window.__bloodyStarter;
        if (!s) return false;
        if (s.errors && s.errors.length > 0) return true;
        if (!Boolean(s.ready) || s.frames < targetFrames) return false;
        if (requireCapture) return Boolean(s.capture && s.capture.done);
        return true;
      },
      { targetFrames: minFrames, requireCapture: !pagePath },
      { timeout: timeoutMs },
    );

    const report = await page.evaluate(() => {
      const canvas = document.querySelector("canvas");
      const s = window.__bloodySmoke || window.__bloodyStarter || {};
      return {
        ready: Boolean(s.ready),
        frames: Number(s.frames || 0),
        draws: Number(s.draws || 0),
        submits: Number(s.submits || 0),
        renderPasses: Number(s.renderPasses || 0),
        cmdBytes: Number(s.cmdBytes || 0),
        capture: s.capture || null,
        errors: Array.isArray(s.errors) ? s.errors : [],
        canvasWidth: canvas ? canvas.width : 0,
        canvasHeight: canvas ? canvas.height : 0,
      };
    });

    if (pageErrors.length > 0) {
      throw new Error(`Uncaught page errors: ${JSON.stringify(pageErrors)}`);
    }
    if (consoleErrors.length > 0) {
      throw new Error(`Console errors: ${JSON.stringify(consoleErrors)}`);
    }
    if (report.errors.length > 0) {
      throw new Error(`Host errors: ${JSON.stringify(report.errors)}`);
    }
    if (!(report.canvasWidth > 0 && report.canvasHeight > 0)) {
      throw new Error(`Expected positive canvas dimensions, got ${report.canvasWidth}x${report.canvasHeight}`);
    }
    if (report.frames < minFrames) {
      throw new Error(`Expected at least ${minFrames} rendered frames, got ${report.frames}`);
    }
    if (!hasRealWebGpuWork(report)) {
      throw new Error(
        `Expected real WebGPU execution (submits > 0, draws or renderPasses > 0, cmdBytes > 0), got draws=${report.draws}, submits=${report.submits}, renderPasses=${report.renderPasses}, cmdBytes=${report.cmdBytes}`,
      );
    }
    if (!pagePath && !hasNonBlankCapture(report.capture)) {
      throw new Error(
        `Expected non-blank PNG capture from onFrame canvas.toBlob, got ${JSON.stringify(report.capture)}`,
      );
    }

    console.log(
      JSON.stringify(
        {
          status: "OK",
          playwright: pw.pkgName,
          wasmPath,
          canvas: `${report.canvasWidth}x${report.canvasHeight}`,
          frames: report.frames,
          draws: report.draws,
          submits: report.submits,
          renderPasses: report.renderPasses,
          cmdBytes: report.cmdBytes,
          capture: report.capture
            ? {
                blobBytes: report.capture.blobBytes,
                size: `${report.capture.width}x${report.capture.height}`,
                nonZeroAlphaPixels: report.capture.nonZeroAlphaPixels,
                nonBlankPixels: report.capture.nonBlankPixels,
                distinctColors: report.capture.distinctColors,
              }
            : null,
          pageErrors: 0,
          consoleErrors: 0,
        },
        null,
        2,
      ),
    );
  } finally {
    if (browser) await browser.close();
    await srv.close();
    cleanup();
  }
}

main().catch((err) => {
  console.error(`verify_browser_webgpu: FAILED: ${err.message}`);
  process.exit(1);
});
