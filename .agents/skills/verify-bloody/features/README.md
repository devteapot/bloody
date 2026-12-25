# Bloody verification map

This directory is the maintained source for verifying the user-facing behavior of Bloody's multi-client scene server, CLI, validator, and Studio client. Read this index before driving Bloody, then follow the matching feature file.

## Baseline preconditions

- Set a unique `BLOODY_VERIFY_RUN_ID` so concurrent verification runs do not share state or ports.
- Build `arena3d`, `inspect_cli`, and `bloody_studio` with `control-bloody build`.
- Launch an isolated server with `control-bloody launch`, which copies `games/arena3d/scenes/` into a disposable workdir and binds `127.0.0.1:0`.
- Run `control-bloody doctor` and require `title == "Arena3D"`, `world_seq >= 1`, `problems == []`, `held == false`, and scenes `deck` and `station`.
- Never drive a server process or scene directory not created by this verification run.

## Driving conventions

- Start each feature recipe from a healthy baseline instance unless its preconditions state otherwise.
- Treat every command and entity ID as literal (`station/core-a1f3086c`, `deck/deck-2f47b5cc`).
- Run RPC commands through `control-bloody cli -- <command>`.
- Run static scene checks through `control-bloody check`.
- Capture headless Studio frames through `control-bloody studio-snap <out.png>`.
- Restore modified files in `$WORKDIR` (or relaunch) between destructive recipes. Do not delete proof artifacts during cleanup.

## Proof and skip reporting

- Capture both the user action and the resulting state.
- CLI proof records the exact command, stdout, stderr, and exit code.
- Mutation proof checks both a fresh RPC read (`scene-get` or `status`) and the actual scene JSON file on disk under `$WORKDIR/games/arena3d/scenes/`.
- Studio proof captures a non-empty PNG from `bloody_studio attach <port> --out <path>` and verifies PNG dimensions and header.
- Record the feature ID and entry point with every artifact.
- Report an unreachable path (for example an interactive desktop window on a headless host) with the unmet prerequisite and attempted route.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph describing the user-visible behavior. It then uses four H2 sections in this order:

1. `Sub-features` lists short IDs with one line per behavior.
2. `How to get to it (user POV)` lists every user entry point.
3. `Driving it with control-bloody` starts with `Preconditions:` and pairs each action with an exact command and observable result.
4. `Gotchas` lists traps that can invalidate a verification run.

## Features

- [Scene validation](./scene-validation.md) covers `arena3d check` on valid scenes, broken JSON, dangling `$ref`, and parent cycles.
- [Scene editing and undo](./scene-editing-and-undo.md) covers `scene-list`, `scene-get`, `scene-edit` (`SetRow`, `Spawn`, `Delete`), optimistic `before` conflict refusal, and per-connection `batch` undo and redo.
- [Play and live sync](./play-and-live-sync.md) covers `play-start`, `play-start --live`, `play-stop`, `not_playing` refusal while stopped, and `world_seq` protection against replacement worlds.
- [Events and hold](./events-and-hold.md) covers `inspect_cli wait` (`events.next`), `hold -- <command>` locking and release, and automatic reload on external file edits.
- [Studio attach](./studio-attach.md) covers `bloody_studio attach <port> --out <png>`, `demo` rendering, and CLI flag validation.
