/*
 * Ghosthand — service worker.
 *
 * Holds a WebSocket to the local bridge, receives commands, routes them to the
 * right tab/frame, and answers. Also owns everything that needs the tabs API
 * (navigation, activation, screenshots).
 */

const DEFAULT_BRIDGE = 'ws://127.0.0.1:8765';

let sock = null;
let authed = false;
let backoff = 700;
let reconnectTimer = null;
let lastError = null;
let lastUrl = null;
let inflight = 0;            // commands currently running; updates wait for 0
// Cursor animation speed, mirrored from gcConfig so every frame message can
// carry it without a storage read.
let cursorSpeed = 'normal';

const errText = (e) => String((e && e.message) || e);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Debug hook, inspectable from the service worker console.
globalThis.__gcDebug = () => ({
  readyState: sock ? sock.readyState : null,
  authed,
  backoff,
  lastError,
  lastUrl
});

// ─────────────────────────────────────────────────────────────── config ──
async function getConfig() {
  const { gcConfig } = await chrome.storage.local.get('gcConfig');
  const cfg = gcConfig || {};
  if (!cfg.bridgeUrl) cfg.bridgeUrl = DEFAULT_BRIDGE;
  cursorSpeed = cfg.speed || 'normal';
  return cfg;
}

async function setStatus(patch) {
  const { gcStatus } = await chrome.storage.local.get('gcStatus');
  await chrome.storage.local.set({ gcStatus: { ...(gcStatus || {}), ...patch, at: Date.now() } });
}

// ────────────────────────────────────────────────────────────── connect ──
// connect() is called from several places (startup, install, update, alarms,
// options changes), so it must be idempotent: two live sockets would make the
// bridge evict one for the other and they would fight forever. Every handler
// also checks that its socket is still the current one before touching state.
let connecting = false;

function dropSocket() {
  const old = sock;
  sock = null;
  authed = false;
  try { old && old.close(); } catch {}
}

async function connect() {
  clearTimeout(reconnectTimer);
  if (connecting) return;
  if (sock && (sock.readyState === WebSocket.CONNECTING || sock.readyState === WebSocket.OPEN)) return;
  connecting = true;
  let ws;
  let cfg;
  try {
    cfg = await getConfig();
    // No token yet: connect anyway. The bridge recognises this extension by
    // its origin and hands the token over (see 'paired' below).
    if (!cfg.token) await setStatus({ state: 'pairing', detail: 'Waiting for the bridge to pair.' });
    lastUrl = cfg.bridgeUrl;
    ws = new WebSocket(cfg.bridgeUrl);
    sock = ws;
  } catch (e) {
    lastError = errText(e);
    await setStatus({ state: 'error', detail: lastError });
    return scheduleReconnect();
  } finally {
    connecting = false;
  }

  ws.onopen = () => {
    if (sock !== ws) return;
    backoff = 700;
    ws.send(JSON.stringify({
      type: 'hello',
      token: cfg.token || '',
      agent: 'ghosthand-extension',
      version: chrome.runtime.getManifest().version
    }));
  };

  ws.onmessage = async (ev) => {
    if (sock !== ws) return;
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }

    if (msg.type === 'welcome') {
      authed = true;
      await setStatus({ state: 'connected', detail: msg.bridge || '' });
      return;
    }
    // Automatic pairing: the bridge sends its token to this extension (it
    // checks the socket's chrome-extension:// origin, which pages can't fake).
    // Saving it reconnects through the storage listener below.
    if (msg.type === 'paired' && typeof msg.token === 'string' && msg.token) {
      await chrome.storage.local.set({ gcConfig: { ...(await getConfig()), token: msg.token } });
      return;
    }
    if (msg.type === 'denied') {
      authed = false;
      await setStatus({ state: 'denied', detail: msg.reason || 'bad token' });
      try { ws.close(); } catch {}
      return;
    }
    if (msg.type === 'ping') { try { ws.send(JSON.stringify({ type: 'pong', t: msg.t })); } catch {} return; }
    if (msg.type === 'command') {
      inflight++;
      let reply;
      try {
        reply = await runCommand(msg).catch((e) => ({ id: msg.id, ok: false, error: errText(e) }));
      } finally { inflight--; }
      reply.id = msg.id;
      try { ws.send(JSON.stringify(reply)); } catch {}
    }
  };

  ws.onclose = async (ev) => {
    if (sock !== ws) return; // a stale socket closing must not disturb the live one
    authed = false;
    lastError = `close ${ev.code} ${ev.reason || ''}`.trim();
    sock = null;
    await setStatus({ state: 'disconnected', detail: lastError });
    scheduleReconnect();
  };

  ws.onerror = (ev) => {
    if (sock !== ws) return;
    lastError = 'socket error: ' + (ev.message || 'unknown');
  };
}

function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(connect, backoff);
  backoff = Math.min(backoff * 1.7, 15000);
}

// ────────────────────────────────────────────────────────────── routing ──
function frameOf(ref) {
  const s = String(ref);
  const i = s.indexOf(':');
  return i > 0 ? Number(s.slice(0, i)) : 0;
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) throw new Error('no active tab');
  // Never drive our own extension pages by accident.
  if ((tab.url || '').startsWith('chrome-extension://')) {
    const others = await chrome.tabs.query({});
    const page = others.filter((t) => !(t.url || '').startsWith('chrome-extension://')).pop();
    if (page) return page;
  }
  return tab;
}

