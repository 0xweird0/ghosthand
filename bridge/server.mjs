#!/usr/bin/env node
/*
 * Ghosthand bridge.
 *
 * Two sides:
 *   • MCP server over stdio — the agent (Claude Code, OpenCode, …) connects here.
 *   • The browsers: the Chrome extension, which connects to this bridge's
 *     WebSocket server (127.0.0.1), and Firefox over WebDriver BiDi when it
 *     runs with remote control on. Both at once; see backends/.
 *
 * Zero runtime deps except `ws`. All logging goes to stderr; stdout carries
 * only JSON-RPC, because that is the MCP transport.
 */

import WebSocket, { WebSocketServer } from 'ws';
import { createServer } from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';

// ─────────────────────────────────────────────────────────────── config ──
const CONFIG_DIR = join(homedir(), '.config', 'ghosthand');
const CONFIG_PATH = join(CONFIG_DIR, 'config.json');
const LEGACY_CONFIG_PATH = join(homedir(), '.config', 'ghostcursor', 'config.json'); // pre-rename
const SHOT_DIR = join(tmpdir(), 'ghosthand', 'shots');
const VERSION = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'package.json'), 'utf8')).version;

const argv = process.argv.slice(2);
const argValue = (name) => (argv.find((a) => a.startsWith(`--${name}=`)) || '').split('=')[1];
const argPort = Number(argValue('port')) || null;
const argBrowser = argValue('browser') || null;
const argFirefoxPort = Number(argValue('firefox-port')) || null;
const printToken = argv.includes('--print-token');

function loadConfig() {
  mkdirSync(CONFIG_DIR, { recursive: true });
  mkdirSync(SHOT_DIR, { recursive: true });
  let cfg = {};
  // First run after the rename: keep the existing token so the extension stays paired.
  const src = existsSync(CONFIG_PATH) ? CONFIG_PATH : existsSync(LEGACY_CONFIG_PATH) ? LEGACY_CONFIG_PATH : null;
  if (src) {
    try { cfg = JSON.parse(readFileSync(src, 'utf8')); } catch { cfg = {}; }
    if (src === LEGACY_CONFIG_PATH && cfg.token) writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  }
  let dirty = false;
  if (!cfg.token) { cfg.token = randomUUID().replace(/-/g, ''); dirty = true; }
  if (!cfg.port) { cfg.port = 8765; dirty = true; }
  if (dirty) writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), { mode: 0o600 });
  return cfg;
}

const config = loadConfig();
const TOKEN = config.token;

const log = (...a) => process.stderr.write('[bridge] ' + a.join(' ') + '\n');

if (printToken) {
  process.stdout.write(TOKEN + '\n');
  process.exit(0);
}

// ─────────────────────────────────────────────────────────── browsers ──
// The bridge drives Chrome (through the extension, which connects to us) and
// Firefox (over WebDriver BiDi, when it runs with remote control on) at the
// same time. Firefox tab ids carry an "f" prefix ("f3") so the two can't
// clash; a tabId picks its browser. Without one, a session uses the browser
// it used last, starting with the default (--browser= or "browser" in
// config.json), or whichever one is connected if that one isn't.
const DEFAULT_BROWSER = argBrowser || config.browser || 'chrome';
if (!['chrome', 'firefox'].includes(DEFAULT_BROWSER)) { log(`unknown browser "${DEFAULT_BROWSER}" — use chrome or firefox`); process.exit(2); }
const PORT = argPort || config.port;
const FIREFOX_PORT = argFirefoxPort || config.firefoxPort || 9222;

const backends = {
  chrome: (await import('./backends/chrome.mjs')).createChromeBackend({ log, version: VERSION, port: PORT }),
  firefox: (await import('./backends/firefox.mjs')).createFirefoxBackend({
    log, version: VERSION, port: FIREFOX_PORT, speed: config.speed || 'normal'
  })
};
const BROWSERS = Object.keys(backends);
const otherBrowser = (b) => (b === 'chrome' ? 'firefox' : 'chrome');
const isFirefoxTab = (t) => /^f\d+$/i.test(String(t));

