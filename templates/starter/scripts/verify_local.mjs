#!/usr/bin/env node
// Verifies the starter template in an isolated temporary copy with `.Git` dependencies
// pointed at a local Bloody checkout (defaulting to the parent repository when run in-tree).

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const STARTER_ROOT = path.resolve(__dirname, "..");

function parseArgs(argv) {
  let bloodyRoot = path.resolve(STARTER_ROOT, "../..");
  let rev = null;
  let buildNative = false;
  let keepTemp = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--bloody" && i + 1 < argv.length) {
      bloodyRoot = path.resolve(argv[++i]);
    } else if (arg.startsWith("--bloody=")) {
      bloodyRoot = path.resolve(arg.slice("--bloody=".length));
    } else if (arg === "--rev" && i + 1 < argv.length) {
      rev = argv[++i];
    } else if (arg.startsWith("--rev=")) {
      rev = arg.slice("--rev=".length);
    } else if (arg === "--native") {
      buildNative = true;
    } else if (arg === "--keep-temp") {
      keepTemp = true;
    } else if (arg === "-h" || arg === "--help") {
      console.log(
        [
          "usage: node scripts/verify_local.mjs [--bloody <repo>] [--rev <sha>] [--native] [--keep-temp]",
          "  --bloody <repo>  Path to local Bloody checkout (default: ../.. from templates/starter)",
          "  --rev <sha>      Git commit SHA to pin (default: HEAD of --bloody)",
          "  --native         Also build game_native.main and run headless GPU verification",
          "  --keep-temp      Preserve temporary verification directory on disk",
        ].join("\n"),
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { bloodyRoot, rev, buildNative, keepTemp };
}

function resolveCommit(repoRoot, ref = "HEAD") {
  const res = spawnSync("git", ["rev-parse", "--verify", `${ref}^{commit}`], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(`git rev-parse ${ref} failed in ${repoRoot}: ${(res.stderr || res.stdout || "").trim()}`);
  }
  return res.stdout.trim();
}

function isRepoDirty(repoRoot) {
  const res = spawnSync("git", ["status", "--porcelain", "--untracked-files=normal"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(`git status failed in ${repoRoot}: ${(res.stderr || res.stdout || "").trim()}`);
  }
  return res.stdout.trim().length > 0;
}

function copyStarterTree(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === "target" || entry.name === "package.lock" || entry.name === ".git") continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyStarterTree(srcPath, dstPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function rewriteGitSources(starterDir, repoUrl, rev) {
  const pkgRoot = path.join(starterDir, "pkg");
  for (const entry of fs.readdirSync(pkgRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifestPath = path.join(pkgRoot, entry.name, "package.blood");
    if (!fs.existsSync(manifestPath)) continue;
    const before = fs.readFileSync(manifestPath, "utf8");
    const after = before.replace(
      /\.Git\s*\{\s*url:\s*"[^"]+"\s*,\s*rev:\s*"[^"]+"\s*,\s*path:\s*"([^"]+)"\s*\}/g,
      `.Git { url: "${repoUrl}", rev: "${rev}", path: "$1" }`,
    );
    fs.writeFileSync(manifestPath, after, "utf8");
  }
}

function runCmd(cmd, args, cwd, extraEnv = {}) {
  const res = spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, ...extraEnv },
  });
  if (res.error) {
    throw new Error(`Failed to spawn ${cmd} ${args.join(" ")}: ${res.error.message}`);
  }
  if (res.status !== 0) {
    const out = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
    throw new Error(`${cmd} ${args.join(" ")} failed (exit ${res.status}):\n${out}`);
  }
  return (res.stdout || "").trim();
}

