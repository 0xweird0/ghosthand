/*
 * Firefox backend: drives Firefox over WebDriver BiDi. No extension needed;
 * Firefox must run with its remote agent on (tools/firefox.sh does this):
 *
 *   firefox --remote-debugging-port=9222
 *
 * The page code is the Chrome extension's content script (extension/content/
 * agent.js), injected into a private sandbox in every frame, so snapshots,
 * refs, the cursor, hit-testing and the covered-element check behave exactly
 * as in Chrome. Trusted input comes from BiDi input actions instead of the
 * Chrome debugger. Commands and results match the Chrome backend's.
 */
import WebSocket from 'ws';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// The extension's content script: from the repo when run from a checkout,
// else the copy the npm package carries (made by `npm pack`).
const AGENT_PATH = [new URL('../../extension/content/agent.js', import.meta.url), new URL('../page/agent.js', import.meta.url)]
  .map((u) => fileURLToPath(u)).find(existsSync);
if (!AGENT_PATH) throw new Error('Ghosthand page code (agent.js) not found');
const AGENT_SRC = readFileSync(AGENT_PATH, 'utf8');
const AGENT_FN = `function () {\n${AGENT_SRC}\n}`;
const CALL_FN = 'function (m) { return globalThis.__ghosthandHandle(JSON.parse(m)); }';
const TAGGED_FN = 'function (n) { return globalThis.__ghosthandTagged(n); }';
const ADD_ROOTS_FN = 'function (pairs) { globalThis.__ghosthandAddRoots(pairs); }';
const SANDBOX = 'ghosthand';
const SERIALIZE = { maxObjectDepth: 32, maxDomDepth: 0 };

// Commands whose job may legitimately end in a navigation: the page going
// away before the page code can answer means it worked.
const NAV_ENDS_OK = new Set(['click', 'type', 'key']);
const NAVIGATED = Symbol('navigated');
// Commands that walk shadow DOM, so closed roots must be revealed first.
const SEES_SHADOW = new Set(['snapshot', 'markFileInput', 'wait']);

const DRAG_STEP_PX = { instant: 16, fast: 9, normal: 5 };
const DRAG_PAUSE_MS = { instant: 0, fast: 2, normal: 7 };
const DRAG_MAX_POINTS = 20000;
const FRAME_TIMEOUT_MS = 2500;
const MAX_FRAME_DEPTH = 4;

// ── keys: WebDriver key values (the private-use code points it defines) ──
const NAMED_KEYS = {
  Enter: '\uE007', Tab: '\uE004', Escape: '\uE00C', Backspace: '\uE003', Delete: '\uE017', Insert: '\uE016',
  ArrowUp: '\uE013', ArrowDown: '\uE015', ArrowLeft: '\uE012', ArrowRight: '\uE014',
  Home: '\uE011', End: '\uE010', PageUp: '\uE00E', PageDown: '\uE00F', ' ': ' '
};
for (let i = 1; i <= 12; i++) NAMED_KEYS['F' + i] = String.fromCharCode(0xE031 + i - 1);
const KEY_ALIAS = {
  return: 'Enter', esc: 'Escape', del: 'Delete', space: ' ', spacebar: ' ',
  up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight', pgup: 'PageUp', pgdn: 'PageDown'
};
const MODS = { alt: '\uE00A', control: '\uE009', meta: '\uE03D', shift: '\uE008' };
const MOD_ALIAS = { ctrl: 'control', cmd: 'meta', command: 'meta', super: 'meta', win: 'meta', option: 'alt' };

function parseCombo(spec) {
  const s = String(spec).trim();
  const parts = s === '+' ? ['+'] : s.endsWith('++') ? [...s.slice(0, -2).split('+'), '+'] : s.split('+');
  const raw = parts.pop();
  const mods = parts.map((p) => {
    const m = p.trim().toLowerCase();
    const name = MOD_ALIAS[m] || m;
    if (!MODS[name]) throw new Error(`unknown modifier "${p}"`);
    return name;
  });
  const named = KEY_ALIAS[raw.toLowerCase()] || Object.keys(NAMED_KEYS).find((k) => k.toLowerCase() === raw.toLowerCase());
  if (named) return { value: NAMED_KEYS[named], mods };
  if ([...raw].length === 1) return { value: mods.includes('shift') ? raw.toUpperCase() : raw, mods };
  throw new Error(`unknown key "${raw}"`);
}

