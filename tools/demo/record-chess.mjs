#!/usr/bin/env node
/*
 * Records docs/demo-chess.gif: an agent (Claude Code with Haiku by default, or
 * AGENT=opencode) plays white against a bot in your own browser, on an open chess.com "Play Bots" tab, through the running
 * Ghosthand extension. Frames come from Ghosthand screenshots of that tab only
 * and are cropped to the board and move list, so your account bar is left out.
 *
 *   node tools/demo/record-chess.mjs [moves=6]
 *
 * Keep the chess tab active and its window on screen while it records.
 */
import { spawn, spawnSync } from 'node:child_process';
import { runAgent } from './agents.mjs';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const BRIDGE = join(ROOT, 'bridge/server.mjs');
const MOVES = Number(process.argv[2] || 6);
const AGENT = process.env.AGENT || 'claude';
const MODEL = process.env.MODEL || (AGENT === 'claude' ? 'haiku' : '');
const OUT = join(ROOT, `docs/demo-chess${AGENT === 'claude' ? '' : `-${AGENT}`}.gif`);
const tmp = mkdtempSync(join(tmpdir(), 'gh-chess-'));
const FRAMES = join(tmp, 'frames'), WORK = join(tmp, 'work');
mkdirSync(FRAMES); mkdirSync(WORK);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Date.now() / 1000;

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

const READ = `(() => { const b = document.querySelector('wc-chess-board'); const r = b.getBoundingClientRect(); const s = r.width / 8;
  const g = Array.from({ length: 8 }, () => Array(8).fill('.'));
  for (const p of b.querySelectorAll('.piece')) { const m = p.className.match(/\\b([wb])([pnbrqk])\\b.*square-(\\d)(\\d)|square-(\\d)(\\d).*\\b([wb])([pnbrqk])\\b/); if (!m) continue;
    const [c, t, f, k] = m[1] ? [m[1], m[2], m[3], m[4]] : [m[7], m[8], m[5], m[6]]; g[8 - k][f - 1] = c === 'w' ? t.toUpperCase() : t; }
  const sq = (n) => { const f = n.charCodeAt(0) - 96, k = +n[1]; return [Math.round(r.left + (f - 0.5) * s), Math.round(r.top + (8.5 - k) * s)]; };
  const over = document.querySelector('.game-over-modal-content, .game-result-header, [class*="game-over"]');
  return { board: g.map((row, i) => (8 - i) + ' ' + row.join(' ')).join('\\n') + '\\n  a b c d e f g h', moves: document.querySelector('wc-simple-move-list, .move-list')?.innerText.replace(/\\s+/g, ' ').trim() || '',
    a1: sq('a1'), h8: sq('h8'), squareSize: Math.round(s), gameOver: over ? over.innerText.slice(0, 80) : null }; })()`;

const host = mcp();
let recording = true;
try {
  await host.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'chess-demo', version: '1' } });
  await sleep(600);
  const list = textOf(await host.call('tabs'));
  const m = list.match(/\[(\d+)\][^\n]*\n\s*https:\/\/www\.chess\.com\/play\/computer\S*/);
  if (!m) throw new Error('open a chess.com Play Bots tab first');
  const tabId = Number(m[1]);
  await host.call('tabs', { action: 'activate', tabId });
  // The first eval attaches the debugger, which shows Chromium's "being debugged" bar and
  // shrinks the page. Measure the board only after the page has re-laid out around it.
  await host.call('eval', { tabId, expression: '1' });
  await sleep(1500);
  const info = JSON.parse(textOf(await host.call('eval', { tabId, expression: READ })));
  if (/[A-Za-z]/.test(info.moves)) throw new Error(`start a fresh game first (moves so far: ${info.moves})`);
  const left = info.a1[0] - info.squareSize / 2, top = info.h8[1] - info.squareSize / 2, size = info.squareSize * 8;
  // From the bot's name bar down to the board's bottom edge: your own player bar sits right below it.
  const crop = [Math.round(left - 8), Math.round(top - 52), Math.round(size + 332), Math.round(size + 52)];

  const frames = [];
  (async () => {
    while (recording) {
      const t = now();
      try {
        const c = await host.call('screenshot', { tabId, format: 'png' });
        const img = c.find((x) => x.type === 'image');
        if (img) {
          const file = join(FRAMES, `${String(frames.length).padStart(5, '0')}.png`);
          writeFileSync(file, Buffer.from(img.data, 'base64'));
          frames.push({ file, t });
        }
      } catch {}
      await sleep(Math.max(0, 520 - (now() - t) * 1000));
    }
  })();
  await sleep(1500);

  const PROMPT = `Play white against the bot on chess.com. Make ${MOVES} solid moves without losing material.`;
  const SYSTEM = [
    `The chess tab is tabId ${tabId}; pass it to every ghosthand call. You are white, at the bottom.`,
    `Read the position with ghosthand eval using exactly this expression: ${READ}`,
    'It returns the board (uppercase = white, lowercase = black, row 8 at the top), the move list, the screen centre of a1 and h8 in pixels, squareSize and gameOver.',
    'Square centre: x = a1.x + (file index 0-7) * squareSize, y = a1.y - (rank - 1) * squareSize.',
    'Move with ghosthand drag from the piece centre to the target centre. After each move, wait about 2 seconds with wait_for or a short eval, then read the board again to see the reply.',
    'Before each move, check it is safe: the piece must not land on a square the bot can capture for free, and the move must not leave another piece undefended. Prefer solid development and castling.',
    'Do not take screenshots, click anything else, resign or use hints. If a move did not register, read the board and retry.',
    `Stop after ${MOVES} white moves or when the game ends, then give a short summary. Keep messages very short.`
  ].join('\n');
  const { events, model } = await runAgent({
    agent: AGENT, model: MODEL, prompt: PROMPT, system: SYSTEM, dir: WORK, timeoutMs: 900000,
    mcp: { command: process.execPath, args: [BRIDGE] }
  });
  await sleep(1500);
  recording = false;
  await sleep(800);

  writeFileSync(join(tmp, 'frames.json'), JSON.stringify(frames));
  writeFileSync(join(tmp, 'events.json'), JSON.stringify(events));
  writeFileSync(join(tmp, 'opt.json'), JSON.stringify({ url: 'chess.com/play/computer', crop, browser_w: 640, model, style: AGENT }));
  mkdirSync(join(ROOT, 'docs'), { recursive: true });
  const r = spawnSync('python3', [join(ROOT, 'tools/demo/compose.py'), join(tmp, 'frames.json'), join(tmp, 'events.json'), OUT, join(tmp, 'opt.json')], { stdio: 'inherit' });
  if (r.status !== 0) throw new Error('GIF composition failed');
} finally {
  recording = false;
  host.proc.kill();
  if (process.env.KEEP_TMP) console.log('kept', tmp); else rmSync(tmp, { recursive: true, force: true });
}
process.exit(0);