// Firefox results name tabs without the prefix; add it.
function prefixTabs(r) {
  const fix = (o) => (o && typeof o === 'object' && o.tabId != null ? { ...o, tabId: `f${o.tabId}` } : o);
  if (Array.isArray(r)) return r.map(fix);
  const out = fix(r);
  if (out && out.closed != null) out.closed = `f${out.closed}`;
  return out;
}

// Primary only: run a command in the right browser. Returns the browser
// used too, so the session can remember it.
async function dispatch(cmd, args = {}, timeoutMs, prefer) {
  const { browser: named, ...rest } = args;
  let browser;
  if (rest.tabId != null && rest.tabId !== '') {
    browser = isFirefoxTab(rest.tabId) ? 'firefox' : 'chrome';
    rest.tabId = Number(browser === 'firefox' ? String(rest.tabId).slice(1) : rest.tabId);
    if (!Number.isFinite(rest.tabId)) throw new Error(`bad tabId "${args.tabId}" — use a number (Chrome) or f<number> (Firefox)`);
  } else if (named) {
    if (!backends[named]) throw new Error(`unknown browser "${named}" — use chrome or firefox`);
    browser = named;
  } else {
    const want = backends[prefer] ? prefer : DEFAULT_BROWSER;
    const live = (b) => backends[b].status().connected;
    browser = live(want) || !live(otherBrowser(want)) ? want : otherBrowser(want);
    if (!live(browser)) {
      throw new Error(`no browser connected — load the Ghosthand extension in Chrome, or start Firefox with --remote-debugging-port=${FIREFOX_PORT}`);
    }
  }
  const result = await backends[browser].request(cmd, rest, timeoutMs);
  return { browser, result: browser === 'firefox' ? prefixTabs(result) : result };
}

function browsersStatus() {
  return Object.fromEntries(BROWSERS.map((b) => [b, backends[b].status()]));
}

// ─────────────────────────────────────────────────────────── transport ──
//
// The first bridge process owns the port ("primary") and runs the browsers.
// Any later process — a second agent session, a test runner — finds the
// port busy and becomes a "peer": it connects to the primary as a client and
// the primary runs its commands. If the primary exits, peers race to take
// the port over.

let mode = 'starting';      // primary | peer | starting
let wss = null;
let upstream = null;        // peer: socket to the primary
let upstreamReady = false;
let seq = 0;
const pending = new Map();  // peer: id -> { resolve, reject, timer }
const peers = new Set();

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function rejectAll(reason) {
  for (const [id, p] of pending) { clearTimeout(p.timer); p.reject(new Error(reason)); pending.delete(id); }
}

// The Ghosthand extension's id is fixed by the manifest key. Browsers stamp
// its sockets with this origin and web pages can't fake it, so the bridge can
// hand this extension the token instead of making the user paste it. (A
// local program could fake it, but it could read the config file anyway.)
const EXTENSION_ORIGINS = new Set(['chrome-extension://hpkbdojanpoobdodgdkpgpingnomjjii', ...(config.extensionOrigins || [])]);

