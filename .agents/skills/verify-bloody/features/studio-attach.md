# Studio attach

Bloody Studio attaches over TCP to a running `arena3d serve` instance, renders the outliner, inspector, toolbar, and status bar from live server state, and writes an offscreen PNG with `--out` without requiring a display server.

## Sub-features

- `studio-attach-png` connects to `arena3d serve` and writes a rendered Studio PNG with `--out`.
- `studio-demo-png` renders the standalone demo workspace to a PNG.
- `studio-cli-help` prints usage on `--help` with exit code `0` and rejects unknown flags with exit code `2`.
- `studio-multi-attach` allows two Studio clients to attach to the same server concurrently.

## How to get to it (user POV)

- Run `bloody_studio attach <port> --out <file.png>` for headless verification.
- Run `bloody_studio attach <port>` in a desktop session to open an interactive window.
- Run `bloody_studio demo <file.png>` for the standalone demo world.
- Run `bloody_studio --help` for CLI usage.

## Driving it with control-bloody

Preconditions:

- `control-bloody doctor` passes.
- `ARTIFACTS="$(control-bloody artifacts-dir)/studio-attach"` is set.

- **Headless attach snapshot.** Run `control-bloody studio-snap "$ARTIFACTS/studio_attach.png"`. Exit code is `0`, and `$ARTIFACTS/studio_attach.png` is a valid non-empty PNG image.
- **Second concurrent attach.** Run `control-bloody studio-snap "$ARTIFACTS/studio_attach_2.png"` while the same server stays up, then run `control-bloody doctor`. Both PNGs are valid and the server remains healthy.
- **CLI help and unknown flag check.** Run `"${BLOODY_VERIFY_BIN_DIR:-/tmp/bloody-verify-bin}/bloody_studio" --help` (exits `0`, prints usage) and `"${BLOODY_VERIFY_BIN_DIR:-/tmp/bloody-verify-bin}/bloody_studio" --bogus` (exits `2`, prints error to stderr).
- **Proof.** Verify PNG magic bytes and dimensions (`2560x1440` at 2x backing scale) of `$ARTIFACTS/studio_attach.png` and keep the PNG and CLI output in `$ARTIFACTS/`.

## Gotchas

- Interactive window input (mouse drags, keyboard shortcuts, and live X11/Wayland rendering) requires an active display server (or Xvfb on Linux). On a headless host without a display server, report interactive window checks as unreachable with that prerequisite rather than skipping silently.
- Without a Vulkan/GPU device, `arena3d serve` prints a warning to stderr and omits viewport frames; Studio still attaches and renders its UI chrome cleanly.
