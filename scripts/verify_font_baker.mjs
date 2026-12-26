#!/usr/bin/env node
// Verifies the offline FreeType SDF font baker (tools/bake_font/bake_font.c)
// and the embedded BSDF payload in pkg/render/default_font_data.blood.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");

const BAKER_SRC = path.join(ROOT, "tools", "bake_font", "bake_font.c");
const GENERATED_BLOOD = path.join(ROOT, "pkg", "render", "default_font_data.blood");
const NOTO_SANS_PATH = "/usr/share/fonts/google-noto-vf/NotoSans[wght].ttf";
const DEFAULT_SIZE = "28";
const DEFAULT_SPREAD = "3";

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function parseGeneratedBlood(source) {
  assert.ok(source.startsWith("// @generated"), "default_font_data.blood must start with // @generated");

  const commentMatch = /^\/\/ bsdf-sha256: ([0-9a-f]{64})$/m.exec(source);
  assert.ok(commentMatch, "default_font_data.blood missing // bsdf-sha256 header");

  const constMatch = /pub const render\.DEFAULT_FONT_SDF_SHA256: str = "([0-9a-f]{64})"/.exec(source);
  assert.ok(constMatch, "default_font_data.blood missing DEFAULT_FONT_SDF_SHA256 constant");

  const b64Match = /priv const DEFAULT_FONT_BSDF_B64: str = "([A-Za-z0-9+/=]+)"/.exec(source);
  assert.ok(b64Match, "default_font_data.blood missing DEFAULT_FONT_BSDF_B64 payload");

  const bytes = Buffer.from(b64Match[1], "base64");
  const actualSha = sha256Hex(bytes);

  assert.equal(commentMatch[1], constMatch[1], "header comment SHA-256 must match DEFAULT_FONT_SDF_SHA256");
  assert.equal(actualSha, constMatch[1], "decoded BSDF payload SHA-256 must match DEFAULT_FONT_SDF_SHA256");

  // Validate BSDF v1 binary header invariants.
  assert.ok(bytes.length >= 44, "BSDF payload shorter than 44-byte header");
  assert.equal(bytes.subarray(0, 4).toString("ascii"), "BSDF", "BSDF magic mismatch");
  const version = bytes.readUInt32LE(4);
  const width = bytes.readUInt32LE(8);
  const height = bytes.readUInt32LE(12);
  const spread = bytes.readFloatLE(16);
  const pixelSize = bytes.readFloatLE(20);
  const glyphCount = bytes.readUInt32LE(36);
  const kerningCount = bytes.readUInt32LE(40);
  assert.equal(version, 1, "expected BSDF version 1");
  assert.ok(width > 0 && height > 0, "expected non-zero atlas dimensions");
  assert.ok(Number.isFinite(spread) && spread > 0, "expected positive finite spread");
  assert.ok(Number.isFinite(pixelSize) && pixelSize > 0, "expected positive finite pixel_size");
  assert.equal(glyphCount, 95, "expected 95 ASCII glyphs (32..126)");
  const expectedLen = 44 + glyphCount * 40 + kerningCount * 12 + width * height;
  assert.equal(bytes.length, expectedLen, `BSDF byte length mismatch: ${bytes.length} vs ${expectedLen}`);

  return { bytes, sha256: actualSha, width, height, glyphCount, kerningCount };
}

function toolExists(cmd, args) {
  const res = spawnSync(cmd, args, { encoding: "utf8" });
  return !res.error && res.status === 0;
}

