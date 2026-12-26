# Unreal Engine 5 (5.4 and 5.5) vs. Bloody feature parity gap analysis

This report compares the 42 Bloody packages under `pkg/` (`ls -1 pkg`) against Unreal Engine 5.4 and 5.5, focusing on AAA 3D worlds and MMO scale.

## 1. Unreal Engine 5 vs. Bloody parity matrix

| Subsystem | Unreal Engine 5.4 and 5.5 | Bloody today | Status |
| :--- | :--- | :--- | :--- |
| Large World Coordinates | 64-bit `FVector` (`double`) across world transforms, physics, and rendering origin rebase. | 64-bit `f64` `spatial.WorldPos`, `spatial.Transform3D`, `spatial.Quat`, `LocalTransform3D` and `GlobalTransform3D`, `spatial.Aabb3D`, and `f64` `RigidBody3D` positions (`pkg/spatial`, `pkg/physics3d`, proven at 100,000 km). `Transform3D` uses yaw and pitch while `LocalTransform3D` and `RigidBody3D` carry full `Quat` orientation. | Parity |
| World Partition, HLODs, Data Layers, Level Instances | Grid-based spatial cell streaming, hierarchical proxy LODs, runtime Data Layers, One File Per Actor editing, and instanced sub-levels. | `pkg/world_stream` implements 64-bit `CellCoord` partitions, per-entity JSON cell storage, `active_layers`, HLOD metadata, `PrefabDef` nested instances with `EntityMapper`, and `verify.spec` cell-lifecycle proofs. No automatic HLOD mesh simplifier or async disk streaming pool. | Partial |
| Render Dependency Graph | Dynamic RDG compiling pass dependencies, barriers, async compute, and transient resource aliasing pools. | `render.RenderGraph.plan` wired with `TransientPool` and persistent `GpuCache` (`pkg/render/pbr_cache.blood`), `Batch2DCache`, and `GpuVfxCache`. No automatic async-compute queue scheduling or dynamic barrier synthesis. | Partial |
| Geometry virtualization, meshlets, LODs | Nanite virtualized micropolygon meshlets, GPU cluster culling, Hi-Z occlusion, and automatic LOD chains. | Static `assets.MeshData` with frustum culling, `RenderLayers`, and `draw_indexed_indirect` in `pkg/gpu_api`. No meshlets, GPU cluster culling, Hi-Z occlusion, or automatic LOD chain generation. | Missing |
| Lighting, GI, reflections | Lumen dynamic GI and reflections, deferred and forward PBR, clustered lights. | Multi-map GGX `PbrMaterial`, 256-light `ClusteredLightGrid` Forward+, L2 spherical harmonics IBL, reflection probes, 3-target MRT G-Buffer with SSAO, bilateral blur, and SSR (`pkg/render/pbr_cache.blood`, `pkg/render/pbr_advanced.blood`). No Lumen hardware or software ray-traced GI. | Partial |
| Shadows and anti-aliasing | Virtual Shadow Maps (VSM), cascaded shadow maps, TSR, and TAA. | 2-cascade directional CSM, spot and dual-paraboloid omni shadow atlas, MSAA passes, HDR bloom, ACES, AgX, and Reinhard tonemappers, and FXAA. No Virtual Shadow Maps, TSR, or TAA. | Partial |
| GPU particles and VFX | Niagara compute-driven particle graphs, GPU ribbon and mesh emitters, fluid grids. | `vfx.GpuVfxCache` compute particle simulation, `VfxKern` (`Serial` and `Pool`), `ColorCurve4`, force fields, 3D billboards, and ribbons (`pkg/vfx`). No node-based Niagara graph or fluid grid solvers. | Partial |
| Material system | Node-based Material Graph, compiled permutations, Material Instances, Substrate. | `PbrMaterial` parameter structs with albedo, normal, metallic-roughness, emissive, and AO maps over fixed WGSL PBR shaders. No node-based Material Graph or compiled permutation system. | Partial |
| Terrain, foliage, PCG | `ALandscape` clipmap terrain with streaming weightmaps, GPU-culled instanced foliage, PCG graphs. | Static `assets.gen_terrain_mesh` heightmap grid and procedural mesh builders (`pkg/assets`). No streaming CDLOD terrain, foliage culling, or PCG graph. | Missing |
| Sky atmosphere and volumetric clouds | Bruneton multi-scattering physical sky atmosphere, aerial perspective LUTs, ray-marched volumetric clouds. | Stylized 3-stop gradient sky dome with analytic sun disc, Mie halo, 2D FBM cloud deck, stars, and aurora (`pkg/render_sky/sky_composite.blood`). No physical scattering LUTs or volumetric ray-marching. | Partial |
| Gameplay Ability System (GAS) | Hierarchical Gameplay Tags, Attributes and Modifiers, Gameplay Effects, Gameplay Cues, client-predicted abilities. | `pkg/gas` implements `TagSet` and `TagRegistry`, `Attribute` and `AttributeBank`, `ActiveEffect` stacks, `AbilitySlot`, `PredictionKey` rollback, and `GasPlugin`. | Parity |
| Networked character movement | `CharacterMovementComponent` and Mover 2.0 with rollback-ready input simulation, client prediction, and server correction. | `physics3d.Character3D` `move_and_slide_3d` (`pkg/physics3d`), `net.PredictionBuffer` (`verify.spec` proved), `SnapshotInterpolator`, `LagCompensationHistory`, and `input.InputLog`. No unified Mover 2.0 rollback-and-smooth wrapper combining them automatically. | Partial |
| AI, crowds, navigation | Behavior Trees, StateTree, Smart Objects, Mass Entity crowd ECS, Recast NavMesh, ZoneGraph lanes. | Engine-wide compile-time SoA ECS (`@derive(ecs.Columns)`), 3D `NavMesh.from_triangles`, binary-heap A* and funnel pathing, dynamic obstacles, `CrowdAvoidKern` ORCA avoidance, and `NavPlugin` (`pkg/nav`). Missing StateTree, Behavior Trees, Smart Objects, and ZoneGraph lanes. | Ahead on SoA ECS, partial on AI authoring |
| Animation and cinematics | Control Rig procedural IK, Motion Matching, Animation Blueprints, layered blends, IK Retargeter, Sequencer. | `AnimationGraph` DAG, 1D and 2D blend spaces, additive blending, root motion, `SkinningKern` GPU skinning, GPU morph targets, Two-Bone, FABRIK, and Aim IK, and `TimelineAsset` keyframe tracks (`pkg/anim`). No Motion Matching (`PoseDatabase`) or Control Rig visual graph. | Partial |
| Physics | Chaos Physics (3D rigid bodies, constraints, vehicles, cloth, destruction, deterministic rewind). | Pure-Blood `pkg/physics3d` with `RigidBody3D`, 3D convex hulls, GJK and EPA narrowphase, persistent warm-started manifolds, Union-Find island sleeping, joints, `TriMesh3D`, `RaycastVehicle3D`, swept queries for characters and BVH, binned-SAH `spatial.Bvh3D`, `Integrate3DKern`, and `Physics3DPlugin`. No 3D rigid-body CCD, cloth, or fracture destruction. | Partial |
| Audio | MetaSounds procedural DSP graph, sampled asset streaming, 3D spatialization, occlusion, submixes. | `Audio.Sim`, `Audio.Wasm` (64 voices with HRTF helpers), native PipeWire, ALSA, CoreAudio, and WASAPI backends (`pkg/audio_native`), per-bus DSP effects, streaming PCM ring, 3D attenuation and Doppler, WAV, FLAC, and QOA PCM decoding, and Ogg container plus Vorbis and Opus header parsing. No native Vorbis or Opus PCM decoding, node-based MetaSounds DSP graph, or acoustic occlusion raycasting. | Partial |
| MMO replication and replay | Iris Replication System (spatial grid filtering, prioritization, dormancy, quantization, fast-array deltas) and DemoNetDriver replay. | `@ecs.World(policy: "replicate=...")`, `NetEntityMap`, `WorldDelta`, binary `InterestDeltaBin`, `MultiZoneServer<W>`, `Transport.UdpReliablePeer`, and `input.InputLog` per-tick input recording (`pkg/net`, `pkg/server_native`, `pkg/input`). Missing Iris-style dormancy and priority budgets, bit-packed quantization, unreliable QUIC datagrams, and network or trace file replay. | Partial |
| Profiling and diagnostics | Unreal Insights binary trace profiler (CPU, GPU, memory, network); Gameplay Debugger HUD. | `diagnostics.Profiler`, `DiagnosticsStore`, Chrome Trace JSON export, `TimestampQuerySet` GPU timing, 2D and 3D `DebugGizmos`, and Studio profiler UI (`pkg/diagnostics`, `pkg/studio`). No streaming binary trace viewer like Unreal Insights. | Partial |
| Live coding, scripting, editor | Live Coding C++ hot reload, Blueprint visual scripting, full 3D Unreal Editor. | `hot_reload.ReloadSession` with `schema_abi_hash` and `hot_reload_native` (`inotify`, `FSEvents`, and `ReadDirectoryChangesExW`), `pkg/scripting` text VM, `@derive(plugin.App)` and `pkg/plugin_native` plugins, `pkg/agent` JSON-RPC, `pkg/scene` edits with undo and redo, `pkg/editor` 3D gizmos, and standalone Bloody Studio (`pkg/studio`). No node-based Blueprint visual scripting. | Ahead on agent RPC and hot reload, partial on visual scripting |
| Automated testing and verification | Functional Tests, Automation Tool, Gauntlet multi-process soak testing. | `pkg/test_runner`, `verify.spec` formal proofs, `verify.compare`, `input.InputLog` deterministic input stepping, `pkg/inspect_cli`, and the workspace test suite (`blood test --all-reaching`). No multi-node Gauntlet soak orchestrator. | Ahead on formal proofs and determinism |

