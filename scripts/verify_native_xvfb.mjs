#!/usr/bin/env node
// Verifies a real native desktop launch under `xvfb-run -a` on Linux, checking
// clean startup, frame execution, zero SIGABRT/signal crashes, and exit code 0.
// Exits 0 with a clear SKIP message when `xvfb-run` is unavailable unless `--require` is set.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

function parseArgs(argv) {
  let requireXvfb = false;
  let mode = "starter";
  let frames = 12;
  let timeoutMs = 30000;
  let customBin = null;
  const binArgs = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      binArgs.push(...argv.slice(i + 1));
      break;
    } else if (arg === "--require") {
      requireXvfb = true;
    } else if (arg === "--mode" && i + 1 < argv.length) {
      mode = argv[++i];
    } else if (arg.startsWith("--mode=")) {
      mode = arg.slice("--mode=".length);
    } else if (arg === "--bin" && i + 1 < argv.length) {
      mode = "bin";
      customBin = path.resolve(argv[++i]);
    } else if (arg.startsWith("--bin=")) {
      mode = "bin";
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
          "  --require            Fail with exit code 1 instead of skipping when xvfb-run is unavailable",
          "  --mode starter       Build templates/starter game_native and run windowed frames under Xvfb (default)",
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
  if (!["starter", "platform-test", "bin"].includes(mode)) {
    throw new Error(`Invalid --mode '${mode}' (expected starter, platform-test, or bin)`);
  }
  if (mode === "bin" && !customBin) {
    throw new Error("--mode bin requires --bin <path>");
  }
  return { requireXvfb, mode, frames, timeoutMs, customBin, binArgs };
}

function findExecutable(name) {
  const pathEnv = process.env.PATH || "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Keep searching PATH.
    }
  }
  return null;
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

function runUnderXvfb(xvfbPath, cmd, args, cwd, timeoutMs) {
  const xvfbArgs = ["-a", "-s", "-screen 0 1024x768x24", cmd, ...args];
  const env = { ...process.env };
  // Force X11 under Xvfb so Wayland sessions do not bypass the virtual X server.
  delete env.WAYLAND_DISPLAY;
  const res = spawnSync(xvfbPath, xvfbArgs, {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    env,
  });
  if (res.error) {
    throw new Error(`xvfb-run failed to execute: ${res.error.message}`);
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

function main() {
  const { requireXvfb, mode, frames, timeoutMs, customBin, binArgs } = parseArgs(process.argv.slice(2));

  if (process.platform !== "linux") {
    const msg = `xvfb-run verification applies only to Linux (current platform: ${process.platform})`;
    if (requireXvfb) {
      console.error(`verify_native_xvfb: FAILED (${msg})`);
      process.exit(1);
    }
    console.log(`verify_native_xvfb: SKIP (${msg})`);
    return;
  }

  const xvfbPath = findExecutable("xvfb-run");
  if (!xvfbPath) {
    const msg = "xvfb-run not found in PATH (install xorg-x11-server-Xvfb or xvfb; pass --require to fail)";
    if (requireXvfb) {
      console.error(`verify_native_xvfb: FAILED (${msg})`);
      process.exit(1);
    }
    console.log(`verify_native_xvfb: SKIP (${msg})`);
    return;
  }

  if (mode === "platform-test") {
    const res = runUnderXvfb(xvfbPath, "blood", ["test", "platform_native"], REPO_ROOT, Math.max(timeoutMs, 120000));
    console.log(`verify_native_xvfb: OK (mode=platform-test, exit=0)`);
    if (res.stdout.trim()) console.log(res.stdout.trim());
    return;
  }

  if (mode === "bin") {
    const res = runUnderXvfb(xvfbPath, customBin, binArgs, REPO_ROOT, timeoutMs);
    console.log(`verify_native_xvfb: OK (mode=bin, binary=${customBin}, exit=0)`);
    if (res.stdout.trim()) console.log(res.stdout.trim());
    return;
  }

  // mode === "starter": stage a temp copy of templates/starter, build game_native, and launch windowed under Xvfb.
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

    const res = runUnderXvfb(
      xvfbPath,
      binPath,
      ["run", "--frames", String(frames), "--require-window", "--width", "640", "--height", "480"],
      tempDir,
      timeoutMs,
    );
    const stdout = (res.stdout || "").trim();
    if (!stdout.includes("wgpu_errors=0")) {
      throw new Error(`Expected wgpu_errors=0 in native output, got:\n${stdout}`);
    }
    console.log(`verify_native_xvfb: OK (mode=starter, frames=${frames}, exit=0, detail="${stdout}")`);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

try {
  main();
} catch (err) {
  console.error(`verify_native_xvfb: FAILED: ${err.message}`);
  process.exit(1);
}