function onSocket(ws, req) {
  const peer = req.socket.remoteAddress;
  const fromExtension = EXTENSION_ORIGINS.has(req.headers.origin);
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer)) {
    log(`rejected non-local peer ${peer}`);
    ws.close();
    return;
  }

  let role = null; // 'peer' once authenticated; extension sockets belong to the Chrome backend
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }

    if (msg.type === 'hello' && !role) {
      if (!safeEqual(msg.token || '', TOKEN)) {
        if (fromExtension && msg.role !== 'peer') {
          log('paired the Ghosthand extension (sent it the token)');
          ws.send(JSON.stringify({ type: 'paired', token: TOKEN }));
          setTimeout(() => ws.close(), 50);
          return;
        }
        log('rejected: bad token');
        ws.send(JSON.stringify({ type: 'denied', reason: 'bad token' }));
        setTimeout(() => ws.close(), 50);
        return;
      }
      if (msg.role === 'peer') {
        role = 'peer';
        peers.add(ws);
        log(`peer bridge attached (${peers.size} total)`);
        ws.send(JSON.stringify({ type: 'welcome', role: 'primary' }));
        return;
      }
      role = 'extension';
      return backends.chrome.accept(ws, msg);
    }

    if (role !== 'peer' || msg.type !== 'command') return;
    const reply = (body) => { try { ws.send(JSON.stringify({ id: msg.id, ...body })); } catch {} };
    if (msg.cmd === 'bridge.status') return reply({ ok: true, result: browsersStatus() });
    // Peers from before Firefox support send no `routed` and expect a bare
    // Chrome result.
    const run = msg.routed
      ? dispatch(msg.cmd, msg.args, msg.timeoutMs || 120000, msg.prefer)
      : backends.chrome.request(msg.cmd, msg.args, msg.timeoutMs || 120000);
    run.then((result) => reply({ ok: true, result }), (e) => reply({ ok: false, error: String(e.message || e) }));
  });

  ws.on('close', () => {
    if (role !== 'peer') return;
    peers.delete(ws);
    log(`peer bridge detached (${peers.size} left)`);
  });
  ws.on('error', () => {});
}

function listenPrimary() {
  return new Promise((resolve) => {
    const http = createServer();
    http.once('error', (err) => {
      if (err.code !== 'EADDRINUSE') log(`listen error: ${err.message}`);
      resolve(false);
    });
    http.listen(PORT, '127.0.0.1', () => {
      wss = new WebSocketServer({ server: http });
      wss.on('connection', onSocket);
      wss.on('error', (e) => log(`ws error: ${e.message}`));
      http.on('error', (e) => log(`http error: ${e.message}`));
      mode = 'primary';
      log(`primary: listening on ws://127.0.0.1:${PORT}; Firefox on 127.0.0.1:${FIREFOX_PORT} when it runs with remote control`);
      log(`token: ${TOKEN}`);
      log(`config: ${CONFIG_PATH}`);
      backends.firefox.start();
      resolve(true);
    });
  });
}

function connectPeer() {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
    let opened = false;
    ws.on('open', () => {
      opened = true;
      ws.send(JSON.stringify({ type: 'hello', role: 'peer', token: TOKEN }));
    });
    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      if (msg.type === 'welcome') {
        if (msg.role !== 'primary') {
          // An older bridge without relay support would mistake us for the extension.
          log('peer: port owner is not a relay-capable bridge; stop it and retry');
          try { ws.close(); } catch {}
          return;
        }
        upstream = ws; upstreamReady = true; mode = 'peer';
        log(`peer: port ${PORT} is owned by another bridge — relaying through it`);
        return resolve(true);
      }
      if (msg.type === 'denied') { log('peer: primary rejected our token'); try { ws.close(); } catch {} return; }
      const p = msg.id != null && pending.get(msg.id);
      if (!p) return;
      clearTimeout(p.timer);
      pending.delete(msg.id);
      if (msg.ok) p.resolve(msg.result);
      else p.reject(new Error(msg.error || 'extension error'));
    });
    ws.on('close', () => {
      if (upstream === ws) {
        upstream = null; upstreamReady = false; mode = 'starting';
        rejectAll('primary bridge went away');
        log('peer: primary went away — taking over');
        setTimeout(start, 200 + Math.random() * 400);
      }
      if (!opened) resolve(false);
    });
    ws.on('error', () => {});
  });
}

async function start() {
  for (let attempt = 0; ; attempt++) {
    if (await listenPrimary()) return;
    if (await connectPeer()) return;
    await new Promise((r) => setTimeout(r, Math.min(250 * (attempt + 1), 3000)));
  }
}

