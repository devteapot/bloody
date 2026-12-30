# RFC 0001: Bloody engine architecture

Status: draft, revision 4, consensus
Target toolchain: Blood `v0.0.26`

Bloody is a malleable, agent-first game engine written in Blood. You start with a lean core for a 2D Pong game and add modules up to an online 3D AAA world without rewriting the simulation model.

## Why Bloody is structured around Blood

Bloody generates component storage and plugin dispatch at compile time. The following Blood constraints affect those choices.

- **No runtime type erasure.** Blood rejects `dyn Trait`, has no `Any` or `TypeId`, has no associated types or supertraits, and forbids storing capturing closures in locals or struct fields. Generic trait methods and generic `service` operations are not yet implemented, and `fn` pointers cannot carry `needs` or `fails` rows.
- **Scoped compile-time code generation.** User packages can declare `@deriver` traits backed by pure functions over `std.meta.Schema`. `DerivePlan.Items` has a fixed `outputs` list using `{T}` and `{op}` placeholders, field options must live under one trait-named attribute such as `@ecs.World(...)` backed by an `attrs` struct, and a deriver sees only definitions reachable from the target or declared in its own `uses` list. Generated `ExprNode.Call` member calls resolve only through traits, never inherent methods.
- **Disjoint struct borrowing with zero `unsafe`.** Application code has no `unsafe` keyword and no lifetime annotations. Disjoint `pub` struct fields borrow mutably at the same time when passed as separate arguments, such as `step(mut w.balls.x, w.balls.vx)`. Capturing `w.balls.vx` inside a closure while passing `mut w.balls.x` fails `live_view` or `view_escapes`, and `std.SoA.view_of_mut()` cannot split two slices from one view into parallel kernels. Functions cannot return `mut view T`, so in-place element writes use indexing, `for x in mut v`, `slice_mut`, or callback updaters.
- **Trait coherence and orphan rules.** Coherence keys on `(Trait, Self)` alone and ignores trait type arguments. Implementing a foreign trait for a foreign type in a game package fails `orphan_impl`.
- **Static capability injection.** Blood `service`, `layer`, and `provide` resolve at compile time with zero dynamic dispatch. Layers cannot capture `mut` borrows, layer `let` steps reject inline struct constructors inside `Mutex.new` and must call a helper function, and a Blood layer cannot mock an `extern service` directly.
- **Scoped parallelism.** Parallel `all` and `fork` blocks reject `mut` captures and moves of non-Copy locals. A `layer` cannot run a closure parameter on worker threads. Blood 0.0.22 can link `std.tasks.PoolTasks` and `std.sync.Mutex` on `wasm32-unknown-unknown` without importing `pthread_self`. The pool runs inline on one thread.
- **Local-only foreign function interface.** Only local packages declaring `ffi` in `package.blood` can `provide { std.Unsafe }`. Pure C libraries link directly on native targets, while C++ libraries require an external prebuilt archive behind an `extern "C"` boundary because `c_flags` blocks C++ flags. `wasm32-unknown-unknown` has no `libc`, no OS clock or file stubs, and runs single-threaded only.
- **Built-in hot reload and verification.** `blood build --dev --emit dylib --state-type` pairs with `std.hot` for layout-checked live reload over `std.Storable` and `Discard` state. `pkg/verify` provides finite model checking through `verify.spec` and property testing through `verify.property` inside `blood test`.

## Composable module layers

Malleability requires strict one-way dependencies so a small 2D game compiles nothing it omits, and a large 3D game can swap any subsystem without editing `pkg/ecs`.

Bloody reuses Blood's first-party `pkg/math` for `Vec3`, `Mat4`, `Quat`, `Aabb`, and `Ray`, Blood's `pkg/abi` for `@derive(abi.Wgsl)` and `@derive(abi.C)`, and Blood's `pkg/audio` for zero-allocation digital signal processing.

The engine splits into three tiers.

