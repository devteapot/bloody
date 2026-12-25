# RFC 0002: Bloody plugin architecture and Studio contribution protocol

Status: accepted
Target toolchain: Blood `v0.0.22`

Bloody splits into a lean core (`pkg/ecs`, `pkg/spatial`, `pkg/input`, `pkg/assets`, `pkg/gpu_api`, `pkg/audio_api`, `pkg/render`, `pkg/agent`) and pluggable domain modules. Before this RFC, domain modules were standalone packages with no shared lifecycle, dependency declaration, scheduling contract, or rich Studio UI integration. This RFC defines a compile-time plugin contract (`pkg/plugin`), a declarative two-way Studio contribution and event protocol (`pkg/agent`), and an optional dynamic native C-ABI loader (`pkg/plugin_native`).

## Design constraints

Blood rejects `dyn Trait` and stored capturing closures. It has no `Any` or `TypeId`. Coherence keys on `(Trait, Self)` alone. Core and domain modules declare `caps: []` and contain no `unsafe` code.

The plugin architecture therefore uses static compile-time code generation (`@derive(plugin.App)`) over one non-generic `plugin.Plugin` trait, pairing zero-overhead static dispatch with a JSON-serializable Studio and agent protocol.

## 1. The `plugin.Plugin` contract (`pkg/plugin`, `caps: []`)

`pkg/plugin` depends only on `ecs`, `spatial`, `input`, `assets`, `render`, and `agent`. Every domain module or third-party Blood package implements `plugin.Plugin`:

```blood
pub trait plugin.Plugin {
	fn meta(p: Self) -> plugin.PluginMeta;
	fn init(mut p: Self, mut ctx: plugin.PluginCtx);
	fn fixed_update(mut p: Self, mut ctx: plugin.PluginCtx);
	fn update(mut p: Self, mut ctx: plugin.PluginCtx);
	fn post_update(mut p: Self, mut ctx: plugin.PluginCtx);
	fn extract(p: Self, mut rw: render.RenderWorld);
	fn studio_view(p: Self, query: agent.StudioQuery) -> Option<agent.StudioContribution>;
	fn on_studio_event(mut p: Self, ev: agent.StudioEvent, mut ctx: plugin.PluginCtx) -> bool;
	fn shutdown(mut p: Self, mut ctx: plugin.PluginCtx);
}
```

- `plugin.PluginMeta` records `id`, `name`, `version`, `deps: Vec<str>`, `after: Vec<str>`, `conflicts: Vec<str>`, and `stage_mask: u32`.
- `plugin.PluginCtx` provides per-frame time (`tick`, `dt`, `fixed_dt`, `alpha`, `elapsed_s`, `paused`), input (`input: input.InputFrame`, `hid: input.HidKeys`), a synced `world: plugin.WorldView` snapshot, cached `stage_masks: Vec<u32>`, a deferred `commands: ecs.CommandBuffer` flushed into the game's `World` after every stage, a double-buffered topic-addressed message bus (`messages` and `next_messages: Vec<plugin.PluginMessage>`) for decoupled cross-plugin communication, logs, and `media_entries: Vec<assets.MediaAssetEntry>`.
- `plugin.validate_manifests` and `plugin.validate_execution_order` detect duplicate IDs, missing dependencies, conflicts, dependency cycles, and execution-order violations.

## 2. Static composition with `@derive(plugin.App)`

A game declares its world and active plugins in one struct and applies `@derive(plugin.App)`:

```blood
@derive(plugin.App)
pub struct game.App {
	@plugin.App(kind: "world")
	pub world: game.World

	@plugin.App(order: "10")
	pub physics: physics3d.Physics3DPlugin

	@plugin.App(order: "20")
	pub anim: anim.AnimPlugin

	@plugin.App(order: "30")
	pub scripts: scripting.ScriptingPlugin
}
```

`@derive(plugin.App)` sorts plugin fields by `order` at compile time and generates:

- `App.plugin_manifests` and `App.validate_plugins`.
- `App.init_plugins`, `App.step_fixed`, `App.step_update`, `App.step_post_update`, and `App.shutdown_plugins`, flushing `ctx.commands` to `app.world` through `ecs.apply_commands` at each stage boundary.
- `App.extract_render` calling `plugin.Plugin.extract` on each plugin field.
- `App.sync_studio` collecting `studio_view` from every plugin into `agent.ExtensionRegistry` and `assets.MediaCatalog`.
- `App.dispatch_studio_events` routing `agent.PluginEventEnvelope` entries to the owning plugin's `on_studio_event`.
- `impl plugin.AppRunner for App` so `plugin.AppLoop` drives any game generically with a `spatial.FixedClock` accumulator.

Unused domain packages are never compiled or linked into a game that omits them.

## 3. Two-way Studio and agent protocol (`pkg/agent`, `pkg/agent_native`)

