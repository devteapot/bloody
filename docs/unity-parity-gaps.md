# Bloody vs. Unity 6 (6000.x) feature parity gap analysis

This report compares the 42 Bloody packages under `pkg/` (`ls -1 pkg`) against Unity 6 (6000.x Core, URP, HDRP, DOTS, and Netcode).

## 1. Unity 6 vs. Bloody parity matrix

| Subsystem | Unity 6 (6000.x) | Bloody today | Status |
| :--- | :--- | :--- | :--- |
| Core entity and DOTS ECS storage | Hybrid GameObject and DOTS `Entities` 16 KB chunk SoA archetypes, `Burst` SIMD, `JobHandle` dependency DAG. | Compile-time `@derive(ecs.Columns)` SoA tables, `ecs.Dense<T>`, `ecs.Sparse<T>`, generational `ecs.Entities` with monotonic `write_seq`, 256-bit `ecs.Mask`, `@derive(ecs.World)`, `ecs.Resource<T>` singletons, `CommandBuffer`, `EventQueue<T>`, `StateMachine<T>`, and static `Serial` and `Pool` kernels (`pkg/ecs`). No dynamic `JobHandle` dependency DAG. | Ahead on zero-unsafe SoA and value worlds, partial on job DAG |
| Prefabs, variants, `ScriptableObject` | Nested prefabs, prefab variants with sparse overrides, `ScriptableObject` typed data assets. | `world_stream.PrefabDef` nested blueprints with `PrefabOverride`, `PrefabFieldOverride`, and `EntityMapper` remapping (`pkg/world_stream/prefab.blood`), plus typed `assets.DataAssetStore<T>` (`pkg/assets`). | Parity |
| Serialization and Addressables | Binary and YAML serialization, Addressables labeled bundles, async ref-counted loading, CDN catalog updates. | Blake3 `AssetId`, `Handle<T>`, `AssetServerState` with strong and weak ref counts, labeled sub-assets, `AssetGraph` (`verify.spec` proved), `AssetDecodeKern`, pure-Blood glTF 2.0, GLB, DDS, KTX2, and JPEG decoders, WAV, FLAC, and QOA PCM decoding, and Ogg container plus Vorbis and Opus header parsing (`pkg/assets`). No FBX importer or CDN bundle catalog updater. | Partial |
| Render graph and GPU API | URP and HDRP RenderGraph API with automatic pass culling, transient aliasing, HDR, MSAA, MRT, stencil, mipmaps, cubemaps, bindless. | `render.RenderGraph.plan` wired to `TransientPool` and persistent `linear struct render.GpuCache` (`pkg/render/pbr_cache.blood`), `Batch2DCache`, and `GpuVfxCache`. `pkg/gpu_api` provides 15 linear handles across `Gpu.Sim`, `Gpu.Native`, and `Gpu.Wasm` (49 opcodes), 18 texture formats (BC, ETC2, ASTC, HDR, sRGB, depth), MSAA, 4-target MRT, mipmaps, indirect draw, and timestamps. No bindless descriptor indexing. | Partial |
| 3D PBR, Shader Graph, GPU Resident Drawer | GGX PBR, Shader Graph, SRP Batcher, GPU Resident Drawer (GPU-driven instancing and occlusion culling, Forward+). | Multi-map `PbrMaterial`, GGX PBR, 256-light `ClusteredLightGrid` Forward+, 2-cascade CSM, spot and omni shadow atlas, GPU skeletal skinning, GPU morph targets, frustum culling, `draw_indexed_indirect`, plus `render_sky.SkyScene` (`pkg/render_sky/sky_composite.blood`). No node-based Shader Graph or GPU Hi-Z occlusion culling. | Partial |
| Lighting, GI, probes, post-processing | Baked lightmaps, Adaptive Probe Volumes, Reflection Probes, Post-Processing Volume stack (bloom, ACES grading, vignette, DoF, motion blur, SSAO, TAA). | 2-cascade directional shadows, spot and omni shadows, L2 spherical harmonics IBL and reflection probes, 3-target MRT G-Buffer with SSAO, bilateral blur, and SSR, HDR bloom, ACES, AgX, and Reinhard tonemappers, and FXAA (`pkg/render/pbr_cache.blood`, `pkg/render/pbr_advanced.blood`). No baked lightmaps, Adaptive Probe Volumes, DoF, motion blur, or TAA. | Partial |
| Cinemachine camera rig | Virtual cameras, priority blending, follow and aim damping, noise shake, impulses, obstacle spring arm. | `camera.VirtualCamera`, `CameraImpulse`, and `CameraBrain` priority blending with 64-bit origin recentering and picking rays (`pkg/camera`). | Parity |
| Particles and VFX Graph | Shuriken CPU ParticleSystem and GPU compute VFX Graph (billboards, trails, ribbons, collision). | SoA `ParticleEmitter` and `Particle`, `VfxKern` (`Serial` and `Pool`), `GpuVfxCache` compute particles, `ColorCurve4`, force fields, 3D billboards, and ribbons (`pkg/vfx`). No node-based VFX Graph editor. | Partial |
| Terrain, foliage, decals | Heightmap terrain, multi-layer splatmaps, LOD quadtree and clipmap, instanced grass and tree foliage, Decal Projector. | Static `assets.gen_terrain_mesh` heightmap grid. No splatmaps, terrain LOD chunks, GPU foliage instancing, terrain collision, or projected decals. | Missing |
| 2D sprites, atlases, 9-slice, tilemaps | Sprite Atlas packer, 9-slice, Grid and Tilemap with Rule Tiles, 2D lights and shadows. | `Batch2DCache` with `Quad2D` UV sub-rects, 9-slice sprites, SDF shapes, scissor clipping, `sort_quads_by_z`, `tilemap.Camera2D`, 16x16 `TileChunk`, `ChunkMeshCache`, and 4-bit autotiling (`pkg/render`, `pkg/tilemap`). No 2D lights or 2D shadows. | Partial |
| Animation, rigging, Timeline | Mecanim `Animator`, 1D and 2D blend trees, Avatar retargeting, IK, Timeline cutscene sequencer. | `AnimationGraph` DAG, 1D and 2D blend spaces, additive blending, root motion, GPU skinning and morph targets, Two-Bone, FABRIK, and Aim IK, and `TimelineAsset` (`pkg/anim`). No humanoid Avatar retargeter. | Partial |
| 2D and 3D physics | Box2D (2D) and PhysX 5 or Havok (3D): rigid bodies, joints, `CharacterController`, ragdolls, wheels, cloth, raycasts, layers. | Pure-Blood `pkg/physics2d` and `pkg/physics3d` with 2D and 3D convex hulls, GJK and EPA narrowphase, persistent warm-started manifolds, island sleeping, joints, `TriMesh3D`, `RaycastVehicle3D`, 2D CCD in `pkg/physics2d`, `Character2D`, `Character3D`, and binned-SAH `spatial.Bvh3D` queries. No 3D rigid-body CCD, cloth simulation, or ragdoll authoring tools. | Partial |
| AI navigation | `NavMeshSurface` runtime baking, `NavMeshAgent`, RVO avoidance, obstacle carving, off-mesh links. | 3D `NavMesh.from_triangles`, binary-heap A* and funnel pathing, off-mesh links, dynamic obstacles, `NavAgent`, `nav.CrowdAvoidKern` ORCA avoidance, and `NavPlugin` (`pkg/nav`). No automatic voxelized runtime `NavMeshSurface` baker. | Partial |
| Audio mixer and spatial sound | PCM, Vorbis, and MP3 decoding, streaming, 3D rolloff and Doppler, `AudioMixer` buses, DSP effects, sidechain ducking, snapshots. | `Audio.Sim`, `Audio.Wasm` (64 voices with HRTF helpers), native PipeWire, ALSA, CoreAudio, and WASAPI backends (`pkg/audio_native`), dynamic clip table, per-bus DSP effects, 3D spatialization and Doppler, WAV, FLAC, and QOA PCM decoding, and Ogg container plus Vorbis and Opus header parsing. No native Vorbis or Opus PCM decoding, mixer snapshot blending, or sidechain ducking. | Partial |
| UI (UI Toolkit and uGUI) | UI Toolkit (Flexbox, virtualized lists) and uGUI (anchors, ScrollRect, world-space Canvas, SDF text). | `pkg/ui_layout` Flexbox and 2D Grid solver, scissor clipping, interactive widgets, DFS focus navigation, `A11yTree`, plus `pkg/render/shaping.blood` BiDi and complex text shaping. No `WorldSpaceCanvas` or virtualized list widget. | Partial |
| Input system | Action Maps, composite 2D vectors, Control Schemes, runtime JSON rebinding, multi-device pairing. | 256-bit `HidKeys` (down, pressed, released), `GamepadBank` with rumble (Linux `evdev`, macOS `GameController.framework` and `CoreHaptics`, Windows XInput, Wasm), `TouchState`, `GestureRecognizer`, `ImeState`, `ActionScheme` with JSON rebinding, and `InputLog` (`pkg/input`). | Parity |
| Profiler and diagnostics | Deep CPU, GPU, and Memory Profiler, Frame Debugger draw-call stepping. | `diagnostics.Profiler`, `DiagnosticsStore`, Chrome Trace JSON export, `ecs.Reflect` memory counts, `TimestampQuerySet` GPU timing, and Studio profiler panels (`pkg/diagnostics`, `pkg/studio`). No per-draw Frame Debugger inspector. | Partial |
| Cross-platform build profiles | Windows, macOS, Linux, WebGL and WebGPU, iOS, Android, and consoles via IL2CPP and Burst. | Linux X11 and Wayland, macOS Cocoa and Metal, Windows Win32, iOS and Android bridges (`pkg/platform_native`), and 49-opcode `wasm32-unknown-unknown` WebGPU pull ABI (`pkg/platform_wasm`). No console SDK backends or store packaging pipeline. | Partial |
| Networking and Multiplayer Play Mode | Ghost snapshots, delta bit-packing, prediction, lag compensation, interest, local multi-client Play Mode. | `pkg/net` (`@ecs.World(policy: "replicate=...")`, `WorldDelta`, `InterestDeltaBin`, `PredictionBuffer`, `SnapshotInterpolator`, `LagCompensationHistory`, WebSocket codec) and `pkg/server_native` (`MultiZoneServer<W>`, `Transport.TcpPeer`, `Transport.UdpReliablePeer`). No unreliable UDP or QUIC datagrams, bit-level quantization, or local multi-client Play Mode launcher. | Ahead on ECS integration and multi-zone, partial on transport and launcher |
| Editor, plugins, and verification | Unity Editor (Scene and Game views, gizmos, Inspector, Play Mode), Package Manager, Test Framework. | Standalone Bloody Studio (`pkg/studio`), `pkg/editor` 2D and 3D gizmos, `pkg/agent` JSON-RPC 2.0, `pkg/scene` edits with undo and redo, `pkg/agent_native.RpcServer.poll_app_with`, `@derive(plugin.App)` compile-time plugins (`pkg/plugin`), `pkg/scripting`, `pkg/plugin_native`, `pkg/hot_reload`, and `verify.spec` proofs. | Ahead on agent RPC, undo, and proofs, partial on visual authoring polish |