async function resolveTab(tabId) {
  if (tabId != null) return chrome.tabs.get(Number(tabId));
  return activeTab();
}

async function ensureInjected(tabId, frameId = 0) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      files: ['content/agent.js']
    });
  } catch (_) { /* already there, or restricted page */ }
}

// No content script in that frame yet: inject it and send again.
const NO_RECEIVER = /receiving end does not exist|could not establish connection/i;
// The page went away (navigation, reload) while the command was running.
const CHANNEL_CLOSED = /message (port|channel) closed|back\/forward cache/i;
// Commands whose job may legitimately end in a navigation (a link click, Enter
// in a search box): the page unloading before it can answer means it worked.
const NAV_ENDS_OK = new Set(['click', 'type', 'key']);

async function sendToFrame(tabId, frameId, cmd, args) {
  const speed = (args && args.speed) || cursorSpeed;
  const message = { __gc: true, cmd, args, frameId, speed };
  const send = () => chrome.tabs.sendMessage(tabId, message, { frameId });
  try {
    try {
      return await send();
    } catch (e) {
      // Only retry when the message never arrived. Retrying anything else
      // would run the command a second time.
      if (!NO_RECEIVER.test(errText(e))) throw e;
      await ensureInjected(tabId, frameId); // resolves after the script has run
      return await send();
    }
  } catch (e) {
    if (!CHANNEL_CLOSED.test(errText(e))) throw e;
    if (NAV_ENDS_OK.has(cmd)) return { ok: true, result: { navigated: true } };
    throw new Error(`the page navigated during ${cmd} — take a new snapshot`);
  }
}

function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms); })
  ]).finally(() => clearTimeout(timer));
}

// ─────────────────────────────────────────────────────────── frames ──
// Parent of every child frame seen in a snapshot, per tab, so a ref like
// "123:4" can be mapped back to top-frame coordinates.
const frameParents = new Map(); // tabId -> Map(frameId -> parentFrameId)
chrome.tabs.onRemoved.addListener((tabId) => frameParents.delete(tabId));

const MAX_FRAME_DEPTH = 4;
const FRAME_TIMEOUT_MS = 2500;

// Snapshot the top frame, then every iframe it lists, recursively, and splice
// each frame's lines in under its iframe line.
function parentsOf(tabId) {
  let parents = frameParents.get(tabId);
  if (!parents) frameParents.set(tabId, (parents = new Map()));
  return parents;
}

// Runs in every frame: the frame's index path from the top window, e.g. [1, 0]
// = first child of the top's second frame. Cross-origin safe: only
// parent/frames/length and WindowProxy identity are used. null when the frame
// is not in its parent's window.frames (an iframe inside shadow DOM).
function framePath() {
  const path = [];
  for (let w = window; w !== w.parent; w = w.parent) {
    const p = w.parent;
    let idx = -1;
    for (let i = 0; i < p.frames.length; i++) if (p.frames[i] === w) { idx = i; break; }
    if (idx < 0) return null;
    path.unshift(idx);
  }
  return path;
}

// Map every child frame to its parent frame and to its <iframe> element there.
// One executeScript over all frames yields each frame's id and index path;
// each parent then resolves window.frames[index] to an element. Nothing is
// posted to the pages, so their own message listeners see nothing.
async function linkFrames(tabId) {
  const found = await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, func: framePath }).catch(() => []);
  const parents = parentsOf(tabId);
  const byPath = new Map();
  for (const r of found) if (Array.isArray(r.result)) byPath.set(r.result.join('/'), r.frameId);

  const perParent = new Map(); // parentFrameId -> { index: childFrameId }
  const unplaced = [];
  for (const r of found) {
    if (r.frameId === 0) continue;
    const path = r.result;
    const parentId = Array.isArray(path) && path.length ? byPath.get(path.slice(0, -1).join('/')) : undefined;
    if (parentId == null) { unplaced.push(r.frameId); continue; }
    parents.set(r.frameId, parentId);
    if (!perParent.has(parentId)) perParent.set(parentId, {});
    perParent.get(parentId)[path[path.length - 1]] = r.frameId;
  }
  await Promise.all([...perParent].map(([parentId, byIndex]) =>
    callFrame(tabId, parentId, 'linkFrames', { byIndex }).catch(() => {})));
  if (unplaced.length) await announceFrames(tabId, unplaced);
}

// Fallback for frames missing from window.frames (iframes in shadow DOM): the
// frame posts its id to its parent window, the parent matches event.source to
// an iframe element and reports back with a 'frame-link' message, whose sender
// is the parent frame. The page can see this message, so it is only used here.
const linkWaiters = new Map(); // `${nonce}:${childFrameId}` -> resolve(parentFrameId)
const LINK_TIMEOUT_MS = 800;

async function announceFrames(tabId, ids) {
  const nonce = crypto.randomUUID();
  const parents = parentsOf(tabId);
  await Promise.all(ids.map((id) => new Promise((resolve) => {
    const key = `${nonce}:${id}`;
    const done = () => { clearTimeout(timer); linkWaiters.delete(key); resolve(); };
    const timer = setTimeout(done, LINK_TIMEOUT_MS);
    linkWaiters.set(key, (parentId) => { parents.set(id, parentId); done(); });
    sendToFrame(tabId, id, 'announce', { nonce }).catch(done);
  })));
}

