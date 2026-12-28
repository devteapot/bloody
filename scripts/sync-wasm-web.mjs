#!/usr/bin/env node
// Syncs Bloody's browser runtime modules from pkg/platform_wasm/web/ into a
// consumer web directory alongside a revision-pinned bloody-web-manifest.json.

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_BLOODY_ROOT = path.resolve(__dirname, "..");

const BLOODY_WEB_SUBDIR = path.join("pkg", "platform_wasm", "web");
const MANIFEST_FILENAME = "bloody-web-manifest.json";
const RUNTIME_FILES = [
  "bloody_webassets.js",
  "bloody_webaudio.js",
  "bloody_webgpu.js",
  "bloody_webhost.js",
  "bloody_webinput.js",
];

function usage() {
  return [
    "usage: node scripts/sync-wasm-web.mjs --out <dir> [--bloody <dir>] [--consumer <dir>] [--allow-dirty] [--verify]",
    "",
    "Options:",
    "  --out <dir>       Destination directory for browser runtime modules and manifest (required)",
    "  --bloody <dir>    Bloody repository root (default: repository containing this script)",
    "  --consumer <dir>  Consumer workspace root whose pinned Bloody .Git rev must match",
    "  --allow-dirty     Allow syncing from or verifying a dirty Bloody git worktree",
    "  --verify          Verify <out> matches bloody-web-manifest.json without writing",
    "  -h, --help        Show this help message and exit",
  ].join("\n");
}

function parseArgs(argv) {
  let outDir = null;
  let bloodyRoot = DEFAULT_BLOODY_ROOT;
  let bloodyExplicit = false;
  let consumerDir = null;
  let allowDirty = false;
  let verify = false;

  function requireOptionValue(flag, nextVal) {
    if (nextVal === undefined || !nextVal || nextVal.startsWith("-")) {
      throw new Error(`Missing value for ${flag} (use ${flag}=<value> for values starting with '-')`);
    }
    return nextVal;
  }

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--out") {
      outDir = path.resolve(requireOptionValue("--out", argv[++i]));
    } else if (arg.startsWith("--out=")) {
      const val = arg.slice("--out=".length);
      if (!val) throw new Error("Missing value for --out");
      outDir = path.resolve(val);
    } else if (arg === "--bloody") {
      bloodyRoot = path.resolve(requireOptionValue("--bloody", argv[++i]));
      bloodyExplicit = true;
    } else if (arg.startsWith("--bloody=")) {
      const val = arg.slice("--bloody=".length);
      if (!val) throw new Error("Missing value for --bloody");
      bloodyRoot = path.resolve(val);
      bloodyExplicit = true;
    } else if (arg === "--consumer") {
      consumerDir = path.resolve(requireOptionValue("--consumer", argv[++i]));
    } else if (arg.startsWith("--consumer=")) {
      const val = arg.slice("--consumer=".length);
      if (!val) throw new Error("Missing value for --consumer");
      consumerDir = path.resolve(val);
    } else if (arg === "--allow-dirty") {
      allowDirty = true;
    } else if (arg === "--verify") {
      verify = true;
    } else if (arg === "-h" || arg === "--help") {
      console.log(usage());
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!outDir) {
    throw new Error("Missing required option --out <dir>");
  }

  return { outDir, bloodyRoot, bloodyExplicit, consumerDir, allowDirty, verify };
}

function runGit(args, cwd) {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (res.error) {
    throw new Error(`Failed to run git ${args.join(" ")} in ${cwd}: ${res.error.message}`);
  }
  if (res.status !== 0) {
    const out = [res.stderr, res.stdout].filter(Boolean).join("\n").trim();
    throw new Error(`git ${args.join(" ")} failed in ${cwd}: ${out}`);
  }
  return res.stdout;
}

function readGitState(repoRoot) {
  const rev = runGit(["rev-parse", "HEAD"], repoRoot).trim();
  if (!/^[0-9a-f]{40}$/i.test(rev)) {
    throw new Error(`Unexpected git HEAD commit SHA in ${repoRoot}: ${rev}`);
  }
  const statusOut = runGit(["status", "--porcelain", "--untracked-files=normal"], repoRoot);
  const dirtyLines = statusOut
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean);
  return { rev, dirty: dirtyLines.length > 0, dirtyLines };
}

