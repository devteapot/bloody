# Scene editing and undo

Scene editing lets multiple clients inspect scenes, apply atomic row and entity edits straight to entity files with optimistic `before` checks, and undo or redo only their own edits on their open connection.

## Sub-features

- `scene-inspect` lists loaded scenes (`scene-list`) and reads an entity's rows (`scene-get`).
- `scene-edit-setrow` updates a component row via `scene-edit` and writes the canonical JSON line to disk.
- `scene-edit-conflict` refuses an edit whose `before` row no longer matches the file.
- `scene-batch-undo` applies an edit and undoes it on the same connection via `batch`, restoring the exact row on disk.
- `scene-spawn-delete` spawns a new entity and deletes it cleanly.

## How to get to it (user POV)

- Run `inspect_cli --port <port> scene-list`, `scene-get <scene> <id>`, `scene-edit <json|@file>`, or `batch`.
- Edit rows, spawn, delete, undo, or redo in Bloody Studio attached to the same port.

## Driving it with control-bloody

Preconditions:

- `control-bloody doctor` passes against the launched server.
- `WORKDIR="$(control-bloody workdir)"` and `ARTIFACTS="$(control-bloody artifacts-dir)/scene-editing-and-undo"` are set.

- **Read current row.** Run `control-bloody cli -- scene-get station core-a1f3086c`. Exit code is `0` and stdout holds JSON with `rows` including `bodies`.
- **Apply `SetRow`.** Write an edit payload setting `core-a1f3086c`'s `bodies.yaw` from `0.35` to `1.25` with the exact `before` row, then run `control-bloody cli -- scene-edit @<edit.json>`. Exit code is `0` and stdout returns a `scene.Delta` array naming `station`, `core-a1f3086c`, and `bodies`.
- **Verify disk and second read.** Read `$WORKDIR/games/arena3d/scenes/station/core-a1f3086c.json` and run `control-bloody cli -- scene-get station core-a1f3086c`. Both show `"yaw":1.25`.
- **Verify conflict refusal.** Re-run the same `scene-edit @<edit.json>` (whose `before` still says `0.35`). Exit code is `1` and stderr starts with `error: refused`.
- **Verify per-connection undo via `batch`.** Send a two-line JSON-RPC `batch` (`scene.edit` setting `yaw` back to `0.35`, followed by `scene.undo` on the same connection) through `control-bloody cli -- batch`. Exit code is `0`, stdout prints two delta arrays, and `scene-get` plus disk confirm `yaw` returned to `1.25`. Then restore `yaw` to `0.35` so baseline stays clean.
- **Proof.** Save the edit payload, CLI outputs, exit codes, and before/after disk lines under `$ARTIFACTS/transcript.log`.

## Gotchas

- Undo history belongs to a single TCP connection. Calling `scene-edit` in one `inspect_cli` invocation and `scene.undo` in a second invocation always fails because each invocation opens a new connection. Use `batch` for multi-request CLI undo tests.
- Running `control-bloody cli -- scene-list extra` must fail with exit code `1` because zero-argument commands reject trailing arguments.
