---
name: verify-bloody
description: "Drive Bloody's live multi-client scene server (arena3d serve), CLI client (inspect_cli), scene validator (arena3d check), and Bloody Studio (bloody_studio attach) in an isolated scratch copy to prove user-facing behavior and capture artifacts. Use when verifying Bloody features, bug fixes, RPC protocol changes, or Studio UI changes."
---

# Verify Bloody

Drive the real built Bloody binaries against a disposable copy of `games/arena3d/scenes/` so verification proves live behavior without modifying the repository checkout or colliding with other runs.

All interactions go through the executable helper [.agents/skills/verify-bloody/scripts/control-bloody](scripts/control-bloody). Read [features/README.md](features/README.md) before driving a feature.

## Surfaces

- **Primary:** Multi-client scene server (`arena3d serve`), JSON-RPC CLI (`inspect_cli`), static scene checker (`arena3d check`), and Bloody Studio (`bloody_studio attach`).
- **Secondary:** Standalone Pong (`pong_native`) and WebAssembly verification (`pong_wasm`, `wasm_smoke` with Node.js verifiers under `pkg/platform_wasm/web/`).

## Launch

Build the three binaries once, then launch an isolated server instance with a unique `BLOODY_VERIFY_RUN_ID`:

```sh
export BLOODY_VERIFY_RUN_ID="run-$$"
.agents/skills/verify-bloody/scripts/control-bloody build
.agents/skills/verify-bloody/scripts/control-bloody launch
```

`launch` copies `games/arena3d/scenes/` into `/tmp/bloody-verify-$BLOODY_VERIFY_RUN_ID/workdir/games/arena3d/scenes/`, starts `arena3d serve --port 0` in that directory, waits for the readiness line `Arena3D listens on 127.0.0.1:<port>` on stdout, and records `server.pid` and `server.port`.

Side-by-side isolation is full: each `BLOODY_VERIFY_RUN_ID` uses its own ephemeral TCP port, scratch scene directory, PID file, and artifacts directory. Never edit `games/arena3d/scenes/` directly in the repo checkout during a verification run.

## Doctor

Run the read-only health check before the first drive and after any unexpected failure:

```sh
.agents/skills/verify-bloody/scripts/control-bloody doctor
```

`doctor` verifies that the recorded server PID is alive, `inspect_cli --port <port> status` returns `title == "Arena3D"`, `world_seq >= 1`, `problems == []`, and `held == false`, and `scene-list` returns both `deck` and `station` with at least 12 entities.

## Drive

Use `control-bloody` subcommands with literal flags and scene entity IDs from `features/`:

- Run static scene checks in the isolated workdir: `.agents/skills/verify-bloody/scripts/control-bloody check`
- Run JSON-RPC commands via `inspect_cli`: `.agents/skills/verify-bloody/scripts/control-bloody cli -- <command> [args...]`
- Capture a live headless Bloody Studio PNG attached to the running server: `.agents/skills/verify-bloody/scripts/control-bloody studio-snap <out.png>`
- Locate the isolated scene files for disk verification or simulated external edits: `WORKDIR="$(.agents/skills/verify-bloody/scripts/control-bloody workdir)"`
- Locate the preserved proof directory: `ARTIFACTS="$(.agents/skills/verify-bloody/scripts/control-bloody artifacts-dir)"`

## Evidence

Save every proof artifact under `$(control-bloody artifacts-dir)/<feature-id>/` (default `/tmp/bloody-verify-artifacts-$BLOODY_VERIFY_RUN_ID/<feature-id>/`).

Proof standards:

- Exercise the real built binaries (`arena3d`, `inspect_cli`, `bloody_studio`), not unit-test mocks or internal setters.
- Capture both the action and the resulting state: command line, stdout, stderr, exit code, and for visual paths a rendered PNG.
- Verify side effects independently: after a `scene-edit` or `scene.undo`, inspect the actual JSON file on disk under `$WORKDIR/games/arena3d/scenes/` and query `scene-get` on a second connection.
- For `play-start` isolation, verify that scene files on disk remain byte-identical while the simulation advances ticks.
- Record the feature ID and entry point alongside every artifact.

## Cleanup

Always run teardown after finishing or after any failed attempt:

```sh
.agents/skills/verify-bloody/scripts/control-bloody teardown
```

`teardown` sends `SIGTERM` (then `SIGKILL` after 2 s if needed) only to the PID recorded in `server.pid` and removes `/tmp/bloody-verify-$BLOODY_VERIFY_RUN_ID`. Never kill by process name (`pkill arena3d`). Teardown does not delete `BLOODY_VERIFY_ARTIFACTS_DIR`; confirm proof artifacts remain present after teardown.

## Helpers

[.agents/skills/verify-bloody/scripts/control-bloody](scripts/control-bloody) is an executable Bash script using `blood`, `python3`, and the built binaries. Run `.agents/skills/verify-bloody/scripts/control-bloody --help` to list all subcommands and environment variables.
