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
| `pkg/assets` | Blake3 `AssetId`, `Handle<T>`, `AssetStore<T>`, `AssetServerState`, `AssetGraph` DAG (`verify.spec` proved), pure-Blood glTF 2.0, GLB, WAV, FLAC, OGG, DDS, KTX2, and JPEG codecs, `DataAssetStore<T>`, `MediaCatalog`, and procedural meshes and textures. |
| `pkg/scene` | Scene files with one entity per file, strict loading of several scenes into one world, `SceneSet`, unloading, edits by entity ID with undo and redo, and the `check` command for games. |
| `pkg/gpu_api` | Linear-handle `service Gpu` across 15 handle types and 18 texture formats (including BC, ETC2, ASTC, sRGB, `Rgba16Float`, and `Depth32Float`), MSAA, MRT, indirect draw, timestamps, `Gpu.Sim`, and `Gpu.Wasm` (49 opcodes). |
| `pkg/audio_api` | `service Audio` (`play`, `set_bus_gain`, `set_track`, `upload_clip`, `unload_clip`, `play_clip` with `start_sec` and `duration_sec` regions, `set_bus_effect`, `drain_ended_voices`, `clip_readiness`, `register_host_clip`), `Audio.Sim`, `Audio.Wasm`, `VoiceQueue`, and `BusDucker`. |
| `pkg/render` | `RenderGraph.plan`, persistent `linear struct GpuCache`, `Batch2DCache`, `TransientPool`, immediate-mode `Draw2D` with transform and clip stacks (`draw2d.blood`), 2D SDF shapes, rounded rects, linear and radial gradients, five blend modes, sprite, 9-slice, and BiDi TrueType text (`text.blood`, `shaping.blood`), 3-pass GGX PBR with 3x3 PCF shadows, up to 32 dynamic point and spot lights, 256-light Clustered Forward+, SSAO, SSR, ACES and AgX HDR bloom (`pbr_cache.blood`, `pbr_advanced.blood`), DEFLATE PNG encoder, and 2D and 3D TUI renderer. |
| `pkg/plugin` | Non-generic `plugin.Plugin` trait, `@derive(plugin.App)`, `WorldView`, execution-order validation, `AppLoop` (`step_frame_with`, `step_fixed_n_with`), and Studio contribution routing. |

### Pluggable domain modules (`caps: []`)

