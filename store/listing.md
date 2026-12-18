# Chrome Web Store submission

Everything needed to upload is in `dist/`.

## Files

| File | Use |
|---|---|
| `dist/ghosthand-<version>.zip` | **Upload this** to the Chrome Web Store developer dashboard |
| `dist/ghosthand-<version>.crx` | Local/enterprise install (external extension mechanism) |
| `keys/ghosthand.pem` | **Private key — never publish.** Required to sign future updates with the same extension ID |
| `store/screenshots/` | 1280×800 listing screenshots |

Extension ID (fixed by the key): `hpkbdojanpoobdodgdkpgpingnomjjii`

## Listing copy

**Name:** Ghosthand

**Short description (132 char max):**
> A visible virtual cursor and DOM reader that lets your own local agent inspect pages and drive them with trusted input.

**Detailed description:**

> Ghosthand gives a local automation agent eyes and a hand on your browser.
>
> The agent reads a compact, ref-addressable outline of the page instead of raw HTML, then acts through a cursor you can see: it glides to the target, rings the element, and clicks or types through the browser's real input pipeline.
>
> **Why it exists**
> Browser automation usually fails on modern sites — synthetic DOM events get ignored by canvas apps, `isTrusted` checks, and framework-controlled inputs. Ghosthand drives input over the DevTools protocol, so clicks and keystrokes are indistinguishable from a real user's.
>
> **How it works**
> The extension connects only to a bridge you run on your own machine (default `ws://127.0.0.1:8765`), authenticating with a token you set. Nothing is sent to any third-party server. There is no account, no telemetry, and no remote endpoint of any kind.
>
> **You stay in control**
> The cursor is visible at all times while the agent works. Actions can be stopped by closing the tab or disconnecting the bridge.

**Category:** Developer Tools
**Language:** English

## Permission justifications (required by the dashboard)

| Permission | Justification |
|---|---|
| `host_permissions: <all_urls>` | The agent must read and act on whichever page the user points it at; the URL is not known in advance. |
| `tabs` | Enumerate tabs, open a tab for the agent, and report the current URL/title. |
| `scripting` | Inject the content script into tabs that were already open when the extension loaded. |
| `activeTab` | Minimal access when the user explicitly invokes the extension. |
| `storage` | Persist the bridge URL and token locally. |
| `alarms` | Keep the service worker's bridge connection alive between actions. |
| `debugger` | Dispatch trusted mouse/keyboard input and read page state via the DevTools protocol. This is the core mechanism: synthetic DOM events are ignored by many sites. |

**Remote code:** none. All code ships in the package.
**Data collection:** none. No analytics, no network calls except the user's own localhost bridge.

## Single purpose statement

> Provide a local agent with a visible cursor and a readable model of the current page so it can perform actions the user requests.

## Privacy policy text

> Ghosthand does not collect, transmit, or sell any data. It communicates exclusively with a bridge process the user runs on their own computer over `127.0.0.1`, authenticated by a token stored locally. Page content is read on demand to answer the user's request and is never sent anywhere else. No analytics or telemetry are included.

## Review notes

The reviewer needs a bridge to exercise the extension. Without one it loads, opens
its options page, and shows "Disconnected" — that is expected. To test end to end:

```sh
cd bridge && npm install && node server.mjs   # prints a token
```

Then paste the token into the extension options. A local test page is in
`test/e2e.mjs`; any page works.
