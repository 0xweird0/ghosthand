// Runs a coding agent on one prompt with only a Ghosthand MCP server, and turns
// its output into the event list compose.py draws:
//   { t, type: 'prompt' | 'text' | 'tool' | 'result' | 'done', ... }
// t is wall-clock seconds, the same clock as the browser frames.
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import readline from 'node:readline';

const DENIED_CLAUDE_TOOLS = ['Bash', 'Edit', 'Write', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Agent'];

// mcp: { command, args, env }. Resolves to { events, model } when the agent exits.
export function runAgent({ agent = 'claude', prompt, system = '', mcp, model, dir, timeoutMs = 600000 }) {
  const events = [{ t: Date.now() / 1000, type: 'prompt', text: prompt }];
  const run = agent === 'opencode' ? opencode : claude;
  const { proc, label, onLine } = run({ prompt, system, mcp, model, dir, events });
  let err = '';
  proc.stderr.on('data', (d) => { err += d; });
  readline.createInterface({ input: proc.stdout }).on('line', (line) => {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    onLine(m);
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { proc.kill(); reject(new Error(`${agent} timed out`)); }, timeoutMs);
    proc.on('exit', (code) => {
      clearTimeout(timer);
      if (code !== 0) return reject(new Error(`${agent} exited with ${code}\n${err.slice(-1500)}`));
      events.push({ t: Date.now() / 1000, type: 'done' });
      events.sort((a, b) => a.t - b.t);
      resolve({ events, model: label() });
    });
  });
}

function claude({ prompt, system, mcp, model, dir, events }) {
  const config = join(dir, 'mcp.json');
  writeFileSync(config, JSON.stringify({ mcpServers: { ghosthand: mcp } }));
  const proc = spawn('claude', ['-p', prompt, ...(model ? ['--model', model] : []),
    '--output-format', 'stream-json', '--verbose', '--mcp-config', config, '--strict-mcp-config',
    '--setting-sources', 'project', '--disable-slash-commands', '--no-session-persistence',
    '--allowedTools', 'mcp__ghosthand', '--disallowedTools', ...DENIED_CLAUDE_TOOLS,
    '--append-system-prompt', system], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  let used = model || '';
  const onLine = (m) => {
    const t = Date.now() / 1000;
    if (m.type === 'system' && m.model) used = m.model;
    for (const c of (m.type === 'assistant' && m.message.content) || []) {
      if (c.type === 'text' && c.text.trim()) events.push({ t, type: 'text', text: c.text });
      if (c.type === 'tool_use' && c.name.startsWith('mcp__ghosthand__')) {
        events.push({ t, type: 'tool', id: c.id, name: c.name.slice('mcp__ghosthand__'.length), input: c.input || {} });
      }
    }
    const content = m.type === 'user' && m.message.content;
    for (const c of Array.isArray(content) ? content : []) {
      if (c.type === 'tool_result') events.push({ t, type: 'result', id: c.tool_use_id, output: textOf(c.content), error: !!c.is_error });
    }
  };
  return { proc, onLine, label: () => familyName(used) };
}

function opencode({ prompt, system, mcp, model, dir, events }) {
  // A private config folder: OpenCode sees only the demo server and agent, none of the user's setup.
  const configHome = join(dir, 'config');
  mkdirSync(join(configHome, 'opencode'), { recursive: true });
  writeFileSync(join(configHome, 'opencode', 'opencode.json'), JSON.stringify({
    $schema: 'https://opencode.ai/config.json',
    mcp: { ghosthand: { type: 'local', command: [mcp.command, ...mcp.args], environment: mcp.env || {}, enabled: true, codemode: false } },
    agent: { demo: { mode: 'primary', prompt: system || 'You drive a browser with the ghosthand tools.',
      tools: { bash: false, edit: false, write: false, patch: false, webfetch: false, websearch: false, task: false } } }
  }));
  const use = model || 'opencode/deepseek-v4.1-flash-free';
  const proc = spawn('opencode', ['run', '--standalone', '--archived', '--format', 'json', '--auto', '--agent', 'demo', '-m', use, prompt],
    { cwd: dir, env: { ...process.env, XDG_CONFIG_HOME: configHome }, stdio: ['ignore', 'pipe', 'pipe'] });
  const onLine = (m) => {
    const p = m.part || {};
    if (m.type === 'text' && p.text && p.text.trim()) events.push({ t: (p.time?.end || m.timestamp) / 1000, type: 'text', text: p.text });
    if (m.type === 'tool_use' && p.tool && p.tool.startsWith('ghosthand_')) {
      const st = p.state || {};
      const start = (st.time?.start || m.timestamp) / 1000, end = (st.time?.end || m.timestamp) / 1000;
      events.push({ t: start, type: 'tool', id: p.id, name: p.tool.slice('ghosthand_'.length), input: st.input || {} });
      events.push({ t: end, type: 'result', id: p.id, output: textOf(st.output ?? st.error ?? ''), error: st.status === 'error' });
    }
  };
  return { proc, onLine, label: () => use.split('/').pop() };
}

function textOf(c) {
  if (Array.isArray(c)) return c.map((x) => (x.type === 'text' ? x.text : `[${x.type}]`)).join('\n');
  return String(c ?? '');
}

function familyName(model) {
  for (const f of ['haiku', 'sonnet', 'opus', 'fable']) if (new RegExp(f, 'i').test(model)) return `Claude ${f[0].toUpperCase()}${f.slice(1)}`;
  return 'Claude';
}