async function verifyBuiltWasm(wasmPath, webRuntimeDir) {
  const webhostPath = path.join(webRuntimeDir, "bloody_webhost.js");
  const { REQUIRED_WASM_EXPORTS, validateWasmExports } = await import(pathToFileURL(webhostPath).href);

  const bytes = fs.readFileSync(wasmPath);
  const mod = new WebAssembly.Module(bytes);
  const imports = WebAssembly.Module.imports(mod);
  assert.equal(imports.length, 0, `expected 0 Wasm imports, got ${JSON.stringify(imports)}`);

  const exportNames = new Set(WebAssembly.Module.exports(mod).map((e) => e.name));
  for (const name of REQUIRED_WASM_EXPORTS) {
    assert.ok(exportNames.has(name), `starter.wasm missing required export: ${name}`);
  }

  const instance = new WebAssembly.Instance(mod, {});
  const exp = instance.exports;
  if (typeof exp.__wasm_call_ctors === "function") exp.__wasm_call_ctors();
  validateWasmExports(exp);

  exp.bloody_wasm_canvas_set(800, 600, 1.0);
  assert.equal(exp.init() >>> 0, 1, "init() must return 1");
  assert.equal(typeof exp.swapchain_width, "function", "starter.wasm must export swapchain_width");
  assert.equal(typeof exp.swapchain_height, "function", "starter.wasm must export swapchain_height");
  assert.equal(exp.swapchain_width() >>> 0, 800, "initial swapchain_width must match 800 (not 1280)");
  assert.equal(exp.swapchain_height() >>> 0, 600, "initial swapchain_height must match 600 (not 720)");

  const startX = exp.player_x_milli() | 0;
  // Trigger a latched HID_SPACE (0x2C = 44 -> u32 half 1, bit 12) press on frame 1
  // so game_sim plays live voice ID 1, then report voice 1 ended before frame 2.
  exp.bloody_wasm_hid_set_edges_u32(1, 1 << (44 - 32), 0);

  let sawAudioEvents = false;
  let lastCmdLen = 0;
  for (let i = 1; i <= 10; i++) {
    const tick = exp.step_frame(1.0 / 60.0) >>> 0;
    assert.equal(tick, i, `expected tick ${i}, got ${tick}`);
    assert.equal(exp.swapchain_width() >>> 0, 800, `frame ${i}: expected swapchain_width 800`);
    assert.equal(exp.swapchain_height() >>> 0, 600, `frame ${i}: expected swapchain_height 600`);
    lastCmdLen = exp.cmd_len() >>> 0;
    assert.ok(lastCmdLen > 0, `expected non-empty WebGPU command buffer on frame ${i}`);
    if ((exp.audio_event_len() >>> 0) > 0) sawAudioEvents = true;
    // Clear one-shot press edges after frame 1 and simulate browser WebAudio voice 1 ending.
    if (i === 1) {
      exp.bloody_wasm_hid_set_edges_u32(1, 0, 0);
      exp.bloody_wasm_audio_push_ended_voice(1);
      exp.bloody_wasm_gpu_mark_fence_completed(1, 0);
      exp.bloody_wasm_audio_set_clock(0.512);
    }
  }

  assert.equal(exp.completed_fence_id() >>> 0, 1, "expected synced completed GPU fence ID 1");
  assert.equal(exp.audio_clock_milli() >>> 0, 512, "expected synced audio clock 512 ms");

  // Resize canvas to 500x500 and assert Gpu.Wasm swapchain updates immediately.
  exp.bloody_wasm_canvas_set(500, 500, 1.0);
  for (let i = 11; i <= 15; i++) {
    const tick = exp.step_frame(1.0 / 60.0) >>> 0;
    assert.equal(tick, i, `expected tick ${i}, got ${tick}`);
    assert.equal(exp.swapchain_width() >>> 0, 500, `frame ${i}: expected resized swapchain_width 500`);
    assert.equal(exp.swapchain_height() >>> 0, 500, `frame ${i}: expected resized swapchain_height 500`);
    lastCmdLen = exp.cmd_len() >>> 0;
    assert.ok(lastCmdLen > 0, `expected non-empty WebGPU command buffer on resized frame ${i}`);
  }

  assert.ok(sawAudioEvents, "expected non-empty WebAudio events after latched Space press");
  assert.equal(exp.pulse_count() >>> 0, 1, "expected exactly 1 pulse from latched Space press");
  assert.equal(exp.ended_voice_count() >>> 0, 1, "expected ended voice drain to record live voice 1");
  const endX = exp.player_x_milli() | 0;
  assert.notEqual(startX, endX, "expected player motion over 15 frames");

  return {
    wasmBytes: bytes.length,
    imports: imports.length,
    requiredExports: REQUIRED_WASM_EXPORTS.length,
    swapchainInitial: "800x600",
    swapchainResized: `${exp.swapchain_width() >>> 0}x${exp.swapchain_height() >>> 0}`,
    lastCmdLen,
    pulses: exp.pulse_count() >>> 0,
    endedVoices: exp.ended_voice_count() >>> 0,
  };
}