// The browser this session used last: where calls without a tab go.
let lastBrowser = DEFAULT_BROWSER;

function relay(cmd, args, timeoutMs, extra = {}) {
  if (mode !== 'peer') return Promise.reject(new Error('bridge still starting'));
  if (!upstream || !upstreamReady) return Promise.reject(new Error('primary bridge unavailable — retrying'));
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`timeout (${timeoutMs}ms) on ${cmd}`)); }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    upstream.send(JSON.stringify({ type: 'command', id, cmd, args, timeoutMs, ...extra }));
  });
}

async function request(cmd, args = {}, timeoutMs = 30000) {
  const r = mode === 'primary'
    ? await dispatch(cmd, args, timeoutMs, lastBrowser)
    : await relay(cmd, args, timeoutMs, { routed: true, prefer: lastBrowser });
  lastBrowser = r.browser;
  return r.result;
}

// { chrome: {connected, version…}, firefox: {connected, browserVersion…} }
async function bridgeStatus() {
  if (mode === 'primary') return browsersStatus();
  if (mode === 'peer') return relay('bridge.status', {}, 5000);
  return {};
}

// ─────────────────────────────────────────────────────────────── helpers ──
const SHOT_KEEP = 40;                 // newest files kept
const SHOT_MAX_AGE = 6 * 3600 * 1000; // and nothing older than this

function pruneShots() {
  try {
    const files = readdirSync(SHOT_DIR)
      .filter((f) => f.startsWith('shot-'))
      .map((f) => { const p = join(SHOT_DIR, f); return { p, t: statSync(p).mtimeMs }; })
      .sort((a, b) => b.t - a.t);
    const now = Date.now();
    files.forEach((f, i) => {
      if (i >= SHOT_KEEP || now - f.t > SHOT_MAX_AGE) { try { unlinkSync(f.p); } catch {} }
    });
  } catch {}
}

function saveShot(dataUrl) {
  const m = /^data:image\/(png|jpeg);base64,(.*)$/.exec(dataUrl || '');
  if (!m) throw new Error('unexpected screenshot payload');
  const ext = m[1] === 'jpeg' ? 'jpg' : 'png';
  const file = join(SHOT_DIR, `shot-${new Date().toISOString().replace(/[:.]/g, '-')}.${ext}`);
  writeFileSync(file, Buffer.from(m[2], 'base64'));
  pruneShots();
  return { file, data: m[2], mimeType: `image/${m[1]}` };
}

const text = (s) => ({ content: [{ type: 'text', text: s }] });
const fail = (s) => ({ content: [{ type: 'text', text: s }], isError: true });

// Remember the tab we opened/navigated so the agent can omit tabId.
let currentTabId = null;

// ───────────────────────────────────────────────────────────────── tools ──
const TAB = {
  type: ['number', 'string'],
  description: 'Tab id from tabs: a number for Chrome, "f3" for Firefox. Defaults to the tab this session last opened, else the active tab'
};
const BROWSER_ARG = { type: 'string', enum: ['chrome', 'firefox'], description: 'For action=new: which browser. Defaults to the one used last' };
const REF = { type: 'string', description: 'Ref from snapshot, e.g. "14", or "123:4" inside a frame' };
const SPEED = { type: 'string', enum: ['normal', 'fast', 'instant'], description: 'Cursor animation; defaults to the extension setting (Firefox: "speed" in config.json)' };
const POINT = { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 };
const tool = (name, description, properties = {}, required = []) => ({
  name, description,
  inputSchema: { type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false }
});