| Tier | Package | Capabilities | Purpose |
| :--- | :--- | :--- | :--- |
| Core | `pkg/ecs` | `[]` | Generational `Entity`, `Entities`, `Dense`, `Sparse`, `Relation`, `Mask`, `@derive(ecs.Columns)`, `@derive(ecs.World)`, `ecs.Reflect`, `ecs.Table` |
| Core | `pkg/spatial` | `[]` | 64-bit `WorldPos`, camera-relative `f32` projection, shared spatial grid and bounding volume hierarchy, fixed-timestep clock, seeded random generators |
| Core | `pkg/input` | `[]` | `InputFrame`, action mapping, deterministic input recording and injection |
| Core | `pkg/gpu_api` | `[]` | Pure-Blood `service Gpu` contract, linear typestate handles, `Gpu.Sim` non-rasterizing layer |
| Core | `pkg/audio_api` | `[]` | Pure-Blood `service Audio` contract and `Audio.Sim` layer over Blood's `pkg/audio` |
| Core | `pkg/assets` | `[]` | Content-hashed `AssetId`, generational `Handle<T>`, asset dependency graph, `service AssetSource`, procedural generators |
| Core | `pkg/render` | `[]` | `RenderWorld`, extraction helpers, data-only `RenderGraph` planner, 2D and 3D pass building blocks, capability tiers |
| Core | `pkg/physics2d` | `[]` | Pure-Blood fixed-timestep 2D collision and rigid body module with `Serial` and `Pool` kernel layers |
| Core | `pkg/net` | `[]` | Replication policy parser, `NetId` to `Entity` map, delta snapshots, spatial interest queries, client prediction, rollback buffers, `service Transport` |
| Core | `pkg/agent` | `[]` | Typed `Transaction` execution, structured world queries and predicates over `ecs.Reflect`, JSON-RPC protocol |
| Backends | `pkg/test_runner` | `[]` | Test bundle wiring `Gpu.Sim`, `Audio.Sim`, `MemFs`, and `std.tasks.Tasks.Deterministic` |
| Backends | `pkg/server_native` | `[]` (`test_caps: [.Scheduler, .Net]`) | Headless multi-zone server runtime wiring `std.tasks.PoolTasks`, `Pool` kernel layers, tick loop, and native transport |
| Backends | `pkg/gpu_native` | `ffi` | Local C FFI layer implementing `service Gpu` over `wgpu-native` v29 on Linux and macOS |
| Backends | `pkg/platform_native` | `ffi` | Native windowing, `RawWindowHandle` handoff to `pkg/gpu_native`, input, audio output, filesystem `AssetSource`, and native `Transport` on Linux and macOS |
| Backends | `pkg/agent_native` | `[]` (`test_caps: [.Net, .Fs, .Clock, .Random]`) | In-game stdio and socket JSON-RPC listener serving `pkg/agent` transactions and `events.next` subscriptions |
| Backends | `pkg/scene_native` | `[]` (`test_caps: [.Net, .Fs, .Clock, .Random]`) | Multi-client scene server `Instance`, `serve` command with scene edits, Play, and per-fixed-step callbacks, and the `check` CLI validator |
| Backends | `pkg/platform_wasm` | `ffi` | `wasm32-unknown-unknown` `cdylib` command-buffer pull ABI bridging browser WebGPU, WebAudio, `fetch`, and WebSocket |
| Optional | `pkg/scene` | `[]` | Entity files, strict multi-scene loading over `ecs.Reflect`, `SceneSet`, and edits with undo and redo. File access needs `std.sys.Fs` from the caller |
| Optional | `pkg/physics3d` | `[]` | Optional 3D physics module kept off the core critical path |
| Tools | `pkg/inspect_cli` | `[.Stdio, .Fs, .Env, .Net, .Process]` | Standalone `inspect_cli` JSON-RPC client binary connecting to game or test processes |
| Tools | `pkg/editor` | `[]` | In-process editor controller and 2D and 3D viewport gizmos built on `pkg/ecs`, `pkg/spatial`, `pkg/render`, and `pkg/agent` |

Core packages declare `caps: []` and keep calls to `std.tasks` inside the `Pool` layers. A program that selects only `Serial` omits the task runtime. Each package that tests the pool declares `test_caps: [.Scheduler]` because test capabilities do not propagate across packages.

A 2D Pong game depends on `pkg/ecs`, `pkg/spatial`, `pkg/input`, `pkg/gpu_api`, 2D passes from `pkg/render`, `pkg/agent`, opt-in development `pkg/agent_native`, and either `pkg/gpu_native` plus `pkg/platform_native` or `pkg/platform_wasm`. An online 3D AAA game adds `pkg/assets`, 3D render passes, `pkg/net`, and `pkg/server_native` for multi-zone servers. Both games run on the same `pkg/ecs`, `pkg/gpu_api`, and `pkg/agent` contracts.

## The `@derive(ecs.World)` schema model

Because Blood omits `dyn Trait` and `Any`, a runtime `HashMap<TypeId, Box<dyn Any>>` world is impossible. Making the game's own struct the world and driving boilerplate through `@derive(ecs.Columns)` and `@derive(ecs.World)` fits Blood's compiler directly and keeps memory layout visible in source.

### Declaring a game world

Each component or multi-component grouping struct that wants Structure-of-Arrays layout uses `@derive(ecs.Columns)`. That `ecs`-owned deriver emits a `{T}.Columns` struct with `pub Vec<F>` fields plus `impl ecs.Table for {T}.Columns`.

Each game then declares its world struct with explicit storage fields and applies `@derive(ecs.World)`. Field options live inside one trait-named `@ecs.World(...)` attribute backed by `ecs.WorldAttrs`.

```blood
namespace pong;

@derive(Copy, ecs.Columns)
pub struct pong.Ball {
	pub x: f32
	pub y: f32
	pub vx: f32
	pub vy: f32
}

@derive(Copy, ecs.CanonicalEq, std.Show, std.Json, bind.Pack)
pub struct pong.Paddle {
	pub side: u8
	pub y: f32
	pub speed: f32
}

@derive(ecs.World)
pub struct pong.World {
	@ecs.World(kind: "entities")
	pub entities: ecs.Entities
	@ecs.World(policy: "replicate=owner")
	pub balls: pong.Ball.Columns
	pub paddles: ecs.Sparse<pong.Paddle>
	pub child_of: ecs.Relation<ecs.ChildOf>
}
```

Agents read the exact memory layout directly from `pong.World`. Storage choices stay malleable per table.

- **`{T}.Columns` from `@derive(ecs.Columns)`.** Emits `pub` `Vec<F>` fields alongside a generational entity index and `pub epoch: u64`. Applying `@derive(ecs.Columns)` to a multi-component grouping struct, such as `ActorMotion` with `WorldPos`, `Vec3` velocity, and collision radius, creates a dense compile-time archetype table so hot MMO joins iterate contiguous columns without sparse lookups. Passing sibling columns as separate arguments splits disjoint borrows cleanly across parallel kernels.
- **`ecs.Dense<T>` and `ecs.Sparse<T>`.** `Dense<T>` stores uniform components in a packed array. `Sparse<T>` stores optional components and high-churn MMO tags without moving entities across archetypes.
- **`ecs.Relation<R>`.** Stores indexed `(Subject, Object)` pair tables for `ChildOf`, `InZone`, `Targeting`, and `EquippedIn` inside the Entity Component System rather than a separate scene tree.

