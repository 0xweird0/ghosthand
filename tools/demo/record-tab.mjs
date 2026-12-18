#!/usr/bin/env node
/*
 * Records a demo in YOUR OWN browser, through the running Ghosthand extension:
 * opens a new tab, lets an agent work in it, and records only that tab with
 * Ghosthand screenshots (your other tabs and windows are never captured).
 *
 *   node tools/demo/record-tab.mjs google      # -> docs/demo-google.gif
 *   AGENT=opencode node tools/demo/record-tab.mjs google
 *
 * Privacy: frames are cropped to the middle of the page (account pictures sit on the
 * far right), and the visible text is scanned for location hints every 2 seconds.
 * If any appear, no GIF is written. Check the GIF yourself before publishing.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';
import { runAgent } from './agents.mjs';
import { leakPattern } from './privacy.mjs';

const TASKS = {
  google: {
    start: 'https://www.google.com/?hl=en&gl=us',
    prompt: 'Search Google for laptops and find me the best deal right now.',
    system: [
      'Work only in the browser tab whose id is given below; pass it as tabId to every ghosthand call.',
      'Browse the way a person would, so it can be watched: click Google\'s search box, type your query and submit it, click the Shopping tab, and click the "On sale" filter. Do not type search URLs into navigate.',
      'Compare a few real offers on price, specs and discount, in US dollars, then recommend one with a short reason.',
      'Google may add notes about the viewer\'s own country or region; leave those out and never mention where the viewer is.',
      'Do not sign in, buy anything, open account menus or scroll to the very bottom of the page. Do not open other tabs.',
      'Keep replies short. Do not mention ports, files or paths.'
    ].join(' '),
    crop: [110, 0, 1060] // x, y, width: the results column; account buttons sit further right
  }
};

const NAME = process.argv[2];
const task = TASKS[NAME];
if (!task) { console.error(`usage: record-tab.mjs <${Object.keys(TASKS).join('|')}>`); process.exit(2); }
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const BRIDGE = join(ROOT, 'bridge/server.mjs');
const AGENT = process.env.AGENT || 'claude';
const MODEL = process.env.MODEL || '';
const OUT = join(ROOT, `docs/demo-${NAME}${AGENT === 'claude' ? '' : `-${AGENT}`}.gif`);
const tmp = mkdtempSync(join(tmpdir(), 'gh-tab-'));
const FRAMES = join(tmp, 'frames'), WORK = join(tmp, 'work');
mkdirSync(FRAMES); mkdirSync(WORK);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Date.now() / 1000;

const LEAK = leakPattern(); // see privacy.mjs
// Location hints in the text that is actually on screen (not hidden footers).
const SCAN = `(() => {
  const re = new RegExp(${JSON.stringify(LEAK.source)}, 'i');
  const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let n; (n = w.nextNode());) {
    const m = n.data.match(re); if (!m) continue;
    const r = n.parentElement.getBoundingClientRect();
    if (r.width && r.height && r.bottom > 0 && r.top < innerHeight && r.right > ${task.crop[0]} && r.left < ${task.crop[0] + task.crop[2]}) return m[0];
  }
  return null; })()`;

function mcp() {
  const proc = spawn(process.execPath, [BRIDGE], { stdio: ['pipe', 'pipe', 'ignore'] });
  const waiting = new Map(); let id = 0;
  readline.createInterface({ input: proc.stdout }).on('line', (l) => {
    let m; try { m = JSON.parse(l); } catch { return; }
    waiting.get(m.id)?.(m); waiting.delete(m.id);
  });
  const rpc = (method, params) => new Promise((r) => { const n = ++id; waiting.set(n, r); proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: n, method, params }) + '\n'); });
  const call = async (name, args = {}) => {
    const r = (await rpc('tools/call', { name, arguments: args })).result || {};
    if (r.isError) throw new Error(`${name}: ${(r.content || []).map((c) => c.text).join(' ')}`);
    return r.content || [];
  };
  return { proc, rpc, call };
}
const textOf = (c) => c.filter((x) => x.type === 'text').map((x) => x.text).join('\n');

const host = mcp();
let recording = true, tabId = null;
const leaks = new Set();
try {
  await host.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'tab-demo', version: '1' } });
  await sleep(600);
  tabId = JSON.parse(textOf(await host.call('tabs', { action: 'new', url: task.start }))).tabId;
  // The first eval attaches the debugger, whose "being debugged" bar shrinks the page; let it settle.
  await host.call('eval', { tabId, expression: '1' });
  await sleep(1500);

  const frames = [];
  let url = task.start;
  (async () => {
    while (recording) {
      const t = now();
      try {
        const c = await host.call('screenshot', { tabId, format: 'png' });
        const img = c.find((x) => x.type === 'image');
        const meta = textOf(c).split('\n')[0];
        url = (meta.match(/— (\S+)$/) || [])[1] || url;
        if (img) {
          const file = join(FRAMES, `${String(frames.length).padStart(5, '0')}.png`);
          writeFileSync(file, Buffer.from(img.data, 'base64'));
          frames.push({ file, t, url });
        }
      } catch {}
      await sleep(Math.max(0, 520 - (now() - t) * 1000));
    }
  })();
  (async () => {
    while (recording) {
      try { const hit = JSON.parse(textOf(await host.call('eval', { tabId, expression: SCAN }))); if (hit) leaks.add(`${hit} on ${url}`); } catch {}
      await sleep(2000);
    }
  })();
  await sleep(1200);

  const { events, model } = await runAgent({
    agent: AGENT, model: MODEL, prompt: task.prompt, dir: WORK,
    system: `${task.system} The tab id is ${tabId}.`,
    mcp: { command: process.execPath, args: [BRIDGE] }
  });
  await sleep(1500);
  recording = false;
  await sleep(800);

  writeFileSync(join(tmp, 'frames.json'), JSON.stringify(frames));
  writeFileSync(join(tmp, 'events.json'), JSON.stringify(events));
  writeFileSync(join(tmp, 'opt.json'), JSON.stringify({ model, style: AGENT, browser_w: 640, crop_x: task.crop[0], crop_w: task.crop[2],
    caption_extra: 'recorded in a real browser, one tab' }));
  // Check what the terminal will show: the agent's messages and the first line of each tool result.
  for (const e of events) {
    const shown = e.type === 'result' ? (e.output || '').split('\n').find((l) => l.trim()) || '' : `${e.text || ''} ${JSON.stringify(e.input || '')}`;
    const m = shown.match(LEAK);
    if (m) leaks.add(`${m[0]} in the agent's ${e.type}`);
  }
  if (leaks.size) {
    console.error(`!! location hints were on screen, GIF not written:\n   ${[...leaks].join('\n   ')}`);
    process.exitCode = 3;
  } else {
    mkdirSync(join(ROOT, 'docs'), { recursive: true });
    const r = spawnSync('python3', [join(ROOT, 'tools/demo/compose.py'), join(tmp, 'frames.json'), join(tmp, 'events.json'), OUT, join(tmp, 'opt.json')], { stdio: 'inherit' });
    if (r.status !== 0) throw new Error('GIF composition failed');
  }
} finally {
  recording = false;
  if (tabId != null) await host.call('tabs', { action: 'close', tabId }).catch(() => {});
  host.proc.kill();
  if (process.env.KEEP_TMP) console.log('kept', tmp); else rmSync(tmp, { recursive: true, force: true });
}
process.exit(process.exitCode || 0);
