#!/bin/sh
# Builds the engine bundles a Harbor task needs. Needs the private engine checkouts next to this repository.
#   scripts/harbor-bundle.sh harbor/<task>
set -e
T=${1:?task directory}
B="npx esbuild src/cli.ts --bundle --platform=node --minify --log-level=warning"
$B --outfile="$T/environment/bgb.min.js"
cp "$T/environment/bgb.min.js" "$T/tests/bgb.min.js"
$B --define:__ORACLE__=true --outfile="$T/solution/bgb-oracle.min.js"
