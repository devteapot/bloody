#!/usr/bin/env node
// Verifies that an out-of-tree Blood package with `caps: []` can depend directly on
// `spatial`, `ecs`, and `nav` via `.Git` pointing at this local repository's HEAD commit.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

function parseArgs(argv) {
  let rev = null;
  let url = null;
  let offline = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--offline") {
      offline = true;
    } else if (arg === "--rev" && i + 1 < argv.length) {
      rev = argv[++i];
    } else if (arg.startsWith("--rev=")) {
      rev = arg.slice("--rev=".length);
    } else if (arg === "--url" && i + 1 < argv.length) {
      url = argv[++i];
    } else if (arg.startsWith("--url=")) {
      url = arg.slice("--url=".length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { rev, url, offline };
}

function readWorkspaceToolchain(repoRoot) {
  const wsPath = path.join(repoRoot, "workspace.blood");
  const text = fs.readFileSync(wsPath, "utf8");
  const match = text.match(/toolchain:\s*"([^"]+)"/);
  if (!match) {
    throw new Error(`Could not find toolchain in ${wsPath}`);
  }
  return match[1];
}

function resolveHeadCommit(repoRoot) {
  const res = spawnSync("git", ["rev-parse", "HEAD"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(`git rev-parse HEAD failed: ${(res.stderr || res.stdout || "").trim()}`);
  }
  return res.stdout.trim();
}

function runBlood(args, cwd) {
  const res = spawnSync("blood", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, BLOOD_PKG_ALLOW_LOCAL: "1" },
  });
  if (res.error) {
    throw new Error(`Failed to spawn blood ${args.join(" ")}: ${res.error.message}`);
  }
  if (res.status !== 0) {
    const output = [res.stdout, res.stderr].filter(Boolean).join("\n").trim();
    throw new Error(`blood ${args.join(" ")} failed (exit ${res.status}):\n${output}`);
  }
  return res.stdout.trim();
}

function main() {
  const { rev: argRev, url: argUrl, offline } = parseArgs(process.argv.slice(2));
  const rev = argRev || resolveHeadCommit(REPO_ROOT);
  const repoUrl = argUrl || pathToFileURL(REPO_ROOT).href;
  const toolchain = readWorkspaceToolchain(REPO_ROOT);

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bloody-ext-git-"));
  try {
    const consumerDir = path.join(tempDir, "consumer");
    fs.mkdirSync(consumerDir, { recursive: true });

    fs.writeFileSync(
      path.join(tempDir, "workspace.blood"),
      `Workspace { members: ["consumer"], toolchain: "${toolchain}" }\n`,
      "utf8",
    );

    fs.writeFileSync(
      path.join(consumerDir, "package.blood"),
      [
        "Package {",
        '\tname: "ext_git_consumer"',
        "\tcaps: []",
        "\tdeps: [",
        `\t\tDep { name: "spatial", source: .Git { url: "${repoUrl}", rev: "${rev}", path: "pkg/spatial" } }`,
        `\t\tDep { name: "ecs", source: .Git { url: "${repoUrl}", rev: "${rev}", path: "pkg/ecs" } }`,
        `\t\tDep { name: "nav", source: .Git { url: "${repoUrl}", rev: "${rev}", path: "pkg/nav" } }`,
        "\t]",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    fs.writeFileSync(
      path.join(consumerDir, "lib.blood"),
      [
        "namespace ext_git_consumer",
        "",
        "pub fn verify_zero_cap_apis() -> bool {",
        "\tlet pos = spatial.WorldPos.new(10.0, 2.0, -4.0)",
        "\tlet es = ecs.Entities.new()",
        "\tlet e = es.spawn()",
        "\tlet alive = es.is_alive(e)",
        "\tlet blocked: Vec<bool> = [false, false, false, false]",
        "\tlet mesh = nav.NavMesh.from_grid(2u64, 2u64, 4.0f32, blocked.view_of())",
        "\tlet agents = nav.NavAgent.Columns.new()",
        "\tagents.insert(e, nav.NavAgent { px: 1.0f32, pz: 1.0f32, goal_x: 6.0f32, goal_z: 6.0f32 }, 0u64)",
        "\tprovide { nav.CrowdAvoidKern.Serial } {",
        "\t\tnav.step_crowd(mut agents, 2.0f32, 0.05f32, 1u64)",
        "\t}",
        "\talive && pos.x > 0.0 && mesh.polys.len() > 0u64 && agents.len() == 1u64",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    const lockArgs = ["pkg", "lock"];
    const fetchArgs = ["pkg", "fetch"];
    const isLocalFileUrl = repoUrl.startsWith("file://");
    if (offline && !isLocalFileUrl) {
      lockArgs.push("--offline");
      fetchArgs.push("--offline");
    }

    runBlood(lockArgs, tempDir);
    runBlood(fetchArgs, tempDir);
    runBlood(["check"], tempDir);

    console.log(`verify_external_git: OK (${rev.slice(0, 12)}, deps: spatial, ecs, nav)`);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

try {
  main();
} catch (err) {
  console.error(`verify_external_git: FAILED: ${err.message}`);
  process.exit(1);
}
