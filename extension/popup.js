const REPO = '0xweird0/ghosthand';
const $ = (id) => document.getElementById(id);

$('repoName').textContent = REPO;
$('version').textContent = 'Ghosthand v' + chrome.runtime.getManifest().version;

function openSettings() {
  chrome.runtime.openOptionsPage();
  window.close();
}

$('settings').addEventListener('click', openSettings);
$('status').addEventListener('click', openSettings);

$('github').addEventListener('click', () => {
  chrome.tabs.create({ url: `https://github.com/${REPO}` });
  window.close();
});

async function refresh() {
  let res = null;
  try { res = await chrome.runtime.sendMessage({ __gc: 'status' }); } catch (_) {}
  const dot = $('dot');
  const text = $('statusText');
  dot.className = 'dot';

  if (!res) { text.textContent = 'Extension not responding'; dot.classList.add('bad'); return; }
  if (!res.hasToken) { text.textContent = 'Waiting for the bridge — start your agent'; dot.classList.add('wait'); return; }
  if (res.authed) { text.textContent = 'Connected to bridge'; dot.classList.add('ok'); return; }
  const st = (res.status && res.status.state) || 'disconnected';
  text.textContent =
    st === 'denied' && res.status.detail === 'duplicate' ? 'Another copy is already connected'
    : st === 'denied' ? 'Bridge rejected the token'
    : st === 'connecting' ? 'Connecting…'
    : 'Waiting for the bridge';
  dot.classList.add(st === 'denied' ? 'bad' : 'wait');
}

refresh();
setInterval(refresh, 2000);
