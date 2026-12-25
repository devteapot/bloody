# Play and live sync

Play starts an isolated simulation world from the scene files so runtime movement never writes back to disk, while Play live forwards accepted scene edits into the running game without overwriting untouched simulated fields.

## Sub-features

- `play-stopped-guard` refuses `world.*` mutations with `not_playing` while stopped.
- `play-isolation` runs simulation ticks after `play-start` without modifying any scene file on disk.
- `play-live-sync` forwards a `SetRow` edit during `play-start --live` into the running world.
- `play-world-seq-guard` rejects a `world.*` mutation carrying a stale `world_seq` after `play-stop` and `play-start` with `world_changed`.

## How to get to it (user POV)

- Run `inspect_cli --port <port> play-start [--live]`, `play-stop`, `step <n>`, `status`, and `call`.
- Click **Play**, **Play live**, **Pause**, **Step**, or **Stop** in Bloody Studio.

## Driving it with control-bloody

Preconditions:

- `control-bloody doctor` passes and `status` reports `playing: false`.
- `WORKDIR="$(control-bloody workdir)"` and `ARTIFACTS="$(control-bloody artifacts-dir)/play-and-live-sync"` are set.

- **Stopped mutation guard.** Run `control-bloody cli -- spawn`. Exit code is `1` and stderr reports `not_playing`.
- **Start Play and verify isolation.** Hash `$WORKDIR/games/arena3d/scenes/` before starting, run `control-bloody cli -- play-start`, run `control-bloody cli -- step 5`, and check `control-bloody cli -- status`. `playing` is `true`, `tick` is at least `5`, and scene file hashes on disk are unchanged.
- **Stop and verify `world_seq` advance.** Run `control-bloody cli -- play-stop`. `playing` becomes `false` and `world_seq` increases by 1.
- **Verify `play-start --live`.** Run `control-bloody cli -- play-start --live`, apply a `SetRow` change to `station/core-a1f3086c`'s `cr` color field via `scene-edit`, inspect the live entity with `inspect-entity`, confirm the color updated in the running world, then restore the color and run `control-bloody cli -- play-stop`.
- **Proof.** Record the command outputs, file hashes, and `status` snapshots in `$ARTIFACTS/play.log`.

## Gotchas

- `play-start` advances `world_seq` on start and again on `play-stop`. Always read the latest `world_seq` from `status` before constructing requests that carry `world_seq`.
- While Play runs without `--pause`, `serve` advances simulation ticks in real time; use `pause` before comparing two consecutive `inspect-entity` snapshots.
