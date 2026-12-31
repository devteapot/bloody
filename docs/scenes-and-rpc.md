# Scene and RPC reference

This reference describes the `pkg/scene` entity file schema, the `pkg/agent_native` and `pkg/scene_native` JSON-RPC protocol, the `inspect_cli` command-line client, and multi-client behavior in `pkg/studio`.

## Entity file schema

Each scene lives in a directory under a game's scenes root. Each entity in a scene is stored in one file at `scenes/<scene>/<id>.json`.

### File format

An entity file contains one line of UTF-8 JSON followed by a trailing newline (`\n`). Keys are sorted lexicographically at every object level. The top-level object has two required keys:

- `id`: the entity ID string, matching the file name without `.json`.
- `rows`: a JSON object mapping component or relation table names to row values.

Example from `games/arena3d/scenes/station/satellite-75121b53.json`:

```json
{"id":"satellite-75121b53","rows":{"bodies":{"cb":0.16,"cg":0.48,"cr":0.98,"pitch":0.25,"px":100000004.0,"py":0.8,"pz":-50000000.0,"scale":0.95,"yaw":0.0},"child_of":[{"$ref":"core-a1f3086c"}],"orbits":{"height":0.8,"phase":0.0,"radius":4.0,"speed":0.9}}}
```

### Identifiers and references

- **Scene names and ID prefixes.** Must be non-empty, contain only lowercase ASCII letters (`a-z`), ASCII digits (`0-9`), and hyphens (`-`), and must not start with `-`.
- **Entity IDs.** Must use the format `<prefix>-<8 lowercase hex digits>`, such as `crate-3f9a1c07`.
- **Entity references.** A reference to another entity uses `{"$ref":"<id>"}`. The referenced entity must exist in the same scene.
- **Empty entity references.** A component field holding an invalid or empty entity handle (`ecs.ENTITY_INVALID`) uses `{"$ref":null}`.
- **Relation rows.** A relation table row is a JSON array of `{"$ref":"<id>"}` objects, such as `[{"$ref":"core-a1f3086c"}]`.

### Validation rules

`scene.load`, `scene.load_dir`, `scene.load_scenes`, and `scene_native.check` validate target scenes atomically. On any error, the loader leaves the world and `scene.SceneSet` unchanged and returns every `scene.Problem`.

The loader rejects:

- Scene names or file names that violate the identifier format.
- Duplicate scene names or duplicate entity files.
- Files that are not valid UTF-8, do not end with `\n`, or contain more than one line.
- Invalid JSON, non-object top-level values, unknown top-level keys, missing `id` or `rows`, or an `id` that differs from the file name.
- Duplicate table keys inside `rows`, unknown table names, or singleton `resource` tables.
- Raw live entity handles instead of `{"$ref":"<id>"}`, malformed `$ref` objects, or references to entities outside the same scene.
- Fields with the wrong type, missing required fields, or unknown fields ignored by the table decoder.
- `ecs.ChildOf` relation rows with more than one parent or any cycle in `ecs.ChildOf` parent links.

Running `<game> check` invokes `scene_native.check`. It validates every scene directory on disk, verifies that every declared entry scene exists with a unique valid name, prints one `<path>: <cause>` line per problem, and exits with status `1` if any problem exists, or `0` when all scenes load.

## JSON-RPC wire format

`scene_native.serve`, `modeler_native serve`, and `sprite_author_native serve` bind a non-blocking TCP JSON-RPC 2.0 listener on `127.0.0.1` by default. Pass `--host <ip>` to bind a different address. The value accepts IPv4 and IPv6 literals only. It rejects hostnames and `*`. Pass `--port <0-65535>` to pick a port. When `--port` is omitted, `scene_native.serve` binds an OS-assigned free port, `modeler_native serve` defaults to `7744`, and `sprite_author_native serve` defaults to `7745`. When startup succeeds, the server prints the actual bound address on stdout. IPv6 addresses use bracket formatting, such as `<title> listens on [::1]:<port>`. If initial scene loading fails, the server prints every problem and exits with status `1`.

`scene_native.serve` also accepts `--scenes <a,b>` to override the initial loaded scenes without changing the game's declared `entry` scenes. Pass `--scenes ""` to start with no scenes loaded. When `--scenes` is omitted, `scene_native.serve` loads the declared `entry` scenes. Multiple `scene_native.serve` processes can run in parallel against the same scenes directory on disjoint scene sets, such as `arena3d serve --scenes deck` and `arena3d serve --scenes station`. Each server watches and rebuilds only its own loaded scenes.

### Request and response envelopes

Each request and response is a single newline-delimited JSON object.

`agent.RpcRequest` fields:

