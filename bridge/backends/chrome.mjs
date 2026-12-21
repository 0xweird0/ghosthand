/*
 * Chrome backend: the Ghosthand extension connects to the bridge's WebSocket
 * server, authenticates with the token, and runs commands in the browser.
 *
 * The server hands every socket that says hello as the extension to
 * accept(); request() then sends commands to the live one.
 */
import WebSocket from 'ws';

// A second extension socket while the current one is healthy and this fresh
// means the extension opened two (ghosthand <= 0.3.0 did on startup).
// Evicting either one makes them take turns forever, so refuse the newcomer.
// An older socket is replaced, which is what an extension reload looks like.
const DUP_WINDOW_MS = 10000;

export function createChromeBackend({ log, version, port }) {
  let client = null;
  let info = {};
  let dupRejects = 0;
  let seq = 0;
  const pending = new Map(); // id -> { resolve, reject, timer }

  const live = () => client && client.readyState === WebSocket.OPEN;

  function rejectAll(reason) {
    for (const [id, p] of pending) { clearTimeout(p.timer); p.reject(new Error(reason)); pending.delete(id); }
  }

  function accept(ws, hello) {
    if (live() && client !== ws && Date.now() - info.since < DUP_WINDOW_MS) {
      dupRejects++;
      if (dupRejects === 1 || dupRejects % 50 === 0) {
        log(`refused duplicate extension socket (${dupRejects} so far) — update/restart the extension if this repeats`);
      }
      try { ws.send(JSON.stringify({ type: 'denied', reason: 'duplicate' })); } catch {}
      setTimeout(() => { try { ws.close(4001, 'duplicate'); } catch {} }, 50);
      return;
    }
    if (client && client !== ws) { try { client.close(4000, 'replaced'); } catch {} }
    client = ws;
    info = { version: hello.version, since: Date.now() };
    dupRejects = 0;
    log(`extension connected (${hello.agent} v${hello.version})`);
    if (hello.version !== version) log(`WARNING: extension v${hello.version} and bridge v${version} differ — update the older one`);
    ws.send(JSON.stringify({ type: 'welcome', bridge: `ws://127.0.0.1:${port}` }));

    ws.on('message', (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); } catch { return; }
      const p = msg.id != null && pending.get(msg.id);
      if (!p) return;
      clearTimeout(p.timer);
      pending.delete(msg.id);
      if (msg.ok) p.resolve(msg.result);
      else p.reject(new Error(msg.error || 'extension error'));
    });
    ws.on('close', () => {
      if (client !== ws) return;
      client = null;
      info = {};
      log('extension disconnected');
      rejectAll('extension disconnected');
    });
  }

  function request(cmd, args = {}, timeoutMs = 30000) {
    if (!live()) return Promise.reject(new Error('Chrome is not connected — load the Ghosthand extension and check its options'));
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`timeout (${timeoutMs}ms) on ${cmd}`)); }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      client.send(JSON.stringify({ type: 'command', id, cmd, args }));
    });
  }

  function status() {
    return live()
      ? { connected: true, kind: 'chrome', version: info.version, since: info.since }
      : { connected: false, kind: 'chrome' };
  }

  return { kind: 'chrome', accept, request, status, close() {} };
}
