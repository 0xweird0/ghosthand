#!/usr/bin/env node
/*
 * Ghosthand bridge.
 *
 * Two sides:
 *   • WebSocket server (127.0.0.1) — the browser extension connects here.
 *   • MCP server over stdio — the agent (Claude Code, OpenCode, …) connects here.
 *
 * Zero runtime deps except `ws`. All logging goes to stderr; stdout carries
 * only JSON-RPC, because that is the MCP transport.
 */

import WebSocket, { WebSocketServer } from 'ws';
import { createServer } from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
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
const argPort = Number((argv.find((a) => a.startsWith('--port=')) || '').split('=')[1]) || null;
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
if (argPort) config.port = argPort;
const TOKEN = config.token;

const log = (...a) => process.stderr.write('[bridge] ' + a.join(' ') + '\n');

if (printToken) {
  process.stdout.write(TOKEN + '\n');
  process.exit(0);
}

// ─────────────────────────────────────────────────────────── transport ──
//
// The first bridge process owns the port ("primary") and talks to the
// extension. Any later process — a second agent session, a test runner —
// finds the port busy and becomes a "peer": it connects to the primary as a
// client and the primary relays its commands to the extension. If the primary
// exits, peers race to take the port over.

let mode = 'starting';      // primary | peer | starting
let wss = null;
let client = null;          // primary: the authenticated extension socket
let clientInfo = {};
let upstream = null;        // peer: socket to the primary
let upstreamReady = false;
let seq = 0;
const pending = new Map();  // id -> { resolve, reject, timer, cmd }
const peers = new Set();
const relayed = new Map();  // extension-side id -> { peer, id }
const DUP_WINDOW_MS = 10000;
let dupRejects = 0;

function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

function settle(msg) {
  const p = pending.get(msg.id);
  if (!p) return;
  clearTimeout(p.timer);
  pending.delete(msg.id);
  if (msg.ok) p.resolve(msg.result);
  else p.reject(new Error(msg.error || 'extension error'));
}

function rejectAll(reason) {
  for (const [id, p] of pending) { clearTimeout(p.timer); p.reject(new Error(reason)); pending.delete(id); }
}

function extensionStatus() {
  return client
    ? { connected: true, agent: clientInfo.agent, version: clientInfo.version, since: clientInfo.since }
    : { connected: false };
}

function onSocket(ws, req) {
  const peer = req.socket.remoteAddress;
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer)) {
    log(`rejected non-local peer ${peer}`);
    ws.close();
    return;
  }

  let role = null; // 'extension' | 'peer'

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }

    if (msg.type === 'hello') {
      if (!safeEqual(msg.token || '', TOKEN)) {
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
      // A second socket while the current one is healthy and fresh means the
      // extension opened two (ghosthand <= 0.3.0 did on startup). Evicting
      // either one makes them take turns forever, so refuse the newcomer.
      // A stale/half-dead socket (older than DUP_WINDOW_MS) is still replaced,
      // which is what an extension reload looks like.
      if (client && client !== ws && client.readyState === WebSocket.OPEN &&
          Date.now() - clientInfo.since < DUP_WINDOW_MS) {
        dupRejects++;
        if (dupRejects === 1 || dupRejects % 50 === 0) {
          log(`refused duplicate extension socket (${dupRejects} so far) — update/restart the extension if this repeats`);
        }
        try { ws.send(JSON.stringify({ type: 'denied', reason: 'duplicate' })); } catch {}
        setTimeout(() => { try { ws.close(4001, 'duplicate'); } catch {} }, 50);
        return;
      }
      role = 'extension';
      if (client && client !== ws) { try { client.close(4000, 'replaced'); } catch {} }
      client = ws;
      clientInfo = { agent: msg.agent, version: msg.version, since: Date.now() };
      dupRejects = 0;
      log(`extension connected (${msg.agent} v${msg.version})`);
      ws.send(JSON.stringify({ type: 'welcome', bridge: `ws://127.0.0.1:${config.port}` }));
      return;
    }

    if (!role) return;
    if (msg.type === 'ping' || msg.type === 'pong') return;

    if (role === 'peer' && msg.type === 'command') {
      const reply = (body) => { try { ws.send(JSON.stringify({ id: msg.id, ...body })); } catch {} };
      if (msg.cmd === 'bridge.status') return reply({ ok: true, result: extensionStatus() });
      if (!client || client.readyState !== WebSocket.OPEN) {
        return reply({ ok: false, error: 'no browser connected — load the Ghosthand extension and check its options' });
      }
      const id = `r${++seq}`;
      relayed.set(id, { peer: ws, id: msg.id });
      client.send(JSON.stringify({ type: 'command', id, cmd: msg.cmd, args: msg.args }));
      return;
    }

    if (role === 'extension' && msg.id != null) {
      const r = relayed.get(msg.id);
      if (r) {
        relayed.delete(msg.id);
        try { r.peer.send(JSON.stringify({ ...msg, id: r.id })); } catch {}
        return;
      }
      settle(msg);
    }
  });

  ws.on('close', () => {
    if (role === 'peer') {
      peers.delete(ws);
      for (const [id, r] of relayed) if (r.peer === ws) relayed.delete(id);
      log(`peer bridge detached (${peers.size} left)`);
      return;
    }
    if (client === ws) {
      client = null; clientInfo = {};
      log('extension disconnected');
      rejectAll('extension disconnected');
      for (const [id, r] of relayed) {
        try { r.peer.send(JSON.stringify({ id: r.id, ok: false, error: 'extension disconnected' })); } catch {}
        relayed.delete(id);
      }
    }
  });

  ws.on('error', () => {});
}

