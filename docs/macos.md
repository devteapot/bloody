# Run Bloody on Apple Silicon

Run these commands at the repository root. Studio needs Xcode Command Line Tools 16.3 or newer. The build looks for Homebrew in `/opt/homebrew`.

```sh
brew install libpng freetype webp
mkdir -p target/blood
curl -fLsS https://github.com/anomalyco/blood/releases/download/v0.0.23/blood-0.0.23-macos-arm64.tar.gz -o target/blood.tar.gz
echo 'c25990eff1787df0a1be04a66173f5f46c32d0c9c90766ec3b28a70d6f17d5c4  target/blood.tar.gz' | shasum -a 256 -c - && tar xzf target/blood.tar.gz -C target/blood
export PATH="$PWD/target/blood:$PATH"
bash scripts/setup-macos.sh
blood pkg fetch
blood check
```

The setup script checks the `wgpu-native` v29.0.1.1 archive checksum and installs it under `pkg/gpu_native/.wgpu`. Blood links the static archive so temporary test binaries can run outside the build directory.

## Build and run Pong or Bloody Studio

```sh
blood build pong_native.main -o target/pong_native
target/pong_native render-2d target/pong_2d.png
target/pong_native render-3d target/pong_3d.png
target/pong_native tui

blood build studio.main -o target/studio
target/studio demo target/studio_pbr.png
```

The native macOS window (`pkg/platform_native/csrc/window_mac.m`) uses AppKit, Metal (`CAMetalLayer`), and Audio Queue Services (`pkg/audio_native/csrc/audio_native_shim.c`) with Retina resizing, mouse capture, and window occlusion handling. The gamepad backend currently reads physical controllers only on Linux and Windows.

## Studio titlebar reservation

Live macOS Studio windows reserve a 32 pt strip above the top bar controls (`studio.MAC_TITLEBAR_H` in `pkg/studio/studio_ui.blood`, applied in `pkg/studio/main.blood`). Headless PNG captures, Linux, and Windows reserve 0 pt.

This fixed strip is a workaround for [Blood issue 208](https://github.com/anomalyco/blood/issues/208). The pinned `pkg/ui` macOS host always creates `SurfaceMode.Standard` windows with `NSWindowStyleMaskFullSizeContentView` and does not report `NSWindow.contentLayoutRect` insets or fullscreen state. Its `UiMetalView` also leaves `mouseDownCanMoveWindow` at AppKit's default, so placing interactive tabs and playback buttons inside the titlebar region risks window drags and zoom gestures on clicks. Using `unified_toolbar: true` at the pinned revision also hits [Blood issue 4258](https://github.com/anomalyco/blood/issues/4258) in fullscreen until [Blood PR 4888](https://github.com/anomalyco/blood/pull/4888) is included.

When Blood issue 208 lands, delete `studio.MAC_TITLEBAR_H` and replace the fixed reservation with the host titlebar inset or a standard non-overlapping titlebar. That refactor will recover the 32 pt strip in fullscreen and match each macOS SDK's exact titlebar height.

## Verify the port

```sh
bash scripts/test-macos.sh
```

Use an unlocked desktop with an audio output. The script floats its test window above normal windows so Metal can present frames. The native test posts local AppKit events and checks the mouse, keyboard, Retina size, Metal presentation before and after a resize, visibility changes, close, and the Audio Queue callback using a silent voice. It then builds and runs `pong_native` and `studio`, and runs `blood test --all-reaching`.

The original M1 Pro test used Blood `v0.0.19`. The workspace now pins `v0.0.23`. Blood targets macOS 15 by default. A newer Homebrew libpng can raise a deployment target warning. Check the linked libraries before distributing binaries to older Macs.