| Field | Type | Default | Description |
| :--- | :--- | :--- | :--- |
| `jsonrpc` | `str` | `"2.0"` | Protocol version string. |
| `id` | `u64` | `1` | Caller-chosen request identifier echoed in the response. |
| `method` | `str` | required | RPC method name. |
| `params_json` | `str` | `"{}"` | JSON-encoded parameter string for `method`. |
| `auth_token` | `str` | `""` | Optional bearer token when `RpcServer.set_bearer_token` is configured. |
| `world_seq` | `Option<u64>` | `null` | Optional expected world generation counter. If the server replaced the live world, `world.*`, `sim.*`, live `studio.*`, `scene.set_loaded`, and `play.start` requests fail with `world_changed`. |

Example request line:

```json
{"id":1,"method":"scene.get","params_json":"{\"scene\":\"station\",\"id\":\"core-a1f3086c\"}"}
```

`agent.RpcResponse` fields:

| Field | Type | Description |
| :--- | :--- | :--- |
| `jsonrpc` | `str` | Protocol version string (`"2.0"`). |
| `id` | `u64` | Matching request ID, or `0` for framing and parse failures. |
| `ok` | `bool` | `true` on success, `false` on error. |
| `result_json` | `str` | JSON-encoded result payload on success, or structured error details on failure. |
| `error` | `str` | Empty on success, or a stable error code string on failure. |

### Ordering, trust model, and CSRF protection

- **Per-connection ordering.** The server answers requests on one TCP connection in strict arrival order. Any non-`events.next` request queued behind a parked `events.next` waits until `events.next` completes. A complete, authorized `events.next` queued behind an idle parked `events.next` supersedes it when no watched key has changed yet. The server answers the parked request with `{ instance, seq: since, changed: [] }`. It then processes the newer `events.next` immediately. Clients that subscribe to events open a second TCP connection for other requests.
- **Loopback trust model.** Loopback addresses (`127.0.0.0/8`, `::1`, and IPv4-mapped loopback) require no token. Any local process able to connect to a loopback port can read and edit scene files and control the running game. The server reads `BLOODY_RPC_TOKEN` from the environment. It applies the token whenever set, including on loopback binds.
- **Non-loopback token requirement.** Every non-loopback IP, including interface IPs such as `100.94.70.9` and wildcards `0.0.0.0` or `::`, requires a non-empty `BLOODY_RPC_TOKEN`. Without one, the server exits before opening a listening socket.
- **Token authenticates without encrypting.** `BLOODY_RPC_TOKEN` authenticates requests but does not encrypt TCP traffic. Use `tailscale serve --tcp` or `ssh -L` for loopback forwarding and encrypted transport. Shared tailnets still need `BLOODY_RPC_TOKEN` with `tailscale serve --tcp`.
- **Invalid-first-line CSRF closure.** If a connection sends a line that is not valid `RpcRequest` JSON or exceeds 8 MiB, the server replies with `invalid_rpc_json` or `request_too_large` and closes the connection immediately. Closing the connection prevents a browser HTTP request sent to a loopback port from reaching a JSON-RPC payload on a later line.

## RPC methods

### Scene, play, and event methods

| Method | Parameters (`params_json`) | Result (`result_json`) |
| :--- | :--- | :--- |
| `scene.list` | `{}` | `SceneListing` containing `world_seq`, `entry`, `available`, and `loaded`. Each entry in `loaded` holds a scene name, entity IDs, and live `ecs.Entity` handles, or `null` if despawned in the shown world. |
| `scene.set_loaded` | `{"scenes":["deck","station"]}` | Updated `SceneListing`. Replaces the loaded edit scenes atomically in sorted order. Honors optional `RpcRequest.world_seq`. |
| `scene.create` | `{"scene":"<name>"}` | Updated `SceneListing`. Creates an empty scene directory under `scenes_dir` without loading it. |
| `scene.delete` | `{"scene":"<name>"}` | Updated `SceneListing`. Deletes a closed, empty, non-entry real scene directory nonrecursively and invalidates client undo and redo entries for that scene. |
| `scene.get` | `{"scene":"<name>","id":"<id>"}` | `SceneEntityRows` containing `scene`, `id`, and `rows` (list of `{table, json}` entries from the entity file). |
| `scene.edit` | `{"changes":[...]}` | Array of `scene.Delta` records describing each modified row or created or deleted entity. |
| `scene.undo` | `{}` | Array of `scene.Delta` records reverted for the calling connection's newest undo entry. |
| `scene.redo` | `{}` | Array of `scene.Delta` records reapplied for the calling connection's newest redo entry. |
| `scene.hold` | `{}` | Current `StudioStatus`. Blocks scene mutations, scene set changes, scene directory changes, `play.start`, and file watcher reloads until released. |
| `scene.release` | `{}` | Current `StudioStatus`, including any reload `problems` and whether `held` remains `true`. |
| `play.start` | `{"live":false}` | Current `StudioStatus`. Starts a Play app from the currently loaded scene files at tick `0`. Honors optional `RpcRequest.world_seq`. |
| `play.stop` | `{}` | Current `StudioStatus`. Shuts down and discards the Play app. |
| `events.next` | `{"keys":["scenes"],"since":12,"instance":"<hex>"}` | `EventsNextResult` containing `instance`, `seq`, and `changed` keys. Omit `since` and `instance` on the initial request. |

