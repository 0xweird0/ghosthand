#!/usr/bin/env node
/*
 * Records a README demo on a fictional site: a real agent session uses Ghosthand
 * in a throwaway headless Chromium profile.
 *
 *   node tools/demo/record-site.mjs trap                  # -> docs/demo-trap.gif (Claude Code)
 *   AGENT=opencode node tools/demo/record-site.mjs cancel # -> docs/demo-cancel-opencode.gif
 *   MODEL=haiku node tools/demo/record-site.mjs draw
 *   SPEED=2 ...                                            # play the GIF at 2x
 *   HEADED=1 AGENT=opencode node tools/demo/record-site.mjs prices   # real stores, visible window
 *
 * The agent gets only the demo Ghosthand server: none of your settings, plugins,
 * hooks, memory or project files. It uses your login and a little usage.
 * Needs chromium, claude or opencode, and Python with Pillow.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import * as scenes from './scenes.mjs';
import { runAgent } from './agents.mjs';
import { leakPattern } from './privacy.mjs';

const NAME = process.argv[2];
const scene = scenes[NAME];
if (!scene) { console.error(`usage: record-site.mjs <${Object.keys(scenes).join('|')}>`); process.exit(2); }
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const EXT = join(ROOT, 'extension');
const EXT_ID = 'hpkbdojanpoobdodgdkpgpingnomjjii';
const PORT = 8797, CDP = 8798, VW = 720, VH = 520;
const CHROME = ['/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
const AGENT = process.env.AGENT || 'claude';
const MODEL = process.env.MODEL || '';
const OUT = join(ROOT, `docs/demo-${NAME}${AGENT === 'claude' ? '' : `-${AGENT}`}.gif`);
const tmp = mkdtempSync(join(tmpdir(), 'gh-demo-'));
const HOME_DIR = join(tmp, 'home'), FRAMES = join(tmp, 'frames'), WORK = join(tmp, 'work');
for (const d of [FRAMES, WORK, join(HOME_DIR, '.config/ghosthand')]) mkdirSync(d, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Fictional pages are served locally under the scene's host name; real sites load as they are.
const site = scene.handle ? createServer((req, res) => scene.handle(req, res)) : null;
if (site) await new Promise((r) => site.listen(0, '127.0.0.1', r));
const START = scene.start || `http://${scene.host}/`;
const HEADED = !!process.env.HEADED;
// Words that would show where the person recording is (see privacy.mjs). Real sites geolocate by IP.
const LOCATION_LEAK = leakPattern();
const token = randomUUID().replace(/-/g, '');
writeFileSync(join(HOME_DIR, '.config/ghosthand/config.json'), JSON.stringify({ token, port: PORT }), { mode: 0o600 });
const mcp = { command: process.execPath, args: [join(ROOT, 'bridge/server.mjs'), `--port=${PORT}`], env: { HOME: HOME_DIR } };

let chrome, ws;
const frames = [];
const leaks = new Set();
try {
  chrome = spawn(CHROME, [...(HEADED ? [] : ['--headless=new']), `--user-data-dir=${join(tmp, 'profile')}`,
    `--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-first-run', '--no-default-browser-check',
    '--hide-scrollbars', ...(site ? [`--host-resolver-rules=MAP ${scene.host} 127.0.0.1:${site.address().port}`] : []),
    `--window-size=${VW + 40},${VH + 140}`, `--remote-debugging-port=${CDP}`, 'about:blank'], { stdio: 'ignore' });
  let target;
  for (let i = 0; i < 40 && !target; i++) {
    await sleep(250);
    try { target = (await (await fetch(`http://127.0.0.1:${CDP}/json`)).json()).find((t) => t.type === 'page'); } catch {}
  }
  if (!target) throw new Error('browser did not start');
  const pair = `chrome-extension://${EXT_ID}/options.html?token=${token}&url=ws://127.0.0.1:${PORT}&speed=normal`;
  const opt = await (await fetch(`http://127.0.0.1:${CDP}/json/new?${encodeURIComponent(pair)}`, { method: 'PUT' })).json();
  await sleep(1500);
  await fetch(`http://127.0.0.1:${CDP}/json/close/${opt.id}`);
  await fetch(`http://127.0.0.1:${CDP}/json/activate/${target.id}`);

  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let n = 0, url = START;
  const replies = new Map();
  const cdp = (method, params = {}) => new Promise((r) => { const id = ++n; replies.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
  const js = async (expression) => (await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })).result?.value;
  const clickAt = async ([x, y]) => {
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
      await cdp('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: type === 'mouseMoved' ? 0 : 1 });
    }
  };
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && replies.has(m.id)) { replies.get(m.id)(m.result || {}); replies.delete(m.id); return; }
    if (m.method === 'Page.frameNavigated' && !m.params.frame.parentId) url = m.params.frame.url;
    if (m.method !== 'Page.screencastFrame') return;
    const file = join(FRAMES, `${String(frames.length).padStart(5, '0')}.png`);
    writeFileSync(file, Buffer.from(m.params.data, 'base64'));
    frames.push({ file, t: m.params.metadata.timestamp, url });
    ws.send(JSON.stringify({ id: ++n, method: 'Page.screencastFrameAck', params: { sessionId: m.params.sessionId } }));
  };
  await cdp('Page.enable');
  await cdp('Emulation.setDeviceMetricsOverride', { width: VW, height: VH, deviceScaleFactor: 1, mobile: false });
  if (scene.setup) console.log('setup:', await scene.setup({ cdp, js, clickAt, sleep }));
  await cdp('Page.navigate', { url: START });
  await sleep(scene.real ? 4000 : 800);
  cdp('Page.startScreencast', { format: 'png' });
  const scan = scene.real && setInterval(async () => {
    const hit = await js(`(document.body?.innerText.match(${LOCATION_LEAK}) || [])[0] || null`).catch(() => null);
    if (hit) leaks.add(`${hit} on ${url}`);
  }, 1500);
  await sleep(800);

  const { events, model } = await runAgent({
    agent: AGENT, model: MODEL, prompt: scene.prompt, mcp, dir: WORK,
    system: scene.system || 'Use only the ghosthand tools, in the tab that is already open. Keep replies short. Do not mention ports, files or paths.'
  });
  clearInterval(scan);
  await sleep(1200);
  await cdp('Page.stopScreencast');

  writeFileSync(join(tmp, 'frames.json'), JSON.stringify(frames));
  writeFileSync(join(tmp, 'events.json'), JSON.stringify(events));
  writeFileSync(join(tmp, 'opt.json'), JSON.stringify({
    url: scene.url, model, style: AGENT, browser_w: 640, speed: Number(process.env.SPEED || 1),
    ...(scene.real ? { caption_extra: scene.caption || 'real sites, signed out · any human checks done by a person' } : {})
  }));
  if (leaks.size) {
    console.error(`!! location hints seen, GIF not written:\n   ${[...leaks].join('\n   ')}`);
    process.exitCode = 3;
  } else {
    mkdirSync(join(ROOT, 'docs'), { recursive: true });
    const r = spawnSync('python3', [join(ROOT, 'tools/demo/compose.py'), join(tmp, 'frames.json'), join(tmp, 'events.json'), OUT, join(tmp, 'opt.json')], { stdio: 'inherit' });
    if (r.status !== 0) throw new Error('GIF composition failed');
  }
} finally {
  try { ws?.close(); } catch {}
  if (site) { site.close(); site.closeAllConnections?.(); }
  if (chrome) { const gone = new Promise((r) => chrome.once('exit', r)); chrome.kill(); await Promise.race([gone, sleep(5000)]); }
  if (process.env.KEEP_TMP) console.log('kept', tmp); else rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
process.exit(process.exitCode || 0);