### What `@derive(ecs.World)` generates

Because `DerivePlan.Items` accepts only a fixed `outputs` list with `{T}` and `{op}` placeholders, `@derive(ecs.World)` never invents per-component function names and never wraps the user struct in a second type. It emits a fixed set of trait impls and helper functions directly on `{T}`:

1. **`impl ecs.Reflect for {T}`.** Non-generic reflection interface over bytes and JSON providing `table_count`, `table_info`, `table_epoch`, `table_write_seq`, `entity_at`, `has_entity`, `get_json`, `set_json`, `remove_row`, `pack_table`, `unpack_table`, `table_chunk_hash`, `spawn_entity`, `is_entity_alive`, `live_entities`, `entities_write_seq`, `despawn_entity`, `entity_mask`, `world_schema`, `snapshot_json`, and `restore_json`. Every generated call routes through `ecs`-owned `ecs.Table` trait methods rather than inherent methods.
2. **`impl std.Eq for {T}` and `impl std.Show for {T}`.** Enables `verify.compare` over whole worlds. `@derive(ecs.Columns)` emits canonical NaN-normalizing `std.Eq` directly from visible float fields. `Dense<T>` and `Sparse<T>` require `T: std.Eq + std.Show`, and float-bearing structs stored in them apply `@derive(ecs.CanonicalEq)`, which emits a NaN-normalizing `impl std.Eq for {T}` so equality stays reflexive.
3. **`fn {T}.schema() -> ecs.WorldSchema`.** Returns the static catalog of table names, storage kinds, and opaque `policy` strings. `pkg/ecs` never interprets policy strings, so `pkg/net`, `pkg/render`, and game tools extend world metadata without modifying `pkg/ecs`.
4. **`fn {T}.despawn(mut w: {T}, e: ecs.Entity, tick: u64)`.** Clears `e` from `w.entities` and every declared table and relation through `ecs.Table.remove_row(mut tbl, e, tick)`.
5. **`fn {T}.mask(w: {T}, e: ecs.Entity) -> ecs.Mask`.** Returns an inline fixed-size `[u64; 4]` presence bitmask covering up to 256 tables per world with zero heap allocation, avoiding per-entity `std.BitSet` allocations.

### Why there is no `ComponentOf<W>` trait

Inverted generic traits such as `impl ecs.ComponentOf<WorldA> for ecs.ChildOf` fail both `overlapping_impl` when a component joins two worlds and `orphan_impl` when a game world includes components from `pkg/spatial` or `pkg/physics2d`. Bloody therefore defines no world-to-component trait.

Reusable library systems take concrete tables, such as `fn integrate(mut motion: ActorMotion.Columns, dt: f32)`, never whole worlds. Cross-cutting tools in `pkg/agent`, `pkg/net`, `pkg/editor`, and generic inspection are generic over `W: ecs.Reflect`.

### Change detection

Direct `mut w.balls.x` writes bypass wrapper methods, so Bloody pairs two explicit mechanisms for network deltas, render extraction, editor sync, and agent watches.

- **Explicit tick write epochs.** Mutating `ecs.Table` methods accept `tick: u64` and stamp `pub epoch: u64` on the table. Systems performing direct column writes call `w.balls.mark_changed(tick)` once per pass.
- **Chunk dirty hashing.** For raw bulk columns where individual entity dirtiness matters, such as 10,000 replicated MMO actors, `pkg/net` and `pkg/render` hash fixed 64-entity slices with `std.hash.Blake3` to skip unchanged chunks without per-write bitset overhead.

### Scheduling, kernel services, and determinism

Blood `fn(mut World)` pointers cannot carry `needs` or `fails`, generic `service` operations are not yet implemented, and a `layer` cannot forward closure parameters to worker threads. Games therefore compose stages in ordinary static Blood functions and express parallelizable hot loops through non-generic per-system kernel services.

```blood
namespace physics2d;

pub service IntegrateKern {
	fn integrate_x(mut xs: [f32], vx: [f32], dt: f32)
}

pub fn physics2d.integrate_chunk(mut c: [f32], vx: [f32], base: u64, dt: f32) {
	for i in 0..c.len() {
		c[i] = c[i] + vx[base + i] * dt
	}
}

pub layer IntegrateKern.Serial: IntegrateKern {
	fn integrate_x(mut xs: [f32], vx: [f32], dt: f32) {
		physics2d.integrate_chunk(mut xs, vx, 0, dt)
	}
}

pub layer IntegrateKern.Pool: IntegrateKern needs { std.tasks.Tasks } {
	fn integrate_x(mut xs: [f32], vx: [f32], dt: f32) {
		std.tasks.par_for_chunks_mut(mut xs, 256) { idx, mut c =>
			physics2d.integrate_chunk(mut c, vx, idx * 256, dt)
		}
	}
}
```

Both `Serial` and `Pool` layers live in the same `caps: []` package.

- **WebAssembly builds** can use either layer. Pong selects `Serial` to omit the task runtime. The `wasm_smoke` module checks that `Tasks.width()` returns one and that `Pool` matches `Serial` across two full chunks and a final row. The Node.js verifier rejects any host imports.
- **Native desktops and servers** declare `caps: [.Scheduler]` and wire `std.tasks.PoolTasks` plus the `Pool` layers.
- **Deterministic concurrency tests** declare `test_caps: [.Scheduler]` on the test package and wire `std.tasks.Tasks.Deterministic` plus the same `Pool` layers.

