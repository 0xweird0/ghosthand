<div align="center">

<img src="docs/logo.png" alt="Ghosthand logo: a glowing cursor with motion trails" width="120">

# Ghosthand

**Give your AI agent eyes and a visible hand in your browser.**

Works in **Chrome** (through a small extension) and **Firefox** (built in, no extension),
both through one local MCP bridge. Any agent that speaks MCP can read a page as compact
text, then click, type, drag and draw on it with a cursor you can watch.

[![License: MIT](https://img.shields.io/badge/license-MIT-3b82f6.svg)](LICENSE)
![Chrome: Manifest V3](https://img.shields.io/badge/Chrome-Manifest%20V3-0f172a.svg)
![Firefox: WebDriver BiDi](https://img.shields.io/badge/Firefox-WebDriver%20BiDi-ff7139.svg)
![MCP](https://img.shields.io/badge/MCP-stdio-d97757.svg)
![Local only](https://img.shields.io/badge/runs-100%25%20local-22c55e.svg)

[Install](#install) · [Firefox](#firefox) · [Benchmark](#benchmark) · [Demos](#demos) · [Tools](#tools) · [How it works](#how-it-works) · [Safety](#safety-first)

![Claude Code with Claude Haiku plays six opening moves against a chess.com bot, reading the board and dragging pieces with a visible cursor](docs/demo-chess.gif)

<sub>Claude Haiku plays a chess.com bot in a real browser: it reads the board and drags the pieces itself.<br>
A real Claude Code session. The terminal is redrawn from the session and idle time is cut.</sub>

</div>

## Features

| | |
|---|---|
| 👀 **Readable pages** | The agent gets a short outline with element refs, like `[14] button "Sign In"`, instead of raw HTML. An interactive-only mode cuts it down further. |
| 🖱️ **A cursor you can watch** | Every action glides a visible cursor to its target and rings it first, so you always see what the agent is doing. |
| ✅ **Real, trusted input** | Clicks, keys and typing go through the DevTools protocol in Chrome and WebDriver BiDi in Firefox, so they work on canvas apps, React forms and sites that ignore fake events. |
| 🦊 **Chrome and Firefox** | One MCP server drives both at the same time. Firefox needs no extension: start it with remote control on and the bridge connects by itself. |
| ✏️ **Drag and draw** | Drag pieces, sliders and items, or draw strokes on a canvas, with `drag`. Click anywhere by coordinates when there's no element to point at. |
| 🧩 **Works with any MCP agent** | Claude Code, OpenCode, or any client that runs MCP servers over stdio. Several sessions can share one browser. |
| 🔒 **Local only** | Everything stays on your machine: the extension talks only to the local bridge, protected by a token, and Firefox only to 127.0.0.1. No account, no telemetry, no cloud. |
| 🙈 **Masks secrets** | Password, one-time code and card fields are masked in page snapshots. |
| 📸 **Screenshots and JS** | Capture the tab as an image, or run JavaScript in the page when the outline isn't enough. |

## Safety first

A connected agent can read and control **every site you are logged into** in that
browser, and the `eval` tool runs any JavaScript in the page.

- Use a **separate browser profile** without your email, banking or other important accounts.
- Web pages can contain text written to trick an agent (prompt injection). Watch what it
  does and require approval for sensitive actions in your agent.
- The bridge only gives its token to the Ghosthand extension itself (recognised by its
  extension id, which web pages can't fake). Keep the token in
  `~/.config/ghosthand/config.json` private: any local program that has it can send commands.
- Firefox's remote-control port has no token: while Firefox runs with it on, any local
  program can control that Firefox. Start it that way only when you need the agent.
- Ghosthand itself sends nothing to a third party, but **your agent may send page content
  and screenshots to its model provider**.
- Password, one-time code, card number and card security code fields are masked in
  snapshots when the page marks them up correctly. They are not protected from `eval`,
  and anything visible on screen can appear in screenshots.

To stop it, disable the extension at `chrome://extensions`, quit the remote-controlled
Firefox, or stop the bridge.

## Requirements

- Chromium, Chrome or another Chromium-based browser, version 121 or later,
  or Firefox 128 or later (see [Firefox](#firefox))
- A current version of Node.js, with npm
- An agent that supports MCP over stdio

Developed on Linux. Other systems are untested.

## Install

Three steps: get the code, add the MCP server to your agent, then connect a browser.
There is no token to copy; the extension pairs with the bridge by itself.

**1. Get the code**

```sh
git clone https://github.com/0xweird0/ghosthand.git
cd ghosthand/bridge && npm install
```

**2. Add the MCP server to your agent**

Use the absolute path to `bridge/server.mjs`; your agent starts the bridge itself.

<details open>
<summary><b>Claude Code</b></summary>

```sh
claude mcp add ghosthand -- node /path/to/ghosthand/bridge/server.mjs
```

</details>

<details>
<summary><b>OpenCode</b></summary>

OpenCode adds MCP servers with a command too, like Claude Code:

```sh
opencode mcp add --global ghosthand -- node /path/to/ghosthand/bridge/server.mjs
```

`--global` makes it available in every project; leave it out to add it to the current
project only. Check it with `opencode mcp list`.

Older OpenCode versions without `opencode mcp add`, or if you want longer startup
timeouts, can add it to `~/.config/opencode/opencode.json` instead:

```json
{
  "mcp": {
    "servers": {
      "ghosthand": {
        "type": "local",
        "command": ["node", "/path/to/ghosthand/bridge/server.mjs"],
        "codemode": false,
        "timeout": { "startup": 20000, "catalog": 20000 }
      }
    }
  }
}
```

</details>

<details>
<summary><b>Other MCP clients</b></summary>

Many clients use this format:

```json
{
  "mcpServers": {
    "ghosthand": {
      "command": "node",
      "args": ["/path/to/ghosthand/bridge/server.mjs"]
    }
  }
}
```

</details>

**3. Connect a browser**

- **Chrome**, Edge, Brave or another Chromium browser: download `ghosthand-<version>.zip`
  from the [latest release](https://github.com/0xweird0/ghosthand/releases/latest) and
  unzip it. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**
  and pick the unzipped folder.
- **Firefox**: no extension needed, see [Firefox](#firefox).

**4. Try it**

Start your agent. The extension popup should say **Connected to bridge**. Then ask:

> Use ghosthand to open example.com and tell me what's on the page.

## Firefox

Firefox doesn't let extensions send trusted input, so in Firefox the bridge drives the
browser directly over [WebDriver BiDi](https://w3c.github.io/webdriver-bidi/), Firefox's
built-in remote control. No extension is needed and the tools are the same.

**1. Start Firefox with remote control on.** Quit Firefox first, then:

```sh
mkdir -p ~/.ghosthand-ff
firefox --remote-debugging-port=9222 --profile ~/.ghosthand-ff   # a separate profile (recommended)
```

Leave out `--profile` to use your normal profile. From a checkout, `tools/firefox.sh`
does the same and checks that Firefox came up.

**2. That's it.** The same Ghosthand MCP server drives Chrome and Firefox together, and
it connects to Firefox by itself when Firefox starts. `status` shows both browsers:

```
chrome: extension connected (v0.7.0)
firefox: connected (Firefox 140, WebDriver BiDi on 127.0.0.1:9222)
```

`tabs` lists the tabs of both. Firefox tab ids start with `f` (`f3`), and passing a tab id
to any tool works in that tab's browser. Calls without a tab id go to the browser used
last; to open a tab in a specific one, use `tabs` with `action: "new"` and
`browser: "firefox"`. The starting default is Chrome; change it with `"browser": "firefox"`
in `~/.config/ghosthand/config.json`. If only one browser is running, everything goes there.

Differences from Chrome:

- **No token.** Firefox's remote-control port has no password: while it is on, any program
  on this computer can control that Firefox. It only listens on 127.0.0.1. Use a separate
  profile, and start Firefox normally when you don't need the agent.
- Firefox shows a striped address bar and a robot icon while it is remote-controlled, and
  sets `navigator.webdriver`, so sites can tell.
- Only one remote-control client at a time: close other WebDriver tools first.
- Firefox runs with its remote-control port on 9222. Change it with `"firefoxPort"` in
  `config.json` (and `GHOSTHAND_FIREFOX_PORT` for `tools/firefox.sh`).
- Snapshots of very large pages are slower (about 70 ms instead of 20 ms for 4,000
  elements), because Firefox's sandbox for injected code adds overhead to every DOM access.
- The cursor speed comes from `"speed"` in `config.json` (`normal`, `fast` or `instant`).
- Clicks and drags bring a background tab to the front, as in Chrome, but screenshots
  of background tabs work without switching to them.

## Demos

**Getting past dark patterns.** On a fictional airline site, Claude gets past a cookie wall
and a fake "prices are changing" pop-up, then unticks €64 of pre-selected extras, so the
total drops from €253 to €189.

![Claude Code books the cheapest flight on a fictional airline site, getting past a cookie wall and a fake "prices are changing" pop-up, and unticks two pre-selected extras so the total drops from €253 to €189](docs/demo-trap.gif)

**Drawing on a canvas.** The canvas ignores synthetic events, so this only works because
Ghosthand sends real mouse input. Claude plans the strokes and draws them with `drag`.

![Claude Code draws a waving ghost on a canvas drawing app and signs it "Claude"](docs/demo-draw.gif)

**Finding a deal on Google.** Recorded in a real browser: Claude types the search, opens
Shopping, turns on "On sale", compares the offers and picks one.

![Claude Code searches Google for laptops, filters Shopping results to items on sale, and recommends a discounted laptop](docs/demo-google.gif)

**How the chess demo works.** Ghosthand's page outline can't see chess.com's board, since
the pieces are unlabelled elements. So Claude reads the position with `eval` and moves
pieces with `drag`, using the same real mouse input a person would.

### With OpenCode

The same setup works with [OpenCode](https://opencode.ai), here with its free
`deepseek-v4.1-flash-free` model.

<table><tr>
<td width="50%"><b>Drawing</b><br><img src="docs/demo-draw-opencode.gif" alt="OpenCode draws a waving ghost on a canvas and signs it Claude"></td>
<td width="50%"><b>Chess</b><br><img src="docs/demo-chess-opencode.gif" alt="OpenCode plays six opening moves against a chess.com bot"></td>
</tr></table>

All demos are real agent sessions with idle time cut, and the drawing one is played at 2×.
The terminals are redrawn from each session. The booking and drawing sites are fictional;
the chess and Google demos ran on the real sites in a real browser, cropped so no account
details show.

## Tools

| Tool | What it does |
|---|---|
| `status` | Show the bridge and extension connection state and versions |
| `tabs` | List, open, activate or close tabs |
| `navigate` | Go to a URL and wait for it to load |
| `snapshot` | Read the page as a text tree with refs (`mode`, `viewportOnly`, `rects` for positions) |
| `click` | Glide the cursor to an element, or to `x`/`y` coordinates, and click; says what it hit |
| `drag` | Press, move and release: move pieces, drag sliders, draw on a canvas |
| `type` | Fill a field, with optional submit |
| `upload` | Put local files into a file input, as if picked in the file dialog |
| `key` | Press a key or combo: `Enter`, `Control+a`, `Shift+Tab`, `F5`, … |
| `hover` | Reveal menus and tooltips |
| `scroll` | Scroll the page or an element |
| `screenshot` | Capture the tab as an inline image and a saved file |
| `eval` | Run JavaScript in the page |
| `wait_for` | Wait for text (page or form fields) or a selector |
| `highlight` | Point at an element without clicking |

`click`, `drag`, `type`, `hover` and `scroll` accept `speed: "normal" | "fast" | "instant"`.
The default comes from the extension options.

## Benchmark

Against other browser MCP servers on the same pages, driven over MCP like an agent does
([full results and method](docs/benchmark.md), [script](tools/bench/compare.mjs)):

| | Ghosthand | Playwright MCP | Chrome DevTools MCP |
|---|---|---|---|
| Read Wikipedia's "Chess" article (tokens) | **75k** | 168k | 144k |
| Read a GitHub repo page (tokens) | **11k** | 22k | 30k |
| Reply to a click (tokens) | **8** | 60 | 9 |
| Click (ms) | **40** | 609 | 282 |
| Type (ms) | **8** | 54 | 313 |
| Sees closed shadow DOM | ✓ | ✗ | ✓ |
| Names icon-only buttons | ✓ | ✗ | ✗ |

All three see iframes (cross-origin too) and send trusted clicks. Ghosthand ran with its
cursor speed set to `instant`; the default glide adds a few hundred milliseconds.

## Glama listing

Ghosthand is listed on [Glama](https://glama.ai/mcp/servers/0xweird0/ghosthand). There you can:

- browse the server's tools and check its quality score
- test the server online with the [MCP Inspector](https://glama.ai/mcp/inspector)

The online test starts the bridge only. The tools need a browser, so they do their real
work after you install the extension or start Firefox as described above.

[![Ghosthand MCP server – quality and maintenance score on Glama](https://glama.ai/mcp/servers/0xweird0/ghosthand/badges/card.svg)](https://glama.ai/mcp/servers/0xweird0/ghosthand)

## How it works

```
agent ──MCP/stdio──> bridge ─┬─ ws://127.0.0.1:8765 ──> Chrome: service worker ──> content script
                             │                                                     ├─ snapshot()
                             │                                                     ├─ cursor glide + click
                             │                                                     └─ type / key / scroll
                             └─ WebDriver BiDi (127.0.0.1:9222) ──> Firefox: the same content script
                                                                   in a private sandbox
```

- **Reading:** the content script turns the visible DOM into a compact tree, shadow DOM
  included. Iframes, cross-origin ones too, are expanded under their iframe line with
  refs like `123:4`. `mode: "interactive"` returns only actionable elements and headings,
  and `viewportOnly: true` skips off-screen content.
- **Cursor:** an SVG arrow in a shadow root that ignores pointer events, so it never
  blocks the page.
- **Firefox:** the bridge connects to Firefox over WebDriver BiDi and injects the same
  content script into a private sandbox in every frame; input goes through BiDi input actions.
- **Input:** sent through `chrome.debugger` in Chrome. If the debugger can't attach, Ghosthand falls
  back to synthetic DOM events and reports `trusted: false`. Before a trusted click it
  checks what is actually on top at that point: if a banner or modal covers the target,
  it errors and names the covering element's ref instead of clicking the wrong thing.

The architecture was informed by studying the Claude for Chrome extension. This is an
independent implementation with no code copied, and it is not affiliated with Anthropic.

## Limits

- Refs belong to one page load. Take a new snapshot after navigating.
- Chrome and Firefox both hold back trusted mouse input for background tabs, so a click
  or drag brings its tab to the front first. Reading, typing and keys work in the
  background. Screenshots do too in Firefox; in Chrome they bring the tab forward.
- Browser pages such as `chrome://`, `about:` and the browsers' add-on stores can't be
  read or controlled.
- Screenshots are saved in the system temp folder under `ghosthand/shots` (newest 40, up to 6 hours).
- Several agent sessions can share one browser. The first bridge owns the port and the
  others relay through it.

## Troubleshooting

| Popup says | Try |
|---|---|
| Waiting for the bridge | Start your agent (it starts the bridge), or run `node server.mjs` in `bridge/` |
| Bridge rejected the token | Only happens with a rebuilt extension that has a different id: paste the token from `~/.config/ghosthand/config.json` in its options |
| Another copy is already connected | Disable the duplicate extension or close the other browser |

| `status` says (Firefox) | Try |
|---|---|
| firefox: not running | Quit Firefox and start it with `tools/firefox.sh` |
| another WebDriver client already controls this Firefox | Close other automation tools (Selenium, Puppeteer, Playwright), then restart Firefox |
| Pages don't load (proxy error) | Firefox uses your system proxy; check it, or set a direct connection in that profile |

## Development

See [DEVELOPMENT.md](DEVELOPMENT.md) for the project layout, tests, builds and releases.

## License

[MIT](LICENSE) © [0xweird0](https://github.com/0xweird0)