// Fill in frameIds the snapshot could not know yet (frames that have not
// introduced themselves). Linking runs at most once per snapshot call.
async function resolveFrameIds(tabId, snapFrameId, snap, ctx) {
  const unknown = snap.frames.filter((f) => f.frameId < 0);
  if (!unknown.length) return;
  if (!ctx.linked) { ctx.linked = true; await linkFrames(tabId); }
  const ids = await callFrame(tabId, snapFrameId, 'frameIdsFor', { refs: unknown.map((f) => f.ref) });
  for (const f of unknown) f.frameId = ids[f.ref] ?? -1;
}

async function snapshotTab(tabId, args) {
  const root = await callFrame(tabId, 0, 'snapshot', args);
  const ctx = { left: (args.maxNodes || 1200) - root.nodes, linked: false };
  await expandFrames(tabId, 0, root, args, ctx, 1);
  delete root.frames;
  return root;
}

async function expandFrames(tabId, parentId, snap, args, budget, level) {
  if (!snap.frames || !snap.frames.length) return;
  await resolveFrameIds(tabId, parentId, snap, budget);
  const parents = parentsOf(tabId);
  const interactive = args.mode === 'interactive';

  const children = await Promise.all(snap.frames.map(async (f) => {
    if (f.frameId < 0) return { f, lines: ['(frame unavailable: no content script there — sandboxed or restricted page)'] };
    parents.set(f.frameId, parentId);
    if (level > MAX_FRAME_DEPTH) return { f, lines: ['(nested too deep — not expanded)'] };
    if (budget.left <= 0) { snap.truncated = true; return { f, lines: ['(not expanded — node budget used up)'] }; }
    try {
      const child = await withTimeout(
        callFrame(tabId, f.frameId, 'snapshot', { ...args, maxNodes: budget.left }), FRAME_TIMEOUT_MS, 'frame snapshot');
      budget.left -= child.nodes;
      snap.nodes += child.nodes;
      snap.truncated = snap.truncated || child.truncated;
      await expandFrames(tabId, f.frameId, child, args, budget, level + 1);
      if (args.rects && child.text) child.text = await shiftRects(tabId, parentId, f.frameId, child.text);
      return { f, lines: child.text ? child.text.split('\n') : ['(empty frame)'] };
    } catch (e) {
      return { f, lines: [`(frame unavailable: ${errText(e)})`] };
    }
  }));

  // Splice bottom-up so earlier line numbers stay valid.
  const lines = snap.text.split('\n');
  children.sort((a, b) => b.f.line - a.f.line);
  for (const { f, lines: sub } of children) {
    const pad = interactive ? '' : ' '.repeat(f.depth + 1);
    lines.splice(f.line + 1, 0, ...sub.map((l) => pad + l));
  }
  snap.text = lines.join('\n');
}

// Frame snapshots measure in their own viewport; move every " @x,y wxh" tag
// (always at the end of a line) by the frame's offset in its parent. Nested
// frames were already shifted into this frame's coordinates by the recursion.
async function shiftRects(tabId, parentId, frameId, text) {
  const o = await callFrame(tabId, parentId, 'frameOffset', { frameId });
  const dx = Math.round(o.x), dy = Math.round(o.y);
  return text.replace(/ @(-?\d+),(-?\d+) (\d+x\d+)$/gm, (_, x, y, size) => ` @${+x + dx},${+y + dy} ${size}`);
}

// Top-left of a frame's content box in top-frame viewport coordinates.
async function frameOffset(tabId, frameId) {
  const parents = frameParents.get(tabId);
  let x = 0, y = 0;
  for (let id = frameId, hops = 0; id !== 0; hops++) {
    const parent = parents && parents.get(id);
    if (parent == null || hops > MAX_FRAME_DEPTH + 2) throw new Error(`unknown frame ${frameId} — take a new snapshot`);
    const o = await callFrame(tabId, parent, 'frameOffset', { frameId: id });
    x += o.x; y += o.y;
    id = parent;
  }
  return [x, y];
}

// Scroll a ref into view, check nothing covers it, and glide the cursor to
// it. Returns the click point in top-frame viewport coordinates. Elements in
// child frames get their cursor drawn in the top frame, where it is visible.
async function approachRef(tabId, ref, { label, ripple, speed }) {
  const frameId = frameOf(ref);
  if (frameId === 0) return callFrame(tabId, 0, 'approach', { ref, label, ripple, speed });
  const pt = await callFrame(tabId, frameId, 'approach', { ref, noGlide: true });
  const [ox, oy] = await frameOffset(tabId, frameId);
  const x = pt.x + ox, y = pt.y + oy;
  await callFrame(tabId, 0, 'cursor', {
    x, y, glide: true, speed, ripple, label,
    box: { left: pt.left + ox, top: pt.top + oy, width: pt.w, height: pt.h }
  });
  return { ...pt, x, y };
}

async function callFrame(tabId, frameId, cmd, args) {
  const res = await sendToFrame(tabId, frameId, cmd, args);
  if (!res) throw new Error('no response from page (content script missing?)');
  if (!res.ok) throw new Error(res.error || 'page action failed');
  return res.result;
}