### `SceneListing` fields

`scene.list`, `scene.set_loaded`, `scene.create`, and `scene.delete` return a `SceneListing` JSON object:

```json
{
	"world_seq": 1,
	"entry": ["deck", "station"],
	"available": ["deck", "outpost", "station"],
	"loaded": [
		{
			"name": "station",
			"entities": [
				{ "id": "core-a1f3086c", "entity": { "$index": 0, "$gen": 1 } }
			]
		}
	]
}
```

| Field | Type | Description |
| :--- | :--- | :--- |
| `world_seq` | `u64` | Current world generation counter for the live `entity` handles in `loaded`. |
| `entry` | `Vec<str>` | Declared startup scene names for the game. |
| `available` | `Vec<str>` | All valid visible scene directories on disk, including currently loaded scenes. |
| `loaded` | `Vec<ListedScene>` | Currently loaded edit scenes in sorted order, each holding `name` and `entities` (`{"id": str, "entity": Entity \| null}`). |

### Scene loading and directory management

`scene.set_loaded` replaces the loaded edit scenes atomically in sorted order. Pass `{"scenes":[...]}` to switch scenes, load a scene additively, close a scene, open `entry`, or unload every scene with `{"scenes":[]}`. The server honors optional `RpcRequest.world_seq` and fails with `bad_params`, `held`, `playing`, `world_changed`, or `refused`. A refused load leaves the previous edit world and `status.problems` intact. Changing the loaded set increments `scenes_seq` and `world_seq`.

`scene.create` validates a scene name with `scene.is_name` and creates an empty directory under `scenes_dir` without loading it. It updates `available` and increments `scenes_seq` without incrementing `world_seq`. It fails with `bad_params`, `held`, `playing`, `refused`, or `disk_failed`. Git does not track an empty directory until a client adds an entity file to it.

`scene.delete` removes a scene directory nonrecursively only when the scene is closed, has no visible or hidden files, is not in `entry`, and is a real directory. It invalidates undo and redo entries touching that scene across every connected client, updates `available`, and increments `scenes_seq` without incrementing `world_seq`. It fails with `bad_params`, `held`, `playing`, `refused`, or `disk_failed`.

### Multi-scene editing in Bloody Studio

In Bloody Studio, the Scene workspace Outliner shows `Open` and `New` controls above the entity tree, including when zero scenes are loaded. `Open` lists closed scenes from `available` with Open and additive `+` actions, plus `Open entry scenes` when any entry scene is closed. Each loaded scene header folds locally without unloading entities, marks the active spawn target with a 2 pt accent bar, flags missing directories with a warning badge, and provides `Spawn here`, `Close`, and guarded `Delete scene` actions. Closing a scene clears selection with a notice while preserving unsent drafts for when the scene reopens. The Assets workspace `Scenes` category reads directly from `scene.list` with Open and Add actions.

### `scene.edit` change variants

`scene.edit` accepts a `changes` array containing one or more `scene.Change` objects. All changes in one call validate and apply atomically.

- `SetRow`: `{"SetRow":{"scene":"<name>","id":"<id>","table":"<table>","before":<string|null>,"row":"<json>"}}`. Sets `before` to `null` when adding a row that must not exist yet.
- `RemoveRow`: `{"RemoveRow":{"scene":"<name>","id":"<id>","table":"<table>","before":"<json>"}}`. Removes an existing row.
- `Spawn`: `{"Spawn":{"scene":"<name>","prefix":"<prefix>","rows":[{"table":"<table>","json":"<json>"}]}}`. Creates a new entity file with `<prefix>-<8 random hex digits>`.
- `Delete`: `{"Delete":{"scene":"<name>","id":"<id>"}}`. Deletes the entity file and all descendants in `ecs.ChildOf` tables.

Reversible `SetRow` example for `games/arena3d/scenes/station/satellite-75121b53.json`:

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

### `studio.status` fields

`studio.status` accepts `{}` and returns `scene_native.StudioStatus` on scene hosts, or `agent_native.StudioStatus` (without `problems`) on scene-free hosts:

| Field | Type | Description |
| :--- | :--- | :--- |
| `title` | `str` | Application title passed to `RpcServer.bind` or `serve`. |
| `tick` | `u64` | Current simulation tick of the shown world. |
| `paused` | `bool` | Whether fixed-timestep simulation is paused. |
| `entity_count` | `u64` | Number of live entities in the shown world. |
| `table_count` | `u64` | Number of tables in the world schema. |
| `tx_count` | `u64` | Count of live-world mutations applied since the shown world started. |
| `undo_depth` | `u64` | Number of undo entries for the calling connection (`0` on scene-free hosts). |
| `redo_depth` | `u64` | Number of redo entries for the calling connection (`0` on scene-free hosts). |
| `frame_us` | `u64` | Duration of the last rendered viewport frame in microseconds. |
| `playing` | `bool` | `true` while a Play app is running. |
| `live` | `bool` | `true` when Play was started with `{"live":true}`. |
| `files_newer` | `bool` | `true` when scene files on disk differ from the Play app's scene state. |
| `world_seq` | `u64` | World generation counter. Stays `0` on scene-free hosts, starts at `1` on scene servers, and increments whenever the shown world is replaced. |
| `held` | `bool` | `true` when at least one client holds `scene.hold`. |
| `problems` | `Vec<scene.Problem>` | Load errors from the last failed reload. Cleared when a reload succeeds. |
| `scenes_dir` | `str` | Scene root path used by the server. |

