# Bloody starter template

This directory is a standalone Blood workspace that consumes Bloody packages through `.Git` dependencies. Copy this directory into your own repository to start a 2D native and WebAssembly game without adding your code to the Bloody workspace.

## Workspace layout

| Path | Role |
| :--- | :--- |
| `workspace.blood` | Pins Blood `0.0.25` and declares `pkg/game_sim`, `pkg/game_native`, and `pkg/game_wasm`. |
| `pkg/game_sim/` | Pure `caps: []` simulation depending on Bloody `input`, `spatial`, `render`, `gpu_api`, and `audio_api`. It reads unified `input.InputFrame` coordinates in framebuffer pixels with a top-left Y-down origin and latched key or pointer presses. |
| `pkg/game_native/` | Native desktop executable with Blood FFI allowlists (`bgn_*`, `bpn_*`, `ban_*`), `app_runner.open_session` and `app_runner.run_session_steps` windowed startup, and a `headless` verification command using `app_runner.run_session_headless`. |
| `pkg/game_wasm/` | `wasm32-unknown-unknown` `cdylib` module using `gpu_api.wasm_state_new()`, `audio_api.wasm_audio_state_new()`, `platform_wasm.poll_input_frame()`, and `platform_wasm.drain_ended_audio_voices()`. It requires zero JavaScript export patches. |
| `web/` | Minimal HTML page and `main.mjs` module that pass the canvas, `starter.wasm`, and `BloodyWebAudio` to `createBloodyWebHost`. |

## Quick start

1. Copy `templates/starter/` to a new directory and set `url` and `rev` in `pkg/*/package.blood` to the Bloody commit you want to pin.
2. Lock, fetch, and check the workspace:

```sh
blood pkg lock
blood pkg fetch
blood check
blood test game_sim
```

3. Build and run the native binary in windowed mode or headless verification mode:

```sh
blood build game_native.main -o target/game_native
./target/game_native
./target/game_native headless /tmp/starter.png 30
```

4. Build the WebAssembly module:

```sh
blood build game_wasm --release --target wasm32-unknown-unknown --emit cdylib -o web/starter.wasm
```

Serve the workspace and Bloody's `pkg/platform_wasm/web/` files over HTTP, then open `web/index.html` in a WebGPU-capable browser. If you host `pkg/platform_wasm/web/` under another path, update the two import map entries in `web/index.html`.

## Verify against a local Bloody checkout

Run the local verification script from this directory to test `.Git` resolution, unit tests, and Wasm ABI exports in a temporary copy without creating a `package.lock` file in the template:

```sh
node scripts/verify_local.mjs --bloody /path/to/bloody
node scripts/verify_local.mjs --bloody /path/to/bloody --native
```

## Look up Bloody APIs

From a Bloody checkout, search public symbols, signatures, and doc comments before writing game code:

```sh
node scripts/api-search.mjs "Draw2D" --pkg render
node scripts/api-search.mjs "InputFrame" --pkg input
node scripts/api-search.mjs "drain_ended" --pkg platform_wasm
```