| Package | Role |
| :--- | :--- |
| `pkg/physics2d` | Deterministic 2D rigid bodies, convex hulls, GJK and EPA narrowphase, manifolds, joints, `Character2D` `move_and_slide_2d`, triggers, `raycast_2d`, and `Physics2DPlugin`. |
| `pkg/physics3d` | Binned-SAH `BvhTree3D`, `RigidBody3D`, 3D convex hulls, GJK and EPA, warm-started manifolds, island sleeping, joints, `TriMesh3D`, `RaycastVehicle3D`, `Character3D`, `Integrate3DKern` (`Serial` and `Pool`), and `Physics3DPlugin`. |
| `pkg/nav` | Convex polygon `NavMesh`, 3D triangle mesh builder, A* and funnel string-pulling (`find_path`), dynamic obstacles, `CrowdAvoidKern` ORCA avoidance, and `NavPlugin`. |
| `pkg/anim` | `SkeletonAsset`, `AnimClip`, `AnimationGraph` DAG, 1D and 2D blend spaces, morph target tracks, Two-Bone, FABRIK, and Aim IK, `SkinningKern`, `TimelineAsset`, and `AnimPlugin`. |
| `pkg/camera` | `VirtualCamera`, `CameraImpulse`, `CameraBrain` priority blending with 64-bit origin recentering, and `CameraPlugin`. |
| `pkg/vfx` | SoA `ParticleEmitter` and `Particle`, `VfxKern` (`Serial` and `Pool`), billboard and ribbon extraction, `GpuVfxCache` compute particles, and `VfxPlugin`. |
| `pkg/ui_layout` | Flexbox and 2D Grid layout solver over `ChildOf`, scissor clipping, hit-testing, focus navigation, `A11yTree`, and `UiLayoutPlugin`. |
| `pkg/audio_plugin` | `AudioSource3D` and `AudioListener3D` columns, `step_spatial_audio` with inverse, linear, and exponential rolloff and Doppler, the Studio mixer extension, and `AudioPlugin`. |
| `pkg/tilemap` | `Camera2D`, 16x16 chunk `tilemap.Layer`, `ChunkMeshCache`, 4-bit autotiling, run-length AABB collider baking, and `TilemapPlugin`. |
| `pkg/gas` | Hierarchical `TagSet` bitsets, `Attribute`, `ActiveEffect` stacks, `AbilitySlot`, `PredictionKey` rollback, and `GasPlugin`. |
| `pkg/world_stream` | 64-bit `CellCoord` World Partition streaming (`verify.spec` proved), nested `PrefabDef` instantiation with `EntityMapper` overrides, and `WorldStreamPlugin`. |
| `pkg/net` | Policy-driven `WorldDelta` and `InterestDelta`, `NetEntityMap`, `PredictionBuffer` (`verify.spec` proved), `SnapshotInterpolator`, `LagCompensationHistory`, RFC 6455 binary framing, `Transport.Sim`, and `NetPlugin`. |
| `pkg/diagnostics` | Ring-buffered `Profiler`, `DiagnosticsStore`, Chrome Trace JSON export, 2D and 3D `DebugGizmos`, and `DiagnosticsPlugin`. |
| `pkg/render_sky` | Optional stylized procedural sky dome, flat-faceted, translucent, and additive 3D composite, persistent `SkyGpuCache`, `SKY3` Wasm pull-ABI encoder, and `RenderSkyPlugin`. |
| `pkg/hot_reload` | `ReloadSession` (layout-sensitive ABI hash check and automatic JSON schema migration), `service FileWatcher`, and `HotReloadPlugin`. |
| `pkg/scripting` | Blood-syntax lexer, parser, fuel-budgeted deterministic VM, hot-reload preserving globals, generic `W: ecs.Reflect` bridge, and `ScriptingPlugin`. |

### Platform backends and tooling