Three rules govern safe, deterministic parallel execution with zero `Mutex` fields in `World`.

- **Separate column parameters for intra-column kernels.** Always pass sibling columns as separate parameters, such as `IntegrateKern.integrate_x(mut w.balls.x, w.balls.vx, dt)`, or bind a read view before the call with `let vx = w.balls.vx.view_of()`. Never capture `w.<table>` inside a closure while passing a sibling field of the same table `mut`.
- **Direct `all` blocks inside `Pool` phase layers for inter-system parallelism.** Read-only phases declare a non-generic phase service whose `Pool` layer runs `all { sys_a(w), sys_b(w) }` over the borrowed world, returning `Portable` `Vec<Cmd>` command buffers that apply sequentially in deterministic entity-ID order. Any Blood service called inside those `all` branches must be declared `shareable service`.
- **Shared chunk kernels and fixed-order reductions.** `Serial` and `Pool` layers must call the same chunk function over fixed chunk boundaries and combine reductions in fixed index order so parallel and serial outputs match bit for bit.

Because `World` holds no `linear` synchronization types, `World` clones cleanly for snapshots, undo, rollback prediction worlds, and `verify.compare`.

Bit-for-bit determinism is guaranteed within one compiled target binary across `Serial` layers, `Tasks.Deterministic` plus `Pool` layers, and `PoolTasks` plus `Pool` layers. Transcendental functions such as `std.f32.sin`, `cos`, and `exp` and FMA contraction may differ across `x86-64-v3`, `arm64`, and `wasm32`. Online play therefore defaults to server-authoritative simulation with client prediction and reconciliation. Games needing cross-platform lockstep opt into a fixed-point or software math module.

### Large-world coordinates and multi-world execution

Single-precision floats lose precision beyond roughly 8 km from the origin. `pkg/spatial` provides 64-bit `WorldPos`, using `f64` or a 32-bit sector index plus local `f32`, plus a shared spatial grid and bounding volume hierarchy used by physics broadphase, render frustum culling, and network interest queries. Small 2D games store `f32` directly, while open-world 3D games store `WorldPos` and convert to camera-relative `f32` during render extraction.

`World` is a plain value rather than a singleton. A `pkg/server_native` binary compiles with zero GPU packages and hosts multiple zone worlds in one process. A client process can host a gameplay world, a prediction world, and an editor preview world at the same time.

## The `service Gpu` contract and render pipeline

Blood's `pkg/ui` exposes fixed 2D instanced pipelines and hides native GPU devices. Blood's `pkg/gpu` defines a WebGPU-shaped `service Gpu` with linear typestate handles and an in-memory `Gpu.Sim`, but its handle fields are `priv` and it ships no hardware backend.

### Owned `service Gpu` in `pkg/gpu_api`

`pkg/gpu_api` defines Bloody's own `service Gpu` contract modeled on Blood's `pkg/gpu`, redesigned for ergonomic linear handles and asynchronous WebAssembly execution.

- **Infallible recording and bind group builds.** Operations on `BindGroupBuilder`, `Encoder`, `RenderPass`, and `ComputePass`, including `build_bind_group`, do not declare `fails`. Backends record validation or driver failures on the encoder or return a poisoned handle and surface errors at `submit` or through `poll_error`. When a caller holds a linear handle such as `SwapchainTexture` across a fallible `submit` or `request_readback` call, it registers `defer gpu_api.Gpu.present_swapchain_texture(move tex)` right after `acquire_swapchain_texture` so `?` never leaves a linear handle unconsumed.
- **Copy attachment references via `TargetRef`.** Because a Blood description struct cannot borrow a linear handle without moving it, `Texture.target` and `SwapchainTexture.target` return a `@derive(Copy)` `gpu_api.TargetRef` used in `RenderPassDesc.color` and `DepthAttachment.target`. Every referenced `Texture`, `SwapchainTexture`, `BindGroup`, `Buffer`, and `Pipeline` must outlive the `submit` of every command buffer that references it, and referencing a destroyed or already-presented handle records an error reported at `submit`.
- **Complete linear handle consumption.** Every linear handle has an explicit consuming path, including `destroy_*` for resources, `discard_bind_group`, `discard_encoder`, and `discard_commands` for cancelled recordings, `release_fence` for completed fences, and `poll_readback` returning `linear enum ReadbackPoll { Pending(ReadbackTicket), Ready(u64) }` plus `discard_readback` for async buffer readbacks. Pending `Fence` and `ReadbackTicket` handles live in the render driver's `Vec.new_linear`, never in `World` or `RenderWorld`, which remain cloneable.
- **Swapchain configuration and polling.** `configure_swapchain` handles window and canvas resizes, `Error.SwapchainOutdated` signals reconfiguration, and `Gpu.capabilities()` reports the swapchain pixel format for pipeline creation. `poll_fence` returns `FenceState`, and `poll_readback` advances or finishes a `ReadbackTicket` without blocking. `Gpu.Native` and `Gpu.Sim` implement buffer readback, while `Gpu.Wasm` rejects `request_readback`.
- **Honest handle security.** Because `linear struct` construction is sealed to `pkg/gpu_api`, the raw-handle bridge used by sibling backend packages must be public. Linearity enforces zero resource leaks at compile time rather than preventing forgery, and backends validate the issuer tag and `device_gen` on every call.
- **GPU state across calls.** `Gpu.Sim` and `Gpu.Wasm` store their state in `std.hot` boxes. Each layer takes a box ID so callers can reuse the same state across frames.