function sha256File(filePath) {
  const buf = fs.readFileSync(filePath);
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function stripLineComments(text) {
  return text.replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, (match) =>
    match.startsWith('"') ? match : "",
  );
}

function matchGlobSegment(pattern, name) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`).test(name);
}

function collectSubdirsRecursive(rootDir, visited, outDirs) {
  let real;
  try {
    real = fs.realpathSync(rootDir);
  } catch (_) {
    return;
  }
  if (visited.has(real)) return;
  visited.add(real);
  outDirs.push(rootDir);
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name === ".git" || entry.name === "target" || entry.name === "node_modules") {
      continue;
    }
    collectSubdirsRecursive(path.join(rootDir, entry.name), visited, outDirs);
  }
}

function expandWorkspaceMemberPattern(baseDir, memberPattern, found) {
  const segments = memberPattern.split("/").filter(Boolean);
  let dirs = [baseDir];
  for (const seg of segments) {
    const nextDirs = [];
    if (seg === "**") {
      const visited = new Set();
      for (const dir of dirs) {
        if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
        collectSubdirsRecursive(dir, visited, nextDirs);
      }
      dirs = nextDirs;
      continue;
    }
    const hasWildcard = seg.includes("*");
    for (const dir of dirs) {
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;
      if (hasWildcard) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          if (matchGlobSegment(seg, entry.name)) {
            nextDirs.push(path.join(dir, entry.name));
          }
        }
      } else {
        const candidate = path.join(dir, seg);
        if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
          nextDirs.push(candidate);
        }
      }
    }
    dirs = nextDirs;
  }
  for (const dir of dirs) {
    const manifestPath = path.join(dir, "package.blood");
    if (fs.existsSync(manifestPath) && fs.statSync(manifestPath).isFile()) {
      found.add(path.resolve(manifestPath));
    }
  }
}

function collectConsumerManifests(consumerDir) {
  const found = new Set();

  const workspacePath = path.join(consumerDir, "workspace.blood");
  if (fs.existsSync(workspacePath) && fs.statSync(workspacePath).isFile()) {
    const wsText = stripLineComments(fs.readFileSync(workspacePath, "utf8"));
    const membersMatch = wsText.match(/members\s*:\s*\[([^\]]*)\]/);
    if (membersMatch) {
      const strRe = /"([^"]+)"/g;
      let m;
      while ((m = strRe.exec(membersMatch[1])) !== null) {
        expandWorkspaceMemberPattern(consumerDir, m[1], found);
      }
      return [...found].sort();
    }
  }

  const rootManifest = path.join(consumerDir, "package.blood");
  if (fs.existsSync(rootManifest) && fs.statSync(rootManifest).isFile()) {
    found.add(path.resolve(rootManifest));
  }

  const pkgDir = path.join(consumerDir, "pkg");
  if (fs.existsSync(pkgDir) && fs.statSync(pkgDir).isDirectory()) {
    for (const entry of fs.readdirSync(pkgDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const manifestPath = path.join(pkgDir, entry.name, "package.blood");
      if (fs.existsSync(manifestPath) && fs.statSync(manifestPath).isFile()) {
        found.add(path.resolve(manifestPath));
      }
    }
  }

  return [...found].sort();
}

function normalizeGitUrl(rawUrl) {
  if (!rawUrl) return "";
  const trimmed = rawUrl.trim().replace(/\/+$/, "");
  if (trimmed.startsWith("file://")) {
    try {
      return pathToFileURL(fs.realpathSync(fileURLToPath(trimmed))).href.replace(/\/+$/, "");
    } catch (_) {
      return trimmed;
    }
  }
  const sshMatch = trimmed.match(/^git@([^:]+):(.+)$/i);
  if (sshMatch) {
    return `https://${sshMatch[1].toLowerCase()}/${sshMatch[2].replace(/\.git$/i, "").toLowerCase()}`;
  }
  return trimmed.replace(/\.git$/i, "").toLowerCase();
}

function repoBaseNameFromUrl(rawUrl) {
  const norm = normalizeGitUrl(rawUrl);
  if (!norm) return "";
  const parts = norm.split(/[/:]/).filter(Boolean);
  return parts.length > 0 ? parts[parts.length - 1] : "";
}

