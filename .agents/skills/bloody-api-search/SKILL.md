---
name: bloody-api-search
description: "Search Bloody public APIs with repo_tools api-search and diff world.snapshot JSON files with inspect_cli state-diff and state-diff-live. Use when looking up Bloody symbols, signatures, and docs or comparing ECS world state snapshots."
---

# Bloody API search and state diff

Use `repo_tools api-search` to query public Blood symbols without reading every source file. Use `inspect_cli state-diff` and `inspect_cli state-diff-live` to compare `world.snapshot` JSON documents deterministically.

## Search public APIs

Run `repo_tools api-search` from the workspace root. It runs `blood map --sig --docs --json`, ranks matches across symbol name, package, signature, and doc comments, and resolves declaration line numbers for the returned entries.

```sh
blood run repo_tools.main -- api-search "<query>" [--pkg <name>] [--kind <kind>] [--limit <n>] [--json]
```

| Flag | Behavior |
| --- | --- |
| `--pkg <name>` | Restrict the query to one package such as `audio_api` or `pkg/camera`. Omit to search all packages under `pkg/`. |
| `--kind <kind>` | Filter by symbol kind: `fn`, `struct`, `enum`, `trait`, `service`, `const`, `layer`, or `impl`. |
| `--limit <n>` | Cap the number of returned matches. Default is `20`. |
| `--json` | Print machine-readable JSON with `query`, `package`, `total`, and `results`. Each result has `package`, `name`, `kind`, `signature`, `file`, `line`, `doc`, and `callers`. |
| `--self-test` | Verify ranking and filtering against fixture `blood map` JSON output. |

Examples:

```sh
blood run repo_tools.main -- api-search "BusDucker" --pkg audio_api --json
blood run repo_tools.main -- api-search "viewport ray" --pkg camera --limit 5
blood run repo_tools.main -- api-search "RpcServer" --kind struct
blood run repo_tools.main -- api-search --self-test
```

## Diff world snapshots

Use `inspect_cli state-diff` to compare two `world.snapshot` JSON files offline. Use `inspect_cli state-diff-live` to compare a saved baseline file against a live RPC server.

```sh
inspect_cli state-diff <before.json> <after.json> [--before-world-seq <n>] [--after-world-seq <n>] [--allow-live-seq-mismatch]
inspect_cli --port <port> state-diff-live <before.json> [--before-world-seq <n>] [--allow-live-seq-mismatch]
```

Each snapshot input accepts either a raw `world.snapshot` JSON object with `entities` and `tables` fields, or an annotated envelope with `world_seq` and `snapshot` fields.

The command prints sorted JSON with these top-level fields:

| Field | Contents |
| --- | --- |
| `empty` | `true` when entities, components, fields, resources, and sequence metadata all match. |
| `metadata` | `before_world_seq`, `after_world_seq`, `world_seq_changed`, `live_seq_mismatch_allowed`, `entities_write_seq_before`, `entities_write_seq_after`, `live_count_before`, `live_count_after`, and `table_seq_changes`. |
| `spawned_entities`, `despawned_entities` | Generational entity IDs formatted as `<index>:<gen>` in numeric order. |
| `added_components`, `removed_components` | Component and relation entries sorted by entity ID and table name. |
| `changed_fields` | Reflected field changes sorted by entity ID, table name, and dotted field path, with canonical float comparison for signed zero and `NaN` encoded as `null`. |
| `changed_resources` | Singleton resource changes sorted by resource name, with per-field diffs and tick or write-sequence metadata. |

## World sequence guard

Live entity handles become invalid whenever `world_seq` changes, such as after `play.start`, `play.stop`, or a scene reload. Both `state-diff` and `state-diff-live` refuse to compare snapshots when `world_seq` values differ or when only one side carries a `world_seq`.

To compare two snapshots cleanly:

1. Capture `world_seq` from `studio.status` alongside each `world.snapshot`, or pass `--before-world-seq` and `--after-world-seq`.
2. Pass `--allow-live-seq-mismatch` only when you intentionally want a structural diff across different `world_seq` values.
