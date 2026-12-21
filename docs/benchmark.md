# Benchmark: Ghosthand vs other browser MCP servers

Every server was driven over MCP/stdio the way an agent drives it, on the same pages, by
[`tools/bench/compare.mjs`](../tools/bench/compare.mjs). Run it yourself:

```sh
node tools/bench/compare.mjs              # all servers, 5 runs each
node tools/bench/compare.mjs --no-web     # local test pages only
```

## Results (2026-12-21)

| | Ghosthand (Chrome) | Ghosthand (Firefox) | Playwright MCP | Chrome DevTools MCP | Mozilla Firefox MCP |
|---|---|---|---|---|---|
| Read: form page (tokens) | 36 | 36 | 77 | 52 | 41 |
| Read: 150-card page (tokens) | 8139 | 8139 | 13148 | 10546 | 5046 (partial) |
| Read: 150-card page, interactive only (tokens) | 3119 | 3119 | — | — | — |
| Read: Wikipedia "Chess" (tokens) | 75358 | 75358 | 168163 | 144019 | 7910 (partial) |
| Read: GitHub repo page (tokens) | 11481 | 11481 | 22214 | 29943 | 682 |
| Navigate response (tokens, form page) | 17 | 15 | 88 | 63 | 8 |
| Click response (tokens) | 8 | 8 | 60 | 9 | 3 |
| Type response (tokens) | 7 | 7 | 25 | 9 | 3 |
| Read: 150-card page (ms) | 41 | 126 | 118 | 202 | 386 |
| Read: Wikipedia (ms) | 220 | 425 | 1024 | 1468 | 451 |
| Click (ms) | 40 | 52 | 609 | 282 | 50 |
| Type (ms) | 8 | 17 | 54 | 313 | 72 |
| Click + type really worked (trusted) | ✓ | ✓ | ✓ | ✓ | ✓ |
| Read sees same-origin iframe | ✓ | ✓ | ✓ | ✓ | ✓ |
| Read sees cross-origin iframe | ✓ | ✓ | ✓ | ✓ | ✗ |
| Read sees open shadow DOM | ✓ | ✓ | ✓ | ✓ | ✓ |
| Read sees closed shadow DOM | ✓ | ✓ | ✗ | ✓ | ✗ |
| Read sees icon button names | ✓ | ✓ | ✗ | ✗ | ✗ |

5 runs per measurement, medians. Tokens are estimated as characters / 4.
**(partial)**: the server left part of the page out even when asked for all of it.

**Versions:** Ghosthand 0.6.0 · Playwright MCP 0.0.88 · Chrome DevTools MCP 1.17.0 ·
Mozilla Firefox MCP 0.11.2 · Chromium 150 · Firefox 162.0.1 · Linux, one machine.

## What each row means

- **Read** is each server's page-reading tool (`snapshot`, `browser_snapshot`, `take_snapshot`)
  and its token count is the whole response the agent receives.
- **Navigate / Click / Type response** is the size of the reply to that action. Some servers
  send a page snapshot back with every action; Ghosthand replies with one line.
- **Click + type really worked** types into a field and clicks Submit, then checks in the
  page that the form was submitted and the click event was trusted (`isTrusted`).
- **Read sees …** comes from a test page with a same-origin and a cross-origin iframe, open
  and closed shadow DOM, and two icon-only buttons (an SVG sprite and an icon-font class).

## Notes, to keep it fair

- All browsers run headless with a fresh profile and a direct connection (no proxy).
- Ghosthand's cursor speed was set to `instant`. At the default `normal` speed the cursor
  glides to each target first, which adds a few hundred milliseconds by design.
- Ghosthand's reads asked for the whole page (`maxNodes: 100000`). By default it stops at
  1,200 nodes and says so in its reply, which keeps a huge page like Wikipedia's "Chess"
  article (75k tokens in full) affordable.
- Mozilla Firefox MCP caps its snapshot and shortens long text, even with `maxLines: 100000`,
  so its read sizes cover less of the page and aren't comparable. Its GitHub read is also
  much smaller than the others'; we didn't check what it leaves out.
- Playwright MCP's click reply links to a snapshot file instead of including the snapshot.
- Wikipedia and GitHub change over time, so their numbers drift between runs. Timings vary
  with machine load: compare servers within one run.
