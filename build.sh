#!/usr/bin/env bash
# Build Ghosthand: icons -> packed .crx -> store .zip
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"

CHROME="$(command -v chromium || command -v chromium-browser || echo /usr/lib/chromium/chromium)"
VER="$(python3 -c "import json;print(json.load(open('extension/manifest.json'))['version'])")"
ID="hpkbdojanpoobdodgdkpgpingnomjjii"

echo "▸ icons"
python3 tools/gen-icons.py extension/icons store/icon-512.png >/dev/null

echo "▸ packing crx (v$VER)"
rm -f dist/*.crx dist/*.zip extension.crx
mkdir -p dist
"$CHROME" --pack-extension="$ROOT/extension" \
          --pack-extension-key="$ROOT/keys/ghosthand.pem" \
          --no-message-box >/dev/null 2>&1 || true
mv -f extension.crx "dist/ghosthand-$VER.crx"

echo "▸ zip for Web Store"
(cd extension && zip -qr "../dist/ghosthand-$VER.zip" . -x '*.DS_Store' '*__pycache__*')

echo "▸ done"
ls -lh dist/ | tail -n +2
echo "   extension id: $ID"
echo "   unpacked dir: $ROOT/extension"
