#!/usr/bin/env node
// Verifies a real native desktop launch under Xvfb (`xvfb-run` or direct `Xvfb`) on Linux:
//   1. Normal windowed launch + presentation (640x480) with zero SIGABRT and wgpu_errors=0
//   2. Live X11 window resize (640x480 -> 700x510) verifying swapchain reconfiguration
//   3. Oversized startup (--width 8193 --height 64) asserting clean non-abort error exit
// Exits 0 with a clear SKIP message when neither `xvfb-run` nor `Xvfb` is available unless `--require` is set.

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const X11_RESIZE_PYTHON = `
import ctypes, os, sys, time

display_name = os.environ.get("DISPLAY")
if not display_name:
    print("NO_DISPLAY", flush=True)
    sys.exit(2)

target_w = int(sys.argv[1])
target_h = int(sys.argv[2])
deadline = time.monotonic() + float(sys.argv[3])

lib = None
for name in ("libX11.so.6", "libX11.so"):
    try:
        lib = ctypes.CDLL(name)
        break
    except OSError:
        continue

if lib is None:
    print("NO_LIBX11", flush=True)
    sys.exit(3)

c_void_p = ctypes.c_void_p
c_ulong = ctypes.c_ulong
c_uint = ctypes.c_uint
c_int = ctypes.c_int

lib.XOpenDisplay.argtypes = [ctypes.c_char_p]
lib.XOpenDisplay.restype = c_void_p
lib.XDefaultRootWindow.argtypes = [c_void_p]
lib.XDefaultRootWindow.restype = c_ulong
lib.XQueryTree.argtypes = [c_void_p, c_ulong, ctypes.POINTER(c_ulong), ctypes.POINTER(c_ulong), ctypes.POINTER(ctypes.POINTER(c_ulong)), ctypes.POINTER(c_uint)]
lib.XQueryTree.restype = c_int
lib.XGetGeometry.argtypes = [c_void_p, c_ulong, ctypes.POINTER(c_ulong), ctypes.POINTER(c_int), ctypes.POINTER(c_int), ctypes.POINTER(c_uint), ctypes.POINTER(c_uint), ctypes.POINTER(c_uint), ctypes.POINTER(c_uint)]
lib.XGetGeometry.restype = c_int
lib.XResizeWindow.argtypes = [c_void_p, c_ulong, c_uint, c_uint]
lib.XResizeWindow.restype = c_int
lib.XSync.argtypes = [c_void_p, c_int]
lib.XSync.restype = c_int
lib.XFree.argtypes = [c_void_p]
lib.XFree.restype = c_int
lib.XCloseDisplay.argtypes = [c_void_p]
lib.XCloseDisplay.restype = c_int

dpy = lib.XOpenDisplay(display_name.encode("utf-8"))
if not dpy:
    print("OPEN_DISPLAY_FAILED", flush=True)
    sys.exit(4)

try:
    root = lib.XDefaultRootWindow(dpy)
    resized_win = 0
    while time.monotonic() < deadline:
        r_out = c_ulong(0)
        p_out = c_ulong(0)
        children = ctypes.POINTER(c_ulong)()
        nchildren = c_uint(0)
        ok = lib.XQueryTree(dpy, root, ctypes.byref(r_out), ctypes.byref(p_out), ctypes.byref(children), ctypes.byref(nchildren))
        if ok and nchildren.value > 0:
            try:
                for i in range(nchildren.value):
                    win = children[i]
                    gr = c_ulong(0)
                    gx, gy = c_int(0), c_int(0)
                    gw, gh, gbw, gdepth = c_uint(0), c_uint(0), c_uint(0), c_uint(0)
                    if lib.XGetGeometry(dpy, win, ctypes.byref(gr), ctypes.byref(gx), ctypes.byref(gy), ctypes.byref(gw), ctypes.byref(gh), ctypes.byref(gbw), ctypes.byref(gdepth)):
                        if gw.value >= 100 and gh.value >= 100:
                            lib.XResizeWindow(dpy, win, target_w, target_h)
                            lib.XSync(dpy, 0)
                            resized_win = win
                            break
            finally:
                if children:
                    lib.XFree(children)
        if resized_win:
            print(f"RESIZED {target_w}x{target_h}", flush=True)
            sys.exit(0)
        time.sleep(0.02)
    print("WINDOW_NOT_FOUND", flush=True)
    sys.exit(5)
finally:
    lib.XCloseDisplay(dpy)
`;

