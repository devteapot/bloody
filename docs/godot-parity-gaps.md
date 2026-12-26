# Bloody vs. Godot 4.3 and 4.4 feature parity gap analysis

This report compares the 42 Bloody packages under `pkg/` (`ls -1 pkg`) against Godot 4.3 and 4.4, focusing on Godot workflows and remaining gaps.

## 1. Godot 4 vs. Bloody parity matrix

| Subsystem | Godot 4.3 and 4.4 | Bloody today | Status |
| :--- | :--- | :--- | :--- |
| Scene composition, inheritance, instancing | Nested `.tscn` scenes, `PackedScene.instantiate()`, editable children, scene inheritance with overrides. | `world_stream.PrefabDef` nested blueprints with `PrefabNode` hierarchy, sparse `PrefabOverride` and `PrefabFieldOverride` patches, `group_bits`, and `EntityMapper` ID remapping (`pkg/world_stream/prefab.blood`), plus scene files with one entity per file and several scenes per world (`pkg/scene`). | Parity (data-driven prefabs) |
| Node discovery, groups, inspector metadata | Unique nodes (`%Node`), string groups, `@export` inspector hints (ranges, enums, categories). | Static `ecs.World.schema()`, `@ecs.World(kind, policy)`, `ecs.Relation<R>`, and `PrefabNode.group_bits`. No runtime entity name table, unique node paths, or per-field `@export` inspector hints. | Partial |
| Signals and decoupled callbacks | Typed `signal` declarations, editor wiring, `connect` and `emit`, one-shot and deferred connections. | Rolling 2-update `ecs.EventQueue<T>` with `EventCursor` (`pkg/ecs/events.blood`) and topic-addressed `plugin.PluginMessage` bus (`pkg/plugin/plugin.blood`). No editor-wired per-entity signal connections. | Partial |
| 2D tilemaps and autotiling | `TileMapLayer`, `TileSet` terrain autotiling, embedded physics, navigation, and occlusion polygons, chunked rendering. | `tilemap.TileSet` with solidity flags and 4-bit autotile lookup, 16x16 `TileChunk` storage, run-length AABB collider baking, and dirty-epoch `ChunkMeshCache` (`pkg/tilemap/tilemap.blood`). No 8-bit Wang terrain solver or embedded tile nav and light occluders. | Partial |
| 2D camera, canvas layers, parallax, YSort | `Camera2D` (smoothing, limits, drag margins, zoom, rotation), `CanvasLayer`, `Parallax2D`, automatic `y_sort_enabled`. | `tilemap.Camera2D` (zoom, rotation, `world_to_ndc`, `visible_bounds`), `camera.CameraBrain` priority blending, and `sort_quads_by_z`. No `CanvasLayer`, `Parallax2D`, or automatic `y_sort_enabled`. | Partial |
| 2D lighting, shadows, custom 2D shaders | `PointLight2D`, `DirectionalLight2D`, `LightOccluder2D` shadows, normal and specular `CanvasTexture`, custom `CanvasItem` shaders. | `Batch2DCache` with SDF shapes, two-color gradients, blend modes, UV sprites, 9-slice, and scissor clipping (`pkg/render/batch.blood`), and the `Draw2D` builder (`pkg/render/draw2d.blood`). No 2D lights, 2D light occluder shadows, or custom per-sprite 2D shaders. | Missing |
| 2D particles, vectors, 2D skeletal rigs | `GPUParticles2D`, `CPUParticles2D`, `Polygon2D`, `Line2D`, `Path2D`, `Skeleton2D` with IK. | `vfx.ParticleEmitter`, `VfxKern`, and `GpuVfxCache` compute particles with `ColorCurve4`, force fields, billboards, and ribbons (`pkg/vfx`). No `Path2D` vector tessellation or `Skeleton2D` 2D bone rigs. | Partial |
| 3D renderers, GI, fog, decals | Forward+, Mobile, Compatibility, SDFGI, VoxelGI, LightmapGI, volumetric fog, projected `Decal`, clustered PBR, shadows, HDR post-FX. | Persistent `GpuCache` with `RenderGraph` and `TransientPool`, GGX PBR (`PbrMaterial`), 2-cascade CSM, spot and omni shadow atlas, 256-light Clustered Forward+, L2 SH IBL, SSAO, SSR, ACES and AgX HDR bloom, FXAA (`pkg/render/pbr_cache.blood`, `pkg/render/pbr_advanced.blood`), plus `render_sky.SkyScene` (`pkg/render_sky/sky_composite.blood`). No SDFGI, VoxelGI, volumetric fog, or projected decals. | Partial |
| 3D prototyping (`GridMap`, CSG) and 3D particles | `GridMap` voxel placement, CSG booleans, `GPUParticles3D` with attractors and sub-emitters. | Procedural 3D mesh builders (`pkg/assets`) and `GpuVfxCache` compute particles with force fields (`pkg/vfx`). No `GridMap` or CSG boolean modeling. | Partial |
| 3D skeletal animation, IK, `AnimationTree` | `Skeleton3D`, IK, `AnimationPlayer`, `AnimationTree` state machines and blend spaces, morph targets. | `AnimationGraph` DAG, 1D and 2D blend spaces, additive blending, root motion, GPU skeletal skinning, GPU morph target blendshapes, Two-Bone, FABRIK, and Aim IK, and `TimelineAsset` (`pkg/anim`). | Parity |
| Navigation and pathfinding | `NavigationServer2D` and `3D`, runtime NavMesh baking, `NavigationAgent2D` and `3D`, RVO2 avoidance, links. | 3D `NavMesh.from_triangles`, binary-heap A* and funnel string-pulling, off-mesh links, dynamic obstacles, `NavAgent`, `CrowdAvoidKern` ORCA avoidance, and `NavPlugin` (`pkg/nav`). No automatic voxelized runtime NavMesh baker. | Partial |
| Control and UI node library | 40+ `Control` nodes (`HBox`, `VBox`, `Grid`, `Scroll`, `RichTextLabel`, `Tree`, `GraphEdit`, `LineEdit`), anchors, `Theme`, focus graph. | `pkg/ui_layout` Flexbox and 2D Grid solver, wrap, shrink, clip rects wired to `Quad2D` scissor clipping, interactive widgets, DFS focus graph, and `A11yTree`. Smaller widget catalog than Godot and no `Theme` resource inheritance. | Partial |
| Localization and BiDi and RTL text | `TranslationServer` (`.po` and `.csv`), HarfBuzz and ICU shaping, BiDi and RTL, CJK and Arabic, MSDF fonts. | `pkg/render/shaping.blood` handles UAX #9 BiDi reordering, Arabic contextual joining, ligatures, combining marks, UAX #14 line breaking, and multi-font color emoji fallback. No `.po` or `.csv` `TranslationServer` catalog or MSDF font generator. | Partial |
| Visual editor, gizmos, remote scene tree | Dockable all-in-one editor, 2D and 3D gizmos, live remote scene tree over TCP, property editors. | Standalone Bloody Studio (`pkg/studio`) with five workspaces (`Scene`, `Animation`, `Models`, `Textures`, `Assets`), live TCP JSON-RPC attach (`agent_native.RpcServer.poll_app_with`), declarative `StudioContribution` and `StudioEvent` plugin UI, undo and redo of scene edits (`pkg/scene`), and 2D and 3D gizmos (`pkg/editor`). | Parity |
| Live reload, debugging, profiling | Live GDScript and shader reload, debugger, frame, physics, GPU, and network monitors. | `hot_reload.ReloadSession` with `schema_abi_hash` and `hot_reload_native` (`inotify`, `FSEvents`, and `ReadDirectoryChangesExW`), `scripting.ScriptingPlugin` hot reload, `diagnostics.Profiler`, `DiagnosticsStore`, Chrome Trace JSON, and `TimestampQuerySet`. No interactive script breakpoint debugger. | Partial |
| Multi-platform export templates | One-click Linux, macOS, Windows, Web, Android, and iOS export with PCK packing. | Linux X11 and Wayland, macOS Cocoa and Metal, Windows Win32, mobile bridges (`pkg/platform_native`), and 49-opcode WebAssembly WebGPU and WebAudio pull ABI (`pkg/platform_wasm`). No one-click `bloody export` packaging CLI or PCK archive packer. | Partial |
| Audio bus layout, DSP, spatial audio | `AudioBusLayout` routing, real-time DSP (reverb, low-pass, compressor, EQ), `AudioStreamPlayer2D` and `3D`, WAV, OGG, and MP3 streaming. | `Audio.Sim`, `Audio.Wasm` (64 voices with HRTF helpers), native PipeWire, ALSA, CoreAudio, and WASAPI backends (`pkg/audio_native`), dynamic clip table, per-bus DSP effects, 3D spatial attenuation and Doppler, and WAV, FLAC, OGG, and QOA decoders. | Parity |
| Physics and `CharacterBody2D` and `3D` | GodotPhysics and Jolt 3D, `CharacterBody2D` and `3D` (`move_and_slide`, slope clamp, stair snap, one-way), `Area2D` and `3D`, layers, joints, raycasts. | Pure-Blood `pkg/physics2d` and `pkg/physics3d` with 2D and 3D convex hulls, GJK and EPA narrowphase, warm-started manifolds, island sleeping, joints, triggers, `raycast_2d`, `spatial.Bvh3D` ray, sphere, and capsule casts (`bvh_raycast`, `bvh_sphere_cast`, `bvh_capsule_cast`, `bvh_overlap_sphere`), `Character2D` `move_and_slide_2d`, `Character3D` `move_and_slide_3d`, `TriMesh3D`, and `RaycastVehicle3D`. | Parity |
| High-level multiplayer and RPCs | `MultiplayerAPI`, `@rpc` annotations, `MultiplayerSpawner`, `MultiplayerSynchronizer`, ENet UDP and WebRTC. | Policy-driven `WorldDelta` and `InterestDelta`, `NetEntityMap`, `PredictionBuffer`, `SnapshotInterpolator`, `LagCompensationHistory`, RFC 6455 WebSocket codec, `MultiZoneServer<W>`, `Transport.TcpPeer`, and `Transport.UdpReliablePeer`. No unreliable UDP or WebRTC datagrams, declarative `@rpc`, or automatic `MultiplayerSpawner`. | Ahead on MMO zones and rollback, partial on RPC sugar and unreliable transport |
| Scripting, plugins, verification | GDScript, C# and .NET, GDExtension, external test plugins. | Blood core with `@derive(plugin.App)` compile-time plugins (`pkg/plugin`), `pkg/scripting` sandboxed VM, `pkg/plugin_native` C-ABI dynamic loader, and built-in `verify.spec`, `verify.property`, `verify.compare`, and `@budget(max_heap_allocs: 0)`. | Ahead |