### Live-world methods and error codes

Read methods (`world.schema`, `world.entities`, `world.expect`, `world.snapshot`, `world.get`, `world.get_by_name`, `studio.inspect_entity`, `studio.hierarchy`, `studio.pick_entity`, `studio.contributions`, `studio.media_catalog`, `studio.viewport_frame`, `studio.plugin_preview`) inspect the shown world whether the game is stopped or playing.

Mutating methods (`world.spawn`, `world.despawn`, `world.set`, `world.set_by_name`, `studio.remove_component`, `studio.apply_transform`, `studio.pause`, `studio.resume`, `sim.step`, `sim.input`) operate on the Play app while playing and fail with `not_playing` while stopped.

World query and simulation methods use these parameter and result shapes:

| Method | Parameters (`params_json`) | Result (`result_json`) |
| :--- | :--- | :--- |
| `world.entities` | `{"has":[...],"limit":N}` | `{"entities":[...],"total_count":N}` with matching entity handles up to `limit` and the total matching count before truncation. |
| `world.expect` | Typed `agent.Predicate` | `{"matched":bool,"actual":...}` with the match flag and either a boolean `actual` for `exists` checks or the observed field value. |
| `sim.step` | `{"ticks":N,"until":<Predicate\|null>}` | Post-step `{"ticks_run":N,"matched":bool}` sent after the requested ticks complete. |
| `sim.input` | `{"frame":<InputFrame>,"hold_ticks":M}` | `{"queued_tick":N,"hold_ticks":M}` with the scheduled start tick and hold duration. |

- **`agent.Predicate` format.** `world.expect` and the optional `until` field of `sim.step` accept an `agent.Predicate` object with `table` and `entity`. Specify `exists` to check row presence. That check returns a boolean `actual` value of `true` or `false`. Otherwise specify `field`, `op`, and `value` to compare a scalar field in that row. Resource tables require `ENTITY_INVALID`, always report `true` for `exists`, and compare fields inside the singleton value. Integer comparisons are exact across `i64` and `u64` values without `f64` rounding.
- **Post-step `sim.step` execution.** `sim.step` accepts `ticks` from `1` to `10000`, the `agent.MAX_SIM_STEP_TICKS` limit. The default value of `ticks` is `1`. Values outside that range, or step counts where `current_tick + ticks` exceeds `u64.MAX`, fail with `bad_params`. The host runs up to `ticks` fixed simulation steps before replying. When `until` is non-null, the host evaluates the predicate before the first tick and after each tick. If the predicate already matches, `sim.step` stops early and replies with `{"ticks_run":0,"matched":true}`. Otherwise `matched` reports whether `until` matched before `ticks` steps finished.
- **Scheduled `sim.input` holds.** `sim.input` schedules `frame` for `hold_ticks` fixed ticks and returns `{"queued_tick":N,"hold_ticks":M}`. The default value of `hold_ticks` is `1`. When `frame.tick` is `0`, the host schedules `frame` for `current_tick + 1`. When `frame.tick` is greater than `current_tick`, the host schedules `frame` for `frame.tick`. Past or current explicit ticks where `0 < frame.tick <= current_tick`, a `hold_ticks` value of `0`, and overflowing schedules where `start_tick + hold_ticks - 1 > u64.MAX` fail with `bad_params`. The first active tick consumes single-tick edges such as pressed, released, pointer delta, scroll, and text fields, while held keys, buttons, actions, and axes stay active across the remaining held ticks. When multiple queued entries cover the same tick, the most recently queued entry wins for that tick. Scheduling future input does not trigger a `viewport` event until a tick runs.
- **Strict parameter decoding and error details.** Every RPC method rejects malformed JSON and unknown fields in `params_json`. Parameterless RPC methods require `{}` and reject malformed JSON or unknown fields with `bad_params`. Decode failures return `bad_params`, `bad_input_frame`, `bad_plugin_event_params`, or `bad_plugin_preview_params` depending on the method. Those decode errors include byte-position details formatted as `{"at":...,"expected":"..."}` in `result_json`. Unknown methods, unknown tables, and unknown predicate fields return typo hints in `result_json` when a close match exists. Semantic validation errors such as out-of-range ticks, invalid input schedules, or empty `events.next` keys return `bad_params` without a byte offset or typo hint.

Common error codes returned in `RpcResponse.error`:

