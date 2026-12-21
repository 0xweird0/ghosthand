#!/usr/bin/env bash
# Start Firefox with WebDriver BiDi on, so the Ghosthand bridge can drive it
# (bridge: node server.mjs --browser=firefox).
#
#   tools/firefox.sh                     your normal Firefox profile
#   tools/firefox.sh --profile DIR       a separate profile (created if missing)
#   tools/firefox.sh --headless          no window (testing)
#   GHOSTHAND_FIREFOX_PORT=9333 tools/firefox.sh
#
# The debugging port has no password: while Firefox runs like this, any
# program on this computer can control it. It only listens on 127.0.0.1.
set -euo pipefail

PORT="${GHOSTHAND_FIREFOX_PORT:-9222}"
FIREFOX="${FIREFOX:-$(command -v firefox || command -v firefox-esr || true)}"
args=()
while [ $# -gt 0 ]; do
  case "$1" in
    --profile) mkdir -p "$2"; args+=(--profile "$2"); shift 2 ;;
    --headless) args+=(--headless); shift ;;
    *) args+=("$1"); shift ;;
  esac
done

if [ -z "$FIREFOX" ]; then echo "firefox not found (set FIREFOX=/path/to/firefox)" >&2; exit 1; fi

if (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null; then
  echo "port $PORT is already in use — Firefox may already be running with remote control on" >&2
  exit 1
fi
# Starting Firefox while it already runs on the same profile only opens a
# window in the running copy, without remote control.
if [ "${#args[@]}" -eq 0 ] || [[ ! " ${args[*]} " =~ " --profile " ]]; then
  if pgrep -x firefox >/dev/null || pgrep -x firefox-esr >/dev/null || pgrep -f 'firefox-esr/firefox' >/dev/null; then
    echo "Firefox is already running without remote control. Quit it first (or use --profile DIR)." >&2
    exit 1
  fi
fi

"$FIREFOX" --remote-debugging-port="$PORT" --remote-allow-hosts=127.0.0.1,localhost "${args[@]}" >/dev/null 2>&1 &
for _ in $(seq 1 100); do
  if (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null; then
    echo "Firefox is ready for Ghosthand on 127.0.0.1:$PORT (pid $!)"
    exit 0
  fi
  sleep 0.1
done
echo "Firefox started but port $PORT did not open" >&2
exit 1
