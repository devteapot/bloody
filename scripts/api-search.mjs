#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const DEFAULT_LIMIT = 20;
const MAX_MAP_BUFFER = 64 * 1024 * 1024;

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function asciiCompare(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

export function extractPackage(entry) {
  const mod = typeof entry.module === "string" ? entry.module : "";
  if (mod.startsWith("pkg/")) {
    return mod.slice(4);
  }
  if (mod.length > 0) {
    return mod;
  }
  const name = typeof entry.name === "string" ? entry.name : "";
  const dot = name.indexOf(".");
  return dot > 0 ? name.slice(0, dot) : "";
}

function normalizePkgFilter(pkg) {
  if (!pkg) return null;
  return pkg.replace(/\/+$/, "").replace(/^pkg\//, "");
}

function kindWeight(kind) {
  switch (kind) {
    case "struct":
    case "enum":
    case "trait":
    case "service":
    case "type":
      return 30;
    case "fn":
    case "const":
    case "layer":
      return 20;
    case "impl":
      return -50;
    case "test":
      return -120;
    default:
      return 0;
  }
}

export function resolveLine(rootDir, entry, fileCache) {
  const relFile = typeof entry.file === "string" ? entry.file : "";
  if (!relFile || !rootDir) return null;

  let lines = fileCache.get(relFile);
  if (lines === undefined) {
    const absPath = path.resolve(rootDir, relFile);
    try {
      lines = fs.readFileSync(absPath, "utf8").split(/\r?\n/);
    } catch {
      lines = null;
    }
    fileCache.set(relFile, lines);
  }
  if (!lines) return null;

  const sig = typeof entry.sig === "string" ? entry.sig.trim() : "";
  const name = typeof entry.name === "string" ? entry.name : "";
  const kind = typeof entry.kind === "string" ? entry.kind : "";
  const shortName = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : name;
  const unqualName = name.includes(".") ? name.slice(name.indexOf(".") + 1) : name;

  const headerPrefix = sig.split(/[(:<{=]/)[0].trim();
  const patterns = [];

  if (headerPrefix.length > 0) {
    const tokens = headerPrefix.split(/\s+/).map(escapeRegExp);
    patterns.push(new RegExp(`^\\s*${tokens.join("\\s+")}(?:\\b|\\(|<|:|\\s|\\{|$)`));
  }

  if (kind && kind !== "impl" && name) {
    const candidates = Array.from(new Set([name, unqualName, shortName].filter(Boolean)));
    const kw = escapeRegExp(kind);
    for (const cand of candidates) {
      patterns.push(
        new RegExp(`^\\s*(?:pub\\s+)?(?:priv\\s+)?(?:linear\\s+)?${kw}\\s+${escapeRegExp(cand)}(?:\\b|\\(|<|:|\\s|\\{|$)`),
      );
    }
  }

  for (const pat of patterns) {
    for (let i = 0; i < lines.length; i++) {
      if (pat.test(lines[i])) {
        return i + 1;
      }
    }
  }

  return null;
}

export function searchSymbols(mapData, query, options = {}) {
  const sigs = Array.isArray(mapData?.sigs) ? mapData.sigs : [];
  const rawQuery = String(query ?? "").trim().toLowerCase();
  const tokens = rawQuery.split(/[\s/]+/).filter(Boolean);
  const pkgFilter = normalizePkgFilter(options.pkg);
  const kindFilter = options.kind ? String(options.kind).trim().toLowerCase() : null;
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : DEFAULT_LIMIT;

  const scored = [];

  for (const entry of sigs) {
    if (!entry || typeof entry.name !== "string") continue;

    const pkg = extractPackage(entry);
    if (pkgFilter) {
      const mod = typeof entry.module === "string" ? entry.module.replace(/\/+$/, "") : "";
      if (pkg !== pkgFilter && mod !== pkgFilter && mod !== `pkg/${pkgFilter}`) {
        continue;
      }
    }

    const kind = typeof entry.kind === "string" ? entry.kind : "";
    if (kindFilter && kind.toLowerCase() !== kindFilter) {
      continue;
    }

    const name = entry.name;
    const nameLower = name.toLowerCase();
    const dotLast = name.lastIndexOf(".");
    const dotFirst = name.indexOf(".");
    const shortLower = (dotLast >= 0 ? name.slice(dotLast + 1) : name).toLowerCase();
    const unqualLower = (dotFirst >= 0 ? name.slice(dotFirst + 1) : name).toLowerCase();
    const pkgLower = pkg.toLowerCase();
    const sig = typeof entry.sig === "string" ? entry.sig : "";
    const sigLower = sig.toLowerCase();
    const doc = typeof entry.doc === "string" ? entry.doc : "";
    const docLower = doc.toLowerCase();
    const file = typeof entry.file === "string" ? entry.file : "";
    const fileLower = file.toLowerCase();

    if (tokens.length > 0) {
      let allMatch = true;
      for (const tok of tokens) {
        if (
          !nameLower.includes(tok) &&
          !pkgLower.includes(tok) &&
          !sigLower.includes(tok) &&
          !docLower.includes(tok) &&
          !fileLower.includes(tok)
        ) {
          allMatch = false;
          break;
        }
      }
      if (!allMatch) continue;
    }

    let score = kindWeight(kind);

    if (rawQuery.length > 0) {
      if (nameLower === rawQuery) score += 1200;
      else if (unqualLower === rawQuery) score += 1100;
      else if (shortLower === rawQuery) score += 1000;
      else if (unqualLower.startsWith(rawQuery) || shortLower.startsWith(rawQuery)) score += 600;
      else if (nameLower.startsWith(rawQuery)) score += 500;
      else if (shortLower.includes(rawQuery) || unqualLower.includes(rawQuery)) score += 320;
      else if (nameLower.includes(rawQuery)) score += 260;

      if (sigLower.includes(rawQuery)) score += 140;
      if (docLower.includes(rawQuery)) score += 80;
    }

    const nameSegments = nameLower.split(/[._]+/).filter(Boolean);
    for (const tok of tokens) {
      if (nameSegments.includes(tok)) {
        score += 150;
      } else if (nameLower.includes(tok)) {
        score += 100;
      }
      if (pkgLower === tok) {
        score += 80;
      } else if (pkgLower.includes(tok)) {
        score += 50;
      }
      if (sigLower.includes(tok)) {
        score += 40;
      }
      if (docLower.includes(tok)) {
        score += 25;
      }
    }

    const callers = typeof entry.callers === "number" ? entry.callers : 0;
    scored.push({
      score,
      package: pkg,
      name,
      kind,
      signature: sig,
      file,
      line: typeof entry.line === "number" ? entry.line : null,
      doc,
      callers,
      _entry: entry,
    });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.callers !== a.callers) return b.callers - a.callers;
    const nameCmp = asciiCompare(a.name, b.name);
    if (nameCmp !== 0) return nameCmp;
    return asciiCompare(a.file, b.file);
  });

  const fileCache = new Map();
  const rootDir = options.rootDir ?? null;
  const results = scored.slice(0, limit).map((item) => {
    const line = item.line !== null ? item.line : resolveLine(rootDir, item._entry, fileCache);
    return {
      package: item.package,
      name: item.name,
      kind: item.kind,
      signature: item.signature,
      file: item.file,
      line,
      doc: item.doc,
      callers: item.callers,
    };
  });

  return {
    query: String(query ?? "").trim(),
    package: pkgFilter,
    total: scored.length,
    results,
  };
}

function resolveRepoRoot() {
  const cwd = process.cwd();
  if (fs.existsSync(path.join(cwd, "pkg"))) {
    return cwd;
  }
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(scriptDir, "..");
}

function resolveMapTarget(rootDir, pkg) {
  if (!pkg) return "pkg/";
  const cleaned = pkg.replace(/\/+$/, "");
  const direct = path.resolve(rootDir, cleaned);
  if (fs.existsSync(direct)) {
    return cleaned;
  }
  const underPkg = path.join("pkg", cleaned);
  if (fs.existsSync(path.resolve(rootDir, underPkg))) {
    return underPkg;
  }
  throw new Error(`unknown package '${pkg}' (expected a directory under pkg/ or workspace root)`);
}

function runBloodMap(rootDir, targetPath) {
  const stdout = execFileSync("blood", ["map", "--sig", "--docs", "--json", targetPath], {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: MAX_MAP_BUFFER,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(stdout);
}

function parseCliArgs(argv) {
  const opts = {
    queryParts: [],
    pkg: null,
    kind: null,
    limit: DEFAULT_LIMIT,
    json: false,
    selfTest: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--self-test") {
      opts.selfTest = true;
    } else if (arg === "--pkg") {
      if (i + 1 >= argv.length) throw new Error("missing value for --pkg");
      opts.pkg = argv[++i];
    } else if (arg.startsWith("--pkg=")) {
      opts.pkg = arg.slice("--pkg=".length);
    } else if (arg === "--kind") {
      if (i + 1 >= argv.length) throw new Error("missing value for --kind");
      opts.kind = argv[++i];
    } else if (arg.startsWith("--kind=")) {
      opts.kind = arg.slice("--kind=".length);
    } else if (arg === "--limit") {
      if (i + 1 >= argv.length) throw new Error("missing value for --limit");
      opts.limit = parseLimit(argv[++i]);
    } else if (arg.startsWith("--limit=")) {
      opts.limit = parseLimit(arg.slice("--limit=".length));
    } else if (arg === "--") {
      opts.queryParts.push(...argv.slice(i + 1));
      break;
    } else if (arg.startsWith("-")) {
      throw new Error(`unknown flag '${arg}'`);
    } else {
      opts.queryParts.push(arg);
    }
  }

  return opts;
}

function parseLimit(raw) {
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error(`invalid --limit '${raw}' (expected positive integer)`);
  }
  return Number.parseInt(raw, 10);
}

function usageText() {
  return [
    "usage: api-search.mjs <query> [--pkg <name>] [--kind <kind>] [--limit <n>] [--json]",
    "       api-search.mjs --self-test",
    "",
    "Searches Bloody public APIs via `blood map --sig --docs --json`.",
    "",
    "Options:",
    "  --pkg <name>    Restrict search to one package (e.g. audio_api or pkg/camera)",
    "  --kind <kind>   Filter by symbol kind (fn, struct, enum, trait, service, const, layer, impl)",
    `  --limit <n>     Maximum results to return (default ${DEFAULT_LIMIT})`,
    "  --json          Emit machine-readable JSON",
    "  --self-test     Run built-in ranking and filtering checks",
    "  -h, --help      Show this help text",
  ].join("\n");
}

function formatHuman(output) {
  if (output.results.length === 0) {
    return `no matches for '${output.query}'`;
  }
  const lines = [];
  for (const r of output.results) {
    const loc = r.line !== null ? `${r.file}:${r.line}` : r.file;
    lines.push(`${r.name} [${r.kind}] (${loc}, callers: ${r.callers})`);
    if (r.signature) {
      lines.push(`  ${r.signature}`);
    }
    if (r.doc) {
      lines.push(`  ${r.doc}`);
    }
  }
  if (output.total > output.results.length) {
    lines.push(`... showing ${output.results.length} of ${output.total} matches`);
  }
  return lines.join("\n");
}

function runSelfTest() {
  const sampleMap = {
    modules: [],
    deps: [],
    cycles: [],
    hotspots: [],
    smells: [],
    outline: [],
    sigs: [
      {
        name: "audio_api.CanonicalEq_for_BusDucker",
        file: "pkg/audio_api/helpers.blood",
        module: "pkg/audio_api",
        kind: "impl",
        visibility: "pub",
        sig: "impl ecs.CanonicalEq for audio_api.BusDucker",
        callers: 0,
        callees: 0,
        wrapper: false,
      },
      {
        name: "audio_api.BusDucker.set_target",
        file: "pkg/audio_api/helpers.blood",
        module: "pkg/audio_api",
        kind: "fn",
        visibility: "pub",
        sig: "pub fn audio_api.BusDucker.set_target(mut d: audio_api.BusDucker, bus: u32, base_gain: f32, ducked_gain: f32) -> bool",
        doc: "Adds a target bus, or replaces its gains when it is already a target.",
        callers: 1,
        callees: 4,
        wrapper: false,
      },
      {
        name: "audio_api.BusDucker",
        file: "pkg/audio_api/helpers.blood",
        module: "pkg/audio_api",
        kind: "struct",
        visibility: "pub",
        sig: "pub struct audio_api.BusDucker",
        doc: "Lowers the gain of target buses while audio plays on a priority bus, then restores it.",
        callers: 3,
        callees: 0,
        wrapper: false,
      },
      {
        name: "audio_api.BusDucker.new",
        file: "pkg/audio_api/helpers.blood",
        module: "pkg/audio_api",
        kind: "fn",
        visibility: "pub",
        sig: "pub fn audio_api.BusDucker.new(priority_bus: u32, attack_sec: f32, release_sec: f32) -> audio_api.BusDucker",
        callers: 4,
        callees: 0,
        wrapper: true,
      },
      {
        name: "camera.ActiveCamera.viewport_to_world_ray",
        file: "pkg/camera/camera.blood",
        module: "pkg/camera",
        kind: "fn",
        visibility: "pub",
        sig: "pub fn camera.ActiveCamera.viewport_to_world_ray(cam: camera.ActiveCamera, target_aspect: f32, nx: f32, ny: f32) -> (spatial.Vec3, spatial.Vec3)",
        doc: "Unprojects normalized target coordinates into a 3D picking ray.",
        callers: 2,
        callees: 0,
        wrapper: false,
      },
      {
        name: "audio_api.VoiceQueue.tick",
        file: "pkg/audio_api/helpers.blood",
        module: "pkg/audio_api",
        kind: "fn",
        visibility: "pub",
        sig: "pub fn audio_api.VoiceQueue.tick(mut q: audio_api.VoiceQueue) -> Vec<u32> needs { audio_api.Audio }",
        doc: "Advances queued voices and mentions ducking priority in docs.",
        callers: 5,
        callees: 2,
        wrapper: false,
      },
    ],
  };

  let checks = 0;

  const exact = searchSymbols(sampleMap, "BusDucker", { pkg: "audio_api", limit: 10 });
  assert.equal(exact.total, 4);
  assert.equal(exact.results[0].name, "audio_api.BusDucker");
  assert.equal(exact.results[0].package, "audio_api");
  assert.equal(exact.results[0].kind, "struct");
  assert.equal(exact.results[0].callers, 3);
  assert.equal(exact.results[exact.results.length - 1].kind, "impl");
  assert.deepEqual(
    Object.keys(exact.results[0]),
    ["package", "name", "kind", "signature", "file", "line", "doc", "callers"],
  );
  checks += 1;

  const tieBreak = searchSymbols(sampleMap, "BusDucker", { limit: 3 });
  assert.equal(tieBreak.total, 4);
  assert.equal(tieBreak.results.length, 3);
  assert.equal(tieBreak.results[0].name, "audio_api.BusDucker");
  assert.equal(tieBreak.results[1].name, "audio_api.BusDucker.new");
  assert.equal(tieBreak.results[2].name, "audio_api.BusDucker.set_target");
  checks += 1;

  const multiToken = searchSymbols(sampleMap, "picking ray camera", { limit: 5 });
  assert.equal(multiToken.total, 1);
  assert.equal(multiToken.results[0].name, "camera.ActiveCamera.viewport_to_world_ray");
  assert.equal(multiToken.results[0].package, "camera");
  checks += 1;

  const pkgFiltered = searchSymbols(sampleMap, "picking ray", { pkg: "audio_api", limit: 5 });
  assert.equal(pkgFiltered.total, 0);
  checks += 1;

  const kindFiltered = searchSymbols(sampleMap, "BusDucker", { pkg: "audio_api", kind: "fn" });
  assert.equal(kindFiltered.total, 2);
  assert.ok(kindFiltered.results.every((r) => r.kind === "fn"));
  checks += 1;

  const docMatch = searchSymbols(sampleMap, "ducking priority", { pkg: "audio_api" });
  assert.equal(docMatch.total, 1);
  assert.equal(docMatch.results[0].name, "audio_api.VoiceQueue.tick");
  checks += 1;

  console.log(`api-search self-test passed (${checks} checks)`);
}

function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`error: ${err.message}`);
    process.exit(1);
  }

  if (opts.help) {
    console.log(usageText());
    return;
  }

  if (opts.selfTest) {
    runSelfTest();
    return;
  }

  const query = opts.queryParts.join(" ").trim();
  if (!query) {
    console.error("error: missing search query\n" + usageText());
    process.exit(1);
  }

  const rootDir = resolveRepoRoot();
  let targetPath;
  try {
    targetPath = resolveMapTarget(rootDir, opts.pkg);
  } catch (err) {
    console.error(`error: ${err.message}`);
    process.exit(1);
  }

  let mapData;
  try {
    mapData = runBloodMap(rootDir, targetPath);
  } catch (err) {
    const detail = err?.stderr ? String(err.stderr).trim() : err.message;
    console.error(`error: blood map failed: ${detail}`);
    process.exit(1);
  }

  const output = searchSymbols(mapData, query, {
    pkg: opts.pkg,
    kind: opts.kind,
    limit: opts.limit,
    rootDir,
  });

  if (opts.json) {
    console.log(JSON.stringify(output, null, 2));
  } else {
    console.log(formatHuman(output));
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main();
}
