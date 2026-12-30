#!/bin/sh
# Build only the disconnected fixture entry in a disposable scratch project.
# Never rewrites the real App, package.json, app config or normal release entry.
set -eu
here=$(CDPATH= cd -- "$(dirname "$0")" && pwd)
mobile=$(CDPATH= cd "$here/../.." && pwd)
workspace=$(CDPATH= cd "$mobile/../.." && pwd)
if [ "$#" -ne 1 ] || [ ! -d "$1" ] || [ -n "$(ls -A "$1")" ]; then
  echo "Supply a fresh empty output directory for the isolated fixture web export." >&2
  exit 2
fi
out=$(CDPATH= cd "$1" && pwd)
scratch=$(mktemp -d "$workspace/apps/.wardrobe-fixture-build.XXXXXXXX")
trap 'rm -rf "$scratch"' EXIT HUP INT TERM
mkdir -p "$scratch/src/style" "$scratch/test/wardrobe-fixture"
cp "$mobile/src/style/engine.ts" "$mobile/src/style/types.ts" "$scratch/src/style/"
cp "$here/client.ts" "$here/FixtureScreen.tsx" "$here/index.tsx" "$scratch/test/wardrobe-fixture/"
cp "$mobile/babel.config.js" "$mobile/metro.config.js" "$mobile/tsconfig.json" "$scratch/"
ln -s "$mobile/node_modules" "$scratch/node_modules"
node - "$mobile/package.json" "$scratch/package.json" <<'JS'
const fs = require("node:fs");
const [source, target] = process.argv.slice(2);
const original = JSON.parse(fs.readFileSync(source, "utf8"));
fs.writeFileSync(target, JSON.stringify({
  name: "snaplist-wardrobe-fixture-test-only", private: true,
  version: original.version, main: "test/wardrobe-fixture/index.tsx",
  dependencies: original.dependencies, devDependencies: original.devDependencies,
}));
JS
cat > "$scratch/app.json" <<'JSON'
{"expo":{"name":"SnapList fixture only","slug":"snaplist-wardrobe-fixture-test-only","version":"0.1.0","web":{"bundler":"metro"}}}
JSON
cd "$scratch"
NODE_PATH="$workspace/node_modules/.pnpm/node_modules" EXPO_OFFLINE=1 EXPO_NO_TELEMETRY=1 EXPO_NO_DOTENV=1 CI=1 \
  node "$mobile/node_modules/expo/bin/cli" export --platform web --output-dir "$out" --max-workers 2