// ───────────────────────────────────────────── CDP: trusted input ──
// Synthetic DOM events are ignored by canvas apps, some frameworks, and any
// site that checks isTrusted. The debugger gives us the real input pipeline.
const dbgTimers = new Map();

function touchDebugger(tabId) {
  const key = Number(tabId);
  clearTimeout(dbgTimers.get(key));
  dbgTimers.set(key, setTimeout(() => detachDebugger(key), 60000));
}

async function attachDebugger(tabId) {
  const key = Number(tabId);
  if (dbgTimers.has(key)) { touchDebugger(key); return; }
  try {
    await chrome.debugger.attach({ tabId: key }, '1.3');
  } catch (e) {
    if (!/already attached/i.test(errText(e))) throw e;
  }
  touchDebugger(key);
}

async function detachDebugger(tabId) {
  const key = Number(tabId);
  clearTimeout(dbgTimers.get(key));
  dbgTimers.delete(key);
  try { await chrome.debugger.detach({ tabId: key }); } catch (_) {}
}

chrome.debugger.onDetach.addListener((source) => {
  if (source.tabId != null) {
    clearTimeout(dbgTimers.get(source.tabId));
    dbgTimers.delete(source.tabId);
  }
});

async function cdp(tabId, method, params = {}) {
  await attachDebugger(tabId);
  const res = await chrome.debugger.sendCommand({ tabId: Number(tabId) }, method, params);
  touchDebugger(tabId);
  return res;
}

// type: mouseMoved | mousePressed | mouseReleased. `held` = left button down.
function mouseEvent(tabId, type, x, y, held = false) {
  const press = type !== 'mouseMoved';
  return cdp(tabId, 'Input.dispatchMouseEvent', {
    type, x, y,
    button: press || held ? 'left' : 'none',
    buttons: held ? 1 : 0,
    clickCount: press ? 1 : 0,
    pointerType: 'mouse'
  });
}

async function trustedClick(tabId, x, y) {
  // Each CDP call is already a round trip; only a short press hold is needed
  // for widgets that measure mousedown→mouseup.
  await mouseEvent(tabId, 'mouseMoved', x, y);
  await mouseEvent(tabId, 'mousePressed', x, y, true);
  await sleep(20);
  await mouseEvent(tabId, 'mouseReleased', x, y);
}

// Chrome holds back CDP mouse events for a tab that is not being drawn (about
// 5s per click in a background tab), so bring the tab to the front first, as
// screenshot does. Returns true if it had to.
async function ensureFront(tab) {
  const state = async () => {
    const r = await sendToFrame(tab.id, 0, 'visibility', {}).catch(() => null);
    return r && r.ok ? r.result : 'unknown';
  };
  if ((await state()) !== 'hidden') return false;
  await chrome.tabs.update(tab.id, { active: true });
  for (let i = 0; i < 20 && (await state()) === 'hidden'; i++) {
    if (i === 4) await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {}); // minimized window
    await sleep(25);
  }
  return true;
}

// Click at viewport coordinates, for targets without a ref (canvas, boards, maps).
async function clickAt(tabId, x, y, speed) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('click needs a ref, or x and y');
  const attaching = attachDebugger(tabId).catch(() => {});
  // One message: glide, ripple, and report what is under the point.
  const { hit } = await callFrame(tabId, 0, 'cursor', { x, y, glide: true, ripple: true, hit: true, speed });
  await attaching;
  await trustedClick(tabId, x, y);
  return { clicked: `${Math.round(x)},${Math.round(y)}`, hit, trusted: true };
}

// Distance between interpolated mouse moves. Each move is a CDP round trip
// (~15ms on a visible tab), so faster speeds take bigger steps.
const DRAG_STEP_PX = { instant: 16, fast: 9, normal: 5 };
const DRAG_MAX_POINTS = 20000;   // guard against runaway paths
const DRAG_PAUSE_MS = { instant: 0, fast: 2, normal: 7 };

// Accepts { from, to } | { path } | { strokes }; returns a list of strokes.
function dragStrokes(args) {
  if (Array.isArray(args.strokes) && args.strokes.length) return args.strokes;
  if (Array.isArray(args.path) && args.path.length) return [args.path];
  if (args.from && args.to) return [[args.from, args.to]];
  throw new Error('drag needs from+to, path, or strokes');
}

// Press, move along each stroke and release, with the cursor following.
// Points are viewport coordinates plus `offset`.
async function trustedDrag(tabId, strokes, { offset = [0, 0], speed }) {
  const pause = DRAG_PAUSE_MS[speed] ?? DRAG_PAUSE_MS.normal;
  const step = DRAG_STEP_PX[speed] ?? DRAG_STEP_PX.normal;
  const attaching = attachDebugger(tabId).catch(() => {});
  let points = 0;
  for (const stroke of strokes) {
    const pts = (stroke || [])
      .map((p) => [Number(p[0]) + offset[0], Number(p[1]) + offset[1]])
      .filter((p) => p.every(Number.isFinite));
    if (!pts.length) continue;
    if (pts.length === 1) pts.push(pts[0]); // a dot

    const [sx, sy] = pts[0];
    await callFrame(tabId, 0, 'cursor', { x: sx, y: sy, glide: true, speed });
    await attaching;
    await mouseEvent(tabId, 'mouseMoved', sx, sy);
    await mouseEvent(tabId, 'mousePressed', sx, sy, true);

    let [px, py] = pts[0];
    for (const [x, y] of pts.slice(1)) {
      const steps = Math.max(1, Math.ceil(Math.hypot(x - px, y - py) / step));
      for (let i = 1; i <= steps; i++) {
        if (++points > DRAG_MAX_POINTS) throw new Error('drag path too long');
        const ix = px + ((x - px) * i) / steps;
        const iy = py + ((y - py) * i) / steps;
        await mouseEvent(tabId, 'mouseMoved', ix, iy, true);
        sendToFrame(tabId, 0, 'cursor', { x: ix, y: iy }).catch(() => {}); // visual only
        if (pause) await sleep(pause);
      }
      [px, py] = [x, y];
    }
    await mouseEvent(tabId, 'mouseReleased', px, py);
  }
  return { strokes: strokes.length, points, trusted: true };
}

