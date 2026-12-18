const $ = (id) => document.getElementById(id);

async function load() {
  const { gcConfig } = await chrome.storage.local.get('gcConfig');
  const cfg = gcConfig || {};

  // Deep-link pairing: options.html?token=...&url=ws://... saves automatically.
  const q = new URLSearchParams(location.search);
  if (q.get('token')) {
    const next = {
      ...cfg,
      bridgeUrl: q.get('url') || cfg.bridgeUrl || 'ws://127.0.0.1:8765',
      token: q.get('token'),
      speed: q.get('speed') || cfg.speed || 'normal'
    };
    await chrome.storage.local.set({ gcConfig: next });
    history.replaceState({}, '', location.pathname);
    $('url').value = next.bridgeUrl;
    $('token').value = next.token;
    $('speed').value = next.speed;
    await chrome.runtime.sendMessage({ __gc: 'reconnect' });
    return refresh();
  }

  $('url').value = cfg.bridgeUrl || 'ws://127.0.0.1:8765';
  $('token').value = cfg.token || '';
  $('speed').value = cfg.speed || 'normal';
  refresh();
}

async function refresh() {
  const res = await chrome.runtime.sendMessage({ __gc: 'status' });
  const dot = $('dot');
  const text = $('statusText');
  dot.className = 'dot';

  if (!res) { text.textContent = 'Service worker not responding'; dot.classList.add('bad'); return; }
  if (!res.hasToken) { text.textContent = 'No token set — paste one from the bridge.'; dot.classList.add('bad'); return; }
  if (res.authed) {
    text.textContent = `Connected to ${res.bridgeUrl}`;
    dot.classList.add('ok');
    return;
  }
  const st = (res.status && res.status.state) || 'disconnected';
  text.textContent =
    st === 'denied' && res.status.detail === 'duplicate' ? 'Another copy of the extension is already connected (other profile/browser?).'
    : st === 'denied' ? 'Bridge rejected the token.'
    : st === 'connecting' ? 'Connecting…'
    : `Disconnected — waiting for ${res.bridgeUrl}`;
  dot.classList.add(st === 'denied' ? 'bad' : 'wait');
}

$('save').addEventListener('click', async () => {
  const bridgeUrl = $('url').value.trim() || 'ws://127.0.0.1:8765';
  const token = $('token').value.trim();
  const speed = $('speed').value;
  await chrome.storage.local.set({ gcConfig: { bridgeUrl, token, speed } });
  await chrome.runtime.sendMessage({ __gc: 'reconnect' });
  setTimeout(refresh, 600);
});

// Speed applies immediately; no reconnect needed.
$('speed').addEventListener('change', async () => {
  const { gcConfig } = await chrome.storage.local.get('gcConfig');
  await chrome.storage.local.set({ gcConfig: { ...(gcConfig || {}), speed: $('speed').value } });
});

$('gen').addEventListener('click', async () => {
  const { token } = await chrome.runtime.sendMessage({ __gc: 'generate-token' });
  $('token').value = token;
  await navigator.clipboard.writeText(token).catch(() => {});
});

$('reconnect').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ __gc: 'reconnect' });
  setTimeout(refresh, 700);
});

load();
setInterval(refresh, 2500);
