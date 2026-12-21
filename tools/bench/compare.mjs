#!/usr/bin/env node
/*
 * Head-to-head benchmark: Ghosthand vs other browser MCP servers, driven over
 * MCP/stdio exactly as an agent would, on the same pages.
 *
 *   node tools/bench/compare.mjs                 # all servers, 5 runs each
 *   node tools/bench/compare.mjs --runs=3 --only=ghosthand,playwright
 *   node tools/bench/compare.mjs --no-web        # local pages only
 *   node tools/bench/compare.mjs --json > results.json
 *
 * Measures, per server: response size of each call (what the agent pays in
 * tokens, estimated as chars / 4), latency (median), whether a click and
 * typing really happen, and what the page-reading tool can see (iframes,
 * shadow DOM, names of icon-only buttons). Every browser runs headless with
 * a fresh profile. Competitors run from npm (`npx -y <pkg>@latest`).
 */
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const opt = Object.fromEntries(process.argv.slice(2).map((a) => { const [k, v] = a.replace(/^--/, '').split('='); return [k, v ?? true]; }));
const RUNS = Number(opt.runs || 5);
const CHROME = opt.chrome || ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
const FIREFOX = opt.firefox || ['/usr/bin/firefox', '/usr/bin/firefox-esr'].find(existsSync);
const log = (...a) => { if (!opt.json) console.error(...a); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Desktop proxy settings (KDE/GNOME) would apply to every browser here; run
// them all with a direct connection so they are measured alike.
const ENV = { ...process.env };
for (const k of ['XDG_CURRENT_DESKTOP', 'DESKTOP_SESSION', 'KDE_FULL_SESSION', 'KDE_SESSION_VERSION', 'GNOME_DESKTOP_SESSION_ID', 'http_proxy', 'https_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY']) delete ENV[k];

// ───────────────────────────────────────────────────────────── pages ──
function pages(base, cross) {
  let cards = '';
  for (let i = 0; i < 150; i++) {
    cards += `<div class="card"><div class="inner"><h3>Item ${i}</h3><div class="meta"><span>Category ${i % 7}</span> · <span>${i * 3} reviews</span></div>
      <p>Description for item ${i}, with <a href="/item/${i}">a link</a>.</p><div class="actions"><button>Add ${i}</button></div></div></div>`;
  }
  return {
    '/form': `<!doctype html><title>Form</title><h1>Search</h1>
      <form onsubmit="event.preventDefault(); out.textContent = 'Submitted: ' + q.value">
        <label for="q">Query</label> <input id="q"> <button id="go">Go</button></form><p id="out"></p>
      <script>go.addEventListener('click', (e) => { window.__trusted = e.isTrusted; });</script>`,
    '/big': `<!doctype html><title>Catalog</title><h1>Catalog</h1><main>${cards}</main>`,
    '/frame': `<!doctype html><body><p>Frame text</p><button>Same frame button</button></body>`,
    '/xframe': `<!doctype html><body><p>Frame text</p><button>Cross frame button</button></body>`,
    '/tricky': `<!doctype html><title>Tricky</title><h1>Tricky page</h1>
      <iframe title="same" src="/frame" width="300" height="80"></iframe>
      <iframe title="cross" src="${cross}/xframe" width="300" height="80"></iframe>
      <open-box></open-box><closed-box></closed-box>
      <svg width="0" height="0"><symbol id="icon-trash"><rect width="16" height="16"/></symbol></svg>
      <button><svg width="16" height="16"><use href="#icon-trash"></use></svg></button>
      <button><i class="fa fa-solid fa-bell"></i></button>
      <script>
        customElements.define('open-box', class extends HTMLElement { connectedCallback() { this.attachShadow({ mode: 'open' }).innerHTML = '<button>Open shadow button</button>'; } });
        customElements.define('closed-box', class extends HTMLElement { connectedCallback() { this.attachShadow({ mode: 'closed' }).innerHTML = '<button>Closed shadow button</button>'; } });
      </script>`
  };
}

function startFixture() {
  let routes = {};
  const srv = createServer((req, res) => {
    const html = routes[new URL(req.url, 'http://x').pathname];
    res.writeHead(html ? 200 : 404, { 'content-type': 'text/html' });
    res.end(html || 'not found');
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => {
    const port = srv.address().port;
    routes = pages(`http://127.0.0.1:${port}`, `http://localhost:${port}`);
    r({ srv, base: `http://127.0.0.1:${port}` });
  }));
}

// ──────────────────────────────────────────────────────────── MCP client ──
// Competitors run in a scratch folder: some write snapshot files into cwd.
const WORK = mkdtempSync(join(tmpdir(), 'ghb-work-'));
function mcp(cmd, args, env = ENV) {
  const proc = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'], env, cwd: WORK });
  const stderr = [];
  proc.stderr.on('data', (d) => stderr.push(String(d)));
  const waiting = new Map();
  let id = 0;
  readline.createInterface({ input: proc.stdout }).on('line', (l) => {
    let m; try { m = JSON.parse(l); } catch { return; }
    const w = waiting.get(m.id);
    if (w) { waiting.delete(m.id); w(m); }
  });
  const rpc = (method, params, timeoutMs = 60000) => new Promise((res, rej) => {
    const n = ++id;
    const t = setTimeout(() => { waiting.delete(n); rej(new Error(`${method} timed out`)); }, timeoutMs);
    waiting.set(n, (m) => { clearTimeout(t); res(m); });
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n');
  });
  const call = async (name, args = {}) => {
    const t0 = performance.now();
    const m = await rpc('tools/call', { name, arguments: args });
    const ms = performance.now() - t0;
    const r = m.result || {};
    const text = (r.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    return { ms, text, isError: !!r.isError || !!m.error, error: m.error && m.error.message };
  };
  const init = async () => {
    await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'ghosthand-bench', version: '1' } }, 120000);
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  };
  return { proc, call, init, stderr, kill: () => proc.kill('SIGTERM') };
}