// ── keys: full table + modifier combos over CDP ──
// [windowsVirtualKeyCode, code, text?]
const NAMED_KEYS = {
  Enter: [13, 'Enter', '\r'], Tab: [9, 'Tab'], Escape: [27, 'Escape'],
  Backspace: [8, 'Backspace'], Delete: [46, 'Delete'], Insert: [45, 'Insert'],
  ArrowUp: [38, 'ArrowUp'], ArrowDown: [40, 'ArrowDown'],
  ArrowLeft: [37, 'ArrowLeft'], ArrowRight: [39, 'ArrowRight'],
  Home: [36, 'Home'], End: [35, 'End'], PageUp: [33, 'PageUp'], PageDown: [34, 'PageDown'],
  ' ': [32, 'Space', ' ']
};
for (let i = 1; i <= 12; i++) NAMED_KEYS['F' + i] = [111 + i, 'F' + i];

const KEY_ALIAS = {
  return: 'Enter', esc: 'Escape', del: 'Delete', space: ' ', spacebar: ' ',
  up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight',
  pgup: 'PageUp', pgdn: 'PageDown'
};

// CDP modifier bitmask + the key event for the modifier itself.
const MODS = {
  alt: { bit: 1, key: 'Alt', code: 'AltLeft', vk: 18 },
  control: { bit: 2, key: 'Control', code: 'ControlLeft', vk: 17 },
  meta: { bit: 4, key: 'Meta', code: 'MetaLeft', vk: 91 },
  shift: { bit: 8, key: 'Shift', code: 'ShiftLeft', vk: 16 }
};
const MOD_ALIAS = { ctrl: 'control', cmd: 'meta', command: 'meta', super: 'meta', win: 'meta', option: 'alt' };

// Editing commands Chrome won't always derive from a synthetic combo.
const EDIT_COMMANDS = { a: 'selectAll', c: 'copy', x: 'cut', v: 'paste', z: 'undo', y: 'redo' };

function parseCombo(spec) {
  const s = String(spec).trim();
  // Allow "+" itself and "Control++"
  const parts = s === '+' ? ['+'] : s.endsWith('++') ? [...s.slice(0, -2).split('+'), '+'] : s.split('+');
  const raw = parts.pop();
  const mods = parts.map((p) => {
    const m = p.trim().toLowerCase();
    const name = MOD_ALIAS[m] || m;
    if (!MODS[name]) throw new Error(`unknown modifier "${p}"`);
    return name;
  });

  const named = KEY_ALIAS[raw.toLowerCase()] || Object.keys(NAMED_KEYS).find((k) => k.toLowerCase() === raw.toLowerCase());
  let key, code, vk, text;
  if (named) {
    key = named;
    [vk, code, text] = NAMED_KEYS[named];
  } else if (raw.length === 1) {
    const shifted = mods.includes('shift');
    key = shifted ? raw.toUpperCase() : raw;
    text = key;
    const up = raw.toUpperCase();
    if (/[A-Z]/.test(up)) { code = 'Key' + up; vk = up.charCodeAt(0); }
    else if (/[0-9]/.test(raw)) { code = 'Digit' + raw; vk = raw.charCodeAt(0); }
    else { code = ''; vk = 0; }
  } else {
    throw new Error(`unknown key "${raw}"`);
  }
  return { key, code, vk, text, mods };
}

async function trustedKey(tabId, spec) {
  const { key, code, vk, text, mods } = parseCombo(spec);
  let bits = 0;
  for (const m of mods) {
    bits |= MODS[m].bit;
    await cdp(tabId, 'Input.dispatchKeyEvent', {
      type: 'rawKeyDown', modifiers: bits, key: MODS[m].key, code: MODS[m].code, windowsVirtualKeyCode: MODS[m].vk
    });
  }
  const chord = mods.includes('control') || mods.includes('meta') || mods.includes('alt');
  const down = { modifiers: bits, key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
  if (text && !chord) {
    await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', ...down, text, unmodifiedText: text });
  } else {
    const cmd = chord && (mods.includes('control') || mods.includes('meta')) && EDIT_COMMANDS[key.toLowerCase()];
    const extra = cmd ? { commands: [key.toLowerCase() === 'z' && mods.includes('shift') ? 'redo' : cmd] } : {};
    await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', ...down, ...extra });
  }
  await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...down });
  for (const m of [...mods].reverse()) {
    bits &= ~MODS[m].bit;
    await cdp(tabId, 'Input.dispatchKeyEvent', {
      type: 'keyUp', modifiers: bits, key: MODS[m].key, code: MODS[m].code, windowsVirtualKeyCode: MODS[m].vk
    });
  }
}

