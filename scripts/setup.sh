#!/usr/bin/env bash
# Install dependencies. With DEPS_DIR set (small disks, e.g. Cloud Shell), node_modules, Foundry
# build output and forge-std live there and are symlinked into the repo.
#   DEPS_DIR=/tmp/wage-deps ./scripts/setup.sh
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT=$PWD
FORGE_STD_TAG=v1.11.0

if [[ -n "${DEPS_DIR:-}" ]]; then
  mkdir -p "$DEPS_DIR/run" "$DEPS_DIR/forge-out" "$DEPS_DIR/forge-cache" "$DEPS_DIR/npm-cache"
  cp package.json "$DEPS_DIR/run/"
  [[ -f package-lock.json ]] && cp package-lock.json "$DEPS_DIR/run/"
  (cd "$DEPS_DIR/run" && npm_config_cache="$DEPS_DIR/npm-cache" npm install --no-audit --no-fund)
  ln -sfn "$DEPS_DIR/run/node_modules" "$ROOT/node_modules"
  [[ -d "$DEPS_DIR/forge-std" ]] || git clone -q --depth 1 --branch "$FORGE_STD_TAG" https://github.com/foundry-rs/forge-std "$DEPS_DIR/forge-std"
  mkdir -p contracts/lib
  ln -sfn "$DEPS_DIR/forge-std" contracts/lib/forge-std
  ln -sfn "$DEPS_DIR/forge-out" contracts/out
  ln -sfn "$DEPS_DIR/forge-cache" contracts/cache
else
  npm install --no-audit --no-fund
  [[ -d contracts/lib/forge-std ]] || git clone -q --depth 1 --branch "$FORGE_STD_TAG" https://github.com/foundry-rs/forge-std contracts/lib/forge-std
fi
command -v forge >/dev/null || echo "Foundry not found: install it (https://getfoundry.sh) or 'npm i -g @foundry-rs/forge' for contract tests."
echo "Done. Next: npm test"