```blood
namespace gpu_api;

@derive(Copy)
pub struct gpu_api.TargetRef {
	priv raw: u64
	priv issuer: u64
	priv device_gen: u64
}

pub fn gpu_api.Texture.target(t: gpu_api.Texture) -> gpu_api.TargetRef
pub fn gpu_api.SwapchainTexture.target(t: gpu_api.SwapchainTexture) -> gpu_api.TargetRef

@derive(Copy)
pub struct gpu_api.DepthAttachment {
	pub target: gpu_api.TargetRef
	pub load: gpu_api.LoadOp
	pub store: gpu_api.StoreOp
	pub clear: f32
}

@derive(Copy)
pub struct gpu_api.RenderPassDesc {
	pub color: gpu_api.TargetRef
	pub depth: Option<gpu_api.DepthAttachment>
	pub load: gpu_api.LoadOp
	pub store: gpu_api.StoreOp
	pub clear: gpu_api.ClearColor
}

pub linear enum ReadbackPoll {
	Pending(gpu_api.ReadbackTicket)
	Ready(u64)
}

pub service Gpu {
	fn device_gen() -> u64
	fn capabilities() -> gpu_api.Capabilities
	fn poll_error() -> Option<gpu_api.Error>

	fn configure_swapchain(desc: gpu_api.SwapchainDesc) fails { gpu_api.Error }
	fn acquire_swapchain_texture() -> gpu_api.SwapchainTexture fails { gpu_api.Error }
	fn present_swapchain_texture(move tex: gpu_api.SwapchainTexture)

	fn create_buffer(desc: gpu_api.BufferDesc) -> gpu_api.Buffer fails { gpu_api.Error }
	fn destroy_buffer(move b: gpu_api.Buffer)
	fn write_buffer(mut b: gpu_api.Buffer, offset: u64, bytes: [u8])

	fn create_texture(desc: gpu_api.TextureDesc) -> gpu_api.Texture fails { gpu_api.Error }
	fn destroy_texture(move t: gpu_api.Texture)

	fn compile_shader(format: gpu_api.ShaderFormat, bytes: [u8]) -> gpu_api.Shader fails { gpu_api.Error }
	fn destroy_shader(move s: gpu_api.Shader)
	fn create_render_pipeline(shader: gpu_api.Shader, vs_entry: str, fs_entry: str, desc: gpu_api.RenderPipelineDesc) -> gpu_api.Pipeline fails { gpu_api.Error }
	fn destroy_render_pipeline(move p: gpu_api.Pipeline)
	fn create_compute_pipeline(shader: gpu_api.Shader, entry: str) -> gpu_api.ComputePipeline fails { gpu_api.Error }
	fn destroy_compute_pipeline(move p: gpu_api.ComputePipeline)

	fn begin_bind_group() -> gpu_api.BindGroupBuilder
	fn bind_buffer(mut bg: gpu_api.BindGroupBuilder, binding: u32, b: gpu_api.Buffer, offset: u64, size: u64)
	fn bind_texture(mut bg: gpu_api.BindGroupBuilder, binding: u32, t: gpu_api.Texture)
	fn build_bind_group(move bg: gpu_api.BindGroupBuilder) -> gpu_api.BindGroup
	fn discard_bind_group(move bg: gpu_api.BindGroupBuilder)
	fn destroy_bind_group(move g: gpu_api.BindGroup)

	fn begin_encoder() -> gpu_api.Encoder
	fn copy_buffer(mut e: gpu_api.Encoder, src: gpu_api.Buffer, src_off: u64, dst: gpu_api.Buffer, dst_off: u64, len: u64)
	fn copy_buf_to_tex(mut e: gpu_api.Encoder, src: gpu_api.Buffer, src_off: u64, layout: gpu_api.RowLayout, dst: gpu_api.Texture)
	fn copy_tex_to_buf(mut e: gpu_api.Encoder, src: gpu_api.Texture, dst: gpu_api.Buffer, layout: gpu_api.RowLayout)

	fn begin_render(move e: gpu_api.Encoder, desc: gpu_api.RenderPassDesc) -> gpu_api.RenderPass
	fn set_render_pipeline(mut p: gpu_api.RenderPass, pipe: gpu_api.Pipeline)
	fn set_render_bind_group(mut p: gpu_api.RenderPass, index: u32, group: gpu_api.BindGroup)
	fn set_vertex_buffer(mut p: gpu_api.RenderPass, slot: u32, b: gpu_api.Buffer, offset: u64, size: u64)
	fn set_index_buffer(mut p: gpu_api.RenderPass, b: gpu_api.Buffer, format: gpu_api.IndexFormat, offset: u64, size: u64)
	fn set_scissor(mut p: gpu_api.RenderPass, rect: gpu_api.DeviceBox)
	fn draw(mut p: gpu_api.RenderPass, vertices: u32, instances: u32, first_vertex: u32, first_instance: u32)
	fn draw_indexed(mut p: gpu_api.RenderPass, indices: u32, instances: u32, first_index: u32, base_vertex: i32, first_instance: u32)
	fn end_render(move p: gpu_api.RenderPass) -> gpu_api.Encoder

	fn begin_compute(move e: gpu_api.Encoder) -> gpu_api.ComputePass
	fn set_compute_pipeline(mut p: gpu_api.ComputePass, pipe: gpu_api.ComputePipeline)
	fn set_compute_bind_group(mut p: gpu_api.ComputePass, index: u32, group: gpu_api.BindGroup)
	fn dispatch(mut p: gpu_api.ComputePass, x: u32, y: u32, z: u32)
	fn end_compute(move p: gpu_api.ComputePass) -> gpu_api.Encoder

	fn finish(move e: gpu_api.Encoder) -> gpu_api.CommandBuffer
	fn discard_encoder(move e: gpu_api.Encoder)
	fn discard_commands(move cmd: gpu_api.CommandBuffer)

	fn submit(move cmd: gpu_api.CommandBuffer) -> gpu_api.Fence fails { gpu_api.Error }
	fn poll_fence(fence: gpu_api.Fence) -> gpu_api.FenceState
	fn release_fence(move fence: gpu_api.Fence)
	fn request_readback(b: gpu_api.Buffer, offset: u64, len: u64) -> gpu_api.ReadbackTicket fails { gpu_api.Error }
	fn poll_readback(move ticket: gpu_api.ReadbackTicket, mut dst: [u8]) -> gpu_api.ReadbackPoll
	fn discard_readback(move ticket: gpu_api.ReadbackTicket)
}
```