| Error code | Meaning |
| :--- | :--- |
| `bad_params` | `params_json` failed JSON decoding, contained an unknown field, or failed semantic validation such as out-of-range ticks, invalid `sim.input` schedules, unknown predicate fields, or empty `keys` in `events.next`. JSON decode failures include `{"at":...,"expected":"..."}` in `result_json`. Unknown predicate fields include a typo hint when available. Other semantic validation errors omit byte offsets and hints. |
| `bad_input_frame` | `sim.input` failed JSON decoding of `params_json` or `frame`. `result_json` includes `{"at":...,"expected":"..."}`. |
| `bad_plugin_event_params` | `studio.plugin_event` failed JSON decoding of `params_json`. `result_json` includes `{"at":...,"expected":"..."}`. |
| `bad_plugin_preview_params` | `studio.plugin_preview` failed JSON decoding of `params_json`. `result_json` includes `{"at":...,"expected":"..."}`. |
| `unknown_method:<name>` | The server does not implement `<name>`. `result_json` may include a typo hint for the closest method name. |
| `unknown_table` | A `world.*`, `studio.*`, or `sim.step` (`until`) request named a table absent from the world schema. `result_json` contains the requested table name and, when the schema is non-empty, either a typo hint or the list of valid tables. An empty schema omits both optional fields. |
| `not_found` | A `world.*` or `studio.*` request targeted an entity or component row that does not exist in the shown world. |
| `unknown_key` | An `events.next` key does not exist (`result_json` contains `{"key":"..."}`). |
| `unknown_entity` | `scene.get` named a scene or entity ID that is not loaded. |
| `refused` | A `scene.edit`, `scene.undo`, `scene.redo`, `scene.set_loaded`, `scene.create`, `scene.delete`, or `play.start` request failed validation or optimistic concurrency checks (`result_json` contains `scene.Refused`). |
| `disk_changed` | One or more target scene files changed on disk outside the server (`result_json` contains `DiskDetails` with `paths`, `reloaded`, and `problems`). |
| `disk_failed` | A filesystem operation failed while writing or restoring scene files, or while creating or deleting a scene directory (`result_json` contains `DiskDetails` with `paths`, `kind`, `not_restored`, `reloaded`, and `problems`). |
| `held` | A client holds `scene.hold`. |
| `not_held` | `scene.release` was called by a connection that does not hold a lock. |
| `not_playing` | `play.stop` or a live-world mutation was sent while the game is stopped. |
| `playing` | `play.start`, `scene.set_loaded`, `scene.create`, or `scene.delete` was called while a Play app is running. |
| `scene_not_loaded` | The top entry of `scene.undo` or `scene.redo` touches one or more closed scenes. Both stacks stay intact, and `result_json` contains `{"scenes":[...]}`. |
| `nothing_to_undo` | The calling connection has no undo entries. |
| `nothing_to_redo` | The calling connection has no redo entries. |
| `world_changed` | `RpcRequest.world_seq` did not match the server's current `world_seq`. |
| `invalid_rpc_json` | A request line failed JSON decoding. The server closes the connection. |
| `request_too_large` | A request line exceeded 8 MiB. The server closes the connection. |
| `unauthorized` | `auth_token` did not match the server's configured bearer token. |

## Concurrency, file watching, holds, and play modes

### Optimistic concurrency and disk checks

- **Row-level `before` checks.** `SetRow` and `RemoveRow` require the client's last-seen row value in `before`. The server compares `before` against the current row in `SceneSet` by JSON value. Object key order, whitespace, string escapes, and equivalent decimal number spellings do not cause mismatches. If the row differs, the server returns `refused`.
- **On-disk verification.** Before writing files, `scene.edit`, `scene.undo`, and `scene.redo` verify that affected files on disk still match `SceneSet`. If an external tool modified those files, the server returns `disk_changed` with `paths`, reloads the scene directory, and reports reload `problems` if any.
- **Live-world generation guard.** `world_seq` increments whenever `play.start`, `play.stop`, `scene.set_loaded`, or a disk reload while stopped replaces the world answering `world.*` requests. Clients targeting live `ecs.Entity` handles, or guarding `scene.set_loaded` and `play.start` against concurrent scene changes, can set `world_seq` on `RpcRequest` (or call `RpcClient.send_for_world`) so stale requests fail with `world_changed`.

### Per-connection undo and redo

Each TCP connection owns an independent `scene.History`. Closing the connection discards its undo and redo stacks.

Before modifying files, `scene.undo` and `scene.redo` run a non-destructive preflight check against the currently loaded scenes. If the top entry touches any closed scene, the server fails with `scene_not_loaded`, returns `{"scenes":[...]}` in `result_json`, and preserves both stacks. Deleting a scene via `scene.delete`, or removing a closed scene directory on disk, removes entries touching that scene from every client's undo and redo stacks.

`scene.undo` and `scene.redo` check conflicts at row granularity for `SetRow` and `RemoveRow` deltas, comparing only the affected rows rather than unrelated rows on the same entity. `Spawn` and `Delete` deltas compare the full entity file text. If another client modified a conflicting row or entity, the server fails with `refused` and drops that entry from the stack. A refused `scene.redo` also drops later redo entries that touch the same entity or reference an entity spawned by the refused entry.

