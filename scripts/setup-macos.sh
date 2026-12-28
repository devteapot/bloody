#!/bin/bash
# Install wgpu-native v29.0.1.1 headers and static archive on Apple Silicon macOS.
set -euo pipefail

usage() {
    cat <<'EOF'
Usage: setup-macos.sh [--prefix <dir>] [-h|--help]

Install wgpu-native v29.0.1.1 headers and static archive on Apple Silicon macOS.

Options:
  --prefix <dir>  Install into <dir>/include/webgpu/ and <dir>/lib/libwgpu_native.a
                  (for example, --prefix /usr/local for out-of-tree .Git consumers).
                  Without --prefix, installs into pkg/gpu_native/.wgpu/{include,static}.
  -h, --help      Show this help message and exit.
EOF
}

prefix=""
while [[ $# -gt 0 ]]; do
    case "$1" in
        --prefix)
            if [[ $# -lt 2 || -z "$2" || "$2" == -* ]]; then
                echo "Missing value for --prefix (use --prefix=<dir> for paths starting with '-')." >&2
                usage >&2
                exit 1
            fi
            prefix="$2"
            shift 2
            ;;
        --prefix=*)
            prefix="${1#--prefix=}"
            if [[ -z "$prefix" ]]; then
                echo "Missing value for --prefix." >&2
                usage >&2
                exit 1
            fi
            shift
            ;;
        -h|--help)
            usage
            exit 0
            ;;
        *)
            echo "Unknown option: $1" >&2
            usage >&2
            exit 1
            ;;
    esac
done

if [[ $(uname -sm) != "Darwin arm64" ]]; then
    echo "This setup requires an Apple Silicon Mac." >&2
    exit 1
fi

version="v29.0.1.1"
url="https://github.com/gfx-rs/wgpu-native/releases/download/${version}/wgpu-macos-aarch64-release.zip"
sha256="a5797a37b1adf720bcd5dcffb291edbbd5b7b14be0a3874c28e6393a655a7a3e"

hash_file() {
    shasum -a 256 "$1" | awk '{print $1}'
}

verify_installed_files() {
    local inc_dir="$1"
    local lib_file="$2"
    local marker="$3"
    local h_wgpu="$inc_dir/wgpu.h"
    local h_webgpu="$inc_dir/webgpu.h"

    if [[ ! -f "$h_wgpu" && ! -f "$h_webgpu" && ! -f "$lib_file" && ! -f "$marker" ]]; then
        return 1
    fi
    if [[ ! -f "$h_wgpu" || ! -f "$h_webgpu" || ! -f "$lib_file" ]]; then
        echo "Incomplete wgpu-native installation (expected $h_wgpu, $h_webgpu, and $lib_file). Remove or replace the existing files before retrying." >&2
        exit 1
    fi
    if [[ ! -f "$marker" ]]; then
        echo "Existing wgpu-native files lack a Bloody version marker ($marker) and cannot be verified as ${version}. Remove them before retrying." >&2
        exit 1
    fi
    local expected
    expected=$(printf 'version=%s\narchive_sha256=%s\nwgpu_h=%s\nwebgpu_h=%s\nlibwgpu_native_a=%s\n' \
        "$version" "$sha256" "$(hash_file "$h_wgpu")" "$(hash_file "$h_webgpu")" "$(hash_file "$lib_file")")
    local actual
    actual=$(cat "$marker")
    if [[ "$actual" != "$expected" ]]; then
        echo "Existing wgpu-native installation does not match ${version} (marker $marker mismatch). Remove or replace it before retrying." >&2
        exit 1
    fi
    return 0
}

write_install_marker() {
    local inc_dir="$1"
    local lib_file="$2"
    local marker="$3"
    printf 'version=%s\narchive_sha256=%s\nwgpu_h=%s\nwebgpu_h=%s\nlibwgpu_native_a=%s\n' \
        "$version" "$sha256" "$(hash_file "$inc_dir/wgpu.h")" "$(hash_file "$inc_dir/webgpu.h")" "$(hash_file "$lib_file")" > "$marker"
}

if [[ -n "$prefix" ]]; then
    if [[ "$prefix" != /* ]]; then
        prefix="$(pwd)/$prefix"
    fi
    prefix="${prefix%/}"
    [[ -z "$prefix" ]] && prefix="/"
    marker="$prefix/include/webgpu/.bloody-wgpu-native-version"
    if verify_installed_files "$prefix/include/webgpu" "$prefix/lib/libwgpu_native.a" "$marker"; then
        echo "Using existing wgpu-native ${version} installation in $prefix"
        exit 0
    fi
    tmp_base="${TMPDIR:-/tmp}"
    tmp=$(mktemp -d "${tmp_base%/}/bloody-wgpu-install.XXXXXXXX")
else
    cd "$(dirname "$0")/.."
    dest=pkg/gpu_native/.wgpu
    marker="$dest/.bloody-wgpu-native-version"
    if verify_installed_files "$dest/include/webgpu" "$dest/static/libwgpu_native.a" "$marker"; then
        echo "Using existing wgpu-native ${version} installation in $dest"
        exit 0
    fi
    if [[ -e "$dest" || -L "$dest" ]]; then
        echo "Incomplete installation at $dest. Move it aside before retrying." >&2
        exit 1
    fi
    tmp=$(mktemp -d pkg/gpu_native/.install.XXXXXXXX)
fi

trap 'rm -rf "$tmp"' EXIT
zip="$tmp/wgpu.zip"
curl -fLsS --retry 2 "$url" -o "$zip"
echo "${sha256}  $zip" | shasum -a 256 -c -
unzip -q "$zip" 'include/*' 'lib/libwgpu_native.a' -d "$tmp/sdk"
if [[ ! -f "$tmp/sdk/include/webgpu/wgpu.h" || ! -f "$tmp/sdk/include/webgpu/webgpu.h" || ! -f "$tmp/sdk/lib/libwgpu_native.a" ]]; then
    echo "Archive did not contain expected headers and static archive." >&2
    exit 1
fi

if [[ -n "$prefix" ]]; then
    mkdir -p -- "$prefix/include/webgpu" "$prefix/lib"
    install -m 0644 -- "$tmp/sdk/include/webgpu/"* "$prefix/include/webgpu/"
    install -m 0644 -- "$tmp/sdk/lib/libwgpu_native.a" "$prefix/lib/libwgpu_native.a"
    write_install_marker "$prefix/include/webgpu" "$prefix/lib/libwgpu_native.a" "$marker"
    chmod 0644 -- "$marker"
    echo "Installed wgpu-native ${version} headers and static archive into $prefix"
else
    mv "$tmp/sdk/lib" "$tmp/sdk/static"
    write_install_marker "$tmp/sdk/include/webgpu" "$tmp/sdk/static/libwgpu_native.a" "$tmp/sdk/.bloody-wgpu-native-version"
    mv "$tmp/sdk" "$dest"
    echo "Installed wgpu-native ${version} headers and static archive into $dest"
fi