async function cdpEval(tabId, expression) {
  const r = await cdp(tabId, 'Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
    userGesture: true
  });
  if (r.exceptionDetails) {
    throw new Error((r.exceptionDetails.exception && r.exceptionDetails.exception.description) || r.exceptionDetails.text);
  }
  return r.result ? r.result.value : null;
}

// captureVisibleTab is the fastest path (about 2-4x faster than CDP) but
// Chrome allows only 2 calls per second. Past that, capture through CDP,
// which has no quota; if CDP also fails, wait out the quota and retry once.
const QUOTA = /MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND/;

async function captureTab(tab, format, quality) {
  try {
    return await chrome.tabs.captureVisibleTab(tab.windowId, { format, quality });
  } catch (e) {
    if (!QUOTA.test(errText(e))) throw e;
  }
  try {
    const params = format === 'png' ? { format } : { format, quality };
    const r = await withTimeout(cdp(tab.id, 'Page.captureScreenshot', params), 3000, 'CDP screenshot');
    return `data:image/${format};base64,${r.data}`;
  } catch (_) {
    await sleep(550);
    return chrome.tabs.captureVisibleTab(tab.windowId, { format, quality });
  }
}

// ─────────────────────────────────────────────────────────── uploads ──
// The content script tags the target <input type=file> with a one-off
// attribute; CDP then finds it and sets the files, which fires the same
// input/change events as the file picker.
function findTagged(sel) {
  // Runs in the page: light DOM, open shadow roots and same-origin frames.
  const visit = (root) => {
    const hit = root.querySelector(sel);
    if (hit) return hit;
    for (const el of root.querySelectorAll('*')) {
      const inner = el.shadowRoot || (el.localName === 'iframe' || el.localName === 'frame' ? (() => {
        try { return el.contentDocument; } catch (_) { return null; }
      })() : null);
      const found = inner && visit(inner);
      if (found) return found;
    }
    return null;
  };
  return visit(document);
}

async function setFileInputFiles(tabId, nonce, files) {
  const sel = `[data-gh-upload="${nonce}"]`;
  const { result } = await cdp(tabId, 'Runtime.evaluate', { expression: `(${findTagged})(${JSON.stringify(sel)})` });
  if (result && result.objectId) {
    try {
      await cdp(tabId, 'DOM.setFileInputFiles', { files, objectId: result.objectId });
    } finally {
      cdp(tabId, 'Runtime.releaseObject', { objectId: result.objectId }).catch(() => {});
    }
    return;
  }
  // Closed shadow roots are out of the page's reach; DOM.performSearch pierces them.
  await cdp(tabId, 'DOM.getDocument', { depth: 0 });
  const { searchId, resultCount } = await cdp(tabId, 'DOM.performSearch', { query: sel });
  try {
    if (!resultCount) throw new Error('file input not reachable (inside a cross-origin iframe?)');
    const { nodeIds } = await cdp(tabId, 'DOM.getSearchResults', { searchId, fromIndex: 0, toIndex: 1 });
    await cdp(tabId, 'DOM.setFileInputFiles', { files, nodeId: nodeIds[0] });
  } finally {
    cdp(tabId, 'DOM.discardSearchResults', { searchId }).catch(() => {});
  }
}