const TOOLS = [
  tool('status', 'Which browsers are connected (Chrome, Firefox), versions, and the current tab. Call this first if something feels broken.'),
  tool('tabs',
    'List open tabs in every connected browser, or open/activate/close one. Chrome tab ids are numbers, ' +
    'Firefox ones look like "f3"; pass them as tabId to any tool to work in that tab and browser.', {
      action: { type: 'string', enum: ['list', 'new', 'activate', 'close'], default: 'list' },
      url: { type: 'string', description: 'For action=new' },
      browser: BROWSER_ARG,
      tabId: { ...TAB, description: 'For action=activate|close' }
    }),
  tool('navigate', 'Navigate a tab to a URL and wait for load.', { url: { type: 'string' }, tabId: TAB }, ['url']),
  tool('snapshot',
    'Read the page as a compact text tree of ref-addressable nodes: `[ref] role "name" state`. ' +
    'Refs are what the other tools take and stay valid until the page navigates. Shadow DOM is included, and ' +
    'iframes are expanded under their iframe line with frame refs like "123:4". mode="interactive" lists only ' +
    'actionable elements and headings; viewportOnly=true skips what is off-screen; rects=true adds each node\'s ' +
    'center and size in viewport pixels (`@x,y wxh`), for clicking by coordinates.', {
      mode: { type: 'string', enum: ['full', 'interactive'], default: 'full' },
      viewportOnly: { type: 'boolean', default: false, description: 'Only nodes in or near the viewport' },
      rects: { type: 'boolean', default: false, description: 'Add `@x,y wxh` (center, size) to every node' },
      maxDepth: { type: 'number', description: 'Default 24' },
      maxNodes: { type: 'number', description: 'Default 1200' },
      tabId: TAB
    }),
  tool('click',
    'Move the cursor to an element and click it with real, trusted input (trusted=false: synthetic DOM events). ' +
    'If something covers the target (cookie banner, modal), it errors and names the covering element\'s ref. ' +
    'For targets without a ref (canvas, boards, maps) pass viewport x and y; the result names the element hit. ' +
    'A background tab is brought to the front first: browsers hold back trusted mouse input for hidden tabs.', {
      ref: REF,
      x: { type: 'number', description: 'Viewport x in CSS pixels, when there is no ref' },
      y: { type: 'number', description: 'Viewport y in CSS pixels, when there is no ref' },
      trusted: { type: 'boolean', default: true },
      speed: SPEED, tabId: TAB
    }),
  tool('drag',
    'Press, move and release the mouse with trusted input: move pieces, drag sliders or items, draw on a canvas. ' +
    'Give from+to for one drag, path for one stroke, or strokes for several. Points are [x, y] in viewport CSS pixels, ' +
    'or relative to the top-left of ref when ref is given. Points are joined with straight lines.', {
      ref: { ...REF, description: 'Optional element; points become relative to its top-left corner' },
      from: POINT, to: POINT,
      path: { type: 'array', items: POINT },
      strokes: { type: 'array', items: { type: 'array', items: POINT } },
      speed: SPEED, tabId: TAB
    }),
  tool('type',
    'Focus a field and insert text as trusted input, so React/Vue/canvas inputs all see it. ' +
    'Omit ref to type into the focused element. submit=true presses Enter.', {
      ref: REF,
      text: { type: 'string' },
      clear: { type: 'boolean', default: true, description: 'Replace (true) or append (false)' },
      submit: { type: 'boolean', default: false },
      trusted: { type: 'boolean', default: true },
      speed: SPEED, tabId: TAB
    }, ['text']),
  tool('upload',
    'Put local files into a file input, as if chosen in the file picker (the page sees normal change events). ' +
    'ref may be the <input type=file> itself, its <label>, or an element containing it; omit ref when the page ' +
    'has a single file input. Not supported inside cross-origin iframes.', {
      ref: REF,
      files: { type: 'array', items: { type: 'string' }, minItems: 1, description: 'Paths on this machine (absolute, ~/, or relative to the agent\'s directory)' },
      tabId: TAB
    }, ['files']),
  tool('key',
    'Press a key or combo on the focused element with trusted input: "Enter", "Escape", "Tab", ' +
    '"ArrowDown", "PageDown", "F5", "Control+a", "Shift+Tab", "Meta+Shift+z", a single character…',
    { keys: { type: 'string' }, tabId: TAB }, ['keys']),
  tool('hover', 'Move the cursor to an element and dispatch mouseover/mousemove (reveals menus, tooltips).',
    { ref: REF, speed: SPEED, tabId: TAB }, ['ref']),
  tool('scroll', 'Scroll the page or an element. Positive dy scrolls down.', {
    ref: { ...REF, description: 'Optional scroll container' },
    dy: { type: 'number', default: 600 },
    dx: { type: 'number', default: 0 },
    speed: SPEED, tabId: TAB
  }),
  tool('screenshot', 'Capture the visible tab. Returns the image inline plus the saved file path.', {
    format: { type: 'string', enum: ['jpeg', 'png'], default: 'jpeg' },
    quality: { type: 'number', description: 'JPEG quality 1-100, default 70' },
    tabId: TAB
  }),
  tool('eval',
    "Evaluate a JS expression in the page's main world (page globals available; promises are awaited). " +
    'In Chrome, falls back to the extension isolated world if the debugger cannot attach. Returns JSON.',
    { expression: { type: 'string' }, tabId: TAB }, ['expression']),
  tool('wait_for',
    'Wait until text appears (page text or a form field\'s value) or a selector matches and is visible. ' +
    'Shadow DOM included.', {
      text: { type: 'string' },
      selector: { type: 'string' },
      timeoutMs: { type: 'number', default: 8000 },
      tabId: TAB
    }),
  tool('highlight', 'Show the cursor and a highlight ring on an element without clicking it.', { ref: REF, tabId: TAB }, ['ref'])
];

