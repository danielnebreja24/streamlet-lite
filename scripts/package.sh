#!/bin/sh
# Builds dist/streamlet-lite.zip: the extension files only (no tests), in a
# folder named streamlet-lite, ready to attach to a GitHub release.
set -eu
cd "$(dirname "$0")/.."
version=$(sed -n 's/.*"version": *"\([^"]*\)".*/\1/p' manifest.json)
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/streamlet-lite" dist
cp manifest.json background.js content.js offscreen.html offscreen.js title.js \
   popup.html popup.css popup.js README.md LICENSE PRIVACY.md CHANGELOG.md \
   "$stage/streamlet-lite/"
cp -R engine icons vendor "$stage/streamlet-lite/"
find "$stage" -name .DS_Store -delete
rm -f dist/streamlet-lite.zip
(cd "$stage" && COPYFILE_DISABLE=1 zip -qrX "$OLDPWD/dist/streamlet-lite.zip" streamlet-lite)
echo "dist/streamlet-lite.zip (version $version)"
