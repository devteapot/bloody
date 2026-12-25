#!/usr/bin/env node
// Repository policy gate for Bloody:
//   Rule 1: Ban std.sys.* in non-test code of domain packages under pkg/.
//   Rule 2: Every pkg/*/package.blood must declare caps or ffi.
//   Rule 3: No package in pkg/ may depend on studio.
//   Rule 4: Wasm dependency closures may contain no FFI package except platform_wasm.
//   Cap:    Non-generated .blood files stay at or below 2,500 lines (tracked files may not grow).
//   Lint:   Per-rule counts from `blood lint --format=json pkg/ games/` may not increase.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT = path.resolve(__dirname, "..");
const DEFAULT_BASELINE_PATH = path.join(__dirname, "policy_baseline.json");

const GENERATED_MARKER_RE = /@generated|Code generated|AUTO-GENERATED|DO NOT EDIT/i;
const TEST_FILE_RE = /(?:^|\/)(?:tests?\.blood|.+_tests?\.blood)$/;

function tokenizeManifest(source) {
  const tokens = [];
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i];
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < n && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      let depth = 1;
      while (i < n && depth > 0) {
        if (source[i] === "/" && source[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (source[i] === "*" && source[i + 1] === "/") {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      continue;
    }
    if (ch === '"') {
      let value = "";
      i++;
      while (i < n && source[i] !== '"') {
        if (source[i] === "\\" && i + 1 < n) {
          value += source[i + 1];
          i += 2;
        } else {
          value += source[i];
          i++;
        }
      }
      if (i < n) i++;
      tokens.push({ type: "string", value });
      continue;
    }
    if (
      ch === "{" ||
      ch === "}" ||
      ch === "[" ||
      ch === "]" ||
      ch === ":" ||
      ch === "," ||
      ch === "."
    ) {
      tokens.push({ type: "punct", value: ch });
      i++;
      continue;
    }
    if (/[A-Za-z0-9_-]/.test(ch)) {
      let start = i;
      while (i < n && /[A-Za-z0-9_-]/.test(source[i])) i++;
      tokens.push({ type: "ident", value: source.slice(start, i) });
      continue;
    }
    i++;
  }
  return tokens;
}

function parseDepObject(tokens, idx) {
  // Expects tokens[idx] to be '{' after `Dep`.
  let i = idx + 1;
  let depth = 1;
  let name = null;
  let allowFfi = false;
  let isExternal = false;
  while (i < tokens.length && depth > 0) {
    const tok = tokens[i];
    if (tok.type === "punct" && (tok.value === "{" || tok.value === "[")) {
      depth++;
      i++;
      continue;
    }
    if (tok.type === "punct" && (tok.value === "}" || tok.value === "]")) {
      depth--;
      i++;
      continue;
    }
    if (depth === 1 && tok.type === "ident" && tokens[i + 1]?.value === ":") {
      const key = tok.value;
      const val = tokens[i + 2];
      if (key === "name" && val?.type === "string") {
        name = val.value;
        i += 3;
        continue;
      }
      if (key === "allow_ffi" && val?.type === "ident") {
        allowFfi = val.value === "true";
        i += 3;
        continue;
      }
      if (key === "source") {
        isExternal = true;
        i += 2;
        continue;
      }
    }
    i++;
  }
  return { dep: name ? { name, allowFfi, isExternal } : null, next: i };
}

function parseDepsArray(tokens, idx) {
  // Expects tokens[idx] to be '['.
  let i = idx + 1;
  let depth = 1;
  const deps = [];
  while (i < tokens.length && depth > 0) {
    const tok = tokens[i];
    if (depth === 1 && tok.type === "ident" && tok.value === "Dep" && tokens[i + 1]?.value === "{") {
      const parsed = parseDepObject(tokens, i + 1);
      if (parsed.dep) deps.push(parsed.dep);
      i = parsed.next;
      continue;
    }
    if (tok.type === "punct" && (tok.value === "[" || tok.value === "{")) {
      depth++;
    } else if (tok.type === "punct" && (tok.value === "]" || tok.value === "}")) {
      depth--;
    }
    i++;
  }
  return { deps, next: i };
}

function skipValue(tokens, idx) {
  let i = idx;
  if (i >= tokens.length) return i;
  // Consume optional prefix tokens such as `.Some`, `Ffi`, or `.None` before an opener.
  if (tokens[i].type === "punct" && tokens[i].value === ".") {
    i++;
    if (i < tokens.length && tokens[i].type === "ident") i++;
  } else if (tokens[i].type === "ident" || tokens[i].type === "string") {
    i++;
  }
  if (i < tokens.length && tokens[i].type === "punct" && (tokens[i].value === "{" || tokens[i].value === "[")) {
    let depth = 1;
    i++;
    while (i < tokens.length && depth > 0) {
      const v = tokens[i].value;
      if (tokens[i].type === "punct" && (v === "{" || v === "[")) depth++;
      else if (tokens[i].type === "punct" && (v === "}" || v === "]")) depth--;
      i++;
    }
  }
  return i;
}

export function parsePackageManifest(source, manifestPath) {
  const tokens = tokenizeManifest(source);
  let i = 0;
  while (i < tokens.length && !(tokens[i].type === "ident" && tokens[i].value === "Package")) {
    i++;
  }
  if (i >= tokens.length || tokens[i + 1]?.value !== "{") {
    throw new Error(`Invalid package manifest (missing Package { ... }): ${manifestPath}`);
  }
  i += 2; // Past `Package {`

  let name = null;
  let entry = null;
  let hasCaps = false;
  let hasFfi = false;
  let deps = [];
  let testDeps = [];

  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok.type === "punct" && tok.value === "}") break;
    if (tok.type === "punct" && tok.value === ",") {
      i++;
      continue;
    }
    if (tok.type === "ident" && tokens[i + 1]?.value === ":") {
      const key = tok.value;
      const valIdx = i + 2;
      if (key === "name" && tokens[valIdx]?.type === "string") {
        name = tokens[valIdx].value;
        i = valIdx + 1;
        continue;
      }
      if (key === "entry" && tokens[valIdx]?.type === "string") {
        entry = tokens[valIdx].value;
        i = valIdx + 1;
        continue;
      }
      if (key === "caps") {
        hasCaps = true;
        i = skipValue(tokens, valIdx);
        continue;
      }
      if (key === "ffi") {
        const isNone =
          tokens[valIdx]?.type === "punct" &&
          tokens[valIdx]?.value === "." &&
          tokens[valIdx + 1]?.type === "ident" &&
          tokens[valIdx + 1]?.value === "None";
        hasFfi = !isNone;
        i = skipValue(tokens, valIdx);
        continue;
      }
      if (key === "deps" && tokens[valIdx]?.value === "[") {
        const parsed = parseDepsArray(tokens, valIdx);
        deps = parsed.deps;
        i = parsed.next;
        continue;
      }
      if (key === "test_deps" && tokens[valIdx]?.value === "[") {
        const parsed = parseDepsArray(tokens, valIdx);
        testDeps = parsed.deps;
        i = parsed.next;
        continue;
      }
      i = skipValue(tokens, valIdx);
      continue;
    }
    i++;
  }

  if (!name) {
    throw new Error(`Manifest missing package name: ${manifestPath}`);
  }
  return { name, entry, hasCaps, hasFfi, deps, testDeps, manifestPath };
}

