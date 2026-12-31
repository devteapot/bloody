#!/bin/bash
# Build and run the native GPU smoke harness and Blood gpu_native tests.
set -euo pipefail
cd "$(dirname "$0")/.."

usage() {
    echo "Usage: $0 [--lavapipe | --hardware | --all]" >&2
}

mode=""
while [[ $# -gt 0 ]]; do
    case "$1" in
        --lavapipe|--hardware|--all)
            if [[ -n "$mode" ]]; then
                echo "Specify at most one mode flag." >&2
                usage
                exit 2
            fi
            mode="$1"
            shift
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            echo "Unknown argument: $1" >&2
            usage
            exit 2
            ;;
    esac
done

os_name=$(uname -s)
if [[ -z "$mode" ]]; then
    if [[ "$os_name" == "Darwin" ]]; then
        mode="--hardware"
    elif compgen -G "/dev/dri/renderD*" >/dev/null 2>&1; then
        mode="--all"
    else
        mode="--lavapipe"
    fi
fi

# Auto-detect wgpu-native in pkg/gpu_native/.wgpu first, then /usr/local.
wgpu_inc=""
wgpu_lib=""
if [[ -f "pkg/gpu_native/.wgpu/include/webgpu/webgpu.h" ]]; then
    wgpu_inc="pkg/gpu_native/.wgpu/include"
    if [[ -d "pkg/gpu_native/.wgpu/static" ]]; then
        wgpu_lib="pkg/gpu_native/.wgpu/static"
    elif [[ -d "pkg/gpu_native/.wgpu/lib" ]]; then
        wgpu_lib="pkg/gpu_native/.wgpu/lib"
    fi
elif [[ -f "/usr/local/include/webgpu/webgpu.h" ]]; then
    wgpu_inc="/usr/local/include"
    wgpu_lib="/usr/local/lib"
fi

if [[ -z "$wgpu_inc" || -z "$wgpu_lib" ]]; then
    if [[ "$os_name" == "Darwin" ]]; then
        echo "wgpu-native not found. Run: bash scripts/setup-macos.sh" >&2
    else
        echo "wgpu-native not found. Run: bash scripts/setup-linux.sh" >&2
    fi
    exit 1
fi

mkdir -p target
bin="target/gpu_smoke"

if [[ "$os_name" == "Darwin" ]]; then
    if [[ -f "$wgpu_lib/libwgpu_native.a" ]]; then
        cc -std=c11 -Wall -Wextra -I"$wgpu_inc" \
            tests/gpu_smoke.c pkg/gpu_native/csrc/gpu_native_shim.c \
            "$wgpu_lib/libwgpu_native.a" \
            -liconv -framework Metal -framework QuartzCore \
            -framework Foundation -framework CoreFoundation -framework CoreGraphics \
            -o "$bin"
    else
        cc -std=c11 -Wall -Wextra -I"$wgpu_inc" \
            tests/gpu_smoke.c pkg/gpu_native/csrc/gpu_native_shim.c \
            -L"$wgpu_lib" -Wl,-rpath,"$wgpu_lib" -lwgpu_native \
            -liconv -framework Metal -framework QuartzCore \
            -framework Foundation -framework CoreFoundation -framework CoreGraphics \
            -o "$bin"
    fi
else
    if [[ -f "$wgpu_lib/libwgpu_native.so" ]]; then
        cc -std=c11 -Wall -Wextra -I"$wgpu_inc" \
            tests/gpu_smoke.c pkg/gpu_native/csrc/gpu_native_shim.c \
            -L"$wgpu_lib" -Wl,-rpath,"$wgpu_lib" -lwgpu_native \
            -lm -lpthread -ldl \
            -o "$bin"
    elif [[ -f "$wgpu_lib/libwgpu_native.a" ]]; then
        cc -std=c11 -Wall -Wextra -I"$wgpu_inc" \
            tests/gpu_smoke.c pkg/gpu_native/csrc/gpu_native_shim.c \
            "$wgpu_lib/libwgpu_native.a" \
            -lm -lpthread -ldl \
            -o "$bin"
    else
        echo "No libwgpu_native archive or shared library found in $wgpu_lib" >&2
        exit 1
    fi
fi

modes_to_run=()
case "$mode" in
    --lavapipe) modes_to_run=("--lavapipe") ;;
    --hardware) modes_to_run=("--hardware") ;;
    --all) modes_to_run=("--lavapipe" "--hardware") ;;
esac

summary_rows=()
failed=0

extract_field() {
    local line="$1"
    local key="$2"
    local next_key="$3"
    local val=""
    if [[ -n "$next_key" ]]; then
        val=$(printf '%s\n' "$line" | sed -n "s/.*${key}=\(.*\) ${next_key}=.*/\1/p")
    else
        val=$(printf '%s\n' "$line" | sed -n "s/.*${key}=\(.*\)/\1/p")
    fi
    printf '%s' "${val:-unknown}"
}

for m in "${modes_to_run[@]}"; do
    label="${m#--}"
    set +e
    out=$("$bin" "$m" 2>&1)
    rc=$?
    set -e
    printf '%s\n' "$out"

    info_line=$(printf '%s\n' "$out" | grep -m1 '^mode=' || true)
    if [[ -n "$info_line" ]]; then
        backend=$(extract_field "$info_line" "backend" "adapter_type")
        adapter_type=$(extract_field "$info_line" "adapter_type" "vendor_id")
        vendor_id=$(extract_field "$info_line" "vendor_id" "device_id")
        device=$(extract_field "$info_line" "device" "")
    else
        backend="-"
        adapter_type="-"
        vendor_id="-"
        device="-"
    fi

    if [[ $rc -eq 0 ]]; then
        status="PASS"
    else
        status="FAIL"
        failed=1
    fi
    summary_rows+=("$(printf '%-10s | %-6s | %-8s | %-13s | %-8s | %s' "$label" "$status" "$backend" "$adapter_type" "$vendor_id" "$device")")
done

echo ""
echo "GPU smoke summary (wgpu-native from $wgpu_lib):"
printf '%-10s | %-6s | %-8s | %-13s | %-8s | %s\n' "Mode" "Status" "Backend" "Adapter Type" "Vendor" "Device"
printf '%-10s-+-%-6s-+-%-8s-+-%-13s-+-%-8s-+-%s\n' "----------" "------" "--------" "-------------" "--------" "------------------------------"
for row in "${summary_rows[@]}"; do
    printf '%s\n' "$row"
done

if [[ $failed -ne 0 ]]; then
    exit 1
fi

echo ""
echo "Running Blood gpu_native tests..."
blood test pkg/gpu_native/gpu_native.blood pkg/gpu_native/hardening_tests.blood pkg/gpu_native/batch2d_native_test.blood pkg/gpu_native/pbr_hooks_gpu_test.blood
