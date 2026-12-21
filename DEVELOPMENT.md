# Development

For installing and using Ghosthand, see the [README](README.md).

## Layout

```
extension/          MV3 extension
  manifest.json
  background.js     service worker: WebSocket client, tab/frame routing, CDP input
  content/agent.js  DOM snapshot with refs, shadow-DOM cursor, action executor
                    (also injected into Firefox by the Firefox backend)
  popup.html/js     toolbar popup: status, Settings, GitHub
  options.html/js   bridge URL + token, cursor speed, live status
bridge/server.mjs   MCP server over stdio, tool table, primary/peer relay (only dependency: ws)
bridge/backends/
  chrome.mjs        the extension's WebSocket connection
  firefox.mjs       drives Firefox over WebDriver BiDi (--browser=firefox)
tools/firefox.sh    starts Firefox with remote control on
test/e2e.mjs        end-to-end tests
tools/bench/        head-to-head benchmark against other browser MCP servers (compare.mjs)
tools/social-preview.py  renders docs/social-preview.png (GitHub's link preview image)
tools/gen-icons.py  icon renderer
tools/demo/         README demo recorders (record-site.mjs, record-chess.mjs) and compose.py
store/              Chrome Web Store listing copy and icon
```

## Testing

```sh
(cd bridge && npm install)   # first time only
node test/e2e.mjs
```

Serves a fixture site, starts a throwaway headless Chromium with `extension/`
loaded and a bridge on port 8799, pairs them, and drives every tool over MCP
(snapshot modes, trusted click/type/keys, redirects, wait_for, screenshots,
peer bridges). Prints timings and snapshot sizes. Doesn't touch your real
browser or the bridge on 8765. `--ext=DIR --bridge=FILE` benchmarks another copy.

`node test/e2e.mjs --browser=firefox` runs the same checks against a throwaway
headless Firefox profile through the Firefox backend. The Chrome run also starts a
headless Firefox and checks that one bridge drives both (`--no-firefox` skips that).
Both runs must pass before a release.

## README demos

```sh
node tools/demo/record-site.mjs trap                          # docs/demo-trap.gif
node tools/demo/record-site.mjs draw                          # docs/demo-draw.gif
node tools/demo/record-chess.mjs 6                            # docs/demo-chess.gif
AGENT=opencode node tools/demo/record-site.mjs cancel         # docs/demo-cancel-opencode.gif
AGENT=opencode SPEED=2 node tools/demo/record-site.mjs draw   # docs/demo-draw-opencode.gif
AGENT=opencode node tools/demo/record-chess.mjs 6             # docs/demo-chess-opencode.gif
node tools/demo/record-tab.mjs google                         # docs/demo-google.gif
HEADED=1 node tools/demo/record-site.mjs search               # docs/demo-search.gif (you solve the check)
```

Each runs a real agent session: `claude -p` by default, or `opencode run` with
`AGENT=opencode`. `MODEL` picks the model and `SPEED` the GIF playback speed. The agent
gets only a Ghosthand server, none of your settings, plugins, hooks or memory, and its
shell, file and web tools are turned off. OpenCode gets a private config folder for the
run. It uses your login and a little usage, and each run turns out differently.

- `record-site.mjs` serves a fictional site from `tools/demo/scenes.mjs` (`trap`,
  `cancel`, `draw`) to a throwaway headless Chromium profile and records it with the
  DevTools screencast.
- `record-chess.mjs` uses **your own browser**: start a fresh game on a chess.com
  "Play Bots" tab, keep that tab visible, and run it. It captures only that tab with
  Ghosthand screenshots and crops to the bot's bar, the board and the move list, leaving
  out your own player bar. Check the result before publishing, since chess.com's layout varies.
- `record-tab.mjs google` also uses **your own browser**, in a new tab that it closes
  afterwards. It records only that tab, crops to the results column, and refuses to write
  the GIF if your country, city or an IP address shows on screen or in what the agent writes.
- `tools/demo/agents.mjs` runs Claude Code or OpenCode and turns their output into events.
- `tools/demo/compose.py` draws the terminal in that agent's style, frames both windows
  and writes the GIF. Needs Python with Pillow.

## Debugging

Service worker state: `chrome://extensions` → Ghosthand → *service worker* link.
Bridge log goes to stderr. `__gcDebug()` in the SW console returns socket state,
backoff, and last error.

## Signing key

`manifest.json` carries a public `key`, which pins the extension ID to
`hpkbdojanpoobdodgdkpgpingnomjjii`. The matching private key, `keys/ghosthand.pem`, is
not in the repo. **Never publish or commit it.** Only the maintainer can build a `.crx`
with this ID, and updates must be signed with the same key.

Forks should use **Load unpacked**, or use their own key and replace `key` in
`manifest.json` and the ID in `build.sh` and `install-local.sh`.

## Build & package

```sh
pip install pillow          # needed by the icon renderer
bash build.sh
```

Renders icons from `tools/gen-icons.py`, packs `extension/` into
`dist/ghosthand-<ver>.crx` with `keys/ghosthand.pem`, and zips the same tree
to `dist/ghosthand-<ver>.zip` for the Web Store.

| Path | Purpose |
|---|---|
| `dist/*.zip` | upload to the Chrome Web Store dashboard |
| `dist/*.crx` | local / enterprise install via External Extensions |
| `keys/ghosthand.pem` | **private** — signs updates; never publish or commit |
| `keys/pub.der`, `keys/pub.b64` | public key, embedded in the manifest as `key` |
| `store/listing.md` | listing copy, permission justifications, privacy policy |
| `store/screenshots/` | 1280×800 listing images (add your own) |

**Updates.** Chromium won't swap in a new version while the old one is running,
and the open bridge socket keeps the service worker alive, so since 0.3.1 the
extension listens for `chrome.runtime.onUpdateAvailable` and reloads itself as
soon as no command is in flight. Versions older than 0.3.1 lack this: restart the
browser (or toggle the extension off/on on `chrome://extensions`) to apply a
staged update.

Bump `version` in `extension/manifest.json` before each upload; the store
rejects a re-upload with an unchanged version.

Also needs Python 3, `zip` and Chromium.

**npm (not published yet).** `bridge/package.json` is set up as `ghosthand-mcp`
(files list, `bin`, a `prepack` that copies `extension/content/agent.js` into
`bridge/page/` for the Firefox backend), and a packed install was smoke-tested. Publishing
needs an npm account with 2FA; once it is published, the README install can switch to
`npx -y ghosthand-mcp`.

**Benchmark.** `node tools/bench/compare.mjs` drives Ghosthand, Playwright MCP,
Chrome DevTools MCP and Mozilla Firefox MCP on the same pages (competitors run
from npm). Mozilla's server needs Firefox 153+: pass `--firefox=/path/to/firefox`.
Update `docs/benchmark.md` and the README table from its output.

## Install the packed build locally

```sh
bash install-local.sh                          # ~/.config/chromium
bash install-local.sh ~/.config/google-chrome  # another profile folder
```

This adds an External Extensions entry pointing at `dist/ghosthand-<version>.crx`.
Restart the browser to load it without Developer mode.