const PAGE_TOOLS = new Set(TOOLS.map((t) => t.name).filter((n) => n !== 'status' && n !== 'tabs'));
const isGoneTab = (e) => /no tab with id|tab .* (closed|not found)/i.test(String((e && e.message) || e));

// A bridge and extension from different releases may disagree on commands.
// Say so once per extension connection, on the first tool result.
let versionWarnedFor = null;
async function versionNote() {
  const ext = (await bridgeStatus().catch(() => ({}))).chrome;
  if (!ext || !ext.connected || !ext.version) return null;
  if (ext.version === VERSION || versionWarnedFor === ext.version) return null;
  versionWarnedFor = ext.version;
  return `(note: bridge v${VERSION} and extension v${ext.version} differ — update the older one, ` +
    'then reload the extension or reconnect the MCP server)';
}

async function callTool(name, args) {
  const result = await callOnTab(name, args);
  const note = name === 'status' ? null : await versionNote();
  if (note) result.content.unshift({ type: 'text', text: note });
  return result;
}

// Default every page-scoped call to the tab this bridge last opened.
async function callOnTab(name, args) {
  const implicit = PAGE_TOOLS.has(name) && args.tabId == null && currentTabId != null;
  if (!implicit) return runTool(name, args);
  try {
    return await runTool(name, { ...args, tabId: currentTabId });
  } catch (e) {
    if (!isGoneTab(e)) throw e;
    // The remembered tab was closed: forget it and retry on the active tab.
    const gone = currentTabId;
    currentTabId = null;
    const r = await runTool(name, args);
    r.content.unshift({ type: 'text', text: `(tab ${gone} is gone — used the active tab instead)` });
    return r;
  }
}

// ── result wording: one readable line per action ──
const quoted = (s) => (s ? ` "${s}"` : '');
const target = (r) => `${r.tag ? ` <${r.tag}>` : ''}${quoted(r.text)}`;
const extras = (r) =>
  (r.navigated ? ' — the page navigated' : '') +
  (r.broughtToFront ? ' (brought the tab to the front first)' : '') +
  (r.trusted === false ? ` (synthetic events${r.note ? `: ${r.note}` : ''})` : '');

function resolveFiles(files) {
  const paths = files.map((f) => resolve(String(f).replace(/^~(?=$|\/)/, homedir())));
  const bad = paths.filter((p) => !existsSync(p) || !statSync(p).isFile());
  if (bad.length) throw new Error(`not a file: ${bad.join(', ')}`);
  return paths;
}