## 2. Remaining Godot-specific gaps

### P0: High-impact 2D and usability gaps

1. **2D lighting and shadow occluders (`pkg/render`).** Add `PointLight2D`, `DirectionalLight2D`, and `LightOccluder2D` shadow maps plus custom per-sprite 2D WGSL materials on top of `Batch2DCache`.
2. **2D layering, parallax, and Y-sorting (`pkg/tilemap`, `pkg/render`).** Add `CanvasLayer` ordering, `Parallax2D` scroll factors, and deterministic `(sort_y, entity_index)` sorting alongside `tilemap.Camera2D`.
3. **Entity naming, runtime groups, and inspector metadata (`pkg/ecs`, `pkg/agent`).** Add optional entity name and string-group lookups plus range and enum metadata hints for Bloody Studio's inspector.

### P1: Content tools and localization

4. **Localization catalogs (`pkg/assets`, `pkg/ui_layout`).** Add `.po` and `.csv` `TranslationTable` loading and runtime locale switching on top of `pkg/render/shaping.blood`.
5. **2D vector paths and 2D skeletal rigs (`pkg/render`, `pkg/anim`).** Add `Path2D` tessellation and `Skeleton2D` bone and IK support.
6. **3D prototyping tools (`pkg/assets`, `pkg/tilemap`).** Add pure-Blood CSG boolean mesh builders and a `GridMap3D` voxel placer.
7. **Interactive script debugging (`pkg/scripting`, `pkg/studio`).** Add breakpoints, step execution, and variable inspection for `ScriptingPlugin` over Studio JSON-RPC.