Three swappable layers implement `service Gpu`:

1. **`Gpu.Sim` in `pkg/gpu_api`.** Pure-Blood in-memory validator for `blood test` that tracks handle lifetimes, pass state, and buffer writes with zero GPU dependencies.
2. **`Gpu.Native` in `pkg/gpu_native`.** The C11 shim wraps `wgpu-native` v29. It constructs `WGPUStringView` and callback descriptors, handles callbacks, and calls `wgpuDevicePoll` to check progress. Games pass byte slices and grant `allow_ffi: true` without declaring `ffi` or `std.Unsafe`. The backend supports swapchain presentation and offscreen rendering. On Linux, Vulkan can use RADV or Lavapipe. Blood ships an experimental Windows x86-64 compiler.
3. **`Gpu.Wasm` in `pkg/platform_wasm`.** Zero-import pull ABI matching Blood's `pkg/ui/web`, backed by `std.hot` state boxes and a tiny `c_sources` pointer bridge. During each tick, Blood encodes GPU, audio, asset, and network commands into linear memory. The JavaScript host drains the command buffer into asynchronous WebGPU, WebAudio, `fetch`, and WebSocket calls, then writes input frames, fence completions, and asset completions back before the next tick. `Gpu.Native` and `Gpu.Sim` support `request_readback` and `poll_readback`, while `Gpu.Wasm` rejects `request_readback` with `gpu_api.Error.DeviceError`. Browser canvas capture uses `canvas.toBlob` inside `BloodyWebHost.onFrame`, and asynchronous `Gpu.Wasm` readback is deferred until a game needs GPU pixels inside WebAssembly.

### Data-planned `RenderGraph` and static pass execution

Simulation systems never call `service Gpu`. An extraction stage reads visible entities from the simulation `World` via `pkg/spatial`, projects 64-bit `WorldPos` into camera-relative `f32` matrices, and fills `RenderWorld`.

Because Blood has no `dyn Trait` or stored closures, `pkg/render` separates graph planning from pass execution.

- **Data-only `RenderGraph` planner.** Games declare transient textures, read and write dependencies, and pass order as plain data. `RenderGraph` computes resource lifetimes, pass order, and aliasing plans without calling trait objects.
- **Static pass execution.** Each game invokes the concrete pass functions it needs from `pkg/render` in static Blood code, such as a 2D sprite, tilemap, and signed distance field pass, or depth prepass, shadow maps, physically based shading, skinning, and post-processing passes.
- **WGSL layout derivation.** Vertex, instance, and uniform structs use `@derive(abi.Wgsl)` from Blood's `pkg/abi` to emit matching WGSL declarations validated when shaders compile.
- **Capability tiers.** `Gpu.capabilities()` reports `Tier0WebGpu` for baseline WebGPU in browsers and portable desktops and `Tier1Desktop` for compute frustum culling, multi-draw indirect, and extra storage texture formats. `Tier2HighEnd` for bindless arrays and ray queries lies outside WebGPU and is tracked as future desktop work.
- **Offscreen inspection captures.** Any pass graph can target an offscreen texture, queue a `ReadbackTicket`, and write a PNG via Blood's `pkg/image` with collider or wireframe overlays.

## Agent-first inspection, editor unity, hot reload, and verification

An agent-first engine exposes world state, inputs, frames, and invariants through structured commands without needing a GUI window.

### One transaction layer for agents and the editor

`pkg/agent` defines a typed `Transaction` model. World mutations execute directly through `W: ecs.Reflect`, covering spawn entity, despawn entity, set field via JSON, attach relation, and remove row. Control requests such as `Step(n)` and `InjectInput` return to the per-game host, which invokes its own static tick function.