async function runTool(name, args) {
  switch (name) {
    case 'status': {
      const st = await bridgeStatus().catch(() => ({}));
      const ch = st.chrome || {}, ff = st.firefox || {};
      const mismatch = ch.connected && ch.version && ch.version !== VERSION;
      return text([
        `bridge: v${VERSION} on ws://127.0.0.1:${PORT} (${mode}${mode === 'primary' && peers.size ? `, ${peers.size} peer(s)` : ''})`,
        `chrome: ${ch.connected ? `extension connected (v${ch.version})` : 'extension NOT connected'}`,
        `firefox: ${ff.connected ? `connected (Firefox ${ff.browserVersion}, WebDriver BiDi on ${ff.endpoint})` : `not running — start it with firefox --remote-debugging-port=${FIREFOX_PORT}${ff.error && ff.error !== 'nothing listening' && ff.error !== 'not connected yet' ? ` (${ff.error})` : ''}`}`,
        ...(mismatch ? [`WARNING: versions differ — update the older one, then reload the extension or reconnect the MCP server`] : []),
        `browser: default ${DEFAULT_BROWSER}, last used ${lastBrowser}`,
        `current tab: ${currentTabId ?? '(active tab)'}`,
        `config: ${CONFIG_PATH}`,
        `shots: ${SHOT_DIR}`
      ].join('\n'));
    }
    case 'tabs': {
      const action = args.action || 'list';
      if (action === 'list') {
        // Every connected browser; headed by browser name when both are.
        const st = await bridgeStatus().catch(() => ({}));
        const live = ['chrome', 'firefox'].filter((b) => st[b] && st[b].connected);
        if (!live.length) return fail(`no browser connected — load the Ghosthand extension in Chrome, or start Firefox with --remote-debugging-port=${FIREFOX_PORT}`);
        const lists = await Promise.all(live.map((b) => request('tabs.list', { browser: b })
          .then((l) => ({ b, l }), (e) => ({ b, err: String(e.message || e) }))));
        const fmt = (l) => l.map((t) => `${t.active ? '*' : ' '} [${t.tabId}] ${t.title || '(untitled)'}\n     ${t.url}`).join('\n') || '(no tabs)';
        if (lists.length === 1) return lists[0].err ? fail(lists[0].err) : text(fmt(lists[0].l));
        return text(lists.map(({ b, l, err }) => `${b}:\n${err ? `  (${err})` : fmt(l)}`).join('\n'));
      }
      if (action === 'new') {
        const r = await request('tabs.new', { url: args.url, browser: args.browser });
        currentTabId = r.tabId;
        return text(`opened tab ${r.tabId}${quoted(r.title)} — ${r.url}`);
      }
      if (action === 'activate') {
        const r = await request('tabs.activate', { tabId: args.tabId });
        currentTabId = r.tabId;
        return text(`activated tab ${r.tabId} — ${r.url}`);
      }
      if (action === 'close') {
        await request('tabs.close', { tabId: args.tabId });
        if (String(args.tabId) === String(currentTabId)) currentTabId = null;
        return text(`closed tab ${args.tabId}`);
      }
      return fail(`unknown tabs action: ${action}`);
    }
    case 'navigate': {
      const r = await request('navigate', { url: args.url, tabId: args.tabId }, 60000);
      currentTabId = r.tabId;
      return text(`tab ${r.tabId} loaded${quoted(r.title)} — ${r.url} (${r.ms}ms)`);
    }
    case 'snapshot': {
      const r = await request('snapshot', args, 60000);
      const head = `${r.title || ''} — ${r.url}\n${r.nodes} nodes${r.truncated ? ' (truncated — raise maxNodes or use mode="interactive")' : ''}, ${r.ms}ms\n`;
      return text(head + '\n' + r.text);
    }
    case 'click': {
      const r = await request('click', args);
      // "clicked [7] button "Go" <button>" for refs, "clicked 50,40 → [9] …" for points
      const what = r.desc ? r.desc : r.hit ? `${r.clicked} → ${r.hit}` : `${r.clicked}${target(r)}`;
      return text(`clicked ${what}${extras(r)}`);
    }
    case 'drag': {
      const r = await request('drag', args, 120000);
      return text(`dragged ${r.strokes} stroke${r.strokes === 1 ? '' : 's'} (${r.points} points)${extras(r)}`);
    }
    case 'type': {
      const r = await request('type', args);
      return text(`typed ${r.typed} chars${r.into ? ` into <${r.into}>` : ''}${r.submit ? ' and submitted' : ''}${extras(r)}`);
    }
    case 'upload': {
      const r = await request('upload', { ...args, files: resolveFiles(args.files || []) });
      return text(`uploaded ${r.files.join(', ')} into ${r.input}`);
    }
    case 'key': {
      const r = await request('key', args);
      return text(`pressed ${r.sent}${extras(r)}`);
    }
    case 'hover': {
      const r = await request('hover', args);
      return text(`hovered ${r.desc || r.hovered}`);
    }
    case 'scroll': {
      const r = await request('scroll', args);
      return text(`scrolled to x=${r.scrollX}, y=${r.scrollY}`);
    }
    case 'screenshot': {
      const r = await request('screenshot', args, 30000);
      const shot = saveShot(r.dataUrl);
      return {
        content: [
          { type: 'image', data: shot.data, mimeType: shot.mimeType },
          { type: 'text', text: `${r.title || ''} — ${r.url}\nsaved: ${shot.file}` }
        ]
      };
    }
    case 'eval':
      return text(JSON.stringify((await request('eval', args)).value, null, 2));
    case 'wait_for': {
      const r = await request('wait', args, (args.timeoutMs || 8000) + 5000);
      const where = r.inField ? ' in a form field' : r.inShadow ? ' in shadow DOM' : '';
      return text(`found ${r.found}${quoted(r.text || r.selector)}${where} after ${r.ms}ms`);
    }
    case 'highlight': {
      const r = await request('highlight', args);
      return text(`highlighted ${r.highlighted}`);
    }
    default:
      return fail(`unknown tool: ${name}`);
  }
}