### File watcher debounce and isolation

The server calls the `poll_changed` callback on every loop iteration. When external file changes occur outside the server (such as `git checkout`), the server waits until no further external changes arrive for 0.1 s, then compares and reloads only its loaded scenes once.

Each server ignores file edits inside scenes it has not loaded. Two servers running in parallel on disjoint scenes, such as `arena3d serve --scenes deck` and `arena3d serve --scenes station`, do not trigger reloads in each other. External scene directory additions and removals still update `available` and increment `scenes_seq` without incrementing `world_seq` when loaded scenes are unchanged.

Reloads preserve all client undo histories for scenes that still exist. If a reload fails, including when a loaded scene directory disappears on disk, the last valid edit world stays active and `studio.status` lists the errors in `problems`. Valid entity files remain editable, while `play.start` fails with `refused`. The server recovers when a client excludes the missing scene via `scene.set_loaded` or restores the directory on disk. A successful reload while the game is stopped increments `world_seq` and invalidates prior live entity handles.

### Hold and release

A client sends `scene.hold` before performing multi-file external operations such as `git merge`. While any client holds:

- `scene.edit`, `scene.undo`, `scene.redo`, `scene.set_loaded`, `scene.create`, `scene.delete`, and `play.start` fail with `held` for every client.
- File watcher reloads pause.

Multiple clients can hold at the same time. A client releases its hold by sending `scene.release` or closing its TCP connection. When the last hold ends, the server compares its loaded scene files and directory catalog once and reloads if any differ. `scene.release` returns `StudioStatus` containing any reload `problems`, with `held` still `true` if another client holds.

### Play and Play live

- **Play (`{"live":false}`).** `play.start` builds a separate Play app from the currently loaded scene files at tick `0`. It honors optional `RpcRequest.world_seq` and fails with `playing` if a Play app is already running. Simulation ticks never write back to scene files. While playing, `world.*`, `sim.*`, and `studio.*` requests target the Play app, while `scene.*` edits still modify the files and the edit app. `studio.status` sets `files_newer` to `true` when the files diverge from the Play app.
- **Play live (`{"live":true}`).** Behaves like Play, and also applies every accepted `scene.edit`, `scene.undo`, and `scene.redo` delta to the Play app by entity ID through `scene.apply_live`. For modified rows, `scene.apply_live` overwrites only the fields changed by the edit so other simulated fields keep their live values.
- **Stop (`play.stop`).** Shuts down and discards the Play app, restores the edit app as the shown world, and increments `world_seq`.

## Event subscriptions with `events.next`

Clients subscribe to state changes with `events.next` instead of polling. The response names only the keys that changed. The client then fetches updated data for those keys.

### Protocol flow

1. Send `events.next` with only `keys`:
	```json
	{"id":1,"method":"events.next","params_json":"{\"keys\":[\"scenes\",\"table:bodies\"]}"}
	```
	The server replies immediately with its current `instance` ID, current `seq`, and an empty `changed` list, such as `{"instance":"9f86d081884c7d65","seq":12,"changed":[]}`.
2. Fetch the initial state for every subscribed key (for example, `scene.list` and `world.get`).
3. Send `events.next` again with the same `keys`, `"since":12`, and `"instance":"9f86d081884c7d65"`. The server holds the request until at least one listed key changes after sequence `12`, then replies with the new `seq` and changed key names, such as `{"instance":"9f86d081884c7d65","seq":14,"changed":["scenes"]}`. Reload the state for each key in `changed`, and repeat step 3 with the returned `seq`.

Changes occurring between two `events.next` requests are not lost, because the next request with the previous `seq` returns immediately. Multiple updates to the same key collapse into one entry in `changed`.

The server generates `instance` as an 8-byte random lowercase hex string at startup. If a client sends an `instance` from a previous server process, or a `since` value higher than the server's current `seq`, the server replies immediately with every requested key in `changed`.

### Event keys

| Key | Triggers when |
| :--- | :--- |
| `entities` | Entity membership changes in the shown world (entities spawned or despawned, or world replaced). |
| `table:<name>` | Any row in table or resource `<name>` changes in the shown world. |
| `scenes` | `scene.list` results, `scene.get` file contents, `held`, or `problems` change. |
| `play` | `playing`, `live`, `paused`, `files_newer`, or `world_seq` changes in `studio.status`. |
| `plugins` | `studio.contributions` entries or plugin preview images change. |
| `media` | `studio.media_catalog` entries change. |
| `viewport` | Shown world state changes before the next viewport frame, or the host publishes a new frame. Queuing future input with `sim.input` does not trigger `viewport` until a tick runs. |

`play.start`, `play.stop`, and a scene reload while stopped replace the shown world and trigger `entities` and every `table:<name>`. While the game runs, any table modified by a system triggers on each tick.

### Errors and connection rules