## 2. Remaining Unity 6 gaps

### P0: High-impact rendering and world gaps

1. **Heightmap terrain, splatmaps, foliage, and decals (`pkg/terrain`, `pkg/render`).** Add tiled LOD terrain chunks, multi-layer WGSL splatmaps, `sample_height` collision, instanced foliage scatter, and projected decals.
2. **Global illumination, baked lightmaps, and temporal AA (`pkg/render`).** Add lightmap baking or probe-volume GI, depth of field, motion blur, and TAA alongside existing SSAO, SSR, and FXAA.
3. **Runtime NavMesh voxel baking (`pkg/nav`).** Add voxelized heightfield baking from arbitrary `TriMesh3D` geometry so levels do not require pre-triangulated navmeshes.

### P1: Authoring tools and asset pipelines

4. **Visual Shader Graph and VFX Graph authoring (`pkg/studio`, `pkg/render`, `pkg/vfx`).** Add node-graph editors that compile to WGSL material and compute particle definitions.
5. **Frame Debugger and GPU capture inspection (`pkg/studio`, `pkg/gpu_api`).** Add per-pass and per-draw inspection of render targets and bindings in Bloody Studio.
6. **FBX importer and CDN bundle catalogs (`pkg/assets`).** Add FBX mesh and animation import plus remote bundle catalog updates alongside glTF 2.0 and GLB.
7. **Humanoid retargeting and cloth physics (`pkg/anim`, `pkg/physics3d`).** Add skeleton retargeting maps and soft-body or cloth constraints.

