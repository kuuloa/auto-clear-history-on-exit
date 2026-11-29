#!/usr/bin/env bash
set -euo pipefail

root_dir="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root_dir"

version="$(jq -r '.version' manifest.json)"
archive="dist/auto-clear-history-${version}.zip"

mkdir -p dist
rm -f "$archive"
zip -X -q -r "$archive" \
  manifest.json \
  background.js \
  cleanup-core.js \
  popup.html \
  popup.js \
  review.html \
  review.js \
  _locales \
  icons \
  -x '*/.DS_Store'

unzip -tq "$archive"
printf '%s\n' "$archive"