function parseArgs(argv) {
  let requireXvfb = false;
  let mode = "starter";
  let frames = 12;
  let timeoutMs = 30000;
  let customBin = null;
  let resizeChild = false;
  let childCwd = REPO_ROOT;
  let targetWidth = 700;
  let targetHeight = 510;
  let expectOversized = false;
  const binArgs = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      binArgs.push(...argv.slice(i + 1));
      break;
    } else if (arg === "--require") {
      requireXvfb = true;
    } else if (arg === "--_resize-child") {
      resizeChild = true;
    } else if (arg === "--expect-oversized") {
      expectOversized = true;
    } else if (arg === "--target-width" && i + 1 < argv.length) {
      targetWidth = Number.parseInt(argv[++i], 10);
    } else if (arg === "--target-height" && i + 1 < argv.length) {
      targetHeight = Number.parseInt(argv[++i], 10);
    } else if (arg === "--cwd" && i + 1 < argv.length) {
      childCwd = path.resolve(argv[++i]);
    } else if (arg === "--mode" && i + 1 < argv.length) {
      mode = argv[++i];
    } else if (arg.startsWith("--mode=")) {
      mode = arg.slice("--mode=".length);
    } else if (arg === "--bin" && i + 1 < argv.length) {
      if (!resizeChild) mode = "bin";
      customBin = path.resolve(argv[++i]);
    } else if (arg.startsWith("--bin=")) {
      if (!resizeChild) mode = "bin";
      customBin = path.resolve(arg.slice("--bin=".length));
    } else if (arg === "--frames" && i + 1 < argv.length) {
      frames = Number.parseInt(argv[++i], 10);
    } else if (arg.startsWith("--frames=")) {
      frames = Number.parseInt(arg.slice("--frames=".length), 10);
    } else if (arg === "--timeout-ms" && i + 1 < argv.length) {
      timeoutMs = Number.parseInt(argv[++i], 10);
    } else if (arg.startsWith("--timeout-ms=")) {
      timeoutMs = Number.parseInt(arg.slice("--timeout-ms=".length), 10);
    } else if (arg === "-h" || arg === "--help") {
      console.log(
        [
          "usage: node scripts/verify_native_xvfb.mjs [--require] [--mode starter|platform-test|bin] [--frames N] [--timeout-ms MS] [--bin PATH -- ARGS...]",
          "  --require            Fail with exit code 1 instead of skipping when neither xvfb-run nor Xvfb is available",
          "  --mode starter       Build templates/starter game_native and verify launch, resize, and oversized startup under Xvfb (default)",
          "  --mode platform-test Run `blood test platform_native` under Xvfb",
          "  --bin PATH           Run an existing native binary under Xvfb (pass arguments after --)",
          "  --frames N           Frames to execute in starter mode (default 12)",
          "  --timeout-ms MS      Subprocess timeout in milliseconds (default 30000)",
        ].join("\n"),
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!Number.isInteger(frames) || frames <= 0) {
    throw new Error(`--frames must be a positive integer, got ${frames}`);
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`--timeout-ms must be a positive integer, got ${timeoutMs}`);
  }
  if (!resizeChild && !["starter", "platform-test", "bin"].includes(mode)) {
    throw new Error(`Invalid --mode '${mode}' (expected starter, platform-test, or bin)`);
  }
  if ((mode === "bin" || resizeChild) && !customBin) {
    throw new Error("--mode bin requires --bin <path>");
  }
  return {
    requireXvfb,
    mode,
    frames,
    timeoutMs,
    customBin,
    binArgs,
    resizeChild,
    childCwd,
    targetWidth,
    targetHeight,
    expectOversized,
  };
}