### P2: Audio, UI, networking, and distribution

8. **World-space UI canvases and virtualized lists (`pkg/ui_layout`, `pkg/render`).** Add `WorldSpaceCanvas` 3D quad projection and virtualized scrolling lists.
9. **Audio mixer snapshots and sidechain ducking (`pkg/audio_api`, `pkg/audio_native`).** Add interpolated mixer snapshots and bus-to-bus sidechain envelopes.
10. **Unreliable UDP and QUIC datagrams, bit quantization, and multi-client Play Mode (`pkg/net`, `pkg/server_native`, `pkg/studio`).** Add unreliable datagram channels, quantized deltas, and a local multi-client launcher.
11. **Bindless GPU descriptors and GPU-driven occlusion culling (`pkg/gpu_api`, `pkg/render`).** Add bindless texture arrays and Hi-Z compute occlusion culling.

## 3. Where Bloody beats Unity 6

1. **Zero-unsafe compile-time SoA ECS** without GameObject vs. DOTS fragmentation.
2. **Whole-world value semantics, `CanonicalEq`, and zero-GC determinism.**
3. **Built-in `verify.spec` formal verification and `Sim` layers (`Gpu.Sim`, `Audio.Sim`, `Transport.Sim`).**
4. **Native 64-bit large-world coordinates (`spatial.WorldPos`)** throughout transforms and camera-relative projection.
5. **Compile-time linear GPU handle typestate safety** across 15 `linear` handle types.
6. **Agent-first JSON-RPC protocol, scene edits with undo and redo, and Bloody Studio** with declarative `caps: []` plugin contributions.
7. **Built-in GPU-free `MultiZoneServer<W>`** for headless MMO simulation.
8. **Zero-import WebAssembly pull ABI and 0.33 s `std.hot` live dylib reload.**
