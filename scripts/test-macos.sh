#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
wgpu=pkg/gpu_native/.wgpu
mkdir -p target

status=0

run_macos_test() {
    local name="$1"
    shift
    if "$@"; then
        echo "PASS: $name"
    else
        local rc=$?
        echo "FAIL: $name (exit $rc)" >&2
        status=1
    fi
}

clang -std=c11 -Wall -Wextra tests/macos_gamepad.m \
    pkg/platform_native/csrc/gamepad_native.c pkg/platform_native/csrc/gamepad_mac.m \
    -framework Foundation -framework GameController -framework CoreHaptics \
    -o target/test-macos-gamepad

clang -std=c11 -Wall -Wextra -I"$wgpu/include" tests/macos.m \
    pkg/gpu_native/csrc/gpu_native_shim.c pkg/audio_native/csrc/audio_native_shim.c \
    "$wgpu/static/libwgpu_native.a" -liconv -framework AppKit -framework QuartzCore \
    -framework Metal -framework AudioToolbox -framework CoreGraphics -o target/test-macos

run_macos_test "macos_gamepad" target/test-macos-gamepad
run_macos_test "macos" env BLOODY_MACOS_TEST_WINDOW=1 target/test-macos

if [ "$status" -ne 0 ]; then
    exit "$status"
fi

blood build pong_native.main -o target/pong_native
target/pong_native render-2d target/pong_2d.png
target/pong_native render-3d target/pong_3d.png

blood build studio.main -o target/studio
target/studio demo target/studio_pbr.png

blood test --all-reaching
