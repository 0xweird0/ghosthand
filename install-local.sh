#!/usr/bin/env bash
# Install Ghosthand into a Chromium-family browser as a regular (packed)
# extension, using the External Extensions mechanism — no Developer mode.
#
#   bash install-local.sh                 # ~/.config/chromium
#   bash install-local.sh ~/.config/google-chrome
#
# Restart the browser afterwards; external extensions are read at startup.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
ID="hpkbdojanpoobdodgdkpgpingnomjjii"
VER="$(python3 -c "import json;print(json.load(open('$ROOT/extension/manifest.json'))['version'])")"
CRX="$ROOT/dist/ghosthand-$VER.crx"

UDD="${1:-$HOME/.config/chromium}"
UDD="${UDD/#\~/$HOME}"

if [ ! -f "$CRX" ]; then
  echo "▸ no crx for v$VER — building"
  bash "$ROOT/build.sh" >/dev/null
fi

[ -f "$CRX" ] || { echo "!! $CRX missing after build" >&2; exit 1; }
[ -d "$UDD" ] || { echo "!! no such profile dir: $UDD" >&2; exit 1; }

EXT_DIR="$UDD/External Extensions"
mkdir -p "$EXT_DIR"
printf '{\n  "external_crx": "%s",\n  "external_version": "%s"\n}\n' "$CRX" "$VER" > "$EXT_DIR/$ID.json"

echo "▸ wrote $EXT_DIR/$ID.json"
echo "   crx: $CRX"
echo "   id:  $ID"
echo
echo "Restart the browser to load it, then open the extension options and paste"
echo "the bridge token from ~/.config/ghosthand/config.json."