// ──────────────────────────────────────────────────────────── commands ──
async function runCommand(msg) {
  const { cmd, args = {} } = msg;

  switch (cmd) {
    case 'ping':
      return { ok: true, result: { ok: true, version: chrome.runtime.getManifest().version } };

    case 'tabs.list': {
      const tabs = await chrome.tabs.query({});
      return {
        ok: true,
        result: tabs.map((t) => ({
          tabId: t.id,
          active: !!t.active,
          windowId: t.windowId,
          title: t.title,
          url: t.url,
          status: t.status
        }))
      };
    }

    case 'tabs.new': {
      let tab;
      const loaded = await waitForLoad(async () => {
        tab = await chrome.tabs.create({ url: args.url || 'about:blank', active: args.active !== false });
        return tab.id;
      }, args.timeoutMs || 20000);
      return { ok: true, result: { tabId: tab.id, url: loaded ? loaded.url : tab.url, title: loaded ? loaded.title : '' } };
    }

    case 'tabs.activate': {
      const tab = await chrome.tabs.update(Number(args.tabId), { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
      return { ok: true, result: { tabId: tab.id, url: tab.url } };
    }

    case 'tabs.close': {
      await chrome.tabs.remove(Number(args.tabId));
      return { ok: true, result: { closed: args.tabId } };
    }

    case 'navigate': {
      const tab = await resolveTab(args.tabId);
      const t0 = Date.now();
      const after = await waitForLoad(async () => {
        await chrome.tabs.update(tab.id, { url: args.url });
        return tab.id;
      }, args.timeoutMs || 25000);
      return { ok: true, result: { tabId: tab.id, url: after ? after.url : args.url, title: after ? after.title : '', ms: Date.now() - t0 } };
    }

    case 'screenshot': {
      const tab = await resolveTab(args.tabId);
      if (!tab.active) await chrome.tabs.update(tab.id, { active: true });
      const format = args.format === 'png' ? 'png' : 'jpeg';
      const quality = args.quality || 70;
      return { ok: true, result: { dataUrl: await captureTab(tab, format, quality), url: tab.url, title: tab.title } };
    }

    case 'snapshot': {
      const tab = await resolveTab(args.tabId);
      return { ok: true, result: await snapshotTab(tab.id, args) };
    }

    // ── trusted input via CDP, with synthetic fallback ──
    case 'click': {
      const tab = await resolveTab(args.tabId);
      const front = args.trusted === false ? false : await ensureFront(tab);
      if (args.ref == null) {
        return { ok: true, result: { ...(await clickAt(tab.id, Number(args.x), Number(args.y), args.speed)), broughtToFront: front } };
      }
      const frameId = frameOf(args.ref);
      if (args.trusted === false) {
        const r = await callFrame(tab.id, frameId, 'click', { ref: args.ref, speed: args.speed });
        return { ok: true, result: { clicked: args.ref, ...r, trusted: false } };
      }
      // Attach the debugger while the cursor glides instead of after.
      const attaching = attachDebugger(tab.id).catch(() => {});
      const pt = await approachRef(tab.id, args.ref, { label: 'click', ripple: true, speed: args.speed });
      await attaching;
      try {
        await trustedClick(tab.id, pt.x, pt.y);
        return { ok: true, result: { clicked: args.ref, desc: pt.desc, tag: pt.tag, trusted: true, broughtToFront: front } };
      } catch (e) {
        const r = await callFrame(tab.id, frameId, 'click', { ref: args.ref });
        return { ok: true, result: { clicked: args.ref, ...r, trusted: false, note: errText(e) } };
      }
    }

    case 'drag': {
      const tab = await resolveTab(args.tabId);
      const strokes = dragStrokes(args);
      const front = await ensureFront(tab);
      let offset = [0, 0];
      if (args.ref) {
        // Points are relative to the element's top-left corner; input is sent
        // in top-frame coordinates, so add the frame's offset for frame refs.
        const fid = frameOf(args.ref);
        const r = await callFrame(tab.id, fid, 'rect', { ref: args.ref });
        const [ox, oy] = fid === 0 ? [0, 0] : await frameOffset(tab.id, fid);
        offset = [r.left + ox, r.top + oy];
      }
      const result = await trustedDrag(tab.id, strokes, { offset, speed: args.speed || cursorSpeed });
      return { ok: true, result: { ...result, broughtToFront: front } };
    }

    case 'type': {
      const tab = await resolveTab(args.tabId);
      const frameId = args.ref ? frameOf(args.ref) : 0;

      let tag = null;
      const attaching = args.trusted === false ? null : attachDebugger(tab.id).catch(() => {});
      if (args.ref && frameId !== 0 && args.trusted !== false) {
        // Keyboard input goes to the focused frame, and el.focus() inside a
        // child frame does not move page focus into it. Click the field first.
        await ensureFront(tab);
        const pt = await approachRef(tab.id, args.ref, { label: 'type', speed: args.speed });
        await attaching;
        await trustedClick(tab.id, pt.x, pt.y);
        tag = (await callFrame(tab.id, frameId, 'focus', { ref: args.ref, clear: args.clear !== false, noGlide: true })).tag;
      } else if (args.ref) {
        const f = await callFrame(tab.id, frameId, 'focus', { ref: args.ref, clear: args.clear !== false, label: 'type', speed: args.speed });
        tag = f.tag;
      }
      const base = { typed: (args.text || '').length, into: tag, submit: !!args.submit };
      if (args.trusted === false) {
        const r = await callFrame(tab.id, frameId, 'type', args);
        return { ok: true, result: { ...base, ...r, trusted: false } };
      }
      await attaching;
      try {
        await cdp(tab.id, 'Input.insertText', { text: args.text ?? '' });
        if (args.submit) await trustedKey(tab.id, 'Enter');
        return { ok: true, result: { ...base, trusted: true } };
      } catch (e) {
        const r = await callFrame(tab.id, frameId, 'type', args);
        return { ok: true, result: { ...base, ...r, trusted: false, note: errText(e) } };
      }
    }

    case 'upload': {
      const tab = await resolveTab(args.tabId);
      const files = Array.isArray(args.files) ? args.files : [];
      if (!files.length) throw new Error('upload needs files');
      const frameId = args.ref ? frameOf(args.ref) : 0;
      const nonce = crypto.randomUUID();
      const { input } = await callFrame(tab.id, frameId, 'markFileInput', { ref: args.ref, nonce });
      try {
        await setFileInputFiles(tab.id, nonce, files);
      } finally {
        sendToFrame(tab.id, frameId, 'unmarkFileInput', { nonce }).catch(() => {});
      }
      return { ok: true, result: { files: files.map((f) => f.split('/').pop()), input } };
    }

    case 'eval': {
      const tab = await resolveTab(args.tabId);
      const frameId = args.ref ? frameOf(args.ref) : 0;
      try {
        const value = await cdpEval(tab.id, args.expression);
        return { ok: true, result: { value: value === undefined ? null : value, via: 'cdp' } };
      } catch (e) {
        const r = await callFrame(tab.id, frameId, 'eval', { expression: args.expression });
        return { ok: true, result: { ...r, via: 'isolated', note: errText(e) } };
      }
    }

    case 'key': {
      const tab = await resolveTab(args.tabId);
      parseCombo(args.keys); // validate early: a typo should error, not fall back
      try {
        await trustedKey(tab.id, args.keys);
        return { ok: true, result: { sent: args.keys, trusted: true } };
      } catch (e) {
        const r = await callFrame(tab.id, args.ref ? frameOf(args.ref) : 0, 'key', args);
        return { ok: true, result: { ...r, trusted: false, note: errText(e) } };
      }
    }

    // Everything below runs inside the page.
    default: {
      const tab = await resolveTab(args.tabId);
      const frameId = args.frameId != null ? Number(args.frameId) : (args.ref ? frameOf(args.ref) : 0);
      const result = await callFrame(tab.id, frameId, cmd, args);
      return { ok: true, result };
    }
  }
}

// Event-driven load wait. `kick` starts the navigation and returns the tabId.
// Listeners go up before the kick so no event is missed, and completion is
// "status went loading → complete" — no URL matching, so redirects
// (http→https, www., /login→/auth) resolve as soon as the final page loads.
function waitForLoad(kick, timeoutMs) {
  return new Promise((resolve, reject) => {
    let tabId = null;
    let done = false;
    const seen = new Map(); // tabId -> { loading, complete } buffered before tabId is known
    const timers = [];

    const finish = async () => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
      timers.forEach(clearTimeout);
      resolve(tabId == null ? null : await chrome.tabs.get(tabId).catch(() => null));
    };
    const evaluate = () => {
      const st = tabId != null && seen.get(tabId);
      if (st && st.loading && st.complete) finish();
    };
    const onUpdated = (id, info) => {
      const st = seen.get(id) || { loading: false, complete: false };
      if (info.status === 'loading') { st.loading = true; st.complete = false; }
      if (info.status === 'complete' && st.loading) st.complete = true;
      seen.set(id, st);
      evaluate();
    };
    const onRemoved = (id) => { if (id === tabId) finish(); };

    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    timers.push(setTimeout(finish, timeoutMs));

    Promise.resolve()
      .then(kick)
      .then((id) => {
        tabId = id;
        evaluate();
        // Same-document navigations (hash changes) never go "loading":
        // settle if the tab is already complete shortly after the kick.
        timers.push(setTimeout(async () => {
          if (done || (seen.get(tabId) || {}).loading) return;
          const t = await chrome.tabs.get(tabId).catch(() => null);
          if (!t || t.status === 'complete') finish();
        }, 600));
      })
      .catch((e) => {
        done = true;
        chrome.tabs.onUpdated.removeListener(onUpdated);
        chrome.tabs.onRemoved.removeListener(onRemoved);
        timers.forEach(clearTimeout);
        reject(e);
      });
  });
}

// ──────────────────────────────────────────────────────────── updates ──
// Chrome only swaps in a new version once the extension is idle, and our open
// WebSocket keeps the service worker alive indefinitely — so an update would
// sit pending forever. Apply it ourselves as soon as no command is running.

chrome.runtime.onUpdateAvailable.addListener(() => {
  const tryReload = () => (inflight === 0 ? chrome.runtime.reload() : setTimeout(tryReload, 1000));
  setTimeout(tryReload, 500);
});

// ────────────────────────────────────────────────────────── lifecycle ──
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.__gc === 'status') {
    getConfig().then(async (cfg) => {
      const { gcStatus } = await chrome.storage.local.get('gcStatus');
      sendResponse({
        authed,
        hasToken: !!cfg.token,
        bridgeUrl: cfg.bridgeUrl,
        status: gcStatus || { state: sock ? 'connecting' : 'disconnected' }
      });
    });
    return true;
  }
  if (msg && msg.__gc === 'frame-link') {
    const waiter = linkWaiters.get(`${msg.nonce}:${msg.child}`);
    if (waiter && sender.tab && sender.frameId != null) waiter(sender.frameId);
    return;
  }
  if (msg && msg.__gc === 'reconnect') {
    (async () => {
      dropSocket();
      backoff = 500;
      await connect();
      sendResponse({ ok: true });
    })();
    return true;
  }
  if (msg && msg.__gc === 'generate-token') {
    (async () => {
      const token = crypto.randomUUID().replace(/-/g, '');
      const cfg = await getConfig();
      await chrome.storage.local.set({ gcConfig: { ...cfg, token } });
      sendResponse({ token });
    })();
    return true;
  }
});

chrome.runtime.onInstalled.addListener(async (details) => {
  const cfg = await getConfig();
  await chrome.storage.local.set({ gcConfig: cfg });
  chrome.alarms.create('gc-keepalive', { periodInMinutes: 0.5 });

  connect();
});

chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create('gc-keepalive', { periodInMinutes: 0.5 });
  connect();
});

chrome.alarms.onAlarm.addListener((a) => {
  if (a.name !== 'gc-keepalive') return;
  if (!sock || sock.readyState === WebSocket.CLOSED) connect();
  else if (sock.readyState === WebSocket.OPEN && authed) {
    try { sock.send(JSON.stringify({ type: 'ping', t: Date.now() })); } catch {}
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.gcConfig) return;
  const before = changes.gcConfig.oldValue || {};
  const after = changes.gcConfig.newValue || {};
  cursorSpeed = after.speed || 'normal';
  if (before.bridgeUrl !== after.bridgeUrl || before.token !== after.token) {
    dropSocket();
    backoff = 500;
    connect();
  }
});

connect();
