#!/bin/bash
# Install wgpu-native v29.0.1.1 headers and libraries for this checkout on Linux.
set -euo pipefail
cd "$(dirname "$0")/.."

case "$(uname -sm)" in
    "Linux x86_64")
        url="https://github.com/gfx-rs/wgpu-native/releases/download/v29.0.1.1/wgpu-linux-x86_64-release.zip"
        sha256="95a4d90c071005a98d03eab348beaa6b07e16eb00d1dcdb9f8348f75eb97ec5a"
        ;;
    "Linux aarch64")
        url="https://github.com/gfx-rs/wgpu-native/releases/download/v29.0.1.1/wgpu-linux-aarch64-release.zip"
        sha256="015fcdf1dbae82e614a783cc38017e5399ae0927a889fe9b69c9b664bc61b47a"
        ;;
    *)
        echo "This setup requires Linux x86_64 or Linux aarch64 (found $(uname -sm))." >&2
        exit 1
        ;;
esac

dest=pkg/gpu_native/.wgpu
if [[ -f "$dest/include/webgpu/wgpu.h" && -f "$dest/static/libwgpu_native.a" ]]; then
    echo "Using existing $dest"
    exit 0
fi
if [[ -e "$dest" || -L "$dest" ]]; then
    echo "Incomplete installation at $dest. Move it aside before retrying." >&2
    exit 1
fi

tmp=$(mktemp -d pkg/gpu_native/.install.XXXXXXXX)
trap 'rm -rf "$tmp"' EXIT
zip="$tmp/wgpu.zip"
curl -fLsS --retry 2 "$url" -o "$zip"
if command -v sha256sum >/dev/null 2>&1; then
    echo "$sha256  $zip" | sha256sum -c -
else
    echo "$sha256  $zip" | shasum -a 256 -c -
fi
unzip -q "$zip" 'include/*' 'lib/libwgpu_native.a' -d "$tmp/sdk"
mv "$tmp/sdk/lib" "$tmp/sdk/static"
mv "$tmp/sdk" "$dest"
echo "Installed wgpu-native v29.0.1.1 headers and static archive into $dest"