// ──────────────────────────────────────────────────────────────── MCP ──
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');

function handleRpc(msg) {
  const { id, method, params } = msg;

  if (method === 'initialize') {
    return send({
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: params?.protocolVersion || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'ghosthand', version: VERSION }
      }
    });
  }
  if (method === 'notifications/initialized' || method === 'initialized') return;
  if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });

  if (method === 'tools/list') {
    return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
  }

  if (method === 'tools/call') {
    const { name, arguments: args = {} } = params || {};
    callTool(name, args)
      .then((result) => send({ jsonrpc: '2.0', id, result }))
      .catch((err) => send({ jsonrpc: '2.0', id, result: fail(String(err.message || err)) }));
    return;
  }

  if (id != null) {
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } });
  }
}

const rl = readline.createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }
  try { handleRpc(msg); } catch (e) { log('rpc error: ' + e.message); }
});

// Always say why we exit — an MCP client only reports "exited with code 0".
const shutdown = (why) => {
  log(`shutting down: ${why}`);
  try { wss && wss.close(); } catch {}
  try { upstream && upstream.close(); } catch {}
  Promise.resolve(mode === 'primary' && backends.firefox.close()).catch(() => {}).finally(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGHUP', () => shutdown('SIGHUP'));
// stdin closing means the MCP client is gone; don't linger holding the port.
rl.on('close', () => shutdown('stdin closed (MCP client went away)'));
process.on('uncaughtException', (e) => { log(`uncaught: ${e && e.stack || e}`); process.exit(1); });
process.on('unhandledRejection', (e) => log(`unhandled rejection: ${e && e.stack || e}`));

pruneShots();
start().then(() => log(`ready (${mode})`));