function findExecutable(name, extraPaths = []) {
  const pathEnv = process.env.PATH || "";
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Keep searching PATH.
    }
  }
  for (const candidate of extraPaths) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Keep searching fallback paths.
    }
  }
  return null;
}

function discoverXvfbTool() {
  const xvfbRun = findExecutable("xvfb-run", ["/usr/bin/xvfb-run", "/usr/local/bin/xvfb-run"]);
  if (xvfbRun) {
    return { kind: "xvfb-run", path: xvfbRun };
  }
  const xvfbBin = findExecutable("Xvfb", ["/usr/bin/Xvfb", "/usr/local/bin/Xvfb", "/usr/X11R6/bin/Xvfb"]);
  if (xvfbBin) {
    return { kind: "xvfb", path: xvfbBin };
  }
  return null;
}

function pickFreeDisplay(start = 99, max = 199) {
  for (let n = start; n <= max; n++) {
    const lockFile = `/tmp/.X${n}-lock`;
    const sockFile = `/tmp/.X11-unix/X${n}`;
    if (!fs.existsSync(lockFile) && !fs.existsSync(sockFile)) {
      return n;
    }
  }
  throw new Error(`No free Xvfb display number found in :${start}..:${max}`);
}

function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function startDirectXvfb(xvfbPath) {
  const displayNum = pickFreeDisplay(99, 199);
  const display = `:${displayNum}`;
  const sockPath = `/tmp/.X11-unix/X${displayNum}`;
  let stderrBuf = "";
  let exited = false;
  let exitCode = null;
  let exitSignal = null;

  const proc = spawn(xvfbPath, [display, "-screen", "0", "1024x768x24", "-nolisten", "tcp", "-noreset"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stderr.on("data", (chunk) => {
    stderrBuf += chunk.toString("utf8");
  });
  proc.once("exit", (code, signal) => {
    exited = true;
    exitCode = code;
    exitSignal = signal;
  });

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (exited) {
      throw new Error(`Xvfb ${display} exited before ready (code=${exitCode}, signal=${exitSignal}): ${stderrBuf.trim()}`);
    }
    if (fs.existsSync(sockPath)) {
      break;
    }
    await sleepMs(25);
  }
  if (!fs.existsSync(sockPath)) {
    try {
      proc.kill("SIGKILL");
    } catch {
      // Ignore cleanup errors.
    }
    throw new Error(`Timed out waiting for Xvfb socket ${sockPath}: ${stderrBuf.trim()}`);
  }

  return {
    display,
    async close() {
      if (exited) return;
      try {
        proc.kill("SIGTERM");
      } catch {
        return;
      }
      const stopDeadline = Date.now() + 1500;
      while (!exited && Date.now() < stopDeadline) {
        await sleepMs(25);
      }
      if (!exited) {
        try {
          proc.kill("SIGKILL");
        } catch {
          // Ignore cleanup errors.
        }
      }
    },
  };
}

function resolveHeadCommit(repoRoot) {
  const res = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git rev-parse HEAD failed: ${(res.stderr || res.stdout || "").trim()}`);
  }
  return res.stdout.trim();
}

function copyTree(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === "target" || entry.name === "package.lock" || entry.name === ".git") continue;
    const src = path.join(srcDir, entry.name);
    const dst = path.join(dstDir, entry.name);
    if (entry.isDirectory()) copyTree(src, dst);
    else if (entry.isFile()) fs.copyFileSync(src, dst);
  }
}

function rewriteGitSources(starterDir, repoUrl, rev) {
  const pkgRoot = path.join(starterDir, "pkg");
  for (const entry of fs.readdirSync(pkgRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifestPath = path.join(pkgRoot, entry.name, "package.blood");
    if (!fs.existsSync(manifestPath)) continue;
    const text = fs.readFileSync(manifestPath, "utf8");
    const updated = text.replace(
      /\.Git\s*\{\s*url:\s*"[^"]+"\s*,\s*rev:\s*"[^"]+"\s*,\s*path:\s*"([^"]+)"\s*\}/g,
      `.Git { url: "${repoUrl}", rev: "${rev}", path: "$1" }`,
    );
    fs.writeFileSync(manifestPath, updated, "utf8");
  }
}

function runOrThrow(cmd, args, cwd, env = {}, timeoutMs = 120000) {
  const res = spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    env: { ...process.env, ...env },
  });
  if (res.error) {
    throw new Error(`Failed to run ${cmd} ${args.join(" ")}: ${res.error.message}`);
  }
  if (res.signal) {
    const out = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
    throw new Error(`${cmd} terminated by signal ${res.signal}:\n${out}`);
  }
  if (res.status !== 0) {
    const out = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
    throw new Error(`${cmd} ${args.join(" ")} failed (exit ${res.status}):\n${out}`);
  }
  return res;
}

function buildX11Env(display = null) {
  const env = { ...process.env };
  // Force X11 under Xvfb so Wayland sessions do not bypass the virtual X server.
  delete env.WAYLAND_DISPLAY;
  if (display) {
    env.DISPLAY = display;
  }
  return env;
}

function execUnderXvfbRaw(xvfbTool, directDisplay, cmd, args, cwd, timeoutMs) {
  if (xvfbTool.kind === "xvfb-run") {
    const xvfbArgs = ["-a", "-s", "-screen 0 1024x768x24", cmd, ...args];
    return spawnSync(xvfbTool.path, xvfbArgs, {
      cwd,
      encoding: "utf8",
      timeout: timeoutMs,
      env: buildX11Env(null),
    });
  }
  return spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    env: buildX11Env(directDisplay),
  });
}

function runUnderXvfb(xvfbTool, directDisplay, cmd, args, cwd, timeoutMs) {
  const res = execUnderXvfbRaw(xvfbTool, directDisplay, cmd, args, cwd, timeoutMs);
  if (res.error) {
    throw new Error(`Xvfb execution failed: ${res.error.message}`);
  }
  if (res.signal) {
    const out = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
    throw new Error(`Desktop launch crashed with signal ${res.signal} (expected exit 0, zero SIGABRT):\n${out}`);
  }
  if (res.status !== 0) {
    const out = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
    throw new Error(`Desktop launch exited with code ${res.status}:\n${out}`);
  }
  return res;
}

function runStarterResizeInCurrentDisplay(binPath, cwd, timeoutMs, targetW = 700, targetH = 510, expectOversized = false) {
  return new Promise((resolve, reject) => {
    const env = buildX11Env(process.env.DISPLAY || null);
    const maxFrames = 24;
    const appArgs = [
      "run",
      "--frames",
      String(maxFrames),
      "--frame-delay-ms",
      "25",
      "--require-window",
      "--width",
      "640",
      "--height",
      "480",
    ];
    const appProc = spawn(binPath, appArgs, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    appProc.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    appProc.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        appProc.kill("SIGKILL");
      } catch {
        // Ignore cleanup errors.
      }
    }, timeoutMs);

    // Issue a live X11 resize from 640x480 to targetWxtargetH using python3 + libX11.so.6 while the window is open.
    const pyBin = findExecutable("python3", ["/usr/bin/python3"]);
    if (!pyBin) {
      clearTimeout(timer);
      try {
        appProc.kill("SIGKILL");
      } catch {
        // Ignore cleanup errors.
      }
      reject(new Error(`Resize test (${targetW}x${targetH}) requires python3 to drive X11 XResizeWindow`));
      return;
    }
    const resizerProc = spawn(pyBin, ["-c", X11_RESIZE_PYTHON, String(targetW), String(targetH), "5.0"], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let resizerOut = "";
    let resizerStatus = null;
    let resizerSignal = null;
    const resizerDone = new Promise((resDone) => {
      resizerProc.once("close", (code, sig) => {
        resizerStatus = code;
        resizerSignal = sig;
        resDone();
      });
      resizerProc.once("error", (err) => {
        resizerOut += `\nRESIZER_SPAWN_ERROR: ${err.message}`;
        resizerStatus = -1;
        resDone();
      });
    });
    resizerProc.stdout.on("data", (d) => {
      resizerOut += d.toString("utf8");
    });
    resizerProc.stderr.on("data", (d) => {
      resizerOut += d.toString("utf8");
    });

    appProc.once("error", (err) => {
      clearTimeout(timer);
      if (resizerStatus === null) {
        try {
          resizerProc.kill("SIGTERM");
        } catch {
          // Ignore cleanup errors.
        }
      }
      reject(new Error(`Resize test (${targetW}x${targetH}) failed to launch binary: ${err.message}`));
    });

    appProc.once("close", async (code, signal) => {
      clearTimeout(timer);
      if (resizerStatus === null) {
        await Promise.race([
          resizerDone,
          new Promise((r) => setTimeout(r, 1000)),
        ]);
      }
      if (resizerStatus === null) {
        try {
          resizerProc.kill("SIGTERM");
        } catch {
          // Ignore cleanup errors.
        }
        await Promise.race([
          resizerDone,
          new Promise((r) => setTimeout(r, 500)),
        ]);
      }
      if (timedOut) {
        reject(new Error(`Resize test (${targetW}x${targetH}) timed out after ${timeoutMs}ms:\n${stdout}\n${stderr}`));
        return;
      }
      if (signal) {
        reject(new Error(`Resize test (${targetW}x${targetH}) crashed with signal ${signal}:\n${stdout}\n${stderr}`));
        return;
      }
      if (code !== 0) {
        reject(new Error(`Resize test (${targetW}x${targetH}) exited with code ${code}:\n${stdout}\n${stderr}`));
        return;
      }
      const trimmedOut = stdout.trim();
      if (!trimmedOut.includes("wgpu_errors=0")) {
        reject(new Error(`Resize test (${targetW}x${targetH}) expected wgpu_errors=0, got:\n${trimmedOut}`));
        return;
      }
      const expectedToken = `RESIZED ${targetW}x${targetH}`;
      const x11Resized = resizerOut.includes(expectedToken);
      if (resizerStatus !== 0 || resizerSignal !== null || !x11Resized) {
        reject(
          new Error(
            `Resize test (${targetW}x${targetH}) failed: X11 resize helper exited with status=${resizerStatus}, signal=${resizerSignal}, out='${resizerOut.trim()}'; app output:\n${trimmedOut}`,
          ),
        );
        return;
      }
      const framesMatch = /frames=(\d+)/.exec(trimmedOut);
      if (!framesMatch || Number.parseInt(framesMatch[1], 10) > maxFrames) {
        reject(
          new Error(
            `Resize test (${targetW}x${targetH}) exceeded frame bound ${maxFrames}, got:\n${trimmedOut}`,
          ),
        );
        return;
      }
      if (!trimmedOut.includes(`size=${targetW}x${targetH}`)) {
        reject(
          new Error(
            `Resize test issued X11 resize to ${targetW}x${targetH}, but app reported:\n${trimmedOut}`,
          ),
        );
        return;
      }
      if (expectOversized) {
        const mf = /resize_failures=(\d+)/.exec(trimmedOut);
        if (!mf || Number.parseInt(mf[1], 10) < 1) {
          reject(
            new Error(
              `Oversized resize test expected resize_failures>=1 after X11 resize to ${targetW}x${targetH}, got:\n${trimmedOut}`,
            ),
          );
          return;
        }
      } else {
        const m = /resizes=(\d+)/.exec(trimmedOut);
        if (!m || Number.parseInt(m[1], 10) < 1) {
          reject(new Error(`Resize test expected resizes>=1 after X11 resize, got:\n${trimmedOut}`));
          return;
        }
      }
      resolve({
        stdout: trimmedOut,
        x11Resized: true,
        target: `${targetW}x${targetH}`,
        resizerStatus,
        resizerNote: resizerOut.trim(),
      });
    });
  });
}

async function runStarterResizeCheck(xvfbTool, directDisplay, binPath, cwd, timeoutMs, targetW = 700, targetH = 510, expectOversized = false) {
  if (xvfbTool.kind === "xvfb-run") {
    const childArgs = [
      __filename,
      "--_resize-child",
      "--bin",
      binPath,
      "--cwd",
      cwd,
      "--timeout-ms",
      String(timeoutMs),
      "--target-width",
      String(targetW),
      "--target-height",
      String(targetH),
    ];
    if (expectOversized) childArgs.push("--expect-oversized");
    const res = runUnderXvfb(xvfbTool, null, process.execPath, childArgs, cwd, timeoutMs + 5000);
    return JSON.parse(res.stdout.trim());
  }
  const prevDisplay = process.env.DISPLAY;
  process.env.DISPLAY = directDisplay;
  try {
    return await runStarterResizeInCurrentDisplay(binPath, cwd, timeoutMs, targetW, targetH, expectOversized);
  } finally {
    if (prevDisplay === undefined) delete process.env.DISPLAY;
    else process.env.DISPLAY = prevDisplay;
  }
}

function runOversizedStartupCheck(xvfbTool, directDisplay, binPath, cwd, timeoutMs) {
  const res = execUnderXvfbRaw(
    xvfbTool,
    directDisplay,
    binPath,
    ["run", "--frames", "4", "--require-window", "--width", "8193", "--height", "64"],
    cwd,
    timeoutMs,
  );
  if (res.error) {
    throw new Error(`Oversized startup test failed to execute: ${res.error.message}`);
  }
  const combined = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
  if (res.signal) {
    throw new Error(
      `Oversized startup (--width 8193 --height 64) crashed with signal ${res.signal} (expected clean non-abort error exit):\n${combined}`,
    );
  }
  if (res.status === 134 || res.status === 139 || res.status === 132 || (typeof res.status === "number" && res.status >= 128)) {
    throw new Error(
      `Oversized startup (--width 8193 --height 64) aborted with signal-derived exit code ${res.status} (expected clean non-abort error exit):\n${combined}`,
    );
  }
  if (res.status === 0) {
    throw new Error(
      `Oversized startup (--width 8193 --height 64) unexpectedly succeeded with exit 0:\n${combined}`,
    );
  }
  return { exitCode: res.status, detail: combined };
}

async function main() {
  const {
    requireXvfb,
    mode,
    frames,
    timeoutMs,
    customBin,
    binArgs,
    resizeChild,
    childCwd,
    targetWidth,
    targetHeight,
    expectOversized,
  } = parseArgs(process.argv.slice(2));

  if (resizeChild) {
    const report = await runStarterResizeInCurrentDisplay(
      customBin,
      childCwd,
      timeoutMs,
      targetWidth,
      targetHeight,
      expectOversized,
    );
    console.log(JSON.stringify(report));
    return;
  }

  if (process.platform !== "linux") {
    const msg = `Xvfb verification applies only to Linux (current platform: ${process.platform})`;
    if (requireXvfb) {
      console.error(`verify_native_xvfb: FAILED (${msg})`);
      process.exit(1);
    }
    console.log(`verify_native_xvfb: SKIP (${msg})`);
    return;
  }

  const xvfbTool = discoverXvfbTool();
  if (!xvfbTool) {
    const msg =
      "neither xvfb-run nor Xvfb found in PATH or /usr/bin (install xvfb or xorg-x11-server-Xvfb; pass --require to fail)";
    if (requireXvfb) {
      console.error(`verify_native_xvfb: FAILED (${msg})`);
      process.exit(1);
    }
    console.log(`verify_native_xvfb: SKIP (${msg})`);
    return;
  }

  let directServer = null;
  if (xvfbTool.kind === "xvfb") {
    directServer = await startDirectXvfb(xvfbTool.path);
  }

  try {
    const directDisplay = directServer ? directServer.display : null;

    if (mode === "platform-test") {
      const res = runUnderXvfb(
        xvfbTool,
        directDisplay,
        "blood",
        ["test", "platform_native"],
        REPO_ROOT,
        Math.max(timeoutMs, 120000),
      );
      console.log(`verify_native_xvfb: OK (mode=platform-test, runner=${xvfbTool.kind}, exit=0)`);
      if (res.stdout.trim()) console.log(res.stdout.trim());
      return;
    }

    if (mode === "bin") {
      const res = runUnderXvfb(xvfbTool, directDisplay, customBin, binArgs, REPO_ROOT, timeoutMs);
      console.log(`verify_native_xvfb: OK (mode=bin, runner=${xvfbTool.kind}, binary=${customBin}, exit=0)`);
      if (res.stdout.trim()) console.log(res.stdout.trim());
      return;
    }

    // mode === "starter": stage a temp copy of templates/starter, build game_native, and run 3 Xvfb checks.
    const starterSrc = path.join(REPO_ROOT, "templates", "starter");
    if (!fs.existsSync(starterSrc)) {
      throw new Error(`Starter template not found at ${starterSrc}`);
    }
    const rev = resolveHeadCommit(REPO_ROOT);
    const repoUrl = pathToFileURL(REPO_ROOT).href;
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bloody-xvfb-native-"));
    try {
      copyTree(starterSrc, tempDir);
      rewriteGitSources(tempDir, repoUrl, rev);
      const localEnv = { BLOOD_PKG_ALLOW_LOCAL: "1" };
      runOrThrow("blood", ["pkg", "lock"], tempDir, localEnv);
      runOrThrow("blood", ["pkg", "fetch"], tempDir, localEnv);
      const binPath = path.join(tempDir, "target", "game_native");
      fs.mkdirSync(path.dirname(binPath), { recursive: true });
      runOrThrow("blood", ["build", "game_native.main", "-o", binPath], tempDir, localEnv);

      // Case 1: Normal windowed launch + presentation (640x480).
      const normalRes = runUnderXvfb(
        xvfbTool,
        directDisplay,
        binPath,
        ["run", "--frames", String(frames), "--require-window", "--width", "640", "--height", "480"],
        tempDir,
        timeoutMs,
      );
      const normalOut = (normalRes.stdout || "").trim();
      if (!normalOut.includes("wgpu_errors=0") || !normalOut.includes("size=640x480")) {
        throw new Error(`Expected wgpu_errors=0 and size=640x480 in normal launch output, got:\n${normalOut}`);
      }

      // Case 2: Live X11 window resize (640x480 -> 700x510).
      const resizeReport = await runStarterResizeCheck(xvfbTool, directDisplay, binPath, tempDir, timeoutMs, 700, 510, false);

      // Case 3: Oversized startup (--width 8193 --height 64) asserts clean non-abort error exit.
      const oversizedReport = runOversizedStartupCheck(xvfbTool, directDisplay, binPath, tempDir, timeoutMs);

      // Case 4: Live X11 oversized resize (640x480 -> 8193x64) asserts bounded clean exit (no SIGABRT, no hang).
      const oversizedResizeReport = await runStarterResizeCheck(
        xvfbTool,
        directDisplay,
        binPath,
        tempDir,
        timeoutMs,
        8193,
        64,
        true,
      );

      console.log(
        JSON.stringify(
          {
            status: "OK",
            mode: "starter",
            runner: xvfbTool.kind,
            display: directDisplay || "xvfb-run -a",
            normal: normalOut,
            resize: resizeReport,
            oversized: oversizedReport,
            oversizedResize: oversizedResizeReport,
          },
          null,
          2,
        ),
      );
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  } finally {
    if (directServer) {
      await directServer.close();
    }
  }
}

main().catch((err) => {
  console.error(`verify_native_xvfb: FAILED: ${err.message}`);
  process.exit(1);
});