function syncAndVerifyWebRuntime(bloodyRoot, tempDir, headRev, pinnedRev) {
  const syncScript = path.join(bloodyRoot, "scripts", "sync-wasm-web.mjs");
  const syncedWebDir = path.join(tempDir, "web", "bloody");
  let runtimeSourceRoot = bloodyRoot;
  const extraArgs = ["--consumer", tempDir];

  // Use a clean detached clone whenever the checkout is dirty or pinnedRev differs from HEAD,
  // so browser runtime modules always come from the exact committed revision fetched by Blood.
  if (pinnedRev !== headRev || isRepoDirty(bloodyRoot)) {
    runtimeSourceRoot = path.join(tempDir, ".bloody-pinned-checkout");
    runCmd("git", ["clone", "--no-checkout", "--shared", bloodyRoot, runtimeSourceRoot], tempDir);
    runCmd("git", ["checkout", "--detach", pinnedRev], runtimeSourceRoot);
  }

  runCmd(
    process.execPath,
    [syncScript, "--bloody", runtimeSourceRoot, "--out", syncedWebDir, ...extraArgs],
    tempDir,
  );
  runCmd(
    process.execPath,
    [syncScript, "--bloody", runtimeSourceRoot, "--out", syncedWebDir, ...extraArgs, "--verify"],
    tempDir,
  );

  const manifestPath = path.join(syncedWebDir, "bloody-web-manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  assert.equal(manifest.source_rev, pinnedRev, "manifest source_rev must match pinned Bloody revision");
  assert.equal(Object.keys(manifest.files).length, 5, "manifest must list all 5 browser runtime modules");

  return {
    syncedWebDir,
    summary: {
      sourceRev: manifest.source_rev.slice(0, 12),
      dirty: manifest.dirty,
      files: Object.keys(manifest.files).length,
      consumerChecked: true,
    },
  };
}

async function main() {
  const { bloodyRoot, rev: argRev, buildNative, keepTemp } = parseArgs(process.argv.slice(2));
  const headRev = resolveCommit(bloodyRoot, "HEAD");
  const rev = argRev ? resolveCommit(bloodyRoot, argRev) : headRev;
  const repoUrl = pathToFileURL(bloodyRoot).href;

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bloody-starter-verify-"));
  try {
    copyStarterTree(STARTER_ROOT, tempDir);
    rewriteGitSources(tempDir, repoUrl, rev);

    const { syncedWebDir, summary: webSyncSummary } = syncAndVerifyWebRuntime(
      bloodyRoot,
      tempDir,
      headRev,
      rev,
    );

    const localEnv = { BLOOD_PKG_ALLOW_LOCAL: "1" };
    runCmd("blood", ["pkg", "lock"], tempDir, localEnv);
    runCmd("blood", ["pkg", "fetch"], tempDir, localEnv);
    runCmd("blood", ["check"], tempDir, localEnv);
    runCmd("blood", ["test", "game_sim"], tempDir, localEnv);

    const wasmOut = path.join(tempDir, "target", "starter.wasm");
    fs.mkdirSync(path.dirname(wasmOut), { recursive: true });
    runCmd(
      "blood",
      ["build", "game_wasm", "--release", "--target", "wasm32-unknown-unknown", "--emit", "cdylib", "-o", wasmOut],
      tempDir,
      localEnv,
    );
    const wasmSummary = await verifyBuiltWasm(wasmOut, syncedWebDir);

    let nativeSummary = null;
    if (buildNative) {
      const nativeOut = path.join(tempDir, "target", "game_native");
      runCmd("blood", ["build", "game_native.main", "-o", nativeOut], tempDir, localEnv);
      nativeSummary = runCmd(nativeOut, ["headless", "-", "20"], tempDir);
    }

    console.log(
      JSON.stringify(
        {
          status: "OK",
          rev: rev.slice(0, 12),
          webSync: webSyncSummary,
          wasm: wasmSummary,
          native: nativeSummary,
        },
        null,
        2,
      ),
    );
  } finally {
    if (!keepTemp) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } else {
      console.error(`Preserved temp directory: ${tempDir}`);
    }
  }
}

main().catch((err) => {
  console.error(`starter verify_local: FAILED: ${err.message}`);
  process.exit(1);
});