- **Coding agents.** `pkg/agent_native` hosts the in-game stdio and socket JSON-RPC listener. The standalone `inspect_cli` binary in `pkg/inspect_cli` connects to the running game binary or headless test process to run queries, inject inputs, check invariants, and capture offscreen PNGs. The listener closes a connection after its first line that is not a valid request, because a web page can send an HTTP request to a loopback port.
- **Scene editing and Play.** `scene_native.Instance` in `pkg/scene_native` holds an edit app built from the scene files and, while the game plays, a second app built from the same files. `scene.*` requests change the files and the edit app, and `Instance` tracks a `scene.History` and hold state per `agent_native.RpcPeer.peer_id`. While playing, `world.*` requests target the Play app. While stopped, `world.*` mutations are refused with `not_playing`, while read requests inspect the edit app. `scene.apply_live` can also apply accepted edits to the Play app by entity ID.
- **In-process editor library.** Because Blood has no `dyn Trait`, `pkg/editor` is a `caps: []` library compiled alongside a game's concrete `World` using `pkg/ecs`, `pkg/spatial`, `pkg/render`, and `pkg/agent`. Every gizmo drag, inspector edit, and hierarchy change executes the exact same `Transaction` values. The standalone desktop UI lives in `pkg/studio` on Blood's `pkg/ui`.
- **Viewport integration.** Because `pkg/ui` hides its GPU device while reserving slots via `ui.View.surface`, Milestone 2B spikes three concrete viewport bridges, including CPU readback into `WindowHost.upload_external`, a native child surface handle, and a second HTML canvas on WebAssembly.
- **Data-first scenes.** `pkg/scene` stores each entity as one line of JSON at `scenes/<scene>/<id>.json`, and `ecs.Reflect` maps its rows to tables. One line per entity makes Git report a conflict when two branches change the same entity. Loading refuses unknown tables and fields, dangling references, second parents, and parent cycles. `SceneSet` records the scene, ID, live entity, and file bytes of each loaded entity. Typed Blood code is reserved for reusable prefabs and procedural generators.

### Deterministic input logs and stepping

`pkg/input` provides `input.InputLog` to record per-tick `InputFrame` entries and read them back with `frame_for_tick` during deterministic simulation runs. In `games/pong_sim`, the replay test records inputs in `input.InputLog` and replays them with fixed-timestep stepping in `blood test`. The test compares final worlds through canonical equality assertions across serial, deterministic, and pooled execution within one compiled target binary.

### Hot reload and schema migration

Because `World` satisfies `std.Storable` and `Discard`, gameplay logic edits that keep the same world layout hot-reload in place through `blood build --dev --emit dylib --state-type` and `std.hot` against a schema-agnostic host built with `--export-rt` using pure-Blood `dlopen`, `dlsym`, `dlclose`, and `@indirect`.

Adding or removing a component or field changes the `<out>.state-abi.json` hash and runtime `hot_box_tag`, so `std.hot.try_with_box_mut` returns `.None` safely without corrupting the live box. Because the host creates initial state through an `@export("init_world")` hook in the dylib rather than importing `World`, the host migrates live state without restarting by exporting JSON from the old dylib, restoring a new `std.hot` handle in the new dylib with `std.json` defaults, and deferring `dlclose` of the old dylib until after migration so no `.rodata` slices dangle. Positional `bind.Pack` stays for fast same-version snapshots and network deltas, not schema migration.

### Two-tier verification with `pkg/verify`

Blood's `pkg/verify` runs inside `blood test` and covers two complementary verification levels.

- **Finite model checking with `verify.spec`.** Prove safety and liveness invariants on small bounded state models, including generational `Entity` slot recycling, `ChildOf` acyclicity, asset dependency graph loading, and netcode rollback state machines.
- **Property tests, differential checks, and budgets.** Run `verify.property`, `verify.compare` checking `Pool` layers under `PoolTasks` and `Tasks.Deterministic` against `Serial` layers, `simulate` with `ReachTracker`, and `bt1_` regression tokens. Apply `@budget(max_heap_allocs: 0)` to serial steady-state tick tests, since parallel `all` command buffers allocate per-branch vectors and are checked with bounded allocation budgets instead.

### Online networking scope

Blood's `pkg/quic` builds on `pkg/tls`, which Blood marks unaudited and not for production. Browsers also cannot speak raw QUIC, and Blood's `pkg/http` provides WebSocket upgrade helpers without frame encoding.

Milestone 4 therefore targets a non-production development stack over `service Transport`, pairing `pkg/quic` for native tests, a Bloody WebSocket framing module or browser WebTransport bridge for WebAssembly clients, and external TLS termination at an edge proxy until Blood's TLS is audited.

## Alternatives considered

- **Runtime type erasure.** Blood rejects `dyn Trait` and has no `Any`. Compile-time world structs with `ecs.Reflect` keep disjoint borrowing safe without `unsafe` and let each game omit unused storage.
- **Generic `service ecs.Exec` with closure parameters.** Blood rejects generic service operations. Bloody defines each kernel as a separate service with `Serial` and `Pool` layers.
- **Using `std.SoA` directly as world columns.** `std.SoA.view_of_mut()` fails `aliased_call_arguments` when split across parallel kernels, and external derivers cannot see `T.SoA` in `Schema.defs`. An `ecs`-owned `@derive(ecs.Columns)` emitting `pub Vec<F>` fields and `impl ecs.Table` solves both blockers.
- **Using `pkg/ui` as the game renderer.** `pkg/ui` hardcodes 2D instanced pipelines and hides native GPU devices. Reserving `pkg/ui` for `pkg/editor` panels keeps game rendering unrestricted.
- **Direct per-call JavaScript imports on WebAssembly.** Synchronous per-call WebGPU imports clash with asynchronous browser Promises. The command-buffer pull ABI batches each frame into one crossing and matches Blood's `pkg/ui/web`.

## Stage 0 spikes and milestone roadmap

The Stage 0 baseline started with `workspace.blood`, `pkg/ecs`, and `pkg/wasm_smoke`. Run `ls -1 pkg games` to see the current workspace members.

### Stage 0: Pre-milestone de-risking spikes

All five Stage 0 spikes passed on Blood `v0.0.19`.

