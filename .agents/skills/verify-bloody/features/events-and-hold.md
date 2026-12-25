# Events and hold

Clients wait for changes without polling through `events.next` (`inspect_cli wait`), and tools that rewrite multiple scene files (such as `git merge`) lock server edits with `hold -- <command>` so the server reloads once when the command finishes.

## Sub-features

- `wait-change` wakes `inspect_cli wait scenes play` as soon as another client changes a scene or Play state.
- `wait-aba-resume` wakes a client with `--since` and `--instance` even when `play` toggles `paused` and back to `resumed` between waits.
- `hold-blocks-edits` causes concurrent `scene-edit` and `play-start` calls to fail with `held` while `hold -- <cmd>` runs.
- `watcher-reload` reloads scenes automatically after an external file edit settles for 0.1 s.

## How to get to it (user POV)

- Run `inspect_cli --port <port> wait <keys...> [--since <seq> --instance <id>]`.
- Run `inspect_cli --port <port> hold -- <command> [args...]`.
- Edit a file under `games/arena3d/scenes/` externally while `arena3d serve` runs.

## Driving it with control-bloody

Preconditions:

- `control-bloody doctor` passes.
- `WORKDIR="$(control-bloody workdir)"` and `ARTIFACTS="$(control-bloody artifacts-dir)/events-and-hold"` are set.

- **Wait for a scene or play change.** Start `control-bloody cli -- wait play >"$ARTIFACTS/wait.json"` in the background, wait 0.2 s, then run `control-bloody cli -- play-start`. The waiting process exits `0` and `"$ARTIFACTS/wait.json"` contains `"changed":["play"]` plus `instance` and `seq`. Stop Play afterwards.
- **Hold blocks concurrent edits.** Run `control-bloody cli -- hold -- sleep 0.5` in the background; after 0.15 s run `control-bloody cli -- play-start`. The `play-start` call exits `1` with stderr containing `held`. Once `sleep 0.5` exits, `hold` exits `0` and `status` shows `held: false`.
- **External file reload.** Update `cr` in `$WORKDIR/games/arena3d/scenes/station/core-a1f3086c.json` directly from the shell, wait 0.3 s (past the 0.1 s debounce), and run `control-bloody cli -- scene-get station core-a1f3086c`. The server reports the updated `cr` value. Restore the original line afterwards.
- **Proof.** Save `wait.json`, `held` stderr output, and post-reload `scene-get` output in `$ARTIFACTS/`.

## Gotchas

- `events.next` requires the client to keep its write half of the TCP socket open while waiting; `inspect_cli wait` handles this automatically, while shell tools like `nc` with EOF shutdown cause the server to close the connection.
- On hosts where `FileWatcher.Native` cannot watch a path, `arena3d serve` logs a warning to stderr and outside changes load only on `hold` release or `disk_changed`.