Plugins remain `caps: []` with zero `pkg/ui` or GPU dependencies. They participate in Bloody Studio and JSON-RPC 2.0 agent automation through two JSON-serializable types in `pkg/agent/studio_ext.blood`:

- **Plugin to Studio (`agent.StudioContribution`).** Declares placement slots (`Workspace`, `InspectorSection`, `DockPanel`, `ToolbarGroup`), typed widgets (`Metric`, `Button`, `Toggle`, `Slider`, `Select`, `TextInput`, `ProgressBar`, `Sparkline`, `TreeList`, `CodeEditor`, `PreviewImage`), read-only `ExtOverlay` annotations, draggable viewport `ExtHandle` targets, and custom `assets.MediaAssetEntry` items.
- **Studio to plugin (`agent.StudioEvent`).** Delivers typed interactions over `studio.plugin_event`: `Command`, `WidgetChanged`, `EntitySelected`, `HandleDragged`, `ViewportClick`, `AssetSelected`, and `PlayStateChanged`.

Legacy `agent.StudioExtension` descriptors convert directly into `DockPanel` `StudioContribution` values for backwards compatibility.

### WorldView refresh, fixed-step callbacks, and `sim.step` RPC batching

- **Monotonic `table_write_seq` and `entities_write_seq` WorldView sync.** Every `ecs.Table`, `ecs.Resource<T>`, and `ecs.Entities` tracks a monotonic `write_seq: u64` incremented by every tracked mutation. `plugin.sync_world_view` compares `ecs.Reflect.entities_write_seq` and `ecs.Reflect.table_write_seq` per table, allocating nothing when unchanged, refreshing `entities` when entity membership changes, re-encoding only modified tables regardless of tick, row index, or pause state, and doing zero JSON work on read-only RPCs. Resource tables encode once under `ecs.ENTITY_INVALID`, `ecs.apply_commands` skips entity liveness checks for resource tables, and `ecs.Resource<T>` reads use `world_get<ecs.Resource<T>>` with `ecs.ENTITY_INVALID` and observe `world_set` writes after the stage flush and sync.
- **Direct column write rule.** Mutations reach `WorldView` when performed through `insert`, `remove`, `clear`, `set_json`, `mark_changed`, `mark_row_changed`, or `ecs.Resource.set`. Direct column field assignments such as `w.rigid_bodies.py[i] = y` and direct `ecs.Resource<T>` field assignments such as `r.value.field = x` do not advance `write_seq` until `mark_changed` or `mark_row_changed` is called. `@derive(ecs.World)` refuses a `kind: "resource"` field whose type is not `ecs.Resource<T>`, because a plain value has no `write_seq`.
- **Single entity allocator for `sync_world_table` plugins.** When `Physics3DPlugin.sync_world_table` or `NavPlugin.sync_world_table` is non-empty, the plugin table shares entity IDs with `app.world.entities`. Allocate any plugin-only rows from `app.world.entities` rather than a separate `ecs.Entities` allocator so plugin-only IDs cannot collide with world entity IDs.
- **Per-fixed-step callbacks (`step_frame_with`, `step_fixed_n_with`, `poll_app_with`).** Games needing hardware services (`Audio`, `Transport`, `FileWatcher`) or `Pool` kernels (`CrowdAvoidKern.Pool`, `VfxKern.Pool`) once per fixed tick pass an `on_fixed_step` callback to `lp.step_frame_with`, `lp.step_fixed_n_with`, and `srv.poll_app_with`. When `NavPlugin` uses `sync_world_table` with `auto_serial_step = false`, the callback invokes `a.nav_mod.step_with_kern_synced(mut a.world, step_dt, step_tick)`, which imports post-flush rows from `app.world`, steps under the caller's `CrowdAvoidKern` layer, and writes stepped positions back to `app.world`.
- **`sim.step` batch ordering in `RpcServer.poll_app_with`.** `sim.step` replies immediately with `scheduled_ticks`, and `poll_app_with` (and `poll_with_app`) executes those fixed ticks through `lp.step_fixed_n_with` after draining the current TCP poll batch and dispatching queued plugin events. Clients that want post-step state send `world.get` after receiving the `sim.step` response.

## 4. Runtime scripting and native dynamic SDK plugins

- **Scripted runtime plugins.** `scripting.ScriptingPlugin` implements `plugin.Plugin`, letting hot-reloadable Blood scripts run in `fixed_update`, `update`, and `on_studio_event` with fuel-budgeted sandboxing across Linux, macOS, Windows, and WebAssembly.
- **Native dynamic SDK plugins (`pkg/plugin_native`).** Optional `ffi` loader using `dlopen` on Linux and macOS and `LoadLibraryA` on Windows behind a 5-function C ABI (`bloody_plugin_meta`, `bloody_plugin_init`, `bloody_plugin_step`, `bloody_plugin_event`, `bloody_plugin_shutdown`) wrapped in `plugin_native.NativeDynamicPlugin: plugin.Plugin`.