1. **Cross-package deriver spike. Passed.** Verified `@derive(ecs.Columns)` and `@derive(ecs.World)` in `pkg/ecs` generating `impl ecs.Reflect`, `std.Eq`, `std.Show`, `schema`, `despawn`, and `mask` for a `World` struct in a separate game package using `@ecs.World(...)` attributes and `ecs.Table` trait calls.
2. **Per-system kernel service WebAssembly spike. Passed.** Verified a `caps: []` package holding both `IntegrateKern.Serial` and `IntegrateKern.Pool` builds a 7.7 KB `wasm32-unknown-unknown` `cdylib` with zero `pthread` symbols when wiring `Serial`, and passes native tests under `PoolTasks` and `Tasks.Deterministic` when wiring `Pool` with `test_caps: [.Scheduler]`.
3. **Hot reload spike. Passed.** Verified `blood build --dev --emit dylib --state-type` in 0.33 s warm rebuilds and `--export-rt` on `v0.0.19` with pure-Blood `dlopen` and `@indirect`, preserving state across same-schema reloads and migrating live state across added fields via `std.json` defaults without restarting a schema-agnostic host.
4. **Native `wgpu-native` v29 triangle spike. Passed.** Verified Blood C FFI with a thin C11 shim initializing `wgpu-native` v29, rendering a 64x64 offscreen triangle to bit-identical 16,516-byte PNGs on both Vulkan RADV and Lavapipe software fallback with zero errors.
5. **Browser pull-ABI clear spike. Passed.** Verified a 20.9 KB `--opt z` `wasm32-unknown-unknown` `cdylib` with zero host imports using `std.hot` state boxes, encoding clear-frame commands into linear memory and round-tripping IEEE-754 RGBA values across five frames in Node.js with zero reallocations.

### Milestones

1. **Milestone 0 covers core Entity Component System storage and `@derive(ecs.World)`.** Implement `Entity`, `Entities`, `Dense`, `Sparse`, `Relation`, `ecs.Mask`, tick write epochs, `@derive(ecs.Columns)`, `@derive(ecs.CanonicalEq)`, `@derive(ecs.World)`, `ecs.Reflect`, `ecs.Table`, and a benchmark integration kernel in `pkg/ecs`, plus `pkg/test_runner` wiring `Tasks.Deterministic` and `MemFs`. Later milestones add `Gpu.Sim` and `Audio.Sim` to `pkg/test_runner`. This milestone is done when `verify.spec` proves slot and `ChildOf` invariants, a Pong world and a 100,000-entity columnar archetype world both generate cleanly, serial tick tests pass `@budget(max_heap_allocs: 0)`, and the `pkg/ecs` integration kernel `Serial` layer builds for `wasm32-unknown-unknown`.
2. **Milestone 1 covers headless simulation, input, and `pkg/agent`.** Implement `pkg/spatial` with 64-bit `WorldPos`, `pkg/input`, `World` snapshots, typed `Transaction` execution, `pkg/agent_native`, the standalone `inspect_cli` client in `pkg/inspect_cli`, and `input.InputLog` deterministic input stepping. This milestone is done when an agent drives a headless Pong match from spawn to game over via `InputFrame` transactions and `verify.compare` confirms identical final state across `Serial` layers, `Tasks.Deterministic` plus `Pool` layers, and `PoolTasks` plus `Pool` layers.
3. **Milestone 2A covers `pkg/gpu_api`, `Gpu.Sim`, and `Gpu.Native`.** Implement the complete infallible-recording `service Gpu` contract with linear `Fence` and `ReadbackPoll` disposal, `Gpu.Sim`, and `pkg/gpu_native` over `wgpu-native` v29 on Linux and macOS with Lavapipe CI fallback. This milestone is done when headless Linux renders offscreen PNG frames for 2D Pong and a 3D lit cube without a display server.
4. **Milestone 2B covers `Gpu.Wasm`, `pkg/render`, and editor viewport spike.** Implement `pkg/platform_wasm` pull-ABI WebGPU, `pkg/platform_native` windowing, `RenderGraph` planning, 2D and 3D pass building blocks in `pkg/render`, and the `ui.View.surface` viewport spike. This milestone is done when 2D Pong and the 3D lit cube render on native Linux and in a browser under `wasm32-unknown-unknown`.
5. **Milestone 3 covers assets, audio, hot reload, and 2D physics.** Implement `pkg/assets` with content-hashed `AssetId` and dependency graphs, `pkg/audio_api`, scene files in `pkg/scene`, `std.hot` live gameplay reload with JSON schema migration fallback, and pure-Blood `pkg/physics2d`. This milestone is done when gameplay edits hot-reload live without resetting state, schema edits migrate via JSON across restart, and 2D physics replays bit-identically across 10,000 ticks within each target on native and WebAssembly.
6. **Milestone 4 covers non-production online networking and multi-world servers.** Implement `pkg/net` with `NetId` maps, delta snapshots, spatial interest queries, prediction, rollback, `pkg/server_native`, and native QUIC plus WebSocket framing transports. This milestone is done when a headless multi-zone server simulates 5,000 replicated entities across two zones with native and browser clients connected.
7. **Milestone 5 covers the per-game visual editor on `pkg/ui` and `pkg/agent`.** Build `pkg/editor` with hierarchy, reflected component inspector, viewport gizmos, and live attach to local or remote game processes. This milestone is done when every editor mutation executes as a `pkg/agent` transaction.
8. **Future work beyond Milestone 5.** Add `pkg/physics3d`, `Tier2HighEnd` bindless and ray-query desktop rendering, Windows `gpu_native` once Blood's Windows target exits experimental status, and production TLS once Blood's `pkg/tls` is audited.
