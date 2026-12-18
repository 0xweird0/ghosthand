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
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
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
// Throwaway HOME so the bridge gets its own config/token and never touches yours.
const HOME_DIR = mkdtempSync(join(tmpdir(), 'gc-home-'));
let TOKEN = '';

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
  const proc = spawn(process.execPath, [bridgePath, `--port=${PORT}`], {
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
TOKEN = JSON.parse(readFileSync(join(HOME_DIR, '.config/ghosthand/config.json'), 'utf8')).token;

const chrome = spawn(CHROME, [
  '--headless=new', `--user-data-dir=${profile}`,
  `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`,
  '--no-first-run', '--no-default-browser-check', '--window-size=1366,900',
  `--remote-debugging-port=${PORT + 1}`, 'about:blank'
], { stdio: 'ignore' });

// If the run is interrupted, don't leave the headless browser holding the test ports.
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.once(sig, () => {
    chrome.kill('SIGTERM');
    rmSync(profile, { recursive: true, force: true });
    rmSync(HOME_DIR, { recursive: true, force: true });
    process.exit(130);
  });
}

// Chromium won't open chrome-extension:// URLs from the command line, so open
// the pairing deep link through the DevTools HTTP endpoint.
const pairUrl = `chrome-extension://${EXT_ID}/options.html?token=${TOKEN}&url=ws://127.0.0.1:${PORT}&speed=${opt.speed || 'normal'}`;
for (let i = 0; i < 40; i++) {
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
    connected = /extension: connected/.test(s.text);
    if (!connected) await sleep(250);
  }
  check('extension pairs with bridge', connected);
  if (!connected) throw new Error('extension never connected:\n' + a.logs.join(''));

  // open fixture
  const nt = await a.call('tabs', { action: 'new', url: `${BASE}/` });
  check('tabs.new loads fixture', /tabId/.test(nt.text), `${nt.ms.toFixed(0)}ms`);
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
  check('trusted Control+a', /C-a/.test(keysSeen.text) && /"trusted":true/.test(k1.text), keysSeen.text.trim());
  check('trusted ArrowDown', /ArrowDown/.test(keysSeen.text) && /"trusted":true/.test(k2.text));
  check('trusted Shift+Tab', /S-Tab/.test(keysSeen.text) && /"trusted":true/.test(k3.text));
  const bad = await a.call('key', { keys: 'Hyper+q' });
  check('unknown key errors instead of guessing', bad.isError);

  const cl = await a.call('click', { ref: go });
  bench.clickMs = cl.ms;
  const trusted = await a.call('eval', { expression: 'window.__trustedClick' });
  check('trusted click', !cl.isError && /true/.test(trusted.text), `${cl.ms.toFixed(0)}ms`);
  const sub = await a.call('wait_for', { text: 'Submitted: hello', timeoutMs: 3000 });
  check('form submitted via click', !sub.isError);

  for (const speed of ['fast', 'instant']) {
    const c = await a.call('click', { ref: refOf(full.text, /button "Add 3"/), speed });
    bench[`click_${speed}Ms`] = c.ms;
    check(`click speed=${speed}`, !c.isError, `${c.ms.toFixed(0)}ms`);
  }

  // eval main world
  // coordinate click + drag on an element with no ref
  const pageValue = async (expression) => JSON.parse((await a.call('eval', { expression })).text);
  const box = await pageValue('document.getElementById("pad").getBoundingClientRect().toJSON()');
  const at = (x, y) => [box.left + x, box.top + y];

  const pc = await a.call('click', { x: box.left + 50, y: box.top + 40, speed: 'fast' });
  const [hit] = await pageValue('__pad.clicks');
  check('click at x,y', !pc.isError && hit && Math.abs(hit[0] - 50) <= 1 && Math.abs(hit[1] - 40) <= 1, pc.text);

  check('drag without points errors', (await a.call('drag', {})).isError);

  const dg = await a.call('drag', { from: at(10, 10), to: at(180, 100), speed: 'fast' });
  const dg2 = await a.call('drag', { strokes: [[at(20, 20), at(100, 20), at(100, 90)], [at(30, 90), at(60, 60)]], speed: 'instant' });
  const pad = await pageValue('__pad');
  // 4 presses: the coordinate click above plus three drag strokes.
  check('trusted drag strokes', !dg.isError && !dg2.isError && pad.downs === 4 && pad.ups === 4 && pad.moves > 40,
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

  // second bridge on the same port (another agent session)
  b = mcp(BRIDGE, 'B');
  await b.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e-b', version: '1' } });
  await sleep(800);
  const bs = await b.call('status');
  check('second bridge runs as peer', /\(peer\)/.test(bs.text) && /extension: connected/.test(bs.text), bs.text.split('\n')[0]);
  const bsnap = await b.call('snapshot');
  check('peer can drive the browser', /Landed/.test(bsnap.text));

  // stale tab recovery
  const tl = await a.call('tabs', { action: 'list' });
  const cur = /\* \[(\d+)\]/.exec(tl.text);
  const extra = await a.call('tabs', { action: 'new', url: `${BASE}/landing` });
  const extraId = Number(/"tabId":(\d+)/.exec(extra.text)[1]);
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
  fixture.close();
  await sleep(300);
  rmSync(profile, { recursive: true, force: true });
  rmSync(HOME_DIR, { recursive: true, force: true });
}

if (opt.json) console.log(JSON.stringify({ bench, results, failures }, null, 2));
else {
  console.log('\nbench:', Object.fromEntries(Object.entries(bench).map(([k, v]) => [k, Math.round(v)])));
  console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
}
process.exit(failures ? 1 : 0);
