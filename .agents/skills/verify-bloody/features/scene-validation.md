# Scene validation

Scene validation loads every scene directory under `games/arena3d/scenes/` without starting the game, reports all problems with file paths first, and exits with status 1 if any scene is invalid.

## Sub-features

- `check-valid` loads clean scenes and prints scene and entity counts with exit code 0.
- `check-dangling-ref` refuses a scene whose `$ref` points to a missing entity ID.
- `check-parent-cycle` refuses a scene whose `child_of` links form a cycle.
- `check-help` prints CLI usage on `--help` with exit code 0 and rejects unknown flags with exit code 2.

## How to get to it (user POV)

- Run `arena3d check` from the repository root (or the isolated workdir).
- Run `arena3d --help` to inspect available subcommands.

## Driving it with control-bloody

Preconditions:

- `control-bloody build` and `control-bloody launch` have succeeded.
- `WORKDIR="$(control-bloody workdir)"` and `ARTIFACTS="$(control-bloody artifacts-dir)/scene-validation"` are set.

- **Valid baseline check.** Run `control-bloody check`. Exit code is `0` and stdout reads `games/arena3d/scenes: 2 scenes and 12 entities are valid`.
- **Dangling reference refusal.** Replace `"core-a1f3086c"` with `"missing-00000000"` in `$WORKDIR/games/arena3d/scenes/station/satellite-75121b53.json` and run `control-bloody check`. Exit code is `1` and stdout starts with `games/arena3d/scenes/station/satellite-75121b53.json:` naming `missing-00000000`.
- **Parent cycle refusal.** Restore `satellite-75121b53.json`, then add `"child_of":[{"$ref":"satellite-75121b53"}]` to `$WORKDIR/games/arena3d/scenes/station/core-a1f3086c.json` and run `control-bloody check`. Exit code is `1` and stdout names the parent cycle in `child_of`.
- **Restore baseline.** Copy the clean `station/` files back from the repo into `$WORKDIR/games/arena3d/scenes/station/` and re-run `control-bloody check` to confirm exit code `0`.
- **Proof.** Save stdout and exit codes of valid, dangling-ref, and cycle runs to `$ARTIFACTS/check.log`.

## Gotchas

- `arena3d check` resolves `games/arena3d/scenes` relative to the current working directory. Always invoke it through `control-bloody check` so it runs inside `$WORKDIR`, never against the repo working tree.
- Scene files must be a single line ending with a newline (`\n`). Multi-line JSON triggers a line-count error before reference checking.