- An empty `keys` array fails with `bad_params`.
- An unknown key or missing table name fails with `unknown_key` with `{"key":"<name>"}` in `result_json`. A scene-free host has no `scenes` key, but supports `play` because `studio.pause` and `studio.resume` still work.
- The client must keep the write half of its TCP socket open while waiting for `events.next`. If the server reads EOF on a waiting connection, it closes the connection without sending a response.

## `inspect_cli` command reference

`inspect_cli` sends JSON-RPC requests to a running server over TCP or formats request lines for stdio piping.

### Global options

| Option | Environment fallback | Description |
| :--- | :--- | :--- |
| `--host <addr>` | `BLOODY_RPC_HOST` | Server host address (default `127.0.0.1`). |
| `-p`, `--port <port>` | `BLOODY_RPC_PORT` | TCP port of the running server. |
| `--addr <host:port>` | none | Combined host and port. |
| `--token <secret>` | `BLOODY_RPC_TOKEN` | Bearer token for authenticated servers. |
| `--world-seq <u64>` | none | Expected `RpcRequest.world_seq` counter. The server fails with `world_changed` if the shown world changed. |
| `-o`, `--out <path>` | none | Save `viewport` or `plugin-preview` output as a PNG file. |
| `--raw` | none | Print the full `RpcResponse` JSON envelope instead of unwrapped `result_json`. |
| `--format-only` | none | Print the formatted JSON-RPC request line without connecting. |

Any JSON payload argument (`scene-edit`, `set`, `input`, `expect`, `plugin-event`, `call`, and `--until`) accepts `@<path>` to read the payload from a file.

### World and simulation commands

| Command | RPC method | Description |
| :--- | :--- | :--- |
| `entities [--has <t1,t2>] [--limit <N>]` | `world.entities` | List live entities filtered by required component tables and capped at `limit`. Returns `entities` and `total_count`. |
| `expect <predicate_json\|@path>` | `world.expect` | Evaluate an `agent.Predicate` against the shown world and exit with `0` if matched or `1` if unmet. |
| `step [N] [--until <predicate_json\|@path>]` | `sim.step` | Run up to `N` fixed ticks, stop early when `--until` matches, and print `{"ticks_run":N,"matched":bool}`. |
| `input <input_frame_json\|@path> [--hold <N>]` | `sim.input` | Queue an `InputFrame` for `frame.tick`, or the next tick when `frame.tick` is `0`, and hold it for `N` ticks. The default hold is `1`. |

### Scene, event, and plugin commands

| Command | RPC method | Description |
| :--- | :--- | :--- |
| `scene-list` | `scene.list` | List `world_seq`, `entry`, `available`, and `loaded` scenes with entity IDs and live handles. |
| `scene-set-loaded [scene...]` | `scene.set_loaded` | Replace the loaded scenes with the listed names, or pass no names to unload all scenes. |
| `scene-create <scene>` | `scene.create` | Create an empty scene directory under `scenes_dir` without loading it. |
| `scene-delete <scene>` | `scene.delete` | Delete a closed, empty, non-entry scene directory. |
| `scene-get <scene> <id>` | `scene.get` | Print the file rows of one scene entity. |
| `scene-edit <json\|@path>` | `scene.edit` | Apply a `{"changes":[...]}` edit payload to scene files. |
| `play-start [--live]` | `play.start` | Start the game from scene files. Pass `--live` to enable live patching. |
| `play-stop` | `play.stop` | Stop the running game and discard its world. |
| `hold -- <cmd> [args...]` | `scene.hold`, `scene.release` | Hold scenes while `<cmd>` runs, then release and verify reload. |
| `wait <key>... [--since <seq> --instance <id>]` | `events.next` | Block until one of the listed keys changes and print the result. |
| `batch` | stdin lines | Send newline-delimited `RpcRequest` lines from stdin over one TCP connection. |
| `contributions` | `studio.contributions` | List declarative `StudioContribution` entries from active plugins. |
| `plugin-event <plugin_id> <json\|@path>` | `studio.plugin_event` | Send a `StudioEvent` JSON payload to a plugin. |

Run `inspect_cli --help` for the full list of world, simulation, transform, picking, diff, and preview subcommands.

### Exit codes

| Exit code | Meaning |
| :--- | :--- |
| `0` | The command succeeded, a predicate check matched, or a state diff found no differences. |
| `1` | A check or diff did not match, such as an unmatched `expect` predicate, an unmet `step --until` predicate, a non-empty `state-diff` or `state-diff-live`, or scene reload problems after `hold`. |
| `2` | Bad CLI arguments, an RPC error response, or a transport failure. |

`inspect_cli batch` classifies each response with the same `0`, `1`, and `2` exit-code rules. It exits with the highest severity across all lines, so `2` overrides `1`.

### Command notes

