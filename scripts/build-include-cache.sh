#!/usr/bin/env bash
set -euo pipefail

# Builds the library that GCC's cc1 and cc1plus load first when a project for a chip is
# compiled inside Debian. It finds their headers without asking proot about every include
# folder; scripts/include-cache.c says how, and what that saves.
#
#   ANDROID_NDK_HOME=... ./scripts/build-include-cache.sh
#
# Output: jniLibs/arm64-v8a/libinclude-cache.so. The embedded extension's lib/linux.js copies
# it into Debian, where the app's own folder of libraries cannot be seen.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(dirname "$SCRIPT_DIR")"
# Movable through a name of this script's own, never a generic OUT_DIR a shell
# may have exported for something else.
OUT_DIR="${INCLUDE_CACHE_OUT_DIR:-$ROOT_DIR/android/app/src/main/jniLibs/arm64-v8a}"
OUT="$OUT_DIR/libinclude-cache.so"

TARGET=aarch64-linux-android
API=29

echo "=== include cache ==="

case "$(uname -s)" in
    Darwin) HOST_TAG=darwin-x86_64 ;;
    Linux)  HOST_TAG=linux-x86_64 ;;
    *) echo "  ERROR: unsupported host $(uname -s)" >&2; exit 1 ;;
esac

NDK="${ANDROID_NDK_HOME:-${ANDROID_NDK_ROOT:-}}"
if [ -z "$NDK" ] || [ ! -d "$NDK" ]; then
    echo "  ERROR: set ANDROID_NDK_HOME to an installed NDK" >&2
    exit 1
fi

CC="$NDK/toolchains/llvm/prebuilt/$HOST_TAG/bin/${TARGET}${API}-clang"
if [ ! -x "$CC" ]; then
    echo "  ERROR: no compiler at $CC" >&2
    exit 1
fi
echo "  ndk    : $NDK"

mkdir -p "$OUT_DIR"

# -nostdlib because GNU's libc is what is beside it, not Android's. The stack protector is off
# because Android keeps its canary where GNU's libc does not, and packed relocations because
# GNU's loader does not read Android's. 16 KB for Google Play, as in every other library.
"$CC" -shared -fPIC -O2 -Wall -Wextra -Werror \
    -ffreestanding -fno-stack-protector -nostdlib \
    -Wl,-soname,libinclude-cache.so \
    -Wl,--pack-dyn-relocs=none \
    -Wl,-z,max-page-size=16384 -Wl,-z,common-page-size=16384 \
    -Wl,--build-id=sha1 \
    -o "$OUT" \
    "$SCRIPT_DIR/include-cache.c"
echo "  $(wc -c < "$OUT" | tr -d ' ') bytes"

# A library named here would be Android's, in a process that has GNU's.
if "$NDK/toolchains/llvm/prebuilt/$HOST_TAG/bin/llvm-readelf" -d "$OUT" | grep -E "NEEDED|ANDROID_REL" >&2; then
    echo "  ERROR: it must need no library, and carry no relocations in Android's form" >&2
    exit 1
fi
