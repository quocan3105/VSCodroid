#!/usr/bin/env bash
set -euo pipefail

# Bundles proot, which runs the compilers for chips.
#
#   ./scripts/download-proot.sh
#
# PlatformIO downloads its toolchains built against glibc, and starts them from
# storage. Android has no glibc, and will not execute a file under filesDir.
# proot gives a program a root directory of its own, a small Debian that
# `droidflash linux install` downloads, and starts each program in it through a
# loader that maps the file instead of executing it. Both proot and that loader
# therefore have to be in nativeLibraryDir.
#
# Termux's build and not the upstream release, because the fork is what knows
# Android: it answers the system calls an app may not make, turns the hard links
# dpkg wants into symbolic ones, and emulates System V IPC.
#
# After download-termux-tools.sh, which wipes assets/usr/lib before filling it.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(dirname "$SCRIPT_DIR")"
JNILIBS_DIR="$ROOT_DIR/android/app/src/main/jniLibs/arm64-v8a"
USR_DIR="$ROOT_DIR/android/app/src/main/assets/usr"
WORK_DIR="$ROOT_DIR/toolchains/termux-packages"
. "$SCRIPT_DIR/lib/termux-packages.sh"

PACKAGES=(proot libtalloc libandroid-shmem termux-licenses)

echo "=== proot ==="
mkdir -p "$WORK_DIR" "$JNILIBS_DIR" "$USR_DIR/lib"
termux_fetch_index
termux_resolve_packages resolved-proot.tsv "${PACKAGES[@]}"
termux_download_packages "${PACKAGES[@]}"
termux_extract_packages "${PACKAGES[@]}"

PREFIX=data/data/com.termux/files/usr
PROOT="$WORK_DIR/extracted/proot/$PREFIX"
TALLOC="$WORK_DIR/extracted/libtalloc/$PREFIX/lib"

install -m 755 "$PROOT/bin/proot" "$JNILIBS_DIR/libproot.so"
install -m 755 "$PROOT/libexec/proot/loader" "$JNILIBS_DIR/libproot-loader.so"

# Under the name proot was linked against, which is not the name of the file.
soname="$(read_soname "$(find "$TALLOC" -name 'libtalloc.so.*' -type f | head -1)")"
[ -n "$soname" ] || { echo "  ERROR: no libtalloc in the package" >&2; exit 1; }
cp -L "$TALLOC/$soname" "$USR_DIR/lib/$soname"
chmod 644 "$USR_DIR/lib/$soname"

# The Java toolchain brings this one too. Removing Java leaves it, because the uninstaller
# keeps every library the app itself ships.
install -m 644 "$WORK_DIR/extracted/libandroid-shmem/$PREFIX/lib/libandroid-shmem.so" "$USR_DIR/lib/"

termux_copy_notices "$USR_DIR" "${PACKAGES[@]}"

echo ""
echo "=== Verify ==="
python3 "$SCRIPT_DIR/verify-android-elf.py" "$JNILIBS_DIR/libproot.so" --lib-dir "$USR_DIR/lib"
python3 "$SCRIPT_DIR/verify-android-elf.py" "$JNILIBS_DIR/libproot-loader.so" --lib-dir "$USR_DIR/lib"
python3 "$SCRIPT_DIR/verify-android-elf.py" "$USR_DIR/lib/$soname" --lib-dir "$USR_DIR/lib"
python3 "$SCRIPT_DIR/verify-android-elf.py" "$USR_DIR/lib/libandroid-shmem.so" --lib-dir "$USR_DIR/lib"

# The two names lib/linux.js looks for. Said here, so a rename on one side stops the build.
for name in libproot.so libproot-loader.so; do
    grep -q "'$name'" "$ROOT_DIR"/android/app/src/main/assets/extensions/vscodroid.vscodroid-embedded-*/lib/linux.js \
        || { echo "  ERROR: the embedded extension does not look for $name" >&2; exit 1; }
done
echo "  proot $(termux_pkg_version proot), $soname from libtalloc $(termux_pkg_version libtalloc)"
