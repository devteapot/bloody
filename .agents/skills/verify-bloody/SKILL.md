---
name: verify-bloody
description: "Drive Bloody's live multi-client scene server (arena3d serve), CLI client (inspect_cli), scene validator (arena3d check), and Bloody Studio (bloody_studio attach) in an isolated scratch copy to prove user-facing behavior and capture artifacts. Use when verifying Bloody features, bug fixes, RPC protocol changes, or Studio UI changes."
---

# Verify Bloody

Drive the real built Bloody binaries against a disposable copy of `games/arena3d/scenes/` so verification proves live behavior without modifying the repository checkout or colliding with other runs.

All interactions go through the executable helper [.agents/skills/verify-bloody/scripts/control-bloody](scripts/control-bloody). Read [features/README.md](features/README.md) before driving a feature.

## Surfaces

- **Primary:** Multi-client scene server (`arena3d serve`), JSON-RPC CLI (`inspect_cli`), static scene checker (`arena3d check`), and Bloody Studio (`bloody_studio attach`).
- **Secondary:** Standalone Pong (`pong_native`), WebAssembly verification (`pong_wasm`, `wasm_smoke` with Node.js verifiers under `pkg/platform_wasm/web/`), and rendered-image regression (`pkg/image_verify` and `pkg/gpu_native/picture_regression_test.blood`).

## Rendered image regression

Run the pure fingerprint and pop-detector tests and the native 6-scene rendered-image suite:

```sh
blood test pkg/image_verify
blood test pkg/gpu_native -k "picture regression" --show-output
```

The runner covers six deterministic fixed-seed scenes stored under `pkg/gpu_native/baselines/`:

- `scene_01_2d_shapes_text`: 2D rounded rects, gradients, transforms, clipping, polylines, additive circles, and text via `Draw2D` and `Batch2DCache` (`240x180`, `30x30` tiles).
- `scene_02_pbr_shadows`: PBR scene with directional CSM shadows, AgX tonemapping, bloom, and FXAA via `render_pbr_offscreen_cached` (`240x180`, `30x30` tiles).
- `scene_03_skinned_mesh`: Multi-bone articulated skinned meshes lit by sun and point light (`240x180`, `30x30` tiles).
- `scene_04_procedural_sky`: Procedural sunset sky dome, ground grid, geometric props, and translucent quad via `render_sky_scene_offscreen` (`240x180`, `30x30` tiles).
- `scene_05_alpha_blending`: Overlapping `AlphaMode.Blend` glass panes and `AlphaMode.Mask` geometry over an opaque backdrop (`240x180`, `30x30` tiles).
- `scene_06_cpu_sprite_atlas`: Deterministic CPU sprite bake and atlas pack from `pkg/sprite_author` (`40x20`, `16x16` tiles).

Baseline rules differ between CPU and GPU scenes:

- `scene_06_cpu_sprite_atlas` requires an exact Blake3 match and zero tile drift.
- GPU scenes (`scene_01` through `scene_05`) assert exact byte-for-byte same-process repeatability, exact fresh-process Blake3 repeatability across a spawned child process, zero single-frame pops via `check_pops_rgba8`, and per-tile RGBA mean and population standard deviation drift within `1.5` code values against the baseline JSON.
- Each baseline JSON records the GPU `adapter` string alongside the Blake3 digest and per-tile statistics.
- When no Vulkan, Metal, or D3D12 adapter is available, the runner prints an explicit skip notice for the 5 GPU scenes and still verifies `scene_06_cpu_sprite_atlas`.

Approve updated baselines only after intentional rendering changes:

```sh
BLOODY_APPROVE_BASELINES=1 blood test pkg/gpu_native -k "6 representative scenes" --show-output
git diff pkg/gpu_native/baselines/
blood test pkg/gpu_native -k "picture regression" --show-output
```

Set `BLOODY_BASELINES_DIR` or `BLOODY_FAILURE_DIR` to redirect baseline reads or failure outputs during isolated checks.

On mismatch, inspect stderr and the PNG artifacts written under `target/picture_failures/`:

- Baseline drift writes `<scene>_actual.png` and `<scene>_diff.png`. The diff image marks failing tiles over dimmed actual pixels.
- Same-process repeatability failure writes `<scene>_run1.png`, `<scene>_run2.png`, and `<scene>_repeat_diff.png`.
- Stderr logs the expected and actual adapter names, Blake3 digests, worst tile coordinates, worst RGBA channel, peak mean difference, peak standard deviation difference, and failing tile count.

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