// Text as key presses; newlines and tabs are the Enter and Tab keys.
const typedKey = (c) => (c === '\n' ? NAMED_KEYS.Enter : c === '\t' ? NAMED_KEYS.Tab : c);

// ── BiDi values ──
// RemoteValue -> plain JSON. Windows become { context }, nodes a short tag.
function fromRemote(v) {
  if (!v) return null;
  switch (v.type) {
    case 'undefined': case 'null': return null;
    case 'string': case 'boolean': return v.value;
    case 'number': return typeof v.value === 'number' ? v.value : null; // NaN, ±Infinity, -0
    case 'bigint': return v.value;
    case 'array': case 'set': return (v.value || []).map(fromRemote);
    case 'object': case 'map':
      return Object.fromEntries((v.value || []).map(([k, val]) => [typeof k === 'string' ? k : String(fromRemote(k)), fromRemote(val)]));
    case 'date': return v.value;
    case 'regexp': return `/${v.value.pattern}/${v.value.flags || ''}`;
    case 'window': return { context: v.value && v.value.context };
    case 'node': return `<${(v.value && v.value.localName) || 'node'}>`;
    default: return `[${v.type}]`;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const errText = (e) => String((e && e.message) || e);

function frameOf(ref) {
  const s = String(ref);
  const i = s.indexOf(':');
  return i > 0 ? Number(s.slice(0, i)) : 0;
}

export function createFirefoxBackend({ log, version, port, speed: defaultSpeed }) {
  const endpoint = `ws://127.0.0.1:${port}/session`;
  let ws = null;
  let session = null;      // { browserVersion } once session.new succeeded
  let lastError = null;
  let retryTimer = null;
  let msgId = 0;
  const calls = new Map(); // BiDi id -> { resolve, reject }

  // Tabs and frames get small numbers, like Chrome's ids: tabs for tabId,
  // frames for ref prefixes ("3:14"). Top-level contexts are frame 0.
  let nextTab = 1;
  let nextFrame = 1;
  const tabCtx = new Map();     // tabId -> context
  const tabIdOf = new Map();    // context -> tabId
  const frameCtx = new Map();   // frame number -> context
  const frameNum = new Map();   // context -> frame number
  const frameParent = new Map(); // frame number -> parent frame number (0 = its tab)
  const navWatchers = new Map(); // context -> Set<fn>, fired when it navigates or closes

  // ───────────────────────────────────────────────────────── connection ──
  function send(method, params = {}) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error(notConnected()));
    const id = ++msgId;
    return new Promise((resolve, reject) => {
      calls.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  const notConnected = () =>
    `Firefox is not reachable on 127.0.0.1:${port}${lastError ? ` (${lastError})` : ''} — ` +
    `start it with tools/firefox.sh, or firefox --remote-debugging-port=${port}`;

  function onEvent(method, params) {
    if (method === 'browsingContext.navigationStarted' || method === 'browsingContext.contextDestroyed') {
      const fns = navWatchers.get(params.context);
      if (fns) for (const fn of [...fns]) fn();
    }
    if (method === 'browsingContext.contextDestroyed') forget(params.context);
  }

  function forget(ctx) {
    const t = tabIdOf.get(ctx);
    if (t != null) { tabIdOf.delete(ctx); tabCtx.delete(t); }
    const f = frameNum.get(ctx);
    if (f != null) { frameNum.delete(ctx); frameCtx.delete(f); frameParent.delete(f); }
  }

  function connect() {
    clearTimeout(retryTimer);
    const sock = new WebSocket(endpoint);
    sock.on('open', async () => {
      ws = sock;
      // Firefox sends with Nagle's algorithm on, so a reply that has to wait
      // for our ACK of the previous packet sits out Linux's 40ms delayed ACK
      // (a 37KB snapshot took 46ms instead of 2ms; parallel frame snapshots
      // 44ms instead of 3ms). Sending a few bytes back on every chunk carries
      // the ACK at once: an unsolicited pong, which RFC 6455 allows and which
      // is never answered, so it can't loop.
      sock._socket.on('data', () => { if (calls.size) sock.pong(); });
      try {
        const r = await send('session.new', { capabilities: {} });
        await send('session.subscribe', { events: ['browsingContext.navigationStarted', 'browsingContext.contextDestroyed'] });
        await send('script.addPreloadScript', { functionDeclaration: AGENT_FN, sandbox: SANDBOX });
        session = { browserVersion: r.capabilities && r.capabilities.browserVersion };
        lastError = null;
        log(`firefox: connected (Firefox ${session.browserVersion}, WebDriver BiDi on 127.0.0.1:${port})`);
      } catch (e) {
        lastError = /session not created/i.test(errText(e))
          ? 'another WebDriver client already controls this Firefox' : errText(e);
        log(`firefox: ${lastError}`);
        try { sock.close(); } catch {}
      }
    });
    sock.on('message', (raw) => {
      let m;
      try { m = JSON.parse(raw.toString()); } catch { return; }
      if (m.type === 'event') return onEvent(m.method, m.params);
      const c = m.id != null && calls.get(m.id);
      if (!c) return;
      calls.delete(m.id);
      if (m.type === 'success') c.resolve(m.result);
      else c.reject(new Error(m.message || m.error || 'WebDriver BiDi error'));
    });
    sock.on('close', () => {
      if (ws === sock) { ws = null; session = null; }
      for (const [id, c] of calls) { c.reject(new Error('Firefox connection closed')); calls.delete(id); }
      for (const m of [tabCtx, tabIdOf, frameCtx, frameNum, frameParent]) m.clear();
      retryTimer = setTimeout(connect, 2000);
    });
    sock.on('error', (e) => { lastError = e.code === 'ECONNREFUSED' ? 'nothing listening' : errText(e); });
  }

  // ────────────────────────────────────────────────────────── tabs ──
  function tabFor(ctx) {
    if (!tabIdOf.has(ctx)) { const id = nextTab++; tabIdOf.set(ctx, id); tabCtx.set(id, ctx); }
    return { id: tabIdOf.get(ctx), ctx };
  }

  // Title and visibility of every tab, from each page's main world.
  async function tabInfo() {
    const { contexts } = await send('browsingContext.getTree', { maxDepth: 0 });
    return Promise.all(contexts.map(async (c) => {
      const r = await send('script.evaluate', {
        expression: '[document.title, document.visibilityState, document.hasFocus()]',
        target: { context: c.context }, awaitPromise: false, resultOwnership: 'none'
      }).catch(() => null);
      const [title, visibility, focus] = r && r.type === 'success' ? fromRemote(r.result) : ['', 'hidden', false];
      return { ...tabFor(c.context), url: c.url, title, visible: visibility === 'visible', focus };
    }));
  }

  async function resolveTab(tabId) {
    if (tabId != null) {
      const ctx = tabCtx.get(Number(tabId));
      if (!ctx) throw new Error(`no tab with id f${tabId}`);
      return { id: Number(tabId), ctx };
    }
    const tabs = await tabInfo();
    const t = tabs.find((x) => x.focus) || tabs.find((x) => x.visible) || tabs[tabs.length - 1];
    if (!t) throw new Error('no open tab');
    return { id: t.id, ctx: t.ctx };
  }

  // ──────────────────────────────────────────────────────── page code ──
  function frameCtxOf(tab, num) {
    if (num === 0) return tab.ctx;
    const ctx = frameCtx.get(num);
    if (!ctx) throw new Error(`unknown frame ${num} — take a new snapshot`);
    return ctx;
  }

  // Resolves to NAVIGATED if ctx navigates or closes before the promise settles.
  function untilNavigation(ctx, promise) {
    let fns = navWatchers.get(ctx);
    if (!fns) navWatchers.set(ctx, (fns = new Set()));
    let fire;
    const nav = new Promise((resolve) => { fire = () => resolve(NAVIGATED); fns.add(fire); });
    promise.catch(() => {});
    return Promise.race([promise, nav]).finally(() => {
      fns.delete(fire);
      if (!fns.size) navWatchers.delete(ctx);
    });
  }

  const inject = async (ctx) => {
    const r = await send('script.callFunction', {
      functionDeclaration: AGENT_FN, target: { context: ctx, sandbox: SANDBOX }, awaitPromise: false, resultOwnership: 'none'
    });
    if (r.type === 'exception') throw new Error(`could not start the page code: ${r.exceptionDetails.text}`);
  };

  // Run a page-code command in one frame: the same commands the Chrome
  // extension's service worker sends to its content script.
  async function callFrame(tab, num, cmd, args = {}) {
    const ctx = frameCtxOf(tab, num);
    const msg = JSON.stringify({ cmd, args, frameId: num, speed: args.speed || defaultSpeed, reveal: SEES_SHADOW.has(cmd) });
    const call = () => send('script.callFunction', {
      functionDeclaration: CALL_FN, target: { context: ctx, sandbox: SANDBOX },
      arguments: [{ type: 'string', value: msg }], awaitPromise: true, resultOwnership: 'none', serializationOptions: SERIALIZE
    });
    let r;
    try {
      r = await untilNavigation(ctx, call());
      // Page code missing (a document from before the preload script): inject once.
      if (r !== NAVIGATED && r.type === 'exception' && /__ghosthandHandle/.test(r.exceptionDetails.text)) {
        await inject(ctx);
        r = await untilNavigation(ctx, call());
      }
      // New custom elements first: reveal their closed shadow roots, then ask
      // again. Found roots can hold more hosts, hence a few rounds.
      for (let round = 0; round < 4 && r !== NAVIGATED && r.type === 'success'; round++) {
        const hosts = r.result.type === 'object' && r.result.value.find(([k]) => k === 'hosts');
        if (!hosts) break;
        await addClosedRoots(ctx, hosts[1].value || []);
        r = await untilNavigation(ctx, call());
      }
    } catch (e) {
      if (!/no such frame|discarded|navigat/i.test(errText(e))) throw e;
      r = NAVIGATED;
    }
    if (r === NAVIGATED) {
      if (NAV_ENDS_OK.has(cmd)) return { navigated: true };
      throw new Error(`the page navigated during ${cmd} — take a new snapshot`);
    }
    if (r.type === 'exception') throw new Error(r.exceptionDetails.text);
    const out = fromRemote(r.result);
    if (!out || !out.ok) throw new Error((out && out.error) || 'page action failed');
    return out.result;
  }

  // Closed shadow roots are invisible to page code but not to BiDi, which
  // serializes every element's shadow root, closed ones included. Given the
  // hosts the page code returned, hand their closed roots back in.
  async function addClosedRoots(ctx, hosts) {
    const pairs = hosts
      .filter((n) => n.value && n.value.shadowRoot && n.value.shadowRoot.value && n.value.shadowRoot.value.mode === 'closed')
      .map((n) => ({ type: 'array', value: [{ sharedId: n.sharedId }, { sharedId: n.value.shadowRoot.sharedId }] }));
    if (!pairs.length) return;
    await send('script.callFunction', {
      functionDeclaration: ADD_ROOTS_FN, target: { context: ctx, sandbox: SANDBOX },
      arguments: [{ type: 'array', value: pairs }], awaitPromise: false, resultOwnership: 'none'
    });
  }

  // ─────────────────────────────────────────────────────────── frames ──
  function frameNumFor(ctx, parent) {
    if (!frameNum.has(ctx)) { const n = nextFrame++; frameNum.set(ctx, n); frameCtx.set(n, ctx); }
    const n = frameNum.get(ctx);
    frameParent.set(n, parent);
    return n;
  }

  // Give a frame's iframes their frame numbers: the page code hands over each
  // iframe's window, which BiDi serializes as its browsing context.
  async function linkFrames(tab, parent, snap) {
    const wins = await callFrame(tab, parent, 'frameWindows');
    const ids = wins.map((w) => (w && w.context ? frameNumFor(w.context, parent) : -1));
    const unknown = snap.frames.filter((f) => f.frameId < 0);
    const got = await callFrame(tab, parent, 'linkFrameOrder', { ids, refs: unknown.map((f) => f.ref) });
    for (const f of unknown) f.frameId = got[f.ref] ?? -1;
  }

  async function snapshotTab(tab, args) {
    const root = await callFrame(tab, 0, 'snapshot', args);
    const budget = { left: (args.maxNodes || 1200) - root.nodes };
    await expandFrames(tab, 0, root, args, budget, 1);
    delete root.frames;
    return root;
  }

  // Snapshot every iframe a frame listed, recursively, and splice each one's
  // lines in under its iframe line (shifting rects into top-frame coordinates).
  async function expandFrames(tab, parent, snap, args, budget, level) {
    if (!snap.frames || !snap.frames.length) return;
    if (snap.frames.some((f) => f.frameId < 0)) await linkFrames(tab, parent, snap);
    const children = await Promise.all(snap.frames.map(async (f) => {
      if (f.frameId < 0) return { f, lines: ['(frame unavailable)'] };
      if (level > MAX_FRAME_DEPTH) return { f, lines: ['(nested too deep — not expanded)'] };
      if (budget.left <= 0) { snap.truncated = true; return { f, lines: ['(not expanded — node budget used up)'] }; }
      try {
        const child = await Promise.race([
          callFrame(tab, f.frameId, 'snapshot', { ...args, maxNodes: budget.left }),
          sleep(FRAME_TIMEOUT_MS).then(() => { throw new Error(`frame snapshot timed out after ${FRAME_TIMEOUT_MS}ms`); })
        ]);
        budget.left -= child.nodes;
        snap.nodes += child.nodes;
        snap.truncated = snap.truncated || child.truncated;
        await expandFrames(tab, f.frameId, child, args, budget, level + 1);
        if (args.rects && child.text) {
          const o = await callFrame(tab, parent, 'frameOffset', { frameId: f.frameId });
          const dx = Math.round(o.x), dy = Math.round(o.y);
          child.text = child.text.replace(/ @(-?\d+),(-?\d+) (\d+x\d+)$/gm, (_, x, y, size) => ` @${+x + dx},${+y + dy} ${size}`);
        }
        return { f, lines: child.text ? child.text.split('\n') : ['(empty frame)'] };
      } catch (e) {
        return { f, lines: [`(frame unavailable: ${errText(e)})`] };
      }
    }));
    const lines = snap.text.split('\n');
    children.sort((a, b) => b.f.line - a.f.line);
    for (const { f, lines: sub } of children) {
      const pad = args.mode === 'interactive' ? '' : ' '.repeat(f.depth + 1);
      lines.splice(f.line + 1, 0, ...sub.map((l) => pad + l));
    }
    snap.text = lines.join('\n');
  }

  // Top-left of a frame's content box in top-frame viewport coordinates.
  async function frameOffset(tab, num) {
    let x = 0, y = 0;
    for (let id = num, hops = 0; id !== 0; hops++) {
      const parent = frameParent.get(id);
      if (parent == null || hops > MAX_FRAME_DEPTH + 2) throw new Error(`unknown frame ${num} — take a new snapshot`);
      const o = await callFrame(tab, parent, 'frameOffset', { frameId: id });
      x += o.x; y += o.y;
      id = parent;
    }
    return [x, y];
  }

  // Scroll a ref into view, check nothing covers it and glide the cursor to
  // it; returns the click point in top-frame coordinates. Frame elements get
  // their cursor drawn in the top frame, where it is visible.
  async function approachRef(tab, ref, { label, ripple, speed }) {
    const num = frameOf(ref);
    if (num === 0) return callFrame(tab, 0, 'approach', { ref, label, ripple, speed });
    const p = await callFrame(tab, num, 'approach', { ref, noGlide: true });
    const [ox, oy] = await frameOffset(tab, num);
    const x = p.x + ox, y = p.y + oy;
    await callFrame(tab, 0, 'cursor', {
      x, y, glide: true, speed, ripple, label,
      box: { left: p.left + ox, top: p.top + oy, width: p.w, height: p.h }
    });
    return { ...p, x, y, local: { x: p.x, y: p.y } };
  }

  // Where to send input for a point. Firefox runs cross-origin iframes in
  // their own process and input sent to the tab doesn't reach them, so input
  // for a frame goes to that frame's context, in its own coordinates.
  function inputAt(tab, num, p) {
    return num === 0 ? { ctx: tab.ctx, x: p.x, y: p.y } : { ctx: frameCtxOf(tab, num), ...p.local };
  }

  // A top-frame point: descend into the linked frames under it.
  async function inputAtPoint(tab, x, y) {
    let num = 0, at = { x, y };
    for (let depth = 0; depth <= MAX_FRAME_DEPTH; depth++) {
      const child = await callFrame(tab, num, 'frameAt', at).catch(() => null);
      if (!child) break;
      num = child.frameId;
      at = { x: child.x, y: child.y };
    }
    return { num, ctx: frameCtxOf(tab, num), x: at.x, y: at.y };
  }

  // Keys go to the frame we last clicked or typed into, for the same reason.
  const keyCtx = new Map(); // tab context -> frame context
  function keyTarget(tab) {
    const ctx = keyCtx.get(tab.ctx);
    return ctx && frameNum.has(ctx) ? ctx : tab.ctx;
  }
  function focusIn(tab, num) {
    if (num === 0) keyCtx.delete(tab.ctx);
    else keyCtx.set(tab.ctx, frameCtxOf(tab, num));
  }

  // ──────────────────────────────────────────────────── trusted input ──
  const mouse = (actions) => ({ type: 'pointer', id: 'ghosthand-mouse', parameters: { pointerType: 'mouse' }, actions });
  const keys = (actions) => ({ type: 'key', id: 'ghosthand-keys', actions });
  const move = (x, y, duration = 0) => ({ type: 'pointerMove', x: Math.round(x), y: Math.round(y), origin: 'viewport', duration });
  const perform = (ctx, ...sources) => send('input.performActions', { context: ctx, actions: sources });

  const trustedClick = ({ ctx, x, y }) =>
    perform(ctx, mouse([move(x, y), { type: 'pointerDown', button: 0 }, { type: 'pause', duration: 20 }, { type: 'pointerUp', button: 0 }]));

  function pressCombo(ctx, spec) {
    const { value, mods } = parseCombo(spec);
    const down = mods.map((m) => ({ type: 'keyDown', value: MODS[m] }));
    const up = [...mods].reverse().map((m) => ({ type: 'keyUp', value: MODS[m] }));
    return perform(ctx, keys([...down, { type: 'keyDown', value }, { type: 'keyUp', value }, ...up]));
  }

  // Like Chrome's Input.insertText: the page code inserts the text into the
  // focused field with execCommand (trusted input events, ~10ms for 2000
  // characters). Where that doesn't take (canvas editors, custom widgets),
  // fall back to key presses, ~3ms per character.
  async function typeText(tab, text) {
    const ctx = keyTarget(tab);
    if (text && !/[\n\t]/.test(text)) {
      const num = ctx === tab.ctx ? 0 : frameNum.get(ctx);
      const r = await callFrame(tab, num, 'insertText', { text }).catch(() => null);
      if (r && r.inserted) return;
    }
    await pressKeys(ctx, text);
  }

  // BiDi key presses, in batches so long text is a handful of round trips
  // rather than one per character.
  async function pressKeys(ctx, text) {
    const chars = [...text];
    for (let i = 0; i < chars.length; i += 400) {
      const batch = chars.slice(i, i + 400).flatMap((c) => {
        const value = typedKey(c);
        return [{ type: 'keyDown', value }, { type: 'keyUp', value }];
      });
      await perform(ctx, keys(batch));
    }
  }

  // A hidden tab gets no input in Chrome; bring it to the front the same
  // way here, so both browsers behave alike. Returns true if it had to.
  async function ensureFront(tab) {
    const state = await callFrame(tab, 0, 'visibility').catch(() => 'unknown');
    if (state !== 'hidden') return false;
    await send('browsingContext.activate', { context: tab.ctx });
    for (let i = 0; i < 20 && (await callFrame(tab, 0, 'visibility').catch(() => 'unknown')) === 'hidden'; i++) await sleep(25);
    return true;
  }

  function dragActions(strokes, offset, speed) {
    const step = DRAG_STEP_PX[speed] ?? DRAG_STEP_PX.normal;
    const pause = DRAG_PAUSE_MS[speed] ?? DRAG_PAUSE_MS.normal;
    const actions = [];
    let points = 0;
    for (const stroke of strokes) {
      const pts = (stroke || []).map((p) => [Number(p[0]) + offset[0], Number(p[1]) + offset[1]]).filter((p) => p.every(Number.isFinite));
      if (!pts.length) continue;
      if (pts.length === 1) pts.push(pts[0]);
      let [px, py] = pts[0];
      actions.push(move(px, py), { type: 'pointerDown', button: 0 });
      for (const [x, y] of pts.slice(1)) {
        const steps = Math.max(1, Math.ceil(Math.hypot(x - px, y - py) / step));
        for (let i = 1; i <= steps; i++) {
          if (++points > DRAG_MAX_POINTS) throw new Error('drag path too long');
          actions.push(move(px + ((x - px) * i) / steps, py + ((y - py) * i) / steps, pause));
        }
        [px, py] = [x, y];
      }
      actions.push({ type: 'pointerUp', button: 0 });
    }
    return { actions, points };
  }

  function dragStrokes(args) {
    if (Array.isArray(args.strokes) && args.strokes.length) return args.strokes;
    if (Array.isArray(args.path) && args.path.length) return [args.path];
    if (args.from && args.to) return [[args.from, args.to]];
    throw new Error('drag needs from+to, path, or strokes');
  }

  // ───────────────────────────────────────────────────────── commands ──
  async function run(cmd, args = {}) {
    switch (cmd) {
      case 'ping':
        return { ok: true, version };

      case 'tabs.list':
        return (await tabInfo()).map((t) => ({ tabId: t.id, active: t.visible, title: t.title, url: t.url }));

      case 'tabs.new': {
        const { context } = await send('browsingContext.create', { type: 'tab' });
        const tab = tabFor(context);
        const url = args.url || 'about:blank';
        const nav = await send('browsingContext.navigate', { context, url, wait: 'complete' });
        const title = (await tabInfo()).find((t) => t.ctx === context);
        return { tabId: tab.id, url: nav.url || url, title: title ? title.title : '' };
      }

      case 'tabs.activate': {
        const tab = await resolveTab(args.tabId);
        await send('browsingContext.activate', { context: tab.ctx });
        const info = (await tabInfo()).find((t) => t.ctx === tab.ctx);
        return { tabId: tab.id, url: info ? info.url : '' };
      }

      case 'tabs.close': {
        const tab = await resolveTab(args.tabId);
        await send('browsingContext.close', { context: tab.ctx });
        return { closed: tab.id };
      }

      case 'navigate': {
        const tab = await resolveTab(args.tabId);
        const t0 = Date.now();
        const nav = await send('browsingContext.navigate', { context: tab.ctx, url: args.url, wait: 'complete' });
        const info = (await tabInfo()).find((t) => t.ctx === tab.ctx);
        return { tabId: tab.id, url: nav.url || args.url, title: info ? info.title : '', ms: Date.now() - t0 };
      }

      case 'screenshot': {
        // Unlike Chrome, Firefox renders a background tab for the capture,
        // so screenshots don't switch tabs.
        const tab = await resolveTab(args.tabId);
        const png = args.format === 'png';
        const format = png ? { type: 'image/png' } : { type: 'image/jpeg', quality: (args.quality || 70) / 100 };
        const { data } = await send('browsingContext.captureScreenshot', { context: tab.ctx, origin: 'viewport', format });
        const info = (await tabInfo()).find((t) => t.ctx === tab.ctx);
        return { dataUrl: `data:image/${png ? 'png' : 'jpeg'};base64,${data}`, url: info ? info.url : '', title: info ? info.title : '' };
      }

      case 'snapshot':
        return snapshotTab(await resolveTab(args.tabId), args);

      case 'click': {
        const tab = await resolveTab(args.tabId);
        if (args.ref == null) {
          const x = Number(args.x), y = Number(args.y);
          if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('click needs a ref, or x and y');
          const front = await ensureFront(tab);
          const { hit } = await callFrame(tab, 0, 'cursor', { x, y, glide: true, ripple: true, hit: true, speed: args.speed });
          const at = await inputAtPoint(tab, x, y);
          await trustedClick(at);
          focusIn(tab, at.num);
          return { clicked: `${Math.round(x)},${Math.round(y)}`, hit, trusted: true, broughtToFront: front };
        }
        const num = frameOf(args.ref);
        if (args.trusted === false) {
          const r = await callFrame(tab, num, 'click', { ref: args.ref, speed: args.speed });
          return { clicked: args.ref, ...r, trusted: false };
        }
        const front = await ensureFront(tab);
        const p = await approachRef(tab, args.ref, { label: 'click', ripple: true, speed: args.speed });
        try {
          await trustedClick(inputAt(tab, num, p));
          focusIn(tab, num);
          return { clicked: args.ref, desc: p.desc, tag: p.tag, trusted: true, broughtToFront: front };
        } catch (e) {
          const r = await callFrame(tab, num, 'click', { ref: args.ref });
          return { clicked: args.ref, ...r, trusted: false, note: errText(e) };
        }
      }

      case 'drag': {
        const tab = await resolveTab(args.tabId);
        const strokes = dragStrokes(args);
        const front = await ensureFront(tab);
        // Points relative to a ref are sent in that ref's frame (see inputAt);
        // the cursor is drawn in the top frame, shifted by the frame offset.
        let offset = [0, 0], shift = [0, 0], ctx = tab.ctx;
        if (args.ref) {
          const num = frameOf(args.ref);
          const r = await callFrame(tab, num, 'rect', { ref: args.ref });
          offset = [r.left, r.top];
          if (num !== 0) { shift = await frameOffset(tab, num); ctx = frameCtxOf(tab, num); }
        }
        const speed = args.speed || defaultSpeed;
        const { actions, points } = dragActions(strokes, offset, speed);
        const moves = actions.filter((a) => a.type === 'pointerMove');
        const cursorAt = (a) => ({ x: a.x + shift[0], y: a.y + shift[1] });
        if (moves.length) await callFrame(tab, 0, 'cursor', { ...cursorAt(moves[0]), glide: true, speed });
        await perform(ctx, mouse(actions));
        if (moves.length) await callFrame(tab, 0, 'cursor', cursorAt(moves[moves.length - 1])).catch(() => {});
        return { strokes: strokes.length, points, trusted: true, broughtToFront: front };
      }

      case 'type': {
        const tab = await resolveTab(args.tabId);
        const num = args.ref ? frameOf(args.ref) : 0;
        let tag = null;
        if (args.ref && num !== 0 && args.trusted !== false) {
          // Key input goes to the focused frame: click the field first.
          await ensureFront(tab);
          const p = await approachRef(tab, args.ref, { label: 'type', speed: args.speed });
          await trustedClick(inputAt(tab, num, p));
          tag = (await callFrame(tab, num, 'focus', { ref: args.ref, clear: args.clear !== false, noGlide: true })).tag;
        } else if (args.ref) {
          tag = (await callFrame(tab, num, 'focus', { ref: args.ref, clear: args.clear !== false, label: 'type', speed: args.speed })).tag;
        }
        const base = { typed: (args.text || '').length, into: tag, submit: !!args.submit };
        if (args.trusted === false) return { ...base, ...(await callFrame(tab, num, 'type', args)), trusted: false };
        try {
          if (args.ref) focusIn(tab, num);
          await typeText(tab, args.text ?? '');
          if (args.submit) await pressCombo(keyTarget(tab), 'Enter');
          return { ...base, trusted: true };
        } catch (e) {
          return { ...base, ...(await callFrame(tab, num, 'type', args)), trusted: false, note: errText(e) };
        }
      }

      case 'key': {
        const tab = await resolveTab(args.tabId);
        parseCombo(args.keys); // a typo should error, not fall back
        try {
          await pressCombo(keyTarget(tab), args.keys);
          return { sent: args.keys, trusted: true };
        } catch (e) {
          return { ...(await callFrame(tab, 0, 'key', args)), sent: args.keys, trusted: false, note: errText(e) };
        }
      }

      case 'upload': {
        const tab = await resolveTab(args.tabId);
        const files = Array.isArray(args.files) ? args.files : [];
        if (!files.length) throw new Error('upload needs files');
        const num = args.ref ? frameOf(args.ref) : 0;
        const ctx = frameCtxOf(tab, num);
        const nonce = Math.random().toString(36).slice(2);
        const { input } = await callFrame(tab, num, 'markFileInput', { ref: args.ref, nonce });
        try {
          const r = await send('script.callFunction', {
            functionDeclaration: TAGGED_FN, target: { context: ctx, sandbox: SANDBOX },
            arguments: [{ type: 'string', value: nonce }], awaitPromise: false, resultOwnership: 'none'
          });
          if (r.type !== 'success' || !r.result.sharedId) throw new Error('file input not reachable');
          await send('input.setFiles', { context: ctx, element: { sharedId: r.result.sharedId }, files });
        } finally {
          callFrame(tab, num, 'unmarkFileInput', { nonce }).catch(() => {});
        }
        return { files: files.map((f) => f.split('/').pop()), input };
      }

      case 'eval': {
        const tab = await resolveTab(args.tabId);
        const r = await send('script.evaluate', {
          expression: args.expression, target: { context: tab.ctx }, awaitPromise: true,
          resultOwnership: 'none', serializationOptions: SERIALIZE, userActivation: true
        });
        if (r.type === 'exception') throw new Error(r.exceptionDetails.text);
        return { value: fromRemote(r.result), via: 'bidi' };
      }

      // hover, scroll, wait, highlight: run in the page, as in Chrome.
      default: {
        const tab = await resolveTab(args.tabId);
        const num = args.frameId != null ? Number(args.frameId) : args.ref ? frameOf(args.ref) : 0;
        return callFrame(tab, num, cmd, args);
      }
    }
  }

  function request(cmd, args = {}, timeoutMs = 30000) {
    if (!session) return Promise.reject(new Error(notConnected()));
    let timer;
    return Promise.race([
      run(cmd, args),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`timeout (${timeoutMs}ms) on ${cmd}`)), timeoutMs); })
    ]).finally(() => clearTimeout(timer));
  }

  return {
    kind: 'firefox',
    start: connect,
    request,
    status: () => (session
      ? { connected: true, kind: 'firefox', browserVersion: session.browserVersion, endpoint: `127.0.0.1:${port}` }
      : { connected: false, kind: 'firefox', error: lastError || 'not connected yet' }),
    async close() {
      clearTimeout(retryTimer);
      if (session) await Promise.race([send('session.end').catch(() => {}), sleep(500)]);
      try { ws && ws.close(); } catch {}
    }
  };
}
