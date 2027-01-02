# Bloody

Bloody is a zero-unsafe, agent-first game engine written in [Blood](https://blood-lang.org/). It pairs a lean compile-time Entity Component System core with pluggable `caps: []` domain modules so 2D games, 3D action games, headless MMO servers, and WebAssembly builds link only the systems they use.

| **Hardware GGX PBR, PCF Shadows, and HDR Bloom** | **Bloody Studio (PBR 3D Sandbox)** |
| :---: | :---: |
| ![Bloody GGX PBR, PCF directional shadows, point lights, and ACES HDR bloom](docs/images/pbr-shadows.webp) | ![Bloody Studio PBR 3D Sandbox with XYZ transform gizmo](docs/images/studio-pbr.webp) |

## Core design

- **Compile-time SoA ECS.** `@derive(ecs.Columns)` and `@derive(ecs.World)` generate typed contiguous columns, generational entity IDs, 256-bit component masks, O(1) indexed relations, singleton resources (`ecs.Resource<T>`), and `ecs.Reflect` JSON and binary codecs without `unsafe` or runtime `Any`.
- **Whole-world value semantics and determinism.** Every `World` clones, compares with NaN-normalizing `ecs.CanonicalEq`, snapshots to JSON or `bind.Pack`, and runs the same code under `Serial`, `Tasks.Deterministic`, and `PoolTasks`.
- **Linear GPU typestates and swappable layers.** `service Gpu` enforces leak-free resource lifetimes across 15 `linear` handle types, with `Gpu.Sim` for headless tests, `Gpu.Native` over `wgpu-native` v29 (Vulkan, Metal, and D3D12), and a zero-import `Gpu.Wasm` pull ABI supporting 2D batching and unified 3D, PBR, shadow, and compute WebGPU commands for `wasm32-unknown-unknown`.
- **64-bit large-world coordinates.** `spatial.WorldPos` stores `f64` coordinates and projects camera-relative `f32` matrices during render extraction.
- **Compile-time plugin architecture and unified Studio protocol.** `@derive(plugin.App)` composes `caps: []` domain plugins with validated execution order, a `WorldView` synced by monotonic `table_write_seq` and `entities_write_seq` counters, and a fixed-timestep `AppLoop`. Coding agents over JSON-RPC 2.0 (`pkg/agent`), the in-process editor (`pkg/editor`), and Bloody Studio (`pkg/studio`) share typed row transactions. Scene edits have undo and redo for each client. Plugins emit declarative `agent.StudioContribution` descriptors and receive `agent.StudioEvent` interactions over live TCP (`RpcServer.poll_app_with`) with zero UI or GPU dependencies in the plugin.
- **Formal checks in `blood test`.** Core invariants in `pkg/ecs`, `pkg/assets`, `pkg/net`, and `pkg/world_stream` run `verify.spec` finite model checks alongside unit tests and `@budget(max_heap_allocs: 0)` checks.

## Package layout

The engine packages under `pkg/` include the core, optional `caps: []` domain modules, and platform backends. Run `ls -1 pkg` for the full list.

### Lean core (`caps: []`)

| Package | Role |
| :--- | :--- |
| `pkg/ecs` | Generational `Entities`, `@derive(ecs.Columns)`, `@derive(ecs.World)`, indexed `Relation<R>`, `Resource<T>`, `EventQueue<T>`, `CommandBuffer`, `StateMachine<T>`, `IntegrateKern` (`Serial` and `Pool`), and `Reflect`. |
| `pkg/spatial` | 64-bit `WorldPos`, `Vec2`, `Vec3`, `Mat4`, `Quat`, `Transform3D`, `LocalTransform3D`, `GlobalTransform3D`, `SpatialGrid2D`, binned-SAH `Bvh3D`, `FixedClock`, and hierarchy propagation. |
| `pkg/input` | `InputFrame`, `ActionMap`, `InputLog`, 256-key `HidKeys`, `GamepadState`, `TouchState`, `ImeState`, and `ActionScheme` with JSON rebinding. |
| `pkg/assets` | Blake3 `AssetId`, `Handle<T>`, `AssetStore<T>`, `AssetServerState`, `AssetGraph` DAG (`verify.spec` proved), pure-Blood glTF 2.0, GLB, DDS, KTX2, and JPEG codecs, WAV, FLAC, and QOA PCM decoding, Ogg container plus Vorbis and Opus header parsing, `DataAssetStore<T>`, `MediaCatalog`, and procedural meshes and textures. |
| `pkg/gpu_api` | Linear-handle `service Gpu` across 15 handle types and 18 texture formats (including BC, ETC2, ASTC, sRGB, `Rgba16Float`, and `Depth32Float`), MSAA, MRT, indirect draw, timestamps, `Gpu.Sim`, and `Gpu.Wasm` (49 opcodes). |
| `pkg/audio_api` | `service Audio` (`play`, `set_bus_gain`, `set_track`, `upload_clip`, `unload_clip`, `play_clip` with `start_sec` and `duration_sec` regions, `set_bus_effect`, `drain_ended_voices`, `clip_readiness`, `register_host_clip`), `Audio.Sim`, `Audio.Wasm`, `VoiceQueue`, and `BusDucker`. |
| `pkg/render` | `RenderGraph.plan`, persistent `linear struct GpuCache`, `Batch2DCache`, `TransientPool`, immediate-mode `Draw2D` with transform and clip stacks (`draw2d.blood`), 2D SDF shapes, rounded rects, linear and radial gradients, five blend modes, sprite, 9-slice, and BiDi `BSDF` SDF text (`text.blood`, `shaping.blood`, `render.default_font`, `render.FontAtlas.from_sdf_bytes`), 3-pass GGX PBR with 3x3 PCF shadows, up to 32 dynamic point and spot lights, 256-light Clustered Forward+, SSAO, SSR, ACES and AgX HDR bloom (`pbr_cache.blood`, `pbr_advanced.blood`), DEFLATE PNG encoder, and 2D and 3D TUI renderer. |
| `pkg/plugin` | Non-generic `plugin.Plugin` trait, `@derive(plugin.App)`, `WorldView`, execution-order validation, `AppLoop` (`step_frame_with`, `step_fixed_n_with`), and Studio contribution routing. |

### Pluggable domain modules (`caps: []`)

| Package | Role |
| :--- | :--- |
| `pkg/physics2d` | Deterministic 2D rigid bodies, convex hulls, GJK and EPA narrowphase, manifolds, joints, `Character2D` `move_and_slide_2d`, triggers, `raycast_2d`, and `Physics2DPlugin`. |
| `pkg/physics3d` | `spatial.Bvh3D` ray, sphere, capsule, and overlap queries (`bvh_raycast`, `bvh_sphere_cast`, `bvh_capsule_cast`, `bvh_overlap_sphere`), `RigidBody3D`, 3D convex hulls, GJK and EPA, warm-started manifolds, island sleeping, joints, `TriMesh3D`, `RaycastVehicle3D`, `Character3D`, `Integrate3DKern` (`Serial` and `Pool`), and `Physics3DPlugin`. |
| `pkg/nav` | Convex polygon `NavMesh`, 3D triangle mesh builder, A* and funnel string-pulling (`find_path`), dynamic obstacles, `CrowdAvoidKern` ORCA avoidance, and `NavPlugin`. |
| `pkg/anim` | `SkeletonAsset`, `AnimClip`, `AnimationGraph` DAG, 1D and 2D blend spaces, morph target tracks, Two-Bone, FABRIK, and Aim IK, `SkinningKern`, `TimelineAsset`, and `AnimPlugin`. |
| `pkg/camera` | `VirtualCamera`, `CameraImpulse`, `CameraBrain` priority blending with 64-bit origin recentering, and `CameraPlugin`. |
| `pkg/vfx` | SoA `ParticleEmitter` and `Particle`, `VfxKern` (`Serial` and `Pool`), billboard and ribbon extraction, `GpuVfxCache` compute particles, and `VfxPlugin`. |
| `pkg/ui_layout` | Flexbox and 2D Grid layout solver over `ChildOf`, scissor clipping, hit-testing, focus navigation, `A11yTree`, and `UiLayoutPlugin`. |
| `pkg/audio_plugin` | `AudioSource3D` and `AudioListener3D` columns, `step_spatial_audio` with inverse, linear, and exponential rolloff and Doppler, the Studio mixer contribution, and `AudioPlugin`. |
| `pkg/scene` | Scene files with one entity per file, strict loading of several scenes into one world, `SceneSet`, unloading, and edits by entity ID with undo and redo. |
| `pkg/tilemap` | 16x16 chunk `tilemap.Layer`, `ChunkMeshCache`, 4-bit autotiling, run-length AABB collider baking, and `TilemapPlugin`. |
| `pkg/sprite` | Strict `bloody.spritesheet/1` manifests, Aseprite JSON importer, `SpritePlayer`, `step_players`, and `extract_sprites` with `pixel_snap`. Includes world-space box and socket queries, reserved-slot `upload_sheet`, and `SpritePlugin`. |
| `pkg/sprite_author` | CPU-only `bloody.sprite/1` 2D sprite authoring core with pixel and supersampled vector rasterizers, `PoolTasks` baking, atlas packing, APNG and filmstrip encoders, and a six-check `audit`. Includes `SpriteAuthorPlugin` and the Python SDK (`pkg/sprite_author/sdk/bloody_sprite.py`). |
| `pkg/gas` | Hierarchical `TagSet` bitsets, `Attribute`, `ActiveEffect` stacks, `AbilitySlot`, `PredictionKey` rollback, and `GasPlugin`. |
| `pkg/world_stream` | 64-bit `CellCoord` World Partition streaming (`verify.spec` proved), nested `PrefabDef` instantiation with `EntityMapper` overrides, and `WorldStreamPlugin`. |
| `pkg/net` | Policy-driven `WorldDelta` and `InterestDelta`, `NetEntityMap`, `PredictionBuffer` (`verify.spec` proved), `SnapshotInterpolator`, `LagCompensationHistory`, RFC 6455 binary framing, `Transport.Sim`, and `NetPlugin`. |
| `pkg/diagnostics` | Ring-buffered `Profiler`, `DiagnosticsStore`, Chrome Trace JSON export, 2D and 3D `DebugGizmos`, and `DiagnosticsPlugin`. |
| `pkg/render_sky` | Optional stylized procedural sky dome, flat-faceted, translucent, and additive 3D composite, persistent `SkyGpuCache`, `SKY3` Wasm pull-ABI encoder, and `RenderSkyPlugin`. |
| `pkg/hot_reload` | `ReloadSession` (layout-sensitive ABI hash check and automatic JSON schema migration), `service FileWatcher`, and `HotReloadPlugin`. |
| `pkg/scripting` | Blood-syntax lexer, parser, fuel-budgeted deterministic VM, hot-reload preserving globals, generic `W: ecs.Reflect` bridge, and `ScriptingPlugin`. |

### Platform backends and tooling

- **Native backends.** `pkg/gpu_native` (`wgpu-native` v29 with Wayland, X11, Metal, and Win32 surface attachment, swapchains, compute, readback), `pkg/platform_native` (Linux Wayland and X11, macOS Cocoa and `CAMetalLayer`, Windows Win32, mobile bridges, cross-platform gamepads with rumble, PNG and WebP decoding), `pkg/app_runner` (shared native window, GPU, and audio lifecycle driver), `pkg/audio_native` (64-voice synth, PCM clip mixer, per-bus DSP, and `set_track` music playback over PipeWire, PulseAudio, ALSA, CoreAudio, and WASAPI), `pkg/server_native` (`MultiZoneServer<W>`, `Transport.TcpPeer`, `Transport.UdpPeer`, and `Transport.UdpReliablePeer` over `std.sys.Net`), `pkg/hot_reload_native` (`hot_reload_native.NativeWatcher` over Blood's pure-Blood `watch` package using Linux `inotify`, macOS `FSEvents`, and Windows `ReadDirectoryChangesExW`), and `pkg/plugin_native` (optional C-ABI dynamic plugin loader over `dlopen` and `LoadLibraryA`).
- **Fonts.** `pkg/render` loads pure-Blood `BSDF` signed-distance-field font atlases at runtime with zero C dependencies through `render.default_font` and `render.FontAtlas.from_sdf_bytes`. The offline FreeType baker in `tools/bake_font/bake_font.c` generates `BSDF` atlases from TrueType and OpenType files at build time.
- **WebAssembly.** `pkg/platform_wasm` (zero-import pull-ABI bridge, unified 2D, 3D, PBR, and compute WebGPU executor in `bloody_webgpu.js`, browser gamepads, touch, IME, and `fetch` plus IndexedDB asset caching, saves up to 16 MiB in localStorage or IndexedDB, and `bloody_webhost.js`, which connects a module to its canvas, input, audio, saves, and frame loop), `pkg/wasm_smoke`.
- **Agent and editor tooling.** `pkg/agent` (JSON-RPC 2.0 protocol, typed row transactions, `StudioContribution` and `StudioEvent` registry), `pkg/agent_native` (batch stdio and live non-blocking TCP JSON-RPC server with `poll_app_with` and client), `pkg/scene_native` (multi-client scene server `Instance`, `serve` command with per-fixed-step callbacks, and `check` CLI validator), `pkg/sprite_author_native` (CPU-only 2D sprite authoring CLI `validate`, `render`, `audit`, `pack`, `build`, and `serve` for Bloody Studio), `pkg/inspect_cli`, `pkg/editor` (in-process controller plus 2D and 3D viewport transform gizmos), `pkg/studio` (standalone desktop Studio built on Blood's native `ui` and `ui.kit` packages with five workspaces, live plugin contributions, GPU viewport, and TCP attach), `pkg/test_runner`.

### Rendering and input notes

- **HDR sky domes in `pkg/render`.** `pkg/render_sky` is a separate optional SDR composite pipeline. Games that render HDR scenes with `render.GpuCache` should draw a camera-centered dome with `unlit: true`, `no_fog: true`, and `cast_shadows: false`. Add a custom material when you need procedural sky shading so the dome shares the PBR depth buffer and HDR tonemapping.
- **Post-tonemap depth passes in `pkg/render`.** To add screen-space depth effects such as underwater tint, depth of field, or gravitational lensing, call `render.encode_pbr_to_target` with your own encoder and target, finish and submit that encoder, then call `cache.commit_taa_frame()` and `cache.release_frame_resources()`. If submission fails or the encoder is abandoned, call `cache.discard_pending_taa()` and `cache.release_frame_resources()` before encoding another frame. Look up the scene depth texture through `cache.pbr_pool[0].slot_for_resource(cache.pbr_targets.depth)` and `cache.pbr_pool[0].textures[slot]`, then pass that texture to a follow-up pass such as `render.execute_dof_to_target` in `pkg/render/dof.blood`. Custom static PBR shaders choose between opaque or masked mode and alpha-blended mode at shader creation time.
- **Planar reflections in `pkg/render`.** Render a reflection pass from a mirrored camera with `clip_plane` set on the PBR camera to discard geometry behind the reflection plane. Bind the reflection texture through a borrowed GPU texture slot with `Batch2DCache.bind_texture_slot` or `Batch2DCache.bind_texture_slot_with_sampler`, or bind it in `@group(1)` of a custom PBR material.
- **Triplanar shading in custom PBR materials.** Compile a custom PBR fragment shader with `GpuCache.create_material_shader` that samples world-space XY, XZ, and YZ projections blended by the surface normal, then bind material resources with `GpuCache.create_material`.
- **Pixel fonts and HUD font registration.** Build a bitmap font atlas with `render.pixel_font`, or load `render.default_font` or `render.FontAtlas.from_sdf_bytes`. Register borrowed fonts on `render.Draw2D` with `register_font` so one HUD pass switches fonts by `FontId` without moving atlas ownership.
- **Prop and tile atlas packing.** Call `pack_folder` in `pkg/sprite_author/sdk/bloody_sprite.py` to pack a directory of transparent PNG frames into one `bloody.spritesheet/1` atlas, or call `pack_documents` to render and combine multiple prop, tile, or animated sprite documents into one sheet.
- **Cross-table ECS queries and WebHost frame stats.** Use `ecs.filter_entities` and `ecs.intersect_entities` in `pkg/ecs` to filter and join entity lists across multiple component tables. In browser builds, `BloodyWebHost.onFrame(host, dtSec, nowMs, stats)` and `host.lastFrameStats` report `cpuMs`, `frameMs`, per-frame `gpu` counter deltas, and cumulative `gpuTotal` counters.
- **Browser canvas snapshots and single-file packaging.** Call `canvas.toBlob` inside `BloodyWebHost.onFrame`, which runs after GPU submission in the same browser task. In a DOM button click handler, set a pending flag and capture on the next `onFrame` call. A call to `canvas.toBlob` outside the frame task may return a blank canvas. To package a standalone HTML file, build with `blood build <pkg> --release --opt z --target wasm32-unknown-unknown --emit cdylib -o game.wasm` and run `blood run repo_tools.main -- pack-web --wasm game.wasm --entry main.mjs --out game.html`.
- **Raw input and convenience axes.** `InputFrame.axis_x` and `InputFrame.axis_y` combine `WASD` and arrow keys for quick 2D and 3D movement. Merging gamepad sticks and D-pad into those axes through `platform_native.merge_gamepad_axes` is opt-in. Games that need separate keyboard, arrow, D-pad, or dual-stick bindings should read `InputFrame.hid_keys`, `GamepadState`, or `input.ActionScheme` directly.

### Build and workflow notes

- **Cached package paths and scoped checks.** Run `blood pkg info <name>` to print the cached filesystem path of a locked package. When sibling workspace files have temporary parse errors, pass a package directory such as `blood check pkg/render` or `blood test pkg/render` to check or test that package in isolation.
- **Temporary directories.** Set `TMPDIR` to redirect temporary files and default output paths for `blood test`, `pkg/sprite_author/sdk/bloody_sprite.py`, `pkg/modeler/sdk/bloody_modeler.py`, `inspect_cli`, and `studio` away from `/tmp`.
- **Release build logging.** Plain `blood build` strips `dbg` calls. Pass `--dev` to keep `dbg` output during development, or use `diagnostics.Logger` and `std.sys.Stdio.eprintln` in release builds.

## Example games

The example packages under `games/` exercise the engine layers and keep game logic out of `pkg/`. Run `ls -1 games` for the directory list.

- **Plugin-based apps.** `games/arena3d` (3D physics, navigation, scripting, diagnostics, and live TCP attach) and `games/dungeon_crawl` (combat and loot plugins) compose plugins with `@derive(plugin.App)` and `plugin.AppLoop`.
- **Pong.** `games/pong_sim`, `games/pong_native`, and `games/pong_wasm` share one simulation rendered in 2D, 3D, TUI, and WebAssembly.
- **2D sprites.** `games/sprite_demo_sim`, `games/sprite_demo`, and `games/sprite_demo_wasm` share one simulation over `pkg/sprite` for native and WebAssembly builds.
- **3D toon character.** `games/anime_pilot` builds a 3D anime character in Blood code with custom WGSL toon and curve-drawn face shaders over `gpu_api.Gpu`. It runs skeletal animation through `pkg/anim`, simulates spring-bone hair and coat motion, and renders headless PNG frames with the `studio` subcommand.
- **Stress tests.** `games/solar_colony` and `games/swarm2d`.

## Quick start

Install [Blood](https://github.com/anomalyco/blood#get-started) on `PATH`. The workspace pins [Blood 0.0.30](https://github.com/anomalyco/blood/releases/tag/v0.0.30). On Linux and macOS, Blood downloads the pinned version on first use. Your default compiler stays unchanged.

On Linux, install Clang 19 or newer, `ld.lld`, and a Vulkan driver. Run `bash scripts/setup-linux.sh` to install the checksum-pinned `wgpu-native` v29.0.1.1 static archive into `pkg/gpu_native/.wgpu`, or pass `--prefix /usr/local` for out-of-tree `.Git` workspaces. Run `bash scripts/test-gpu-smoke.sh` (`--lavapipe`, `--hardware`, or `--all`) to verify the native GPU shim and adapter selection on Linux or macOS. The native builds also need development headers for X11, Wayland, XCB, xkbcommon, FreeType, HarfBuzz, Fontconfig, and ALSA.

For Apple Silicon, follow the [macOS setup and tests](docs/macos.md). The WebAssembly checks need `wasm-ld` and Node.js.

1. Check all packages and run the full test suite:

```sh
blood pkg fetch
blood check
blood test --all-reaching
blood lint pkg/ games/
```

2. Build and run Pong in 2D, 3D, or TUI on native Vulkan:

```sh
blood build pong_native.main -o /tmp/pong_native
/tmp/pong_native render-2d /tmp/pong_2d.png
/tmp/pong_native render-3d /tmp/pong_3d.png
/tmp/pong_native tui
```

3. Build and verify both WebAssembly modules in Node.js. The smoke test compares serial and pooled ECS integration across 513 rows before it checks the WebGPU commands. The last command checks the WebAudio host against a mock `AudioContext`. Blood runs the pool on one thread in WebAssembly. Both modules require zero host imports.

```sh
blood build pong_wasm --release --target wasm32-unknown-unknown --emit cdylib -o /tmp/pong.wasm
node games/pong_wasm/web/host.mjs /tmp/pong.wasm

blood build wasm_smoke --release --target wasm32-unknown-unknown --emit cdylib -o /tmp/wasm_smoke.wasm
node pkg/platform_wasm/web/verify_webgpu_abi.mjs /tmp/wasm_smoke.wasm
node pkg/platform_wasm/web/verify_webaudio.mjs
node pkg/platform_wasm/web/verify_webhost.mjs
```

4. Build Bloody Studio and write a PNG image of it with a demo world:

```sh
blood build studio.main -o /tmp/bloody_studio
/tmp/bloody_studio demo /tmp/studio_pbr.png
```

[Studio](#studio) shows how to edit a game's scenes with Bloody Studio.

### External game starter and API lookup

Copy [templates/starter/](templates/starter/README.md) to start an out-of-tree game that consumes Bloody packages through `.Git` dependencies. The template includes a pure `caps: []` simulation (`pkg/game_sim`), a native desktop binary (`pkg/game_native`), a WebAssembly module (`pkg/game_wasm`), and a browser page (`web/`).

Search Bloody public symbols, signatures, and doc comments with `repo_tools api-search`:

```sh
blood run repo_tools.main -- api-search "Draw2D" --pkg render
blood run repo_tools.main -- api-search "InputFrame" --pkg input
```

Verify out-of-tree `.Git` resolution, Linux Xvfb desktop launches, and headless Chromium WebGPU rendering with these commands:

```sh
blood run repo_tools.main -- verify-external-git
blood run templates/starter/scripts/verify_local.blood -- --native
blood run repo_tools.main -- verify-native-xvfb
node scripts/verify_browser_webgpu.mjs
```

`repo_tools verify-native-xvfb` skips with exit code `0` when neither `xvfb-run` nor `Xvfb` is installed. `scripts/verify_browser_webgpu.mjs` skips with exit code `0` when Playwright is not installed. Pass `--require` to either command to exit with status `1` instead.

## Scene files

Each entity lives in one JSON file at `scenes/<scene>/<id>.json`. The file is a single line with an `id` and a `rows` object. References inside the same scene use `{"$ref":"<id>"}`. This example is `games/arena3d/scenes/station/satellite-75121b53.json`:

```json
{"id":"satellite-75121b53","rows":{"bodies":{"cb":0.16,"cg":0.48,"cr":0.98,"pitch":0.25,"px":100000004.0,"py":0.8,"pz":-50000000.0,"scale":0.95,"yaw":0.0},"child_of":[{"$ref":"core-a1f3086c"}],"orbits":{"height":0.8,"phase":0.0,"radius":4.0,"speed":0.9}}}
```

1. Build `arena3d` and validate its scenes from the repository root. `check` prints one problem per line and exits with status `1` if any file fails validation:

```sh
blood build arena3d.main -o /tmp/arena3d
/tmp/arena3d check
```

2. Start the scene server on loopback port `7777` so multiple clients can edit scenes and run the game together. Pass `--scenes <a,b>` to load a subset of scenes, or `--scenes ""` to start with no scenes loaded:

```sh
/tmp/arena3d serve --port 7777
```

To serve on a non-loopback address, pass `--host <ip>` with an IPv4 or IPv6 literal. Set `BLOODY_RPC_TOKEN` to a non-empty value. The server exits before opening a socket when a non-loopback bind has no token:

```sh
BLOODY_RPC_TOKEN=secret /tmp/arena3d serve --host 100.94.70.9 --port 7777
```

`BLOODY_RPC_TOKEN` authenticates requests but does not encrypt TCP traffic. Use `tailscale serve --tcp` or `ssh -L` for encrypted transport. Shared tailnets still need `BLOODY_RPC_TOKEN` with `tailscale serve --tcp`.

3. Build `inspect_cli`, write a reversible `SetRow` edit to `edit.json`, and inspect, edit, play, hold, and watch the server from a second terminal:

```json
{
	"changes": [
		{
			"SetRow": {
				"scene": "station",
				"id": "satellite-75121b53",
				"table": "orbits",
				"before": "{\"height\":0.8,\"phase\":0.0,\"radius\":4.0,\"speed\":0.9}",
				"row": "{\"height\":0.8,\"phase\":0.0,\"radius\":4.0,\"speed\":1.5}"
			}
		}
	]
}
```

```sh
blood build inspect_cli.main -o /tmp/inspect_cli
/tmp/inspect_cli --port 7777 scene-get station satellite-75121b53
/tmp/inspect_cli --port 7777 scene-edit @edit.json
/tmp/inspect_cli --port 7777 play-start --live
/tmp/inspect_cli --port 7777 hold -- git merge feature
/tmp/inspect_cli --port 7777 wait scenes play
```

See the [Scene and RPC reference](docs/scenes-and-rpc.md) for the entity file schema, JSON-RPC methods, concurrency rules, `events.next` protocol, and full `inspect_cli` command list.

### Studio

1. Start the game server in one terminal:

```sh
/tmp/arena3d serve --port 7777
```

2. Attach Bloody Studio in a second terminal. Run `attach` once per user, and run `inspect_cli` against the same port at the same time:

```sh
/tmp/bloody_studio attach 7777
```

The full form is `studio attach [target] [--host <host>] [--port <port>]` with default `127.0.0.1:7777`. The positional target accepts these forms: `7777`, `100.94.70.9`, `100.94.70.9:7777`, `dev-box`, `dev-box:7777`, `[fd7a::1]:7777`, `fd7a::1`. Studio reads `BLOODY_RPC_TOKEN` from the environment. It ignores `BLOODY_RPC_HOST` and `BLOODY_RPC_PORT`. To attach to a remote server, set `BLOODY_RPC_TOKEN` and pass the host as the target or with `--host`:

```sh
BLOODY_RPC_TOKEN=secret /tmp/bloody_studio attach 100.94.70.9:7777
```

3. Pass `--out <file.png>` to capture a PNG image of Studio with the first entity selected and exit without opening a window:

```sh
/tmp/bloody_studio attach 7777 --out /tmp/studio_attached.png
```

In the Studio window, select a scene entity in the outliner and edit its rows in the inspector. Click **Apply** to write the scene file, or click **Discard** to drop local changes. Use **Play**, **Play live**, and **Stop** to test the game without writing simulation ticks back to disk. See [Studio multi-client behavior](docs/scenes-and-rpc.md#studio-multi-client-behavior) for drafts, gizmos, row-level undo rules, and scene-free hosts.

## Documentation

- [Architecture RFC](docs/rfc-0001-architecture.md)
- [Plugin architecture RFC](docs/rfc-0002-plugins.md)
- [2D sprite runtime and authoring RFC](docs/rfc-0003-2d-sprites.md)
- [Scene and RPC reference](docs/scenes-and-rpc.md)
- [Apple Silicon macOS setup](docs/macos.md)
- [Bevy parity audit](docs/bevy-parity-gaps.md)
- [Godot 4 parity audit](docs/godot-parity-gaps.md)
- [Unity 6 parity audit](docs/unity-parity-gaps.md)
- [Unreal Engine 5 parity audit](docs/unreal-parity-gaps.md)