function collectRepoIdentityUrls(repoRoot) {
  const urls = new Set();
  if (!repoRoot || !fs.existsSync(repoRoot)) return urls;
  urls.add(normalizeGitUrl(pathToFileURL(repoRoot).href));
  const res = spawnSync("git", ["remote", "-v"], { cwd: repoRoot, encoding: "utf8" });
  if (res.status === 0 && res.stdout) {
    for (const line of res.stdout.split(/\r?\n/)) {
      const m = line.match(/^\S+\s+(\S+)\s+\(/);
      if (m && m[1]) {
        urls.add(normalizeGitUrl(m[1]));
      }
    }
  }
  return urls;
}

function readConsumerBloodyRev(consumerDir, bloodyRoot) {
  if (!fs.existsSync(consumerDir) || !fs.statSync(consumerDir).isDirectory()) {
    throw new Error(`Consumer directory does not exist: ${consumerDir}`);
  }

  const manifests = collectConsumerManifests(consumerDir);
  if (manifests.length === 0) {
    throw new Error(
      `No package.blood files found in consumer ${consumerDir} (checked package.blood and pkg/*/package.blood)`,
    );
  }

  const refRoot = bloodyRoot || DEFAULT_BLOODY_ROOT;
  const repoIdentityUrls = collectRepoIdentityUrls(refRoot);

  const parsedDeps = [];
  const gitBlockRe = /\.Git\s*\{([^}]*)\}/g;

  for (const manifestPath of manifests) {
    const text = stripLineComments(fs.readFileSync(manifestPath, "utf8"));
    let match;
    while ((match = gitBlockRe.exec(text)) !== null) {
      const body = match[1];
      const urlMatch = body.match(/\burl\s*:\s*"([^"]+)"/);
      const revMatch = body.match(/\brev\s*:\s*"([^"]+)"/);
      const pathMatch = body.match(/\bpath\s*:\s*"([^"]+)"/);

      const depUrl = urlMatch ? urlMatch[1] : "";
      const normUrl = normalizeGitUrl(depUrl);
      const depRev = revMatch ? revMatch[1] : "";
      const depPath = pathMatch ? pathMatch[1] : "";
      parsedDeps.push({ manifestPath, depUrl, normUrl, depRev, depPath });
    }
  }

  // Establish Bloody repository identity first:
  // 1. Direct URL match against the Bloody checkout path or its git remotes.
  // 2. Repository basename "bloody" (for forks/mirrors with different org URLs).
  // 3. Only if neither matched any dependency, fall back to a URL hosting pkg/platform_wasm.
  const matchedBloodyUrls = new Set();
  for (const dep of parsedDeps) {
    if (!dep.normUrl) continue;
    if (repoIdentityUrls.has(dep.normUrl) || repoBaseNameFromUrl(dep.depUrl) === "bloody") {
      matchedBloodyUrls.add(dep.normUrl);
    }
  }
  if (matchedBloodyUrls.size === 0) {
    for (const dep of parsedDeps) {
      if (dep.depPath === "pkg/platform_wasm" && dep.normUrl) {
        matchedBloodyUrls.add(dep.normUrl);
      }
    }
  }

  // Once Bloody repository identity is established, check EVERY dependency from that repository
  // regardless of subpath (pkg/*, games/*, etc.), and ignore unrelated repositories.
  const revs = new Map();
  for (const { manifestPath, depUrl, normUrl, depRev, depPath } of parsedDeps) {
    if (!normUrl || !matchedBloodyUrls.has(normUrl)) continue;

    if (!depRev) {
      throw new Error(
        `Bloody .Git dependency (${depPath || depUrl}) in ${manifestPath} is missing a pinned rev`,
      );
    }

    if (!revs.has(depRev)) revs.set(depRev, []);
    revs.get(depRev).push(path.relative(consumerDir, manifestPath) || "package.blood");
  }

  if (revs.size === 0) {
    throw new Error(
      `No Bloody .Git dependency with a pinned rev found in ${consumerDir}`,
    );
  }

  if (revs.size > 1) {
    const details = [...revs.entries()]
      .map(([rev, files]) => `${rev} (${[...new Set(files)].join(", ")})`)
      .join("; ");
    throw new Error(`Consumer ${consumerDir} pins multiple Bloody revisions: ${details}`);
  }

  const [rev] = revs.keys();
  return rev;
}