function isIdentChar(ch) {
  return ch !== undefined && /[A-Za-z0-9_]/.test(ch);
}

// Strips comments, string/char literals, and top-level `test { ... }` / `test "..." { ... }`
// blocks while preserving newlines so line numbers stay exact.
export function stripNonCodeAndTestBlocks(source) {
  const n = source.length;
  const out = [];
  let i = 0;
  let braceDepth = 0;

  function skipCommentOrLiteral(pos) {
    const ch = source[pos];
    if (ch === "/" && source[pos + 1] === "/") {
      let j = pos + 2;
      while (j < n && source[j] !== "\n") j++;
      return j;
    }
    if (ch === "/" && source[pos + 1] === "*") {
      let j = pos + 2;
      let depth = 1;
      while (j < n && depth > 0) {
        if (source[j] === "\n") out.push("\n");
        if (source[j] === "/" && source[j + 1] === "*") {
          depth++;
          j += 2;
        } else if (source[j] === "*" && source[j + 1] === "/") {
          depth--;
          j += 2;
        } else {
          j++;
        }
      }
      return j;
    }
    if (ch === '"') {
      let j = pos + 1;
      while (j < n && source[j] !== '"') {
        if (source[j] === "\n") out.push("\n");
        if (source[j] === "\\" && j + 1 < n) {
          if (source[j + 1] === "\n") out.push("\n");
          j += 2;
        } else {
          j++;
        }
      }
      return j < n ? j + 1 : j;
    }
    if (ch === "'") {
      let j = pos + 1;
      while (j < n && source[j] !== "'" && source[j] !== "\n") {
        if (source[j] === "\\" && j + 1 < n) j += 2;
        else j++;
      }
      return j < n && source[j] === "'" ? j + 1 : pos + 1;
    }
    return -1;
  }

  function skipTestBlock(startBrace) {
    let j = startBrace + 1;
    let depth = 1;
    while (j < n && depth > 0) {
      const c = source[j];
      if (c === "\n") {
        out.push("\n");
        j++;
        continue;
      }
      const next = skipCommentOrLiteral(j);
      if (next !== -1) {
        j = next;
        continue;
      }
      if (c === "{") depth++;
      else if (c === "}") depth--;
      j++;
    }
    return j;
  }

  while (i < n) {
    const ch = source[i];
    if (ch === "\n") {
      out.push("\n");
      i++;
      continue;
    }
    const skipped = skipCommentOrLiteral(i);
    if (skipped !== -1) {
      out.push(" ");
      i = skipped;
      continue;
    }

    if (
      braceDepth === 0 &&
      source.startsWith("test", i) &&
      !isIdentChar(source[i - 1]) &&
      !isIdentChar(source[i + 4])
    ) {
      // Look ahead for `test {` or `test "..." {`.
      let j = i + 4;
      const pendingNewlines = [];
      const consumeWs = () => {
        while (j < n && (source[j] === " " || source[j] === "\t" || source[j] === "\r" || source[j] === "\n")) {
          if (source[j] === "\n") pendingNewlines.push("\n");
          j++;
        }
      };
      consumeWs();
      if (source[j] === '"') {
        j++;
        while (j < n && source[j] !== '"') {
          if (source[j] === "\n") pendingNewlines.push("\n");
          if (source[j] === "\\" && j + 1 < n) j += 2;
          else j++;
        }
        if (j < n) j++;
        consumeWs();
      }
      if (source[j] === "{") {
        for (const nl of pendingNewlines) out.push(nl);
        i = skipTestBlock(j);
        continue;
      }
    }

    if (ch === "{") braceDepth++;
    else if (ch === "}" && braceDepth > 0) braceDepth--;
    out.push(ch);
    i++;
  }

  return out.join("");
}

