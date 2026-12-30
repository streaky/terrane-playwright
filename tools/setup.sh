#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
case "${1:-chromium}" in
    chromium|firefox|webkit|--no-browser) ;;
    *) echo 'usage: tools/setup.sh [chromium|firefox|webkit|--no-browser]' >&2; exit 2 ;;
esac

# Keep npm's binaries and symlinks out of Terrane source hashes. The resulting
# directory can also be deployed alongside a compiled Terrane application.
runtime=.trn/playwright
mkdir -p "$runtime"
cp bridge/package.json bridge/package-lock.json "$runtime/"
npm ci --prefix "$runtime" --ignore-scripts --no-audit --no-fund
cp bridge/driver.cjs "$runtime/"
case "${1:-chromium}" in
    --no-browser) ;;
    chromium) node "$runtime/node_modules/playwright/cli.js" install --only-shell chromium ;;
    *) node "$runtime/node_modules/playwright/cli.js" install "$1" ;;
esac
printf 'Driver: %s/%s/driver.cjs\n' "$PWD" "$runtime"