function assertNotSymlinkFile(targetPath) {
  let st;
  try {
    st = fs.lstatSync(targetPath);
  } catch (err) {
    if (err && err.code === "ENOENT") return;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing to follow symlink at destination path: ${targetPath}`);
  }
  if (!st.isFile()) {
    throw new Error(`Destination path is not a regular file: ${targetPath}`);
  }
}

function writeFileAtomicallyNoSymlink(dstPath, contentBuf) {
  assertNotSymlinkFile(dstPath);
  const dir = path.dirname(dstPath);
  const base = path.basename(dstPath);
  const tmpName = `.${base}.tmp.${process.pid}.${crypto.randomBytes(6).toString("hex")}`;
  const tmpPath = path.join(dir, tmpName);
  const fd = fs.openSync(tmpPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o644);
  try {
    fs.writeFileSync(fd, contentBuf);
  } catch (err) {
    try { fs.closeSync(fd); } catch (_) {}
    try { fs.unlinkSync(tmpPath); } catch (_) {}
    throw err;
  }
  fs.closeSync(fd);
  try {
    assertNotSymlinkFile(dstPath);
    fs.renameSync(tmpPath, dstPath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch (_) {}
    throw err;
  }
}

function assertCleanOrAllowed(gitState, bloodyRoot, allowDirty) {
  if (gitState.dirty && !allowDirty) {
    const sample = gitState.dirtyLines.slice(0, 5).join(", ");
    const suffix = gitState.dirtyLines.length > 5 ? ` (+${gitState.dirtyLines.length - 5} more)` : "";
    throw new Error(
      `Refusing to use dirty Bloody worktree at ${bloodyRoot} (${sample}${suffix}). Commit or stash changes, or pass --allow-dirty.`,
    );
  }
}

function syncRuntime({ outDir, bloodyRoot, consumerDir, allowDirty }) {
  const srcDir = path.join(bloodyRoot, BLOODY_WEB_SUBDIR);
  if (!fs.existsSync(srcDir) || !fs.statSync(srcDir).isDirectory()) {
    throw new Error(`Bloody web runtime directory not found: ${srcDir}`);
  }

  for (const name of RUNTIME_FILES) {
    const srcPath = path.join(srcDir, name);
    if (!fs.existsSync(srcPath) || !fs.statSync(srcPath).isFile()) {
      throw new Error(`Missing Bloody browser runtime module: ${srcPath}`);
    }
  }

  const gitState = readGitState(bloodyRoot);
  assertCleanOrAllowed(gitState, bloodyRoot, allowDirty);

  if (consumerDir) {
    const consumerRev = readConsumerBloodyRev(consumerDir, bloodyRoot);
    if (consumerRev !== gitState.rev) {
      throw new Error(
        `Revision mismatch: consumer ${consumerDir} pins Bloody ${consumerRev}, but Bloody checkout ${bloodyRoot} is at ${gitState.rev}.`,
      );
    }
  }

  fs.mkdirSync(outDir, { recursive: true });

  const files = {};
  for (const name of [...RUNTIME_FILES].sort()) {
    const srcPath = path.join(srcDir, name);
    const dstPath = path.join(outDir, name);
    const buf = fs.readFileSync(srcPath);
    writeFileAtomicallyNoSymlink(dstPath, buf);
    files[name] = { sha256: crypto.createHash("sha256").update(buf).digest("hex") };
  }

  const manifest = {
    source_rev: gitState.rev,
    dirty: gitState.dirty,
    files,
  };
  const manifestPath = path.join(outDir, MANIFEST_FILENAME);
  writeFileAtomicallyNoSymlink(manifestPath, Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8"));

  console.log(
    JSON.stringify({
      status: "SYNCED",
      out: outDir,
      source_rev: gitState.rev,
      dirty: gitState.dirty,
      files: RUNTIME_FILES.length,
    }),
  );
}

function verifyRuntime({ outDir, bloodyRoot, bloodyExplicit, consumerDir, allowDirty }) {
  const manifestPath = path.join(outDir, MANIFEST_FILENAME);
  assertNotSymlinkFile(manifestPath);
  if (!fs.existsSync(manifestPath) || !fs.statSync(manifestPath).isFile()) {
    throw new Error(`Missing manifest: ${manifestPath}`);
  }

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (err) {
    throw new Error(`Invalid JSON in ${manifestPath}: ${err.message}`);
  }

  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error(`Manifest ${manifestPath} must be a JSON object`);
  }
  if (typeof manifest.source_rev !== "string" || !/^[0-9a-f]{40}$/i.test(manifest.source_rev)) {
    throw new Error(`Manifest ${manifestPath} has invalid source_rev: ${String(manifest.source_rev)}`);
  }
  if (typeof manifest.dirty !== "boolean") {
    throw new Error(`Manifest ${manifestPath} has invalid dirty flag: ${String(manifest.dirty)}`);
  }
  if (!manifest.files || typeof manifest.files !== "object" || Array.isArray(manifest.files)) {
    throw new Error(`Manifest ${manifestPath} is missing files map`);
  }

  if (manifest.dirty && !allowDirty) {
    throw new Error(
      `Manifest ${manifestPath} was synced from a dirty Bloody worktree. Re-sync from a clean checkout or pass --allow-dirty.`,
    );
  }

  const expectedNames = [...RUNTIME_FILES].sort();
  const actualNames = Object.keys(manifest.files).sort();
  if (
    actualNames.length !== expectedNames.length ||
    actualNames.some((name, idx) => name !== expectedNames[idx])
  ) {
    throw new Error(
      `Manifest ${manifestPath} file list mismatch: expected [${expectedNames.join(", ")}], found [${actualNames.join(", ")}]`,
    );
  }

  for (const name of expectedNames) {
    const entry = manifest.files[name];
    const expectedHash = entry && typeof entry === "object" ? entry.sha256 : null;
    if (typeof expectedHash !== "string" || !/^[0-9a-f]{64}$/.test(expectedHash)) {
      throw new Error(`Manifest ${manifestPath} has invalid sha256 for ${name}`);
    }
    const filePath = path.join(outDir, name);
    assertNotSymlinkFile(filePath);
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      throw new Error(`Missing synced browser runtime module: ${filePath}`);
    }
    const actualHash = sha256File(filePath);
    if (actualHash !== expectedHash) {
      throw new Error(
        `SHA-256 mismatch for ${filePath}: expected ${expectedHash}, got ${actualHash}`,
      );
    }
  }

  if (consumerDir) {
    const consumerRev = readConsumerBloodyRev(
      consumerDir,
      bloodyExplicit ? bloodyRoot : DEFAULT_BLOODY_ROOT,
    );
    if (consumerRev !== manifest.source_rev) {
      throw new Error(
        `Revision mismatch: consumer ${consumerDir} pins Bloody ${consumerRev}, but manifest ${manifestPath} was synced from ${manifest.source_rev}.`,
      );
    }
  }

  if (bloodyExplicit) {
    const srcDir = path.join(bloodyRoot, BLOODY_WEB_SUBDIR);
    if (!fs.existsSync(srcDir) || !fs.statSync(srcDir).isDirectory()) {
      throw new Error(`Bloody web runtime directory not found: ${srcDir}`);
    }
    const gitState = readGitState(bloodyRoot);
    assertCleanOrAllowed(gitState, bloodyRoot, allowDirty);
    if (gitState.rev !== manifest.source_rev) {
      throw new Error(
        `Revision mismatch: Bloody checkout ${bloodyRoot} is at ${gitState.rev}, but manifest ${manifestPath} was synced from ${manifest.source_rev}.`,
      );
    }
    for (const name of expectedNames) {
      const srcPath = path.join(srcDir, name);
      if (!fs.existsSync(srcPath) || !fs.statSync(srcPath).isFile()) {
        throw new Error(`Missing Bloody browser runtime module: ${srcPath}`);
      }
      const srcHash = sha256File(srcPath);
      const manifestHash = manifest.files[name].sha256;
      if (srcHash !== manifestHash) {
        throw new Error(
          `Source drift for ${name}: ${srcPath} has sha256 ${srcHash}, manifest has ${manifestHash}`,
        );
      }
    }
  }

  console.log(
    JSON.stringify({
      status: "VERIFIED",
      out: outDir,
      source_rev: manifest.source_rev,
      dirty: manifest.dirty,
      files: expectedNames.length,
    }),
  );
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.verify) {
    verifyRuntime(opts);
  } else {
    syncRuntime(opts);
  }
}

try {
  main();
} catch (err) {
  console.error(`sync-wasm-web: FAILED: ${err.message}`);
  process.exit(1);
}