function walkBloodFiles(dir, relPrefix = "") {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name);
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      results.push(...walkBloodFiles(full, rel));
    } else if (entry.isFile() && entry.name.endsWith(".blood")) {
      results.push({ full, rel });
    }
  }
  return results;
}

function countLines(text) {
  if (text.length === 0) return 0;
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\n") count++;
  }
  return text.endsWith("\n") ? count : count + 1;
}

function isGeneratedBloodFile(text) {
  const head = text.split("\n", 5).join("\n");
  return GENERATED_MARKER_RE.test(head);
}

function runBloodLint(rootDir) {
  const res = spawnSync("blood", ["lint", "--format=json", "pkg/", "games/"], {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.error) {
    throw new Error(`Failed to run blood lint: ${res.error.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(res.stdout);
  } catch (err) {
    const detail = (res.stderr || res.stdout || "").trim().slice(0, 600);
    throw new Error(`blood lint did not return valid JSON (exit ${res.status}): ${detail}`);
  }
  if (!parsed || !Array.isArray(parsed.findings)) {
    throw new Error(`blood lint JSON missing findings array (exit ${res.status})`);
  }
  const counts = {};
  for (const finding of parsed.findings) {
    const rule = finding.rule || "unknown";
    counts[rule] = (counts[rule] || 0) + 1;
  }
  return { counts, total: parsed.findings.length };
}

export function checkPolicy({ rootDir = DEFAULT_ROOT, baseline, lintRunner = runBloodLint }) {
  const violations = [];
  const packages = new Map();
  const pkgByDir = new Map();

  for (const rootName of ["pkg", "games"]) {
    const rootPath = path.join(rootDir, rootName);
    if (!fs.existsSync(rootPath)) continue;
    const dirs = fs
      .readdirSync(rootPath, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
    for (const dirName of dirs) {
      const manifestRel = `${rootName}/${dirName}/package.blood`;
      const manifestFull = path.join(rootDir, manifestRel);
      if (!fs.existsSync(manifestFull)) continue;
      const parsed = parsePackageManifest(fs.readFileSync(manifestFull, "utf8"), manifestRel);
      const record = {
        ...parsed,
        rootName,
        dirRel: `${rootName}/${dirName}`,
        dirFull: path.join(rootPath, dirName),
      };
      packages.set(record.name, record);
      pkgByDir.set(record.dirRel, record);
    }
  }

  const rule1Exceptions = baseline.rule1_std_sys_exceptions || {};
  const rule2Exceptions = baseline.rule2_missing_caps_or_ffi_exceptions || {};

  // Rules 1, 2, 3 over pkg/*
  let pkgCount = 0;
  for (const pkg of packages.values()) {
    if (pkg.rootName !== "pkg") continue;
    pkgCount++;

    // Rule 2: Every pkg/*/package.blood must declare caps or ffi.
    if (!pkg.hasCaps && !pkg.hasFfi && !(pkg.name in rule2Exceptions)) {
      violations.push({
        rule: "rule2_manifest_caps_or_ffi",
        message: `${pkg.manifestPath}: package '${pkg.name}' must declare top-level 'caps' or 'ffi'`,
      });
    }

    // Rule 3: No package in pkg/ may depend on studio.
    for (const [depKind, list] of [
      ["deps", pkg.deps],
      ["test_deps", pkg.testDeps],
    ]) {
      for (const dep of list) {
        if (dep.name === "studio") {
          violations.push({
            rule: "rule3_no_studio_dep",
            message: `${pkg.manifestPath}: package '${pkg.name}' must not depend on 'studio' (${depKind})`,
          });
        }
      }
    }

    // Rule 1: Ban std.sys.* in non-test code of domain packages.
    const rule1Allowed = pkg.name.endsWith("_native") || pkg.name in rule1Exceptions;
    if (!rule1Allowed) {
      const files = walkBloodFiles(pkg.dirFull, pkg.dirRel);
      for (const file of files) {
        if (file.rel.endsWith("/package.blood") || TEST_FILE_RE.test(file.rel)) continue;
        const source = fs.readFileSync(file.full, "utf8");
        const stripped = stripNonCodeAndTestBlocks(source);
        const lines = stripped.split("\n");
        for (let idx = 0; idx < lines.length; idx++) {
          if (/\bstd\.sys\b/.test(lines[idx])) {
            violations.push({
              rule: "rule1_std_sys",
              message: `${file.rel}:${idx + 1}: domain package '${pkg.name}' must not use std.sys in non-test code`,
            });
          }
        }
      }
    }
  }

  // Rule 4: Wasm dependency closures must contain no FFI package except platform_wasm.
  const wasmRoots = baseline.wasm_roots || [];
  for (const rootRel of wasmRoots) {
    const rootPkg = pkgByDir.get(rootRel);
    if (!rootPkg) {
      violations.push({
        rule: "rule4_wasm_no_ffi",
        message: `Configured wasm root '${rootRel}' has no package.blood manifest`,
      });
      continue;
    }
    const visited = new Set([rootPkg.name]);
    const queue = rootPkg.deps.map((dep) => ({ dep, chain: [rootPkg.name, dep.name] }));
    while (queue.length > 0) {
      const { dep, chain } = queue.shift();
      const target = packages.get(dep.name);
      if (dep.name !== "platform_wasm") {
        if (target && target.hasFfi) {
          violations.push({
            rule: "rule4_wasm_no_ffi",
            message: `${rootRel}: wasm dependency closure includes FFI package '${dep.name}' (${chain.join(" -> ")})`,
          });
        } else if (!target && dep.allowFfi) {
          violations.push({
            rule: "rule4_wasm_no_ffi",
            message: `${rootRel}: wasm dependency closure includes external FFI dependency '${dep.name}' (${chain.join(" -> ")})`,
          });
        }
      }
      if (target && !visited.has(target.name)) {
        visited.add(target.name);
        for (const nextDep of target.deps) {
          queue.push({ dep: nextDep, chain: [...chain, nextDep.name] });
        }
      }
    }
  }

  // 2,500-line non-growth cap over all non-generated .blood files under pkg/ and games/.
  const maxLines = baseline.max_lines ?? 2500;
  const maxLineExceptions = baseline.max_lines_exceptions || {};
  let checkedFiles = 0;
  for (const rootName of ["pkg", "games"]) {
    const files = walkBloodFiles(path.join(rootDir, rootName), rootName);
    for (const file of files) {
      if (file.rel.endsWith("/package.blood")) continue;
      const text = fs.readFileSync(file.full, "utf8");
      if (isGeneratedBloodFile(text)) continue;
      checkedFiles++;
      const lines = countLines(text);
      const trackedLimit = maxLineExceptions[file.rel];
      const limit = trackedLimit !== undefined ? trackedLimit : maxLines;
      if (lines > limit) {
        const kind = trackedLimit !== undefined ? `recorded baseline ${trackedLimit}` : `limit ${maxLines}`;
        violations.push({
          rule: "file_line_cap",
          message: `${file.rel}: ${lines} lines exceeds ${kind}`,
        });
      }
    }
  }

  // Lint baseline ratchet.
  let lintTotal = 0;
  if (lintRunner) {
    const lintBaseline = baseline.lint_baseline || {};
    const { counts, total } = lintRunner(rootDir);
    lintTotal = total;
    for (const rule of Object.keys(counts).sort()) {
      const actual = counts[rule];
      const allowed = lintBaseline[rule] ?? 0;
      if (actual > allowed) {
        violations.push({
          rule: "lint_baseline",
          message: `blood lint rule '${rule}' increased to ${actual} (baseline ${allowed})`,
        });
      }
    }
  }

  return {
    violations,
    summary: {
      pkgCount,
      wasmRootCount: wasmRoots.length,
      checkedFiles,
      trackedOversizedFiles: Object.keys(maxLineExceptions).length,
      lintTotal,
    },
  };
}

function writeSynthetic(rootDir, relPath, content) {
  const full = path.join(rootDir, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, "utf8");
}

function assertHasViolation(result, expectedRule, caseName) {
  if (!result.violations.some((v) => v.rule === expectedRule)) {
    throw new Error(
      `Self-test '${caseName}' expected violation '${expectedRule}', got: ${JSON.stringify(result.violations)}`,
    );
  }
}

function assertClean(result, caseName) {
  if (result.violations.length > 0) {
    throw new Error(
      `Self-test '${caseName}' expected 0 violations, got: ${JSON.stringify(result.violations)}`,
    );
  }
}

function runSelfTest() {
  const tempRoot = path.join(DEFAULT_ROOT, "target", `policy-self-test-${process.pid}`);
  fs.rmSync(tempRoot, { recursive: true, force: true });

  const makeBaseRepo = (dir) => {
    writeSynthetic(
      dir,
      "pkg/core/package.blood",
      `Package {\n\tname: "core"\n\tcaps: []\n}\n`,
    );
    writeSynthetic(
      dir,
      "pkg/core/core.blood",
      [
        "namespace core;",
        "// std.sys.Fs in a comment is ignored",
        'pub fn label() -> str { "std.sys.Fs in string is ignored" }',
        'test "inline test allows std.sys" {',
        "\tlet _ = std.sys.Fs.read_text(\"a\")",
        "}",
        "test {",
        "\tlet _ = std.sys.Env.var(\"X\")",
        "}",
        "",
      ].join("\n"),
    );
    writeSynthetic(
      dir,
      "pkg/core/core_tests.blood",
      `namespace core;\nfn helper() { let _ = std.sys.Fs.read_text("x") }\n`,
    );
    writeSynthetic(
      dir,
      "pkg/studio/package.blood",
      `Package {\n\tname: "studio"\n\tentry: "studio.main"\n}\n`,
    );
    writeSynthetic(
      dir,
      "pkg/platform_wasm/package.blood",
      `Package {\n\tname: "platform_wasm"\n\tdeps: [\n\t\tDep { name: "core" }\n\t]\n\tffi: .Some {\n\t\tvalue: Ffi {\n\t\t\tsymbols: ["bridge"]\n\t\t}\n\t}\n}\n`,
    );
    writeSynthetic(
      dir,
      "pkg/wasm_smoke/package.blood",
      `Package {\n\tname: "wasm_smoke"\n\tdeps: [\n\t\tDep { name: "core" }\n\t\tDep { name: "platform_wasm", allow_ffi: true }\n\t]\n\tffi: .Some {\n\t\tvalue: Ffi {\n\t\t\tsymbols: ["smoke"]\n\t\t}\n\t}\n}\n`,
    );
    writeSynthetic(
      dir,
      "games/pong_wasm/package.blood",
      `Package {\n\tname: "pong_wasm"\n\tdeps: [\n\t\tDep { name: "core" }\n\t\tDep { name: "platform_wasm", allow_ffi: true }\n\t]\n\tffi: Ffi {\n\t\tsymbols: ["init"]\n\t}\n}\n`,
    );
    writeSynthetic(dir, "pkg/core/tracked_big.blood", "namespace core;\n" + "// line\n".repeat(14));
  };

  const baseBaseline = () => ({
    max_lines: 10,
    wasm_roots: ["games/pong_wasm", "pkg/wasm_smoke", "pkg/platform_wasm"],
    rule1_std_sys_exceptions: { studio: "Desktop app" },
    rule2_missing_caps_or_ffi_exceptions: { studio: "Entry executable" },
    max_lines_exceptions: { "pkg/core/tracked_big.blood": 15 },
    lint_baseline: { manual_for_else: 2 },
  });

  const cleanLint = () => ({ counts: { manual_for_else: 2 }, total: 2 });

  try {
    // 1. Clean baseline passes (verifying comments, strings, test files, inline test blocks, and platform_wasm).
    const cleanDir = path.join(tempRoot, "clean");
    makeBaseRepo(cleanDir);
    assertClean(checkPolicy({ rootDir: cleanDir, baseline: baseBaseline(), lintRunner: cleanLint }), "clean");

    // 2. Rule 1: std.sys in domain non-test code fails.
    const r1Dir = path.join(tempRoot, "rule1");
    makeBaseRepo(r1Dir);
    writeSynthetic(r1Dir, "pkg/core/leak.blood", `namespace core;\npub fn bad() { let _ = std.sys.Fs.read_text("x") }\n`);
    assertHasViolation(
      checkPolicy({ rootDir: r1Dir, baseline: baseBaseline(), lintRunner: cleanLint }),
      "rule1_std_sys",
      "rule1_std_sys",
    );

    // 3. Rule 2: package missing top-level caps and ffi fails (even if nested Dep has caps or ffi is .None).
    const r2Dir = path.join(tempRoot, "rule2");
    makeBaseRepo(r2Dir);
    writeSynthetic(
      r2Dir,
      "pkg/undeclared/package.blood",
      `Package {\n\tname: "undeclared"\n\tdeps: [\n\t\tDep { name: "core", caps: [.Fs] }\n\t]\n\tffi: .None\n}\n`,
    );
    assertHasViolation(
      checkPolicy({ rootDir: r2Dir, baseline: baseBaseline(), lintRunner: cleanLint }),
      "rule2_manifest_caps_or_ffi",
      "rule2_manifest_caps_or_ffi",
    );

    // 4. Rule 3: pkg/* depending on studio (in deps or test_deps) fails.
    const r3Dir = path.join(tempRoot, "rule3");
    makeBaseRepo(r3Dir);
    writeSynthetic(
      r3Dir,
      "pkg/bad_dep/package.blood",
      `Package {\n\tname: "bad_dep"\n\tcaps: []\n\ttest_deps: [\n\t\tDep { name: "studio" }\n\t]\n}\n`,
    );
    assertHasViolation(
      checkPolicy({ rootDir: r3Dir, baseline: baseBaseline(), lintRunner: cleanLint }),
      "rule3_no_studio_dep",
      "rule3_no_studio_dep",
    );

    // 5. Rule 4: transitive FFI dependency in wasm closure fails.
    const r4Dir = path.join(tempRoot, "rule4");
    makeBaseRepo(r4Dir);
    writeSynthetic(
      r4Dir,
      "pkg/gpu_native/package.blood",
      `Package {\n\tname: "gpu_native"\n\tffi: Ffi { symbols: ["bgn_*"] }\n}\n`,
    );
    writeSynthetic(
      r4Dir,
      "pkg/core/package.blood",
      `Package {\n\tname: "core"\n\tcaps: []\n\tdeps: [\n\t\tDep { name: "gpu_native", allow_ffi: true }\n\t]\n}\n`,
    );
    assertHasViolation(
      checkPolicy({ rootDir: r4Dir, baseline: baseBaseline(), lintRunner: cleanLint }),
      "rule4_wasm_no_ffi",
      "rule4_wasm_no_ffi",
    );

    // 6a. File growth cap: new file over max_lines fails.
    const capNewDir = path.join(tempRoot, "cap_new");
    makeBaseRepo(capNewDir);
    writeSynthetic(capNewDir, "pkg/core/too_big.blood", "namespace core;\n" + "// line\n".repeat(10));
    assertHasViolation(
      checkPolicy({ rootDir: capNewDir, baseline: baseBaseline(), lintRunner: cleanLint }),
      "file_line_cap",
      "file_line_cap_new",
    );

    // 6b. File growth cap: tracked oversized file growing by +1 line fails.
    const capGrowDir = path.join(tempRoot, "cap_grow");
    makeBaseRepo(capGrowDir);
    writeSynthetic(capGrowDir, "pkg/core/tracked_big.blood", "namespace core;\n" + "// line\n".repeat(15));
    assertHasViolation(
      checkPolicy({ rootDir: capGrowDir, baseline: baseBaseline(), lintRunner: cleanLint }),
      "file_line_cap",
      "file_line_cap_growth",
    );

    // 7a. Lint baseline: existing rule increasing by +1 fails.
    assertHasViolation(
      checkPolicy({
        rootDir: cleanDir,
        baseline: baseBaseline(),
        lintRunner: () => ({ counts: { manual_for_else: 3 }, total: 3 }),
      }),
      "lint_baseline",
      "lint_increase",
    );

    // 7b. Lint baseline: new unbaselined rule fails.
    assertHasViolation(
      checkPolicy({
        rootDir: cleanDir,
        baseline: baseBaseline(),
        lintRunner: () => ({ counts: { manual_for_else: 2, unused_local: 1 }, total: 3 }),
      }),
      "lint_baseline",
      "lint_new_rule",
    );

    console.log("policy self-test: 9 cases passed");
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log("usage: node scripts/check_policy.mjs [--self-test]");
    return;
  }
  if (args.includes("--self-test")) {
    runSelfTest();
    return;
  }
  if (args.length > 0) {
    console.error(`policy: unknown argument '${args[0]}'`);
    process.exit(2);
  }

  const baseline = JSON.parse(fs.readFileSync(DEFAULT_BASELINE_PATH, "utf8"));
  const result = checkPolicy({ rootDir: DEFAULT_ROOT, baseline });

  if (result.violations.length > 0) {
    for (const v of result.violations) {
      console.error(`policy[${v.rule}]: ${v.message}`);
    }
    console.error(`policy: FAILED (${result.violations.length} violation(s))`);
    process.exit(1);
  }

  const s = result.summary;
  console.log(
    `policy: OK (${s.pkgCount} pkg manifests, ${s.wasmRootCount} wasm closures, ` +
      `${s.checkedFiles} blood files, ${s.trackedOversizedFiles} tracked oversized files, ` +
      `${s.lintTotal} lint findings within baseline)`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main();
}