function listenPrimary() {
  return new Promise((resolve) => {
    const http = createServer();
    http.once('error', (err) => {
      if (err.code === 'EADDRINUSE') return resolve(false);
      log(`listen error: ${err.message}`);
      resolve(false);
    });
    http.listen(config.port, '127.0.0.1', () => {
      wss = new WebSocketServer({ server: http });
      wss.on('connection', onSocket);
      wss.on('error', (e) => log(`ws error: ${e.message}`));
      http.on('error', (e) => log(`http error: ${e.message}`));
      mode = 'primary';
      log(`primary: listening on ws://127.0.0.1:${config.port}`);
      log(`token: ${TOKEN}`);
      log(`config: ${CONFIG_PATH}`);
      resolve(true);
    });
  });
}

function connectPeer() {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${config.port}`);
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
        log(`peer: port ${config.port} is owned by another bridge — relaying through it`);
        return resolve(true);
      }
      if (msg.type === 'denied') { log('peer: primary rejected our token'); try { ws.close(); } catch {} return; }
      if (msg.id != null) settle(msg);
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

function request(cmd, args = {}, timeoutMs = 30000) {
  let sock;
  if (mode === 'primary') {
    sock = client;
    if (!sock || sock.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('no browser connected — load the Ghosthand extension and check its options'));
    }
  } else if (mode === 'peer') {
    sock = upstream;
    if (!sock || !upstreamReady) return Promise.reject(new Error('primary bridge unavailable — retrying'));
  } else {
    return Promise.reject(new Error('bridge still starting'));
  }
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`timeout (${timeoutMs}ms) on ${cmd}`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer, cmd });
    sock.send(JSON.stringify({ type: 'command', id, cmd, args }));
  });
}

async function bridgeStatus() {
  if (mode === 'primary') return extensionStatus();
  if (mode === 'peer') return request('bridge.status', {}, 5000);
  return { connected: false };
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
const TOOLS = [
  {
    name: 'status',
    description: 'Bridge + extension connection status. Call this first if something feels broken.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'tabs',
    description: 'List open tabs, or open/activate/close one.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'new', 'activate', 'close'], default: 'list' },
        url: { type: 'string', description: 'For action=new' },
        tabId: { type: 'number', description: 'For action=activate|close' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'navigate',
    description: 'Navigate a tab to a URL and wait for load. Defaults to the active tab.',
    inputSchema: {
      type: 'object',
      properties: {
        url: { type: 'string' },
        tabId: { type: 'number' }
      },
      required: ['url'],
      additionalProperties: false
    }
  },
  {
    name: 'snapshot',
    description:
      'Read the page as a compact text tree of ref-addressable nodes: `[ref] role "name" state`. ' +
      'Refs are what click/type/hover take and stay valid until the page navigates. ' +
      'Use mode="interactive" for a much smaller list of just actionable elements + headings, ' +
      'and viewportOnly=true to skip what is off-screen. Shadow DOM is included, and iframes are expanded ' +
      'under their iframe line with frame-prefixed refs like "123:4", which every tool accepts.',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['full', 'interactive'], default: 'full' },
        viewportOnly: { type: 'boolean', default: false, description: 'Only nodes in or near the viewport' },
        tabId: { type: 'number' },
        maxDepth: { type: 'number', description: 'Default 24' },
        maxNodes: { type: 'number', description: 'Default 1200' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'click',
    description: 'Move the virtual cursor to an element and click it with real CDP input (trusted). Set trusted=false for synthetic DOM events. ' +
      'If another element covers the target (cookie banner, modal), it errors and names the covering element\'s ref instead of clicking it. ' +
      'A background tab is brought to the front first, since Chrome holds back trusted mouse input for hidden tabs. ' +
      'For things without a ref (canvas, game boards, maps) pass viewport coordinates x and y instead.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Ref from snapshot, e.g. "14" (or "3:14" inside frame 3)' },
        x: { type: 'number', description: 'Viewport x in CSS pixels, when there is no ref' },
        y: { type: 'number', description: 'Viewport y in CSS pixels, when there is no ref' },
        trusted: { type: 'boolean', default: true },
        speed: { type: 'string', enum: ['normal', 'fast', 'instant'], description: 'Cursor animation; defaults to the extension setting' },
        tabId: { type: 'number' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'drag',
    description:
      'Press, move and release the mouse with trusted input: move pieces, drag sliders or items, draw on a canvas. ' +
      'Give from+to for one drag, path for one stroke, or strokes for several. Points are [x, y] in viewport CSS pixels, ' +
      'or relative to the top-left of ref when ref is given. Points are joined with straight lines.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Optional element; points become relative to its top-left corner' },
        from: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 },
        to: { type: 'array', items: { type: 'number' }, minItems: 2, maxItems: 2 },
        path: { type: 'array', items: { type: 'array', items: { type: 'number' } } },
        strokes: { type: 'array', items: { type: 'array', items: { type: 'array', items: { type: 'number' } } } },
        speed: { type: 'string', enum: ['normal', 'fast', 'instant'], description: 'Cursor animation; defaults to the extension setting' },
        tabId: { type: 'number' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'type',
    description:
      'Focus a field and insert text through CDP (trusted), so React/Vue/canvas inputs all see it. ' +
      'Omit ref to type into the focused element. submit=true presses Enter.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string' },
        text: { type: 'string' },
        clear: { type: 'boolean', default: true, description: 'Replace (true) or append (false)' },
        submit: { type: 'boolean', default: false },
        trusted: { type: 'boolean', default: true },
        speed: { type: 'string', enum: ['normal', 'fast', 'instant'], description: 'Cursor animation; defaults to the extension setting' },
        tabId: { type: 'number' }
      },
      required: ['text'],
      additionalProperties: false
    }
  },
  {
    name: 'key',
    description:
      'Press a key or combo on the focused element with trusted CDP input: "Enter", "Escape", "Tab", ' +
      '"ArrowDown", "PageDown", "F5", "Control+a", "Shift+Tab", "Meta+Shift+z", a single character…',
    inputSchema: {
      type: 'object',
      properties: {
        keys: { type: 'string' },
        tabId: { type: 'number' }
      },
      required: ['keys'],
      additionalProperties: false
    }
  },
  {
    name: 'hover',
    description: 'Glide the cursor to an element and dispatch mouseover/mousemove (reveals menus, tooltips).',
    inputSchema: {
      type: 'object',
      properties: { ref: { type: 'string' }, tabId: { type: 'number' }, speed: { type: 'string', enum: ['normal', 'fast', 'instant'], description: 'Cursor animation; defaults to the extension setting' }, },
      required: ['ref'],
      additionalProperties: false
    }
  },
  {
    name: 'scroll',
    description: 'Scroll the page or an element. Positive dy scrolls down.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string', description: 'Optional scroll container' },
        dy: { type: 'number', default: 600 },
        dx: { type: 'number', default: 0 },
        tabId: { type: 'number' },
        speed: { type: 'string', enum: ['normal', 'fast', 'instant'], description: 'Cursor animation; defaults to the extension setting' },
      },
      additionalProperties: false
    }
  },
  {
    name: 'screenshot',
    description: 'Capture the visible tab. Returns the image inline plus the saved file path.',
    inputSchema: {
      type: 'object',
      properties: {
        tabId: { type: 'number' },
        format: { type: 'string', enum: ['jpeg', 'png'], default: 'jpeg' },
        quality: { type: 'number', description: 'JPEG quality 1-100, default 70' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'eval',
    description:
      "Evaluate a JS expression in the page's main world over CDP (page globals available; promises are awaited). " +
      'Falls back to the extension isolated world if the debugger cannot attach. Returns JSON.',
    inputSchema: {
      type: 'object',
      properties: { expression: { type: 'string' }, tabId: { type: 'number' } },
      required: ['expression'],
      additionalProperties: false
    }
  },
  {
    name: 'wait_for',
    description: 'Wait until text appears or a selector matches and is visible (shadow DOM included).',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        selector: { type: 'string' },
        timeoutMs: { type: 'number', default: 8000 },
        tabId: { type: 'number' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'highlight',
    description: 'Show the cursor and a highlight ring on an element without clicking it.',
    inputSchema: {
      type: 'object',
      properties: { ref: { type: 'string' }, tabId: { type: 'number' } },
      required: ['ref'],
      additionalProperties: false
    }
  }
];

const PAGE_TOOLS = new Set(['navigate', 'snapshot', 'click', 'drag', 'type', 'key', 'hover', 'scroll', 'screenshot', 'eval', 'wait_for', 'highlight']);
const isGoneTab = (e) => /no tab with id|tab .* (closed|not found)/i.test(String((e && e.message) || e));

async function callTool(name, args) {
  // Default every page-scoped call to the tab this bridge last opened.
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

async function runTool(name, args) {
  switch (name) {
    case 'status': {
      const ext = await bridgeStatus().catch(() => ({ connected: false }));
      const lines = [
        `bridge: ws://127.0.0.1:${config.port} (${mode}${mode === 'primary' && peers.size ? `, ${peers.size} peer(s)` : ''})`,
        `extension: ${ext.connected ? `connected (${ext.agent} v${ext.version})` : 'NOT connected'}`,
        `current tab: ${currentTabId ?? '(active tab)'}`,
        `config: ${CONFIG_PATH}`,
        `shots: ${SHOT_DIR}`
      ];
      return text(lines.join('\n'));
    }
    case 'tabs': {
      const action = args.action || 'list';
      if (action === 'list') {
        const list = await request('tabs.list', {});
        return text(list.map((t) => `${t.active ? '*' : ' '} [${t.tabId}] ${t.title || '(untitled)'}\n     ${t.url}`).join('\n') || '(no tabs)');
      }
      if (action === 'new') {
        const r = await request('tabs.new', { url: args.url });
        currentTabId = r.tabId;
        return text(JSON.stringify(r));
      }
      if (action === 'activate') {
        const r = await request('tabs.activate', { tabId: args.tabId });
        currentTabId = r.tabId;
        return text(JSON.stringify(r));
      }
      if (action === 'close') {
        const r = await request('tabs.close', { tabId: args.tabId });
        if (Number(args.tabId) === currentTabId) currentTabId = null;
        return text(JSON.stringify(r));
      }
      return fail(`unknown tabs action: ${action}`);
    }
    case 'navigate': {
      const r = await request('navigate', { url: args.url, tabId: args.tabId }, 60000);
      currentTabId = r.tabId;
      return text(JSON.stringify(r));
    }
    case 'snapshot': {
      const r = await request('snapshot', args, 60000);
      const head = `${r.title || ''} — ${r.url}\n${r.nodes} nodes${r.truncated ? ' (truncated — raise maxNodes or use mode="interactive")' : ''}, ${r.ms}ms\n`;
      return text(head + '\n' + r.text);
    }
    case 'click': {
      const r = await request('click', args);
      return text(`clicked ${r.clicked}${r.tag ? ` <${r.tag}>` : ''}${r.text ? ` "${r.text}"` : ''}${r.navigated ? ' — the page navigated' : ''}${r.broughtToFront ? ' (brought the tab to the front first)' : ''}`);
    }
    case 'drag': {
      const r = await request('drag', args, 120000);
      return text(`dragged ${r.strokes} stroke${r.strokes === 1 ? '' : 's'} (${r.points} points)${r.broughtToFront ? ' (brought the tab to the front first)' : ''}`);
    }
    case 'type': {
      const r = await request('type', args);
      return text(`typed ${r.typed} chars${r.into ? ` into <${r.into}>` : ''}${r.submit ? ' and submitted' : ''}${r.navigated ? ' — the page navigated' : ''}`);
    }
    case 'key':
      return text(JSON.stringify(await request('key', args)));
    case 'hover':
      return text(JSON.stringify(await request('hover', args)));
    case 'scroll':
      return text(JSON.stringify(await request('scroll', args)));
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
    case 'wait_for':
      return text(JSON.stringify(await request('wait', args, (args.timeoutMs || 8000) + 5000)));
    case 'highlight':
      return text(JSON.stringify(await request('highlight', args)));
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
  process.exit(0);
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
