# Run Bloody on Apple Silicon

Run these commands at the repository root. Studio needs Xcode Command Line Tools 16.3 or newer. The build looks for Homebrew in `/opt/homebrew`.

```sh
brew install libpng freetype webp
mkdir -p target/blood
curl -fLsS https://github.com/anomalyco/blood/releases/download/v0.0.25/blood-0.0.25-macos-arm64.tar.gz -o target/blood.tar.gz
echo 'd480f13c805a11a829297fd5dcc9cb0cef71fbcbbacae87725dd3edaabdbe566  target/blood.tar.gz' | shasum -a 256 -c - && tar xzf target/blood.tar.gz -C target/blood
export PATH="$PWD/target/blood:$PATH"
bash scripts/setup-macos.sh
blood pkg fetch
blood check
```

The setup script checks the `wgpu-native` v29.0.1.1 archive checksum and installs it under `pkg/gpu_native/.wgpu`. Blood links the static archive so temporary test binaries can run outside the build directory.

## External .Git game workspaces

Out-of-tree games that consume Bloody through `.Git` dependencies do not fetch `pkg/gpu_native/.wgpu`. Because `pkg/gpu_native/package.blood` already searches `/usr/local/include` and `/usr/local/lib`, install `wgpu-native` v29.0.1.1 into `/usr/local`:

```sh
sudo bash scripts/setup-macos.sh --prefix /usr/local
```

This installs `webgpu.h` and `wgpu.h` into `/usr/local/include/webgpu/` and `libwgpu_native.a` into `/usr/local/lib/libwgpu_native.a`. Verify Apple Silicon `.Git` builds against Bloody's pinned Blood `0.0.25` toolchain.

## Build and run Pong or Bloody Studio

```sh
blood build pong_native.main -o target/pong_native
target/pong_native render-2d target/pong_2d.png
target/pong_native render-3d target/pong_3d.png
target/pong_native tui

blood build studio.main -o target/studio
target/studio demo target/studio_pbr.png
```

The native macOS window (`pkg/platform_native/csrc/window_mac.m`) uses AppKit, Metal (`CAMetalLayer`), and Audio Queue Services (`pkg/audio_native/csrc/audio_native_shim.c`) with Retina resizing, mouse capture, and window occlusion handling. The macOS gamepad backend (`pkg/platform_native/csrc/gamepad_mac.m`) uses `GameController.framework` (`GCExtendedGamepad`) and `CoreHaptics` for up to 4 hot-pluggable controllers with dual-handle and combined-handle rumble. The backend caps rumble duration at 30,000 ms to match Linux and Windows.

## Studio titlebar reservation

Live macOS Studio windows reserve a 32 pt strip above the top bar controls (`studio.MAC_TITLEBAR_H` in `pkg/studio/studio_ui.blood`, applied in `pkg/studio/main.blood`). Headless PNG captures, Linux, and Windows reserve 0 pt.

This fixed strip is a workaround for [Blood issue 208](https://github.com/anomalyco/blood/issues/208). The pinned `pkg/ui` macOS host always creates `SurfaceMode.Standard` windows with `NSWindowStyleMaskFullSizeContentView` and does not report `NSWindow.contentLayoutRect` insets or fullscreen state. Its `UiMetalView` also leaves `mouseDownCanMoveWindow` at AppKit's default, so placing interactive tabs and playback buttons inside the titlebar region risks window drags and zoom gestures on clicks. Blood `v0.0.24` includes [Blood PR 4888](https://github.com/anomalyco/blood/pull/4888) for fullscreen unified toolbars, but issue 208 remains open.

When Blood issue 208 lands, delete `studio.MAC_TITLEBAR_H` and replace the fixed reservation with the host titlebar inset or a standard non-overlapping titlebar. That refactor will recover the 32 pt strip in fullscreen and match each macOS SDK's exact titlebar height.

## Gamepad notes

- The macOS backend supports only controllers that expose `GCExtendedGamepad`. It ignores `GCMicroGamepad` remotes and generic raw HID pads that Apple does not support.
- Call all `bpn_pad_*` functions from the main thread with one active physical manager per process, matching `window_mac.m`. `bpn_pad_poll` does not pump a run loop; run it alongside an active AppKit event loop, such as an open polled Bloody window.
- `bpn_pad_init` sets `GCController.shouldMonitorBackgroundEvents` to true while at least one manager is active. `bpn_pad_shutdown` restores the previous value when the last manager shuts down.

These hardware checks still need testing on a physical Mac running macOS 15:

1. Face button swap between A and B and between X and Y on Nintendo Switch Pro and paired Joy-Con L and R controllers.
2. Controller discovery and background input in unbundled CLI binaries without a `CFBundleIdentifier`. Apps packaged as `.app` bundles provide their own `Info.plist`.
3. Whether `GameController` discovers physical controllers in a process that does not pump the main run loop.
4. Bluetooth rumble localities on physical DualSense and Xbox Series controllers.

## Verify the port

```sh
bash scripts/test-macos.sh
```

Use an unlocked desktop with an audio output. The script runs the windowless `GCController` snapshot test (`tests/macos_gamepad.m`) before the windowed Metal and Audio Queue test. It floats its test window above normal windows so Metal can present frames. The native window test posts local AppKit events and checks the mouse, keyboard, Retina size, Metal presentation before and after a resize, visibility changes, close, and the Audio Queue callback using a silent voice. It then builds and runs `pong_native` and `studio`, and runs `blood test --all-reaching`.

The original M1 Pro test used Blood `v0.0.19`. The workspace now pins `v0.0.25`. Blood targets macOS 15 by default. A newer Homebrew libpng can raise a deployment target warning. Check the linked libraries before distributing binaries to older Macs.