### P2: Packaging and multiplayer ergonomics

8. **Export CLI and archive packing.** Add a `bloody export` tool to bundle desktop, WebAssembly, and mobile assets into distributable packages.
9. **Unreliable UDP and WebRTC transport plus replication sugar (`pkg/net`, `pkg/server_native`).** Add unreliable datagrams, declarative typed RPC macros, and automatic spawn synchronization.
10. **Volumetric fog, projected 3D decals, and global illumination (`pkg/render`).** Add froxel volumetric fog, deferred decal projection, and dynamic GI probes beyond L2 SH IBL.

## 3. Where Bloody beats Godot 4

1. **Zero-unsafe compile-time SoA ECS (`pkg/ecs`)** compared to heap-allocated OOP `SceneTree` nodes with virtual dispatch.
2. **Whole-world value semantics and determinism** with `CanonicalEq`, cloneable worlds, and 10,000-tick `Serial` vs. `Pool` parity tests.
3. **Built-in `verify.spec` formal model checking and `@budget(max_heap_allocs: 0)` checks** inside `blood test`.
4. **Default 64-bit large-world coordinates (`spatial.WorldPos`)** without recompiling the engine or breaking plugins.
5. **Compile-time linear GPU typestate safety** across 15 `linear` handle types in `pkg/gpu_api` and pure-data `RenderGraph.plan`.
6. **Agent-first JSON-RPC protocol** with scene edits that each client can undo and redo, headless PNG capture, and TUI inspection.
7. **Built-in GPU-free `MultiZoneServer<W>`** and spatial interest filtering for MMO workloads.
8. **Single compiled language with compile-time `@derive(plugin.App)` composition** plus layout-checked `std.hot` reload, `pkg/scripting`, and `pkg/plugin_native`.
9. **Zero-import WebAssembly pull ABI** without Emscripten or `SharedArrayBuffer` COOP and COEP headers.