function main() {
  assert.ok(fs.existsSync(BAKER_SRC), `missing baker source: ${BAKER_SRC}`);
  assert.ok(fs.existsSync(GENERATED_BLOOD), `missing generated font data: ${GENERATED_BLOOD}`);

  const generatedSource = fs.readFileSync(GENERATED_BLOOD, "utf8");
  const embedded = parseGeneratedBlood(generatedSource);
  console.log(
    `ok   embedded BSDF verified (${embedded.width}x${embedded.height}, ${embedded.glyphCount} glyphs, ${embedded.bytes.length} bytes, sha256=${embedded.sha256})`,
  );

  if (!toolExists("cc", ["--version"])) {
    console.log("skip native re-bake check: 'cc' not found");
    return;
  }
  const pkgCfg = spawnSync("pkg-config", ["--cflags", "--libs", "freetype2"], { encoding: "utf8" });
  if (pkgCfg.error || pkgCfg.status !== 0) {
    console.log("skip native re-bake check: 'freetype2' pkg-config not found");
    return;
  }
  if (!fs.existsSync(NOTO_SANS_PATH)) {
    console.log(`skip native re-bake check: ${NOTO_SANS_PATH} not found`);
    return;
  }

  const ftFlags = pkgCfg.stdout.trim().split(/\s+/).filter(Boolean);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bloody-bake-font-"));
  try {
    const binPath = path.join(tmpDir, "bake_font");
    const compileArgs = [
      "-std=c11",
      "-O2",
      "-Wall",
      "-Wextra",
      "-Werror",
      BAKER_SRC,
      ...ftFlags,
      "-lm",
      "-o",
      binPath,
    ];
    const comp = spawnSync("cc", compileArgs, { encoding: "utf8" });
    assert.equal(
      comp.status,
      0,
      `failed to compile bake_font.c:\n${comp.stderr || comp.stdout}`,
    );
    console.log("ok   compiled tools/bake_font/bake_font.c with -std=c11 -Wall -Wextra -Werror");

    const out1 = path.join(tmpDir, "noto_run1.bsdf");
    const out2 = path.join(tmpDir, "noto_run2.bsdf");
    const common = ["--input", NOTO_SANS_PATH, "--size", DEFAULT_SIZE, "--spread", DEFAULT_SPREAD];

    const run1 = spawnSync(binPath, [...common, "--out", out1], { encoding: "utf8" });
    assert.equal(run1.status, 0, `bake_font run 1 failed:\n${run1.stderr || run1.stdout}`);

    const run2 = spawnSync(binPath, [...common, "--out", out2], { encoding: "utf8" });
    assert.equal(run2.status, 0, `bake_font run 2 failed:\n${run2.stderr || run2.stdout}`);

    const bytes1 = fs.readFileSync(out1);
    const bytes2 = fs.readFileSync(out2);
    const sha1 = sha256Hex(bytes1);
    const sha2 = sha256Hex(bytes2);

    assert.equal(sha1, sha2, `non-deterministic bake output: run1=${sha1} run2=${sha2}`);
    assert.equal(Buffer.compare(bytes1, bytes2), 0, "run1 and run2 BSDF bytes differ");
    console.log(`ok   deterministic re-bake verified (sha256=${sha1})`);

    assert.equal(
      sha1,
      embedded.sha256,
      `re-baked SHA-256 (${sha1}) does not match golden render.default_font_sdf_bytes() (${embedded.sha256})`,
    );
    assert.equal(Buffer.compare(bytes1, embedded.bytes), 0, "re-baked BSDF bytes differ from default_font_data.blood");
    console.log("ok   re-baked Noto Sans BSDF matches golden render.default_font_sdf_bytes() byte-for-byte");

    const badOut = path.join(tmpDir, "oversized.bsdf");
    const badW = spawnSync(binPath, [...common, "--width", "8193", "--height", "128", "--out", badOut], {
      encoding: "utf8",
    });
    assert.notEqual(badW.status, 0, "expected --width 8193 to fail with non-zero exit code");
    assert.ok(badW.stderr.includes("8192"), `expected max-dim error mentioning 8192, got: ${badW.stderr}`);

    const badH = spawnSync(binPath, [...common, "--width", "128", "--height", "8193", "--out", badOut], {
      encoding: "utf8",
    });
    assert.notEqual(badH.status, 0, "expected --height 8193 to fail with non-zero exit code");
    assert.ok(badH.stderr.includes("8192"), `expected max-dim error mentioning 8192, got: ${badH.stderr}`);
    console.log("ok   rejected oversized atlas dimensions (> 8192)");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

main();