- **`hold`.** If `inspect_cli` cannot connect to the server or `scene.hold` fails, it does not run `<cmd>` and exits with status `2`. Otherwise it runs `<cmd>` with inherited stdio, calls `scene.release`, and exits with `<cmd>`'s exit status. If scene reload produces problems after `<cmd>` exits with `0`, `hold` prints each problem to stderr and exits with `1`.
- **`wait`.** Without `--since` and `--instance`, `wait` fetches the server's current sequence number first and blocks for the next change. To miss no changes between invocations, pass both `--since <seq>` and `--instance <id>` from the previous result. `wait` exits with `0` on a change and `2` if the connection closes first or returns an RPC error.
- **`batch` and undo.** Every standalone `inspect_cli` invocation opens a new TCP connection, so a second invocation cannot undo an edit from an earlier invocation. To edit and undo in one session, send `scene.edit` and `scene.undo` as lines of one `batch` invocation.

### Host integration

Games expose the `serve` command by calling `scene_native.serve` with a `scene_native.Game` implementation that exposes the world inside the game's app struct, a list of declared `entry_scenes`, a `poll_changed` callback for external file changes, and an `on_fixed_step` callback for per-fixed-tick kernels or service bridges. See `games/arena3d/main.blood`. Return `[]` from `poll_changed` to detect external file changes only on edit and hold release.

## Studio multi-client behavior

Run `/tmp/bloody_studio attach [target] [--host <host>] [--port <port>]` to connect Bloody Studio to a server. The default target is `127.0.0.1:7777`. The positional target accepts these forms: `7777`, `100.94.70.9`, `100.94.70.9:7777`, `dev-box`, `dev-box:7777`, `[fd7a::1]:7777`, `fd7a::1`. Studio reads `BLOODY_RPC_TOKEN` from the environment. There is no `--token` flag. Studio ignores `BLOODY_RPC_HOST` and `BLOODY_RPC_PORT` so `studio attach 7777` never silently connects to another machine. Multiple Studio windows and `inspect_cli` agents can attach to the same server concurrently. Pass `--out <file.png>` to render a PNG image of Studio with the first entity selected and exit without opening a window. When a headless fallback writes a default PNG without `--out`, Studio writes under `$TMPDIR/bloody-proofs/` when `TMPDIR` is set and under `bloody-proofs/` otherwise.

### Connections and synchronization

Each Studio instance opens two non-blocking TCP connections:

- An `ask` connection for queries, edits, and that instance's own `scene.History`.
- A `wait` connection dedicated to `events.next` subscriptions.

When another client changes a scene, Studio updates its view while keeping its local selection and unsent text drafts intact. If either connection drops, Studio reconnects with a backoff from 500 ms to 5 s. Studio reloads all state on reconnect and starts with an empty undo history. An `unauthorized` response stops reconnection attempts and displays the error. The `wait` connection sends a liveness `events.next` every 5 s. Studio treats 15 s without bytes on `ask` or `wait` as a stall and reconnects. The 15-second no-bytes deadline applies independently on `ask` and `wait`, and only while that socket has an outstanding request. An idle socket with no outstanding request has no stall deadline.

### Outliner and inspector

The outliner lists loaded scenes with their entities, followed by live entities that do not belong to any scene file.

- **Scene entities.** Edits always target the entity's scene file, including while the game plays. While playing, the inspector displays the file rows followed by the running game's rows marked read only.
- **Entities without scene files.** Read only while stopped. Editable while the game plays, and **Stop** discards those changes.
- **Drafts, Apply, and Discard.** Text typed into a component row remains a local draft until you click **Apply**. If another client edits the same row while you type, Studio displays a warning and keeps your draft. Submitting a stale draft fails on the server because its `before` value no longer matches. Click **Discard** to drop the draft and show the current row.

### Gizmo, Spawn, Delete, Undo, and Redo

- **Transform gizmo.** Press `Q` for **Select**, `W` for **Move**, `E` for **Rotate**, and `R` for **Scale**. Dragging previews locally and sends one edit when you release the pointer. Press `Escape` to cancel a drag before release.
- **Spawn and Delete.** **Spawn** creates a new entity in the selected entity's scene, or in the scene whose heading you clicked in the outliner. **Delete** removes the selected entity and all descendants in its `ecs.ChildOf` tables.
- **Undo and Redo.** **Undo** (`Z`) and **Redo** (`Y`) revert or reapply only the local Studio connection's own edits. Conflict checks inspect only the affected rows, not unrelated rows on the same entity. When a later edit conflicts with an undo or redo, the server refuses the request and Studio displays the conflicting file and reason.

### Playback toolbar and notices

All connected Studios share one server playback state. Use **Play**, **Play live**, **Stop**, **Pause** (`Space`), **Resume**, and **Step** in the top bar.

Below the top bar, Studio displays warnings and notices for refused requests, scene files modified since Play started (`files_newer`), active holds (`held`), and scene file load errors (`problems`).

### Scene-free hosts

When Studio attaches to a host serving a single world without scenes (such as the modeler, where `world_seq` is `0`), Studio has no **Play**, **Play live**, **Stop**, **Undo**, or **Redo** actions and edits entities directly in the live world.