const jsonValue = (text) => {
  // Each server wraps evaluate results differently; find the JSON value in it
  // (Playwright puts it under "### Result", after the code it ran).
  const sec = /### Result\s*\n([\s\S]*?)(?=\n### |$)/.exec(text);
  if (sec) text = sec[1];
  const m = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const body = (m ? m[1] : text).trim();
  try { return JSON.parse(body); } catch {}
  const line = body.split('\n').find((l) => /^\s*["\d\[{tfn]/.test(l));
  try { return JSON.parse(line); } catch { return body; }
};

// ─────────────────────────────────────────────────────────── servers ──
// Each adapter: start(), navigate(url), read() → text, refOf(text, role, name),
// click(ref), type(ref, text), evaluate(js) → value, stop().
const SERVERS = {
  ghosthand: {
    label: 'Ghosthand (Chrome)',
    async start(ctx) {
      const home = mkdtempSync(join(tmpdir(), 'ghb-home-'));
      const profile = mkdtempSync(join(tmpdir(), 'ghb-chrome-'));
      const port = 8790;
      const c = mcp(process.execPath, [join(ROOT, 'bridge/server.mjs'), `--port=${port}`, `--firefox-port=${port + 3}`], { ...ENV, HOME: home });
      await c.init();
      const browser = spawn(CHROME, ['--headless=new', `--user-data-dir=${profile}`, `--disable-extensions-except=${join(ROOT, 'extension')}`,
        `--load-extension=${join(ROOT, 'extension')}`, '--no-first-run', '--no-default-browser-check', '--window-size=1280,900',
        `--remote-debugging-port=${port + 1}`, 'about:blank'], { stdio: 'ignore', env: ENV });
      const pair = `chrome-extension://hpkbdojanpoobdodgdkpgpingnomjjii/options.html?url=ws://127.0.0.1:${port}&speed=instant`;
      for (let i = 0; i < 40; i++) {
        try { if ((await fetch(`http://127.0.0.1:${port + 1}/json/new?${encodeURIComponent(pair)}`, { method: 'PUT' })).ok) break; } catch {}
        await sleep(250);
      }
      for (let i = 0; i < 60 && !/chrome: extension connected/.test((await c.call('status')).text); i++) await sleep(250);
      const tab = /opened tab (\d+)/.exec((await c.call('tabs', { action: 'new', url: 'about:blank' })).text)[1];
      Object.assign(ctx, { c, browser, cleanup: [home, profile], tab: Number(tab) });
    },
    navigate: (ctx, url) => ctx.c.call('navigate', { url, tabId: ctx.tab }),
    read: (ctx) => ctx.c.call('snapshot', { tabId: ctx.tab, maxNodes: 100000 }),
    readInteractive: (ctx) => ctx.c.call('snapshot', { tabId: ctx.tab, mode: 'interactive', maxNodes: 100000 }),
    refOf: (text, role, name) => (new RegExp(`\\[([\\d:]+)\\] ${role} "${name}"`).exec(text) || [])[1],
    click: (ctx, ref) => ctx.c.call('click', { ref, tabId: ctx.tab, speed: 'instant' }),
    type: (ctx, ref, text) => ctx.c.call('type', { ref, text, tabId: ctx.tab, speed: 'instant' }),
    evaluate: async (ctx, js) => jsonValue((await ctx.c.call('eval', { expression: js, tabId: ctx.tab })).text)
  },

  'ghosthand-firefox': {
    label: 'Ghosthand (Firefox)',
    async start(ctx) {
      const home = mkdtempSync(join(tmpdir(), 'ghb-home-'));
      const profile = mkdtempSync(join(tmpdir(), 'ghb-ff-'));
      const port = 8795;
      // A direct connection, like the other browsers here (see ENV above).
      writeFileSync(join(profile, 'user.js'), 'user_pref("network.proxy.type", 0);\n');
      const browser = spawn(FIREFOX, ['--headless', '--profile', profile, '--no-remote', '--window-size=1280,900', `--remote-debugging-port=${port + 1}`, 'about:blank'], { stdio: 'ignore', env: ENV });
      const c = mcp(process.execPath, [join(ROOT, 'bridge/server.mjs'), `--port=${port}`, `--firefox-port=${port + 1}`, '--browser=firefox'], { ...ENV, HOME: home });
      await c.init();
      for (let i = 0; i < 80 && !/firefox: connected/.test((await c.call('status')).text); i++) await sleep(250);
      const tab = /opened tab (f\d+)/.exec((await c.call('tabs', { action: 'new', url: 'about:blank', browser: 'firefox' })).text)[1];
      Object.assign(ctx, { c, browser, cleanup: [home, profile], tab });
    },
    navigate: (ctx, url) => ctx.c.call('navigate', { url, tabId: ctx.tab }),
    read: (ctx) => ctx.c.call('snapshot', { tabId: ctx.tab, maxNodes: 100000 }),
    readInteractive: (ctx) => ctx.c.call('snapshot', { tabId: ctx.tab, mode: 'interactive', maxNodes: 100000 }),
    refOf: (text, role, name) => (new RegExp(`\\[([\\d:]+)\\] ${role} "${name}"`).exec(text) || [])[1],
    click: (ctx, ref) => ctx.c.call('click', { ref, tabId: ctx.tab, speed: 'instant' }),
    type: (ctx, ref, text) => ctx.c.call('type', { ref, text, tabId: ctx.tab, speed: 'instant' }),
    evaluate: async (ctx, js) => jsonValue((await ctx.c.call('eval', { expression: js, tabId: ctx.tab })).text)
  },

  playwright: {
    label: 'Playwright MCP',
    pkg: '@playwright/mcp',
    async start(ctx) {
      const profile = mkdtempSync(join(tmpdir(), 'ghb-pw-'));
      const c = mcp('npx', ['-y', '@playwright/mcp@latest', '--headless', '--isolated', '--executable-path', CHROME, '--viewport-size', '1280x900']);
      await c.init();
      Object.assign(ctx, { c, cleanup: [profile] });
    },
    navigate: (ctx, url) => ctx.c.call('browser_navigate', { url }),
    read: (ctx) => ctx.c.call('browser_snapshot', {}),
    refOf: (text, role, name) => (new RegExp(`${role} "${name}"[^\\n]*\\[ref=(\\w+)\\]`).exec(text) || [])[1],
    click: (ctx, ref) => ctx.c.call('browser_click', { target: ref, element: 'target' }),
    type: (ctx, ref, text) => ctx.c.call('browser_type', { target: ref, element: 'field', text }),
    evaluate: async (ctx, js) => jsonValue((await ctx.c.call('browser_evaluate', { function: `() => (${js})` })).text)
  },

  'chrome-devtools': {
    label: 'Chrome DevTools MCP',
    pkg: 'chrome-devtools-mcp',
    async start(ctx) {
      const c = mcp('npx', ['-y', 'chrome-devtools-mcp@latest', '--headless', '--isolated', '--executablePath', CHROME, '--viewport', '1280x900']);
      await c.init();
      const pages = await c.call('list_pages', {});
      ctx.page = Number((/(\d+):/.exec(pages.text) || [0, 1])[1]);
      Object.assign(ctx, { c, cleanup: [] });
    },
    navigate: (ctx, url) => ctx.c.call('navigate_page', { pageId: ctx.page, type: 'url', url }),
    read: (ctx) => ctx.c.call('take_snapshot', { pageId: ctx.page }),
    refOf: (text, role, name) => (new RegExp(`uid=(\\S+) ${role} "${name}"`).exec(text) || [])[1],
    click: (ctx, uid) => ctx.c.call('click', { pageId: ctx.page, uid }),
    type: (ctx, uid, text) => ctx.c.call('fill', { pageId: ctx.page, uid, value: text }),
    evaluate: async (ctx, js) => jsonValue((await ctx.c.call('evaluate_script', { pageId: ctx.page, function: `() => (${js})` })).text)
  },

  'firefox-mcp': {
    label: 'Mozilla Firefox MCP',
    pkg: '@mozilla/firefox-mcp',
    async start(ctx) {
      // Direct connection, like the other browsers here (see ENV above).
      const c = mcp('npx', ['-y', '@mozilla/firefox-mcp@latest', '--headless', '--firefox-path', FIREFOX, '--viewport', '1280x900', '--pref', 'network.proxy.type=0']);
      await c.init();
      Object.assign(ctx, { c, cleanup: [] });
    },
    navigate: (ctx, url) => ctx.c.call('navigate_page', { url }),
    // Its snapshot hides lines past a default limit; ask for all of them,
    // like the full-page reads of the others.
    read: (ctx) => ctx.c.call('take_snapshot', { maxLines: 100000 }),
    // Its snapshot names elements by tag, not role.
    refOf: (text, role, name) => (new RegExp(`uid=(\\S+) ${{ textbox: '(?:input|textarea)' }[role] || role} "${name}"`).exec(text) || [])[1],
    click: (ctx, uid) => ctx.c.call('click_by_uid', { uid }),
    type: (ctx, uid, text) => ctx.c.call('fill_by_uid', { uid, value: text }),
    evaluate: async (ctx, js) => jsonValue((await ctx.c.call('evaluate_script', { function: `() => (${js})` })).text)
  }
};

// ──────────────────────────────────────────────────────────────── run ──
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : NaN; };
const tokens = (s) => Math.round(s.length / 4);

async function bench(key, base) {
  const S = SERVERS[key];
  const ctx = {};
  const out = { server: S.label, ok: true };
  try {
    const t0 = performance.now();
    await S.start(ctx);
    out.startMs = Math.round(performance.now() - t0);

    // reading: page snapshot size and latency
    out.pages = {};
    const targets = [['form', `${base}/form`], ['big', `${base}/big`], ['tricky', `${base}/tricky`]];
    if (!opt['no-web']) targets.push(['wikipedia', 'https://en.wikipedia.org/wiki/Chess'], ['github', 'https://github.com/microsoft/playwright-mcp']);
    for (const [name, url] of targets) {
      const nav = await S.navigate(ctx, url);
      if (nav.isError) { out.pages[name] = { error: (nav.text || nav.error || '').slice(0, 160) }; continue; }
      await sleep(name === 'wikipedia' || name === 'github' ? 1500 : 300);
      const reads = [];
      let snap;
      for (let i = 0; i < RUNS; i++) { snap = await S.read(ctx); reads.push(snap.ms); }
      if (opt.debug) log(`  [debug] ${name} read: ${snap.text.length} chars, ends with: ${JSON.stringify(snap.text.slice(-300))}`);
      // Did the read leave part of the page out? (Ghosthand's maxNodes cap,
      // Firefox MCP's line cap.)
      const partial = /\(truncated|lines hidden/.test(snap.text);
      const p = { navigateMs: Math.round(nav.ms), navigateTokens: tokens(nav.text), readMs: Math.round(median(reads)), readTokens: tokens(snap.text), partial };
      if (S.readInteractive) { const r = await S.readInteractive(ctx); p.interactiveTokens = tokens(r.text); }
      out.pages[name] = p;
      if (name === 'tricky') {
        out.sees = {
          'same-origin iframe': /Same frame button/.test(snap.text),
          'cross-origin iframe': /Cross frame button/.test(snap.text),
          'open shadow DOM': /Open shadow button/.test(snap.text),
          'closed shadow DOM': /Closed shadow button/.test(snap.text),
          'icon button names': /trash/.test(snap.text) && /bell/.test(snap.text)
        };
      }
      if (name === 'form') ctx.formSnap = snap.text;
    }

    // acting: type + click on the form, verified in the page
    await S.navigate(ctx, `${base}/form`);
    await sleep(300);
    const snap = (await S.read(ctx)).text;
    if (opt.debug) log(`  [debug] form snapshot:\n${snap.slice(0, 900)}`);
    const field = S.refOf(snap, 'textbox', 'Query');
    const go = S.refOf(snap, 'button', 'Go');
    if (!field || !go) throw new Error(`could not find refs in the snapshot (field ${field}, button ${go})`);
    const typeMs = [], clickMs = [];
    let typeTokens = 0, clickTokens = 0, worked = true;
    for (let i = 0; i < RUNS; i++) {
      const t = await S.type(ctx, field, `query ${i}`);
      const c = await S.click(ctx, go);
      if (t.isError || c.isError) throw new Error(`action failed: ${(t.isError ? t.text : c.text).slice(0, 200)}`);
      typeMs.push(t.ms); clickMs.push(c.ms);
      typeTokens = tokens(t.text); clickTokens = tokens(c.text);
      const result = await S.evaluate(ctx, `document.getElementById('out').textContent + '|' + window.__trusted`);
      if (opt.debug && i === 0) log(`  [debug] type → ${t.text.slice(0, 200)}\n  [debug] click → ${c.text.slice(0, 300)}\n  [debug] eval → ${JSON.stringify(result)}`);
      if (result !== `Submitted: query ${i}|true`) worked = false;
    }
    Object.assign(out, {
      typeMs: Math.round(median(typeMs)), clickMs: Math.round(median(clickMs)),
      typeTokens, clickTokens, actionsVerified: worked
    });
  } catch (e) {
    out.ok = false;
    out.error = String(e.message || e).slice(0, 300);
    if (ctx.c) out.stderr = ctx.c.stderr.join('').slice(-400);
  } finally {
    try { ctx.c && ctx.c.kill(); } catch {}
    try { ctx.browser && ctx.browser.kill('SIGTERM'); } catch {}
    await sleep(500);
    for (const d of ctx.cleanup || []) rmSync(d, { recursive: true, force: true });
  }
  return out;
}

const fixture = await startFixture();
const keys = opt.only ? String(opt.only).split(',') : Object.keys(SERVERS);
const results = [];
for (const k of keys) {
  log(`▸ ${SERVERS[k].label}…`);
  const r = await bench(k, fixture.base);
  log(r.ok ? `  done` : `  FAILED: ${r.error}`);
  results.push(r);
}
fixture.srv.close();
rmSync(WORK, { recursive: true, force: true });

if (opt.json) { console.log(JSON.stringify({ runs: RUNS, results }, null, 2)); process.exit(0); }

const cell = (v) => (v == null ? '—' : v);
const size = (p) => (!p ? null : p.error ? 'error¹' : `${p.readTokens}${p.partial ? ' (partial)' : ''}`);
const ok = results.filter((r) => r.ok);
const row = (label, f) => `| ${label} | ${results.map((r) => (r.ok ? cell(f(r)) : '✗')).join(' | ')} |`;
const lines = [
  `| | ${results.map((r) => r.server).join(' | ')} |`,
  `|---|${results.map(() => '---').join('|')}|`,
  row('Read: form page (tokens)', (r) => size(r.pages.form)),
  row('Read: 150-card page (tokens)', (r) => size(r.pages.big)),
  row('Read: 150-card page, interactive only (tokens)', (r) => r.pages.big?.interactiveTokens),
  row('Read: Wikipedia "Chess" (tokens)', (r) => size(r.pages.wikipedia)),
  row('Read: GitHub repo page (tokens)', (r) => size(r.pages.github)),
  row('Navigate response (tokens, form page)', (r) => r.pages.form?.navigateTokens),
  row('Click response (tokens)', (r) => r.clickTokens),
  row('Type response (tokens)', (r) => r.typeTokens),
  row('Read: 150-card page (ms)', (r) => r.pages.big?.readMs),
  row('Read: Wikipedia (ms)', (r) => r.pages.wikipedia?.readMs),
  row('Click (ms)', (r) => r.clickMs),
  row('Type (ms)', (r) => r.typeMs),
  row('Click + type really worked (trusted)', (r) => (r.actionsVerified ? '✓' : '✗')),
  ...['same-origin iframe', 'cross-origin iframe', 'open shadow DOM', 'closed shadow DOM', 'icon button names']
    .map((k) => row(`Read sees ${k}`, (r) => (r.sees ? (r.sees[k] ? '✓' : '✗') : '—')))
];
console.log(lines.join('\n'));
for (const r of results.filter((x) => x.ok)) for (const [page, p] of Object.entries(r.pages)) if (p.error) console.log(`\n¹ ${r.server}, ${page}: ${p.error}`);
for (const r of results.filter((x) => !x.ok)) console.log(`\n${r.server} failed: ${r.error}${r.stderr ? `\n  ${r.stderr.replace(/\n/g, '\n  ')}` : ''}`);
console.log(`\n${RUNS} runs per measurement, medians. Tokens ≈ characters / 4. "(partial)": the server left part of the page out even when asked for all of it. ${ok.length}/${results.length} servers completed.`);