## 2. Remaining UE5 and AAA-MMO gaps

### P0: AAA rendering and MMO scale gaps

1. **Meshlet pipeline, GPU-driven culling, and automatic LOD generation (`pkg/render`, `pkg/assets`).** Add 64-vertex, 124-triangle meshlets with bounding spheres and normal cones, WGSL compute frustum, backface, and Hi-Z occlusion culling, and automatic HLOD mesh simplification for `pkg/world_stream`.
2. **Iris-grade MMO replication (`pkg/net`, `pkg/server_native`).** Add 3D hierarchical spatial grids, per-entity dormancy and priority budgets, `BitWriter` and `BitReader` fixed-point quantization, unreliable QUIC datagrams, and `DemoRecorder` packet replay.
3. **Temporal antialiasing, Virtual Shadow Maps, and dynamic GI (`pkg/render`).** Add TAA or TSR, tiled Virtual Shadow Maps, and multi-bounce dynamic GI beyond L2 SH IBL and SSR.

### P1: Core AAA gameplay and AI gaps

4. **Network-predicted 3D character movement wrapper (`pkg/physics3d`, `pkg/net`).** Combine `Character3D`, `PredictionBuffer`, and exponential visual error smoothing into a reusable rollback movement controller.
5. **AI StateTree, Smart Objects, and ZoneGraph lanes (`pkg/ai`, `pkg/nav`).** Add flat data `StateTree` execution, `ecs.Relation<ai.ClaimedSlot>` smart objects, and spline traffic lanes on top of `pkg/nav`.
6. **Motion Matching and Control Rig authoring (`pkg/anim`, `pkg/studio`).** Add `PoseDatabase` feature search on top of `AnimationGraph` and interactive IK rig editing in Bloody Studio.
7. **Cloth and fracture destruction (`pkg/physics3d`).** Add position-based cloth constraints and Voronoi fracture rigid-body spawning.