- **Native backends.** `pkg/gpu_native` (`wgpu-native` v29 with Wayland, X11, Metal, and Win32 surface attachment, swapchains, compute, readback), `pkg/platform_native` (Linux Wayland and X11, macOS Cocoa and `CAMetalLayer`, Windows Win32, mobile bridges, cross-platform gamepads with rumble, PNG and WebP decoding, FreeType TrueType font atlas rasterizer), `pkg/audio_native` (64-voice synth, PCM clip mixer, per-bus DSP, and `set_track` music playback over PipeWire, PulseAudio, ALSA, CoreAudio, and WASAPI), `pkg/server_native` (`MultiZoneServer<W>`, `Transport.TcpPeer`, `Transport.UdpPeer`, and `Transport.UdpReliablePeer` over `std.sys.Net`), `pkg/hot_reload_native` (`FileWatcher.Native` over Linux `inotify`, macOS `kqueue`, Windows `ReadDirectoryChangesW`, and polling fallback), and `pkg/plugin_native` (optional C-ABI dynamic plugin loader over `dlopen` and `LoadLibraryA`).
- **WebAssembly.** `pkg/platform_wasm` (zero-import pull-ABI bridge, unified 2D, 3D, PBR, and compute WebGPU executor in `bloody_webgpu.js`, browser gamepads, touch, IME, and `fetch` plus IndexedDB asset caching, saves up to 16 MiB in localStorage or IndexedDB, and `bloody_webhost.js`, which connects a module to its canvas, input, audio, saves, and frame loop), `pkg/wasm_smoke`.
- **Agent and editor tooling.** `pkg/agent` (JSON-RPC 2.0 protocol, typed row transactions, `StudioContribution` and `StudioEvent` registry), `pkg/agent_native` (batch stdio and live non-blocking TCP JSON-RPC server with `poll_app_with` and client, and the `serve` command for games), `pkg/inspect_cli`, `pkg/editor` (in-process controller plus 2D and 3D viewport transform gizmos), `pkg/studio` (standalone desktop Studio built on Blood's native `ui` and `ui.kit` packages with five workspaces, live plugin contributions, GPU viewport, and TCP attach), `pkg/test_runner`.

## Example games

Seven game packages under `games/` exercise every engine layer without placing game logic in `pkg/*`:

- **Plugin-based apps.** `games/arena3d` (3D physics, navigation, scripting, diagnostics, and live TCP attach) and `games/dungeon_crawl` (combat and loot plugins) compose plugins with `@derive(plugin.App)` and `plugin.AppLoop`.
- **Pong.** `games/pong_sim`, `games/pong_native`, and `games/pong_wasm` share one simulation rendered in 2D, 3D, TUI, and WebAssembly.
- **Additional stress tests.** `games/solar_colony` and `games/swarm2d`.

## Quick start

Install [Blood](https://github.com/anomalyco/blood#get-started) on `PATH`. The workspace pins [Blood 0.0.22](https://github.com/anomalyco/blood/releases/tag/v0.0.22). On Linux and macOS, Blood downloads the pinned version on first use. Your default compiler stays unchanged.

On Linux, install Clang 19 or newer, `ld.lld`, and a Vulkan driver. Install `wgpu-native` v29 under `/usr/local`. The native builds also need development headers for X11, Wayland, XCB, xkbcommon, FreeType, HarfBuzz, Fontconfig, libpng, and ALSA. Studio uses a [patch to the Linux UI header](https://github.com/devteapot/blood/commit/f19c0aaec904654adb33478e635fef96d256ce4f) for [Blood issue 229](https://github.com/anomalyco/blood/issues/229). The package lock includes the patch.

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

4. Build Bloody Studio and write a picture of it with a demo world:

```sh
blood build studio.main -o /tmp/bloody_studio
/tmp/bloody_studio demo /tmp/studio_pbr.png
```

[Studio](#studio) describes how to edit the scenes of a game with it.

## Scene files

Each entity is one file at `scenes/<scene>/<id>.json`. The file is one line of JSON that holds the entity's ID and its table rows. A reference to another entity is `{"$ref":"<id>"}`, and it must stay inside the scene. This is a satellite from `games/arena3d/scenes/station`:

```json
{"id":"satellite-75121b53","rows":{"bodies":{"cb":0.16,"cg":0.48,"cr":0.98,"pitch":0.25,"px":100000004.0,"py":0.8,"pz":-50000000.0,"scale":0.95,"yaw":0.0},"child_of":[{"$ref":"core-a1f3086c"}],"orbits":{"height":0.8,"phase":0.0,"radius":4.0,"speed":0.9}}}
```

`scene.load_dir` loads every scene directory, or changes nothing and reports every problem. Run `check` from the repository root to load a game's scenes without starting it. It prints one problem per line with the file path first, and exits with status 1 if there are any:

```sh
blood build arena3d.main -o /tmp/arena3d
/tmp/arena3d check
```

### Editing scenes while a game runs

Run `serve` from the repository root to let several clients edit the scenes and play the game in one process:

```sh
/tmp/arena3d serve --port 7777
```

It listens on 127.0.0.1 and prints one line with the address when it is ready. Without `--port` it picks a free port. If the scenes do not load, it prints the problems and exits with status 1.

Each request is one line of JSON, and `params_json` is a string that holds the parameters:

```json
{"id":1,"method":"scene.get","params_json":"{\"scene\":\"station\",\"id\":\"core-a1f3086c\"}"}
```

| Method | Parameters | Result |
|---|---|---|
| `scene.list` | `{}` | Every scene with its entity IDs, and the live entity behind each ID. |
| `scene.get` | `{"scene":"station","id":"core-a1f3086c"}` | The rows that the file of this entity holds. |
| `scene.edit` | `{"changes":[{"Delete":{"scene":"station","id":"core-a1f3086c"}}]}` | What changed in each row. The other changes are `SetRow`, `RemoveRow`, and `Spawn`. |
| `scene.undo`, `scene.redo` | `{}` | What changed in each row. A client undoes only its own edits, and only until it disconnects. |
| `scene.hold`, `scene.release` | `{}` | The status. Between the two, the server leaves the scene files alone. |
| `play.start` | `{"live":false}` | The status. The game starts at tick 0 from the scene files. |
| `play.stop` | `{}` | The status. The game's world is discarded. |
| `events.next` | `{"keys":["scenes"]}` | Which of the listed things changed. The server holds the request until one does. |

An edit writes the files before it answers. `SetRow` and `RemoveRow` carry the row that the client last saw in `before`, and the server refuses the edit if the file holds something else. If somebody changed those files outside the server, the server refuses the edit with `disk_changed` and loads the files again.

The server watches the scene files. When they change outside the server, for example through `git checkout`, it waits until they have been left alone for 0.1 seconds and then loads them once. The undo histories of the clients stay. If the files do not load, the scenes keep what they held before, and `studio.status` lists the reasons in `problems` until a load succeeds. Entities whose files are fine can still be edited. `world_seq` in the status increases with each load while the game is stopped, and the live handles from before it are then invalid.

A client sends `scene.hold` before it changes many files, for example with `git merge`. Until the same client sends `scene.release` or closes its connection, `scene.edit`, `scene.undo`, `scene.redo`, and `play.start` fail with `held` for every client, and the server loads no files. Several clients can hold at the same time. When the last hold ends, the server compares all files once and loads them if they differ. The status that `scene.release` returns has the `problems`, and `held` is true if another client still holds.

`play.start` builds a second copy of the game, so nothing from the simulation reaches the files. While the game plays, `world.*`, `sim.*`, and `studio.*` requests use that copy. While it is stopped, requests that would change the world fail with `not_playing`. With `"live":true`, scene edits also apply to the running game, and only the fields that an edit changed are overwritten.

A client that shows the scenes or the game sends `events.next` to hear about changes, so it does not have to poll. The answer has only names, and the client then asks for those things again. It works in three steps:

1. Send `{"keys":["scenes","table:bodies"]}`. The server answers at once, for example with `{"instance":"9f86d081884c7d65","seq":12,"changed":[]}`.
2. Load what the keys stand for.
3. Send the same keys with `"since":12,"instance":"9f86d081884c7d65"`. The server answers as soon as one of the keys changed after 12, for example with `{"instance":"9f86d081884c7d65","seq":14,"changed":["scenes"]}`. Load the things in `changed`, and repeat this step with the new `seq`.

A change between two requests is not lost, because the next request is then answered at once. Several changes of one key are one entry. The server draws `instance` at random when it starts. If the client sends the one of an earlier server, the answer comes at once and lists every key.

| Key | Changes with |
|---|---|
| `entities` | The set of entities in the world that answers `world.*` requests. |
| `table:<name>` | The rows of one table or resource in that world. |
| `scenes` | What `scene.list` and `scene.get` return, and `held` and `problems` in the status. |
| `play` | `playing`, `live`, `paused`, `files_newer`, and `world_seq` in the status. |
| `plugins` | The panels, extensions, and preview images of the plugins. |
| `media` | The media catalog. |
| `viewport` | The state that the next picture will show, or a picture that the host published. |

`play.start`, `play.stop`, and a load of the files while the game is stopped replace the world, so they change `entities` and every `table:<name>`. While the game runs, a table that a system writes changes with every tick.

An empty list of keys fails with `bad_params`. A key that the server does not have fails with `unknown_key`, for example a table that does not exist. A host that serves one world without scenes has no `scenes` key. It has `play`, because `studio.pause` works there.

A connection answers its requests in order, so a request behind a waiting `events.next` waits as well. Use a second connection for the other requests. The client must keep its sending side open while it waits. Otherwise the server takes it for gone and closes the connection without an answer.

`inspect_cli` sends these requests from a shell. `hold` keeps the scenes from changing while another program changes the files:

```sh
blood build inspect_cli.main -o /tmp/inspect_cli
/tmp/inspect_cli --port 7777 scene-get station core-a1f3086c
/tmp/inspect_cli --port 7777 scene-edit @edit.json
/tmp/inspect_cli --port 7777 play-start --live
/tmp/inspect_cli --port 7777 hold -- git merge feature
/tmp/inspect_cli --port 7777 wait scenes play
```

`hold` exits with the status of the command. If the scenes do not load afterwards, it prints the problems, and it exits with 1 if the command itself succeeded. If it cannot reach the server, it does not run the command. Each call is a new connection, so a separate call cannot undo an earlier edit. To undo, send `scene.edit` and `scene.undo` as two lines of one `batch`.

`wait` blocks until one of the listed keys changes, prints the result of `events.next`, and exits with 0. If the connection ends first, it exits with 1. It waits for changes from the moment it starts. To miss nothing between two calls, pass the numbers from the last result, for example `wait scenes play --since 14 --instance 9f86d081884c7d65`.

A game gets the `serve` command from `agent_native.serve`, which needs an `agent_native.Game` implementation that hands out the app's world. See `games/arena3d/main.blood`. The caller also provides a `hot_reload.FileWatcher`: `hot_reload_native.FileWatcher.Native` to watch the scene files, or `hot_reload.FileWatcher.Null` to load changes only when a client runs into them.

### Studio

Start `serve`, and attach Studio to its port:

```sh
/tmp/arena3d serve --port 7777
/tmp/bloody_studio attach 7777
```

To work together, run the `attach` command once for each person. Studio connects to 127.0.0.1. Agents can use `inspect_cli` on the same server at the same time. Each Studio shows the edits of the others, and its own selection and typed text stay. Each Studio has its own undo history. With `--out <file.png>`, `attach` opens no window. It writes a picture of Studio with the first entity selected, and exits.

The outliner lists the scenes with their entities, and below them the entities of the game that belong to no scene.

- **Edit.** An entity in a scene is always changed in its file, also while the game plays. The inspector shows the rows of the file and, while the game plays, the rows of the running game below them. The rows of the running game are read only. An entity without a scene can be changed only while the game plays, and Stop discards the change.
- **Apply and Discard.** Text that you type into a row is a draft until you click Apply. If somebody else changes the row, the draft stays and Studio tells you. The server then refuses the draft, because it started from an older row. Click Discard to see the new row.
- **Gizmo.** Q, W, E, and R choose Select, Move, Rotate, and Scale. A drag is one edit, which Studio sends when you release the button. Escape cancels the drag.
- **Spawn and Delete.** A new entity goes to the scene of the selected entity. Click the name of a scene to pick another one. Deleting an entity also deletes its children.
- **Undo and Redo.** They take back your own edits. If somebody has changed the entity since then, the server refuses and Studio names the entity.
- **Play, Play live, Stop, Pause, and Step.** All Studios share one game, and the status bar shows its state. With Play live, scene edits also reach the running game.

Below the top bar, Studio shows why the server refused a request, that the scene files have changed since Play started, that another program holds the scenes, and the problems of files that do not load. If the connection ends, Studio opens it again and loads everything. The undo history of the old connection is gone then.

A host that serves one world without scenes, such as the modeler, has no Play, Stop, Undo, or Redo. Studio changes its entities directly in the running world.

## Documentation

- [Architecture RFC](docs/rfc-0001-architecture.md)
- [Plugin architecture RFC](docs/rfc-0002-plugins.md)
- [Apple Silicon macOS setup](docs/macos.md)
- [Bevy parity audit](docs/bevy-parity-gaps.md)
- [Godot 4 parity audit](docs/godot-parity-gaps.md)
- [Unity 6 parity audit](docs/unity-parity-gaps.md)
- [Unreal Engine 5 parity audit](docs/unreal-parity-gaps.md)
