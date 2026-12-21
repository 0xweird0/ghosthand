#!/usr/bin/env node
/*
 * End-to-end test + benchmark for Ghosthand.
 *
 * Fully isolated: serves a fixture site on a random port, launches a throwaway
 * headless Chromium profile with the extension loaded, starts the bridge on a
 * test port, pairs them through the options deep link, then drives every tool
 * over MCP/stdio exactly like an agent would. Your normal browser and the
 * bridge on 8765 are never touched.
 *
 *   node test/e2e.mjs                       # test ./extension + ./bridge
 *   node test/e2e.mjs --ext=DIR --bridge=FILE --port=8799 --json
 *   node test/e2e.mjs --browser=firefox     # same checks on headless Firefox (WebDriver BiDi)
 *
 * The Chrome run also starts a headless Firefox next to it and checks that one
 * bridge drives both (skip with --no-firefox).
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const opt = Object.fromEntries(process.argv.slice(2).map((a) => {
  const [k, v] = a.replace(/^--/, '').split('=');
  return [k, v ?? true];
}));
const EXT = resolve(opt.ext || join(ROOT, 'extension'));
const BRIDGE = resolve(opt.bridge || join(ROOT, 'bridge/server.mjs'));
const PORT = Number(opt.port || 8799);
const EXT_ID = 'hpkbdojanpoobdodgdkpgpingnomjjii';
const CHROME = opt.chrome || ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
const FIREFOX = opt.browser === 'firefox';
const FIREFOX_BIN = opt.firefox || ['/usr/bin/firefox', '/usr/bin/firefox-esr'].find(existsSync);
// What status says once the browser is ready to drive.
const CONNECTED = FIREFOX ? /firefox: connected \(Firefox/ : /chrome: extension connected/;
// Chrome run: a second, headless Firefox for the two-browser checks.
const MIXED = !FIREFOX && !opt['no-firefox'] && !!FIREFOX_BIN;
// Throwaway HOME so the bridge gets its own config/token and never touches yours.
const HOME_DIR = mkdtempSync(join(tmpdir(), 'gc-home-'));

// ───────────────────────────────────────────────────────────── fixture ──
function bigPage() {
  // ~4k elements of realistic nesting: wrappers around wrappers around text.
  let cards = '';
  for (let i = 0; i < 150; i++) {
    cards += `<div class="card"><div class="inner"><div class="body">
      <h3>Item ${i}</h3>
      <div class="meta"><span>Category ${i % 7}</span> · <span>${i * 3} reviews</span></div>
      <p>Description for item ${i}, with <a href="/item/${i}">a link</a> and some trailing prose.</p>
      <div class="actions"><div><button>Add ${i}</button></div></div>
    </div></div></div>`;
  }
  return `<!doctype html><html><head><title>Fixture</title></head><body>
    <header><nav><a href="/">Home</a> <a href="/about">About</a></nav></header>
    <main>
      <h1>Ghosthand fixture</h1>
      <form id="f" onsubmit="event.preventDefault(); document.getElementById('out').textContent = 'Submitted: ' + document.getElementById('q').value;">
        <label for="q">Search</label> <input id="q" name="q">
        <button id="go" type="submit">Go</button>
      </form>
      <div id="out"></div>
      <div id="keys"></div>
      <div style="display:contents"><button id="contents-btn">Inside contents</button></div>
      <div style="height:0"><button id="zero-wrap-btn" style="position:absolute;top:2000px">In zero wrapper</button></div>
      <div id="late"></div>
      <div id="pad" style="position:fixed;right:20px;top:20px;width:200px;height:120px;background:#eee"></div>
      ${cards}
    </main>
    <script>
      document.getElementById('q').addEventListener('keydown', (e) => {
        if (e.isTrusted) document.getElementById('keys').textContent += '[' + (e.ctrlKey ? 'C-' : '') + (e.shiftKey ? 'S-' : '') + e.key + ']';
      });
      document.getElementById('go').addEventListener('click', (e) => { window.__trustedClick = e.isTrusted; });
      window.__pad = { clicks: [], moves: 0, downs: 0, ups: 0 };
      const pad = document.getElementById('pad');
      pad.addEventListener('click', (e) => { if (e.isTrusted) __pad.clicks.push([e.offsetX, e.offsetY]); });
      pad.addEventListener('pointerdown', (e) => { if (e.isTrusted) __pad.downs++; });
      pad.addEventListener('pointermove', (e) => { if (e.isTrusted && e.buttons === 1) __pad.moves++; });
      pad.addEventListener('pointerup', (e) => { if (e.isTrusted) __pad.ups++; });
    </script>
  </body></html>`;
}

function startFixture() {
  const page = bigPage();
  const srv = createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/redirect') { res.writeHead(302, { Location: '/landing?from=redirect' }); return res.end(); }
    if (u.pathname === '/landing') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<title>Landing</title><h1>Landed</h1>'); }
    if (u.pathname === '/frame') {
      const n = u.searchParams.get('n');
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end(`<!doctype html><body style="margin:0;font:14px sans-serif"><p>Frame ${n}</p>
        <button style="margin-left:120px" onclick="parent.postMessage('FRAME-${n}','*')">Frame ${n} button</button>
        <input placeholder="frame ${n} input" oninput="parent.postMessage('INPUT-${n}:'+this.value,'*')"></body>`);
    }
    if (u.pathname === '/bugs') {
      const cross = u.searchParams.get('x');
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end(`<!doctype html><title>Bugs</title><body style="font:14px sans-serif">
        <div id="log">log:</div>
        <script>const L = (s) => { document.getElementById('log').textContent += ' ' + s; };
          addEventListener('message', (e) => L(typeof e.data === 'string' ? e.data : 'OBJECT-MESSAGE'));</script>
        <iframe title="same frame" src="/frame?n=same" style="margin-left:300px;width:320px;height:110px;border:3px solid #333;padding:5px"></iframe>
        <iframe title="cross frame" src="${cross}/frame?n=cross" style="width:320px;height:110px"></iframe>
        <open-widget><span>slotted light</span></open-widget>
        <closed-widget></closed-widget>
        <div style="position:relative;height:60px">
          <button onclick="L('COVERED')" style="position:absolute;left:0;top:10px;width:200px;height:40px">Covered button</button>
          <div onclick="L('OVERLAY')" style="position:absolute;left:0;top:0;width:400px;height:60px;background:rgba(255,0,0,.4)">cookie banner</div>
        </div>
        <div style="position:relative;height:50px">
          <button onclick="L('PARTIAL')" style="position:absolute;left:0;top:0;width:300px;height:40px">Half covered</button>
          <div style="position:absolute;left:0;top:0;width:150px;height:40px;background:rgba(0,0,255,.4)">sticky</div>
        </div>
        <div id="icons">
          <button onclick="L('ICON-TRASH')"><svg width="16" height="16"><use href="#icon-trash"></use></svg></button>
          <button class="btn"><i class="fa fa-solid fa-bell"></i></button>
          <button data-tooltip="Open settings"><svg width="16" height="16"><rect width="16" height="16"/></svg></button>
          <button><img alt="Close dialog" width="16" height="16" src="data:image/gif;base64,R0lGODlhAQABAAAAACw="></button>
          <button class="cc-button-component"><span class="cc-icon-glyph cc-button-icon"><svg width="16" height="16" data-glyph="message-envelope-fill"><rect width="16" height="16"/></svg></span></button>
          <button class="cc-button-component navigation-friends-icon"><span class="cc-button-icon"><svg width="16" height="16"><rect width="16" height="16"/></svg></span></button>
        </div>
        <label for="up">Choose files</label>
        <input type="file" id="up" multiple style="display:none"
          onchange="L('FILES:' + [...this.files].map((f) => f.name + '=' + f.size).join(','))">
        <closed-upload></closed-upload>
        <input id="late-field" placeholder="late field">
        <script>setTimeout(() => { document.getElementById('late-field').value = 'Field value ready'; }, 500);</script>
        <a href="/landing">Go landing</a>
        <script>
          customElements.define('open-widget', class extends HTMLElement { connectedCallback() {
            const r = this.attachShadow({ mode: 'open' });
            r.innerHTML = '<p>Open shadow HELLO</p><button>Shadow button</button><div><slot></slot></div><p id="late"></p>' +
              '<iframe title="shadow frame" src="/frame?n=shadow" style="width:320px;height:90px"></iframe>';
            r.querySelector('button').onclick = () => L('SHADOW');
            setTimeout(() => { r.getElementById('late').textContent = 'Late shadow text'; }, 600);
          } });
          customElements.define('closed-upload', class extends HTMLElement { connectedCallback() {
            const r = this.attachShadow({ mode: 'closed' });
            r.innerHTML = '<input type="file" aria-label="Closed upload">';
            r.querySelector('input').onchange = (e) => L('CLOSED-FILES:' + [...e.target.files].map((f) => f.name).join(','));
          } });
          customElements.define('closed-widget', class extends HTMLElement { connectedCallback() {
            const r = this.attachShadow({ mode: 'closed' });
            r.innerHTML = '<button>Closed button</button>';
            r.querySelector('button').onclick = () => L('CLOSED');
          } });
        </script></body>`);
    }
    if (u.pathname === '/delayed') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('<title>Delayed</title><div id="x"></div><script>setTimeout(()=>{document.getElementById("x").textContent="Ready now"},700)</script>');
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(page);
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv)));
}

// ───────────────────────────────────────────────────────────── MCP client ──
function mcp(bridgePath, label) {
  const extra = FIREFOX ? ['--browser=firefox', `--firefox-port=${PORT + 1}`] : [`--firefox-port=${PORT + 2}`];
  const proc = spawn(process.execPath, [bridgePath, `--port=${PORT}`, ...extra], {
    stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, HOME: HOME_DIR }
  });
  const logs = [];
  proc.stderr.on('data', (d) => logs.push(String(d)));
  const waiting = new Map();
  let id = 0;
  readline.createInterface({ input: proc.stdout }).on('line', (l) => {
    let m; try { m = JSON.parse(l); } catch { return; }
    const w = waiting.get(m.id);
    if (w) { waiting.delete(m.id); w(m); }
  });
  const rpc = (method, params) => new Promise((res) => {
    const n = ++id;
    waiting.set(n, res);
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n');
  });
  const call = async (name, args = {}) => {
    const t0 = performance.now();
    const m = await rpc('tools/call', { name, arguments: args });
    const ms = performance.now() - t0;
    const r = m.result || {};
    const txt = (r.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    const img = (r.content || []).find((c) => c.type === 'image');
    return { ms, text: txt, image: img, isError: !!r.isError };
  };
  return { proc, rpc, call, logs, label, kill: () => proc.kill('SIGTERM') };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
let failures = 0;
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  if (!ok) failures++;
  if (!opt.json) console.log(`${ok ? '✓' : '✗'} ${name}${detail ? `  — ${detail}` : ''}`);
}
const tabIdOf = (s) => { const id = /opened tab (f?\d+)/.exec(s)[1]; return /^\d+$/.test(id) ? Number(id) : id; };
const isTrustedKey = (r) => !r.isError && /^pressed /.test(r.text) && !/synthetic/.test(r.text);
const refOf = (snap, re) => {
  const line = snap.split('\n').find((l) => re.test(l));
  const m = line && /\[([\d:]+)\]/.exec(line);
  return m ? m[1] : null;
};

// ───────────────────────────────────────────────────────────────── run ──
const fixture = await startFixture();
const BASE = `http://127.0.0.1:${fixture.address().port}`;
const profile = mkdtempSync(join(tmpdir(), 'gc-e2e-'));
const bench = {};

const a = mcp(BRIDGE, 'A');
await a.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '1' } });
await sleep(400);

const chrome = FIREFOX
  ? spawn(FIREFOX_BIN, [
      '--headless', '--profile', profile, '--no-remote', '--window-size=1366,900',
      `--remote-debugging-port=${PORT + 1}`, 'about:blank'
    ], { stdio: 'ignore' })
  : spawn(CHROME, [
      '--headless=new', `--user-data-dir=${profile}`,
      `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`,
      '--no-first-run', '--no-default-browser-check', '--window-size=1366,900',
      `--remote-debugging-port=${PORT + 1}`, 'about:blank'
    ], { stdio: 'ignore' });

const ffProfile = MIXED ? mkdtempSync(join(tmpdir(), 'gc-e2e-ff-')) : null;
const firefox = MIXED
  ? spawn(FIREFOX_BIN, ['--headless', '--profile', ffProfile, '--no-remote', '--window-size=1366,900',
      `--remote-debugging-port=${PORT + 2}`, 'about:blank'], { stdio: 'ignore' })
  : null;

// If the run is interrupted, don't leave the headless browser holding the test ports.
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.once(sig, () => {
    chrome.kill('SIGTERM');
    if (firefox) { firefox.kill('SIGTERM'); rmSync(ffProfile, { recursive: true, force: true }); }
    rmSync(profile, { recursive: true, force: true });
    rmSync(HOME_DIR, { recursive: true, force: true });
    process.exit(130);
  });
}

// Chromium won't open chrome-extension:// URLs from the command line, so open
// the pairing deep link through the DevTools HTTP endpoint.
// No token in the link: the bridge pairs the extension by itself (checked below).
const pairUrl = `chrome-extension://${EXT_ID}/options.html?url=ws://127.0.0.1:${PORT}&speed=${opt.speed || 'normal'}`;
for (let i = 0; i < 40 && !FIREFOX; i++) {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT + 1}/json/new?${encodeURIComponent(pairUrl)}`, { method: 'PUT' });
    if (r.ok) break;
  } catch {}
  await sleep(250);
}

let b;
try {
  // wait for pairing
  let connected = false;
  for (let i = 0; i < 60 && !connected; i++) {
    const s = await a.call('status');
    connected = CONNECTED.test(s.text);
    if (!connected) await sleep(250);
  }
  check(FIREFOX ? 'bridge connects to Firefox' : 'extension pairs with the bridge by itself (no token pasted)', connected);
  if (!connected) throw new Error('extension never connected:\n' + a.logs.join(''));

  // Automatic pairing trusts only the extension's origin: a web page (any
  // other origin) without the token gets nothing.
  if (!FIREFOX) {
    const { default: WS } = await import(join(dirname(BRIDGE), 'node_modules/ws/index.js'));
    const reply = await new Promise((res) => {
      const w = new WS(`ws://127.0.0.1:${PORT}`, { origin: 'https://evil.example' });
      w.on('open', () => w.send(JSON.stringify({ type: 'hello', token: '', agent: 'ghosthand-extension', version: '0' })));
      w.on('message', (m) => { res(JSON.parse(String(m))); w.close(); });
      w.on('error', () => res({ type: 'error' }));
      setTimeout(() => res({ type: 'timeout' }), 3000);
    });
    check('a web page origin without the token is refused', reply.type === 'denied' && !reply.token, JSON.stringify(reply));
  }

  // open fixture
  const nt = await a.call('tabs', { action: 'new', url: `${BASE}/` });
  check('tabs.new loads fixture', /^opened tab f?\d+/.test(nt.text), `${nt.ms.toFixed(0)}ms`);
  bench.tabsNewMs = nt.ms;

  // snapshots
  await a.call('snapshot'); // warm-up (injection, JIT)
  const runs = [];
  let full;
  for (let i = 0; i < 3; i++) { full = await a.call('snapshot', { maxNodes: 5000 }); runs.push(full.ms); }
  bench.snapshotFullMs = Math.min(...runs);
  bench.snapshotFullChars = full.text.length;
  bench.snapshotFullLines = full.text.split('\n').length;
  check('full snapshot', !full.isError && /Ghosthand fixture/.test(full.text),
    `${bench.snapshotFullMs.toFixed(0)}ms, ${bench.snapshotFullChars} chars, ${bench.snapshotFullLines} lines`);

  const inter = await a.call('snapshot', { mode: 'interactive', maxNodes: 5000 });
  bench.snapshotInteractiveChars = inter.text.length;
  bench.snapshotInteractiveMs = inter.ms;
  check('interactive snapshot', !inter.isError && /button "Go"/.test(inter.text),
    `${inter.ms.toFixed(0)}ms, ${inter.text.length} chars`);

  const vp = await a.call('snapshot', { viewportOnly: true });
  bench.snapshotViewportChars = vp.text.length;
  check('viewportOnly snapshot', !vp.isError && /Ghosthand fixture/.test(vp.text) && !/Item 140/.test(vp.text),
    `${vp.text.length} chars`);

  check('display:contents child visible', /Inside contents/.test(full.text));
  check('zero-size wrapper child visible', /In zero wrapper/.test(full.text));
  check('no duplicated wrapper text', (full.text.match(/Description for item 5,/g) || []).length === 1,
    `${(full.text.match(/Description for item 5,/g) || []).length} copies of one paragraph`);
  check('main-frame refs unprefixed', /^\s*\[\d+\] /m.test(full.text));

  // type + key + click
  const q = refOf(full.text, /textbox "Search"/);
  const go = refOf(full.text, /button "Go"/);
  const ty = await a.call('type', { ref: q, text: 'hello' });
  bench.typeMs = ty.ms;
  check('type', !ty.isError && /typed 5/.test(ty.text), `${ty.ms.toFixed(0)}ms`);

  const k1 = await a.call('key', { keys: 'Control+a' });
  const k2 = await a.call('key', { keys: 'ArrowDown' });
  const k3 = await a.call('key', { keys: 'Shift+Tab' });
  await a.call('click', { ref: q }); // refocus input
  const keysSeen = await a.call('eval', { expression: 'document.getElementById("keys").textContent' });
  check('trusted Control+a', /C-a/.test(keysSeen.text) && isTrustedKey(k1), keysSeen.text.trim());
  check('trusted ArrowDown', /ArrowDown/.test(keysSeen.text) && isTrustedKey(k2));
  check('trusted Shift+Tab', /S-Tab/.test(keysSeen.text) && isTrustedKey(k3));
  const bad = await a.call('key', { keys: 'Hyper+q' });
  check('unknown key errors instead of guessing', bad.isError);

  const cl = await a.call('click', { ref: go });
  bench.clickMs = cl.ms;
  const trusted = await a.call('eval', { expression: 'window.__trustedClick' });
  check('trusted click', !cl.isError && /true/.test(trusted.text), `${cl.ms.toFixed(0)}ms`);
  const sub = await a.call('wait_for', { text: 'Submitted: hello', timeoutMs: 3000 });
  check('form submitted via click', !sub.isError);

  // typing speed by length (Chrome inserts text in one go; Firefox sends keys)
  for (const n of [20, 200, 2000]) {
    const text = 'abcdefghij'.repeat(n / 10);
    const t = await a.call('type', { ref: q, text, speed: 'instant' });
    const len = await a.call('eval', { expression: 'document.getElementById("q").value.length' });
    bench[`type${n}Ms`] = t.ms;
    check(`type ${n} chars`, !t.isError && Number(len.text) === n, `${t.ms.toFixed(0)}ms, field has ${len.text}`);
  }

  for (const speed of ['fast', 'instant']) {
    const c = await a.call('click', { ref: refOf(full.text, /button "Add 3"/), speed });
    bench[`click_${speed}Ms`] = c.ms;
    check(`click speed=${speed}`, !c.isError, c.isError ? c.text : `${c.ms.toFixed(0)}ms`);
  }

  // hidden tab: no glide stall, no requestAnimationFrame hang on scroll-into-view
  const fixtureTab = tabIdOf(nt.text);
  const coverTab = tabIdOf((await a.call('tabs', { action: 'new', url: 'about:blank' })).text);
  const hiddenState = await a.call('eval', { expression: 'document.visibilityState', tabId: fixtureTab });
  const hc = await a.call('click', { ref: refOf(full.text, /button "Add 140"/), tabId: fixtureTab });
  bench.clickHiddenTabMs = hc.ms;
  check('click in a hidden tab brings it to the front, no stall', !hc.isError && hc.ms < 2000 && /front/.test(hc.text),
    `${hc.ms.toFixed(0)}ms, tab was ${hiddenState.text.replace(/"/g, '')}: ${hc.text}`);
  await a.call('tabs', { action: 'close', tabId: coverTab });
  await a.call('tabs', { action: 'activate', tabId: fixtureTab });

  // eval main world
  // coordinate click + drag on an element with no ref
  const pageValue = async (expression) => JSON.parse((await a.call('eval', { expression })).text);
  const box = await pageValue('document.getElementById("pad").getBoundingClientRect().toJSON()');
  const at = (x, y) => [box.left + x, box.top + y];

  const pc = await a.call('click', { x: box.left + 50, y: box.top + 40, speed: 'fast' });
  const [hit] = await pageValue('__pad.clicks');
  check('click at x,y', !pc.isError && hit && Math.abs(hit[0] - 50) <= 1 && Math.abs(hit[1] - 40) <= 1, pc.text);
  check('click at x,y names the element hit', /→ \[\d+\] generic <div>/.test(pc.text), pc.text);

  check('drag without points errors', (await a.call('drag', {})).isError);

  const dg = await a.call('drag', { from: at(10, 10), to: at(180, 100), speed: 'fast' });
  const dg2 = await a.call('drag', { strokes: [[at(20, 20), at(100, 20), at(100, 90)], [at(30, 90), at(60, 60)]], speed: 'instant' });
  const pad = await pageValue('__pad');
  // 4 presses: the coordinate click above plus three drag strokes.
  check('trusted drag strokes', !dg.isError && !dg2.isError && pad.downs === 4 && pad.ups === 4 && pad.moves > 20,
    `${dg.text}; ${dg2.text}; downs ${pad.downs}, moves ${pad.moves}`);

  const ev = await a.call('eval', { expression: 'typeof window.__trustedClick' });
  check('eval sees page globals', /boolean/.test(ev.text));

  // wait_for on a late mutation
  await a.call('navigate', { url: `${BASE}/delayed` });
  const w = await a.call('wait_for', { text: 'Ready now', timeoutMs: 4000 });
  check('wait_for picks up DOM mutation', !w.isError, `${w.ms.toFixed(0)}ms (text appears at ~700ms)`);

  // redirect navigation
  const nav = await a.call('navigate', { url: `${BASE.replace('127.0.0.1', 'localhost')}/redirect`, timeoutMs: 25000 });
  bench.navigateRedirectMs = nav.ms;
  check('navigate through redirect', /landing/.test(nav.text) && nav.ms < 5000, `${nav.ms.toFixed(0)}ms`);

  // screenshot
  const shot = await a.call('screenshot');
  check('screenshot returns inline image', !!(shot.image && shot.image.data && /saved:/.test(shot.text)),
    shot.image ? `${shot.image.mimeType}, ${(shot.image.data.length * 0.75 / 1024).toFixed(0)}KB` : shot.text);

  // screenshots back to back (captureVisibleTab allows only 2 per second)
  const burst = [];
  const t0 = performance.now();
  for (let i = 0; i < 5; i++) burst.push(await a.call('screenshot'));
  bench.screenshotBurst5Ms = performance.now() - t0;
  check('5 screenshots back to back', burst.every((s) => !s.isError && s.image),
    `${burst.filter((s) => s.image).length}/5 ok, ${bench.screenshotBurst5Ms.toFixed(0)}ms total`);

  // iframes, shadow DOM, covered targets, navigation during a command
  const CROSS = BASE.replace('127.0.0.1', 'localhost');
  await a.call('navigate', { url: `${BASE}/bugs?x=${encodeURIComponent(CROSS)}` });
  const lateShadow = await a.call('wait_for', { text: 'Late shadow text', timeoutMs: 3000 });
  check('wait_for sees shadow DOM text', !lateShadow.isError, `${lateShadow.ms.toFixed(0)}ms (appears at ~600ms)`);
  await sleep(300); // let both frames finish loading
  const fs = await a.call('snapshot');
  bench.snapshotFramesMs = fs.ms;
  const frameRef = refOf(fs.text, /button "Frame same button"/);
  const crossRef = refOf(fs.text, /button "Frame cross button"/);
  check('snapshot expands same-origin iframe', /^\d+:\d+$/.test(frameRef || ''), `ref ${frameRef}, ${fs.ms.toFixed(0)}ms`);
  check('snapshot expands cross-origin iframe', /^\d+:\d+$/.test(crossRef || ''), `ref ${crossRef}`);
  check('snapshot shows open shadow DOM', /Open shadow HELLO/.test(fs.text) && /button "Shadow button"/.test(fs.text));
  check('snapshot shows closed shadow DOM', /button "Closed button"/.test(fs.text));
  check('snapshot shows slotted content once', (fs.text.match(/slotted light/g) || []).length === 1);
  const shadowFrameRef = refOf(fs.text, /button "Frame shadow button"/);
  check('snapshot expands iframe inside shadow DOM', /^\d+:\d+$/.test(shadowFrameRef || ''), `ref ${shadowFrameRef}`);
  const again = await a.call('snapshot');
  bench.snapshotFramesRepeatMs = again.ms;
  check('repeat snapshot keeps frame refs', refOf(again.text, /button "Frame same button"/) === frameRef, `${again.ms.toFixed(0)}ms`);

  const logHas = async (s) => !(await a.call('wait_for', { text: s, timeoutMs: 2000 })).isError;
  const fc = await a.call('click', { ref: frameRef, speed: 'fast' });
  check('trusted click inside same-origin iframe', !fc.isError && await logHas('FRAME-same'), `${fc.ms.toFixed(0)}ms`);
  const xc = await a.call('click', { ref: crossRef, speed: 'fast' });
  check('trusted click inside cross-origin iframe', !xc.isError && await logHas('FRAME-cross'), xc.isError ? xc.text : '');
  const ft = await a.call('type', { ref: refOf(fs.text, /textbox "frame same input"/), text: 'hi', speed: 'fast' });
  check('trusted type inside iframe', !ft.isError && await logHas('INPUT-same:hi'), ft.text);
  const sfc = await a.call('click', { ref: shadowFrameRef, speed: 'fast' });
  check('trusted click inside shadow-DOM iframe', !sfc.isError && await logHas('FRAME-shadow'), sfc.isError ? sfc.text : '');
  // Only the shadow-DOM iframe needs the postMessage fallback; normal iframes post nothing the page can see.
  const leaks = await pageValue('(document.getElementById("log").textContent.match(/OBJECT-MESSAGE/g) || []).length');
  check('page sees no Ghosthand messages for normal iframes', leaks <= (FIREFOX ? 0 : 1), `${leaks} internal message(s) seen by the page (1 expected, from the shadow-DOM iframe)`);

  const sc = await a.call('click', { ref: refOf(fs.text, /button "Shadow button"/), speed: 'fast' });
  check('click in open shadow DOM', !sc.isError && await logHas('SHADOW'));
  const cc = await a.call('click', { ref: refOf(fs.text, /button "Closed button"/), speed: 'fast' });
  check('click in closed shadow DOM', !cc.isError && await logHas('CLOSED'));

  const cov = await a.call('click', { ref: refOf(fs.text, /button "Covered button"/), speed: 'fast' });
  const overlayHit = await pageValue('document.getElementById("log").textContent.includes("OVERLAY")');
  check('covered target errors and names the cover', cov.isError && /covered by \[\d+\]/.test(cov.text) && !overlayHit, cov.text);
  const part = await a.call('click', { ref: refOf(fs.text, /button "Half covered"/), speed: 'fast' });
  check('half-covered target clicked on its free side', !part.isError && await logHas('PARTIAL'));

  // icon-only buttons get names from sprite ids, icon classes, tooltips, img alt
  check('icon names: svg sprite', /button "trash"/.test(fs.text));
  check('icon names: icon class', /button "bell"/.test(fs.text));
  check('icon names: tooltip attribute', /button "Open settings"/.test(fs.text));
  check('icon names: img alt', /button "Close dialog"/.test(fs.text));
  check('icon names: glyph attribute beats wrapper class', /button "message envelope"/.test(fs.text) && !/"cc button"/.test(fs.text));
  check('icon names: *-icon class', /button "navigation friends"/.test(fs.text));

  // rects: center + size, shifted into top-frame coordinates for frame nodes
  const rs = await a.call('snapshot', { rects: true });
  bench.snapshotRectsMs = rs.ms;
  const rectOf = (re) => { const m = / @(-?\d+),(-?\d+) (\d+)x(\d+)$/.exec(rs.text.split('\n').find((l) => re.test(l)) || ''); return m && m.slice(1).map(Number); };
  const trashRect = rectOf(/button "trash"/);
  const trashTrue = await pageValue('(() => { const r = document.querySelector("#icons button").getBoundingClientRect(); return [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)]; })()');
  check('rects: node center matches the page', trashRect && Math.abs(trashRect[0] - trashTrue[0]) <= 1 && Math.abs(trashRect[1] - trashTrue[1]) <= 1,
    `${trashRect} vs ${trashTrue}, ${rs.ms.toFixed(0)}ms`);
  const frameBtn = rectOf(/button "Frame same button"/);
  const frameBox = await pageValue('(() => { const r = document.querySelector("iframe").getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom]; })()');
  check('rects: frame nodes in top-frame coordinates', frameBtn && frameBtn[0] > frameBox[0] && frameBtn[0] < frameBox[2] && frameBtn[1] > frameBox[1] && frameBtn[1] < frameBox[3],
    `${frameBtn} inside ${frameBox.map(Math.round)}`);
  const viaRect = await a.call('click', { x: trashRect[0], y: trashRect[1], speed: 'instant' });
  check('click at a rect center hits that node', /→ \[\d+\] button "trash"/.test(viaRect.text) && await logHas('ICON-TRASH'), viaRect.text);

  // upload: through a label, into a closed shadow root, and the no-ref rules
  const fileA = join(HOME_DIR, 'notes.txt'); const fileB = join(HOME_DIR, 'data.bin');
  writeFileSync(fileA, 'hello upload'); writeFileSync(fileB, Buffer.alloc(2048, 7));
  const up = await a.call('upload', { ref: refOf(fs.text, /label "Choose files"/), files: [fileA, fileB] });
  bench.uploadMs = up.ms;
  check('upload through a label', !up.isError && await logHas('FILES:notes.txt=12,data.bin=2048'), `${up.text}, ${up.ms.toFixed(0)}ms`);
  const upClosed = await a.call('upload', { ref: refOf(fs.text, /"Closed upload"/), files: [fileA] });
  check('upload into a closed shadow root', !upClosed.isError && await logHas('CLOSED-FILES:notes.txt'), upClosed.text);
  const upAmbiguous = await a.call('upload', { files: [fileA] });
  check('upload without ref refuses when ambiguous', upAmbiguous.isError && /2 file inputs/.test(upAmbiguous.text), upAmbiguous.text);
  const upMissing = await a.call('upload', { ref: refOf(fs.text, /label "Choose files"/), files: ['/no/such/file.txt'] });
  check('upload of a missing file errors', upMissing.isError && /not a file/.test(upMissing.text), upMissing.text);

  // wait_for: text that only exists as a form field's value
  const wf = await a.call('wait_for', { text: 'Field value ready', timeoutMs: 3000 });
  check('wait_for finds text in a form field', !wf.isError && /in a form field/.test(wf.text), wf.text);

  // result wording
  const hv = await a.call('hover', { ref: refOf(fs.text, /button "Half covered"/), speed: 'instant' });
  check('hover result names the element', /^hovered \[\d+\] button "Half covered" <button>/.test(hv.text), hv.text);
  const cr = await a.call('click', { ref: refOf(fs.text, /button "Half covered"/), speed: 'instant' });
  check('ref click result names the element', /^clicked \[\d+\] button "Half covered" <button>/.test(cr.text), cr.text);
  const st = await a.call('status');
  check('status shows both versions, no mismatch', /bridge: v\d+\.\d+\.\d+/.test(st.text) && (FIREFOX ? CONNECTED : /chrome: extension connected \(v/).test(st.text) && !/WARNING/.test(st.text),
    st.text.split('\n').slice(0, 2).join(' | '));

  const nv = await a.call('click', { ref: refOf(fs.text, /link "Go landing"/), trusted: false, speed: 'fast' });
  await sleep(500);
  const where = await pageValue('location.pathname');
  check('synthetic click that navigates reports success', !nv.isError && where === '/landing', `${nv.text} → ${where}`);

  // one bridge, two browsers: Firefox tabs are "f<n>", a tabId picks the browser
  if (MIXED) {
    let both = '';
    for (let i = 0; i < 40 && !/firefox: connected/.test(both); i++) { both = (await a.call('status')).text; if (!/firefox: connected/.test(both)) await sleep(250); }
    check('status shows Chrome and Firefox connected', /chrome: extension connected/.test(both) && /firefox: connected/.test(both),
      both.split('\n').slice(1, 3).join(' | '));
    const ffNew = await a.call('tabs', { action: 'new', url: `${BASE}/`, browser: 'firefox' });
    const ffTab = /opened tab (f\d+)/.exec(ffNew.text)?.[1];
    check('tabs new browser=firefox gives an f-id', !!ffTab, ffNew.text);
    const both2 = await a.call('tabs', { action: 'list' });
    check('tabs list shows both browsers', /^chrome:/m.test(both2.text) && /^firefox:/m.test(both2.text) && both2.text.includes(`[${ffTab}]`));
    const ffSnap = await a.call('snapshot', { mode: 'interactive' });
    check('calls without a tab follow the Firefox tab', /textbox "Search"/.test(ffSnap.text) && /^Ghosthand fixture|Fixture/.test(ffSnap.text), ffSnap.text.split('\n')[0]);
    await a.call('type', { ref: refOf(ffSnap.text, /textbox "Search"/), text: 'mixed', speed: 'instant' });
    await a.call('click', { ref: refOf(ffSnap.text, /button "Go"/), speed: 'instant' });
    check('trusted type + click in the Firefox tab', !(await a.call('wait_for', { text: 'Submitted: mixed', timeoutMs: 3000 })).isError);
    const chromeWhere = await a.call('eval', { expression: 'location.pathname', tabId: fixtureTab });
    const ffWhere = await a.call('eval', { expression: 'document.getElementById("out").textContent' });
    check('a Chrome tabId goes to Chrome in between', /landing/.test(chromeWhere.text) && /Submitted: mixed/.test(ffWhere.text), `${chromeWhere.text} / ${ffWhere.text}`);
    const badTab = await a.call('snapshot', { tabId: 'f999' });
    check('unknown Firefox tab errors', badTab.isError && /f999/.test(badTab.text), badTab.text);
    await a.call('tabs', { action: 'close', tabId: ffTab });
    await a.call('tabs', { action: 'activate', tabId: fixtureTab }); // back to Chrome for the rest
  }

  // second bridge on the same port (another agent session)
  b = mcp(BRIDGE, 'B');
  await b.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e-b', version: '1' } });
  await sleep(800);
  const bs = await b.call('status');
  check('second bridge runs as peer', /\(peer\)/.test(bs.text) && CONNECTED.test(bs.text), bs.text.split('\n')[0]);
  const bsnap = await b.call('snapshot');
  check('peer can drive the browser', /Landed/.test(bsnap.text));

  // stale tab recovery
  const tl = await a.call('tabs', { action: 'list' });
  const cur = /\* \[(\d+)\]/.exec(tl.text);
  const extra = await a.call('tabs', { action: 'new', url: `${BASE}/landing` });
  const extraId = tabIdOf(extra.text);
  await b.call('tabs', { action: 'close', tabId: extraId }); // closed behind A's back
  const after = await a.call('snapshot');
  check('closed current tab falls back to active tab', !after.isError && /is gone/.test(after.text), cur ? '' : '');

  // primary exits → peer takes over
  a.kill();
  await sleep(1500);
  const bs2 = await b.call('status');
  check('peer takes over when primary exits', /\(primary\)/.test(bs2.text), bs2.text.split('\n')[0]);
} catch (e) {
  check('run completed', false, String(e.message || e));
} finally {
  a.kill();
  b && b.kill();
  chrome.kill('SIGTERM');
  if (firefox) firefox.kill('SIGTERM');
  fixture.close();
  await sleep(300);
  rmSync(profile, { recursive: true, force: true });
  if (ffProfile) rmSync(ffProfile, { recursive: true, force: true });
  rmSync(HOME_DIR, { recursive: true, force: true });
}

if (opt.json) console.log(JSON.stringify({ bench, results, failures }, null, 2));
else {
  console.log('\nbench:', Object.fromEntries(Object.entries(bench).map(([k, v]) => [k, Math.round(v)])));
  console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
}
process.exit(failures ? 1 : 0);