### P2: Procedural worlds, sky, audio graphs, and soak testing

8. **Bruneton physical sky atmosphere and volumetric clouds (`pkg/render_sky`).** Add multi-scattering LUTs and temporal ray-marched clouds as an optional high-tier path.
9. **Streaming CDLOD terrain, GPU-culled foliage, and deterministic PCG graphs (`pkg/terrain`, `pkg/pcg`).** Add clipmap terrain streaming, GPU foliage culling, and declarative procedural content generation.
10. **Node-based Material Graph, MetaSounds DSP graph, and Blueprint-style visual graphs (`pkg/studio`, `pkg/render`, `pkg/audio_api`, `pkg/scripting`).** Add visual graph authoring that compiles to existing WGSL, audio DSP, and scripting targets.
11. **Multi-node soak orchestrator and binary trace viewer (`pkg/test_runner`, `pkg/diagnostics`).** Add multi-process MMO soak runners and streaming trace analysis beyond Chrome Trace JSON.

## 3. Where Bloody beats Unreal Engine 5

1. **Sub-second iteration and lean binaries.** 0.33 s warm dylib rebuilds and fast Blood compilation compared to multi-minute C++ builds.
2. **WebAssembly as a first-class target.** `caps: []` core and domain packages, `Serial` and `Pool` kernel layers, and a zero-import WebAssembly pull ABI.
3. **Zero-unsafe compile-time SoA ECS everywhere.** Mass-Entity cache layout for every entity without `UObject` GC pauses.
4. **Whole-world value semantics and bit-identical determinism.** Cloneable `World`, `CanonicalEq`, `Sim` layers, and `verify.compare`.
5. **Built-in `verify.spec` formal model checking** directly inside `blood test`.
6. **Compile-time linear GPU handle typestate safety** across 15 `linear` GPU handle types.
7. **Agent-first JSON-RPC inspection, scene edits with undo and redo, and headless Lavapipe and TUI verification** with zero binary `.uasset` lock-in.
8. **Pay-for-what-you-use modularity.** 2D games omit 3D modules and MMO servers compile zero GPU dependencies.
