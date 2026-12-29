#!/bin/sh
set -eu
mount | grep /Volumes/External || { echo "External build volume absent" >&2; exit 1; }
test "$(uname -s)" = Darwin && test "$(sw_vers -productVersion | cut -d. -f1)" -ge 14 || exit 1
export PATH="/opt/homebrew/opt/rustup/bin:$PATH"
case "$1" in
  wk) ;;
  cef)
    command -v cmake && command -v ninja || { echo "CEF needs CMake and Ninja" >&2; exit 1; }
    export CEF_PATH=/Volumes/External/Build/browser-zero-cef
    mkdir -p "$CEF_PATH"
    ;;
  *) exit 1 ;;
esac
npm run build
cd "$1"
exec node "../node_modules/cli-$1/tauri.js" dev --no-watch --no-dev-server
