// Fictional sites for the README demos. Each scene serves its own pages.
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const send = (res, html) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html); };

// ── Skyline Air: booking with a cookie wall, fake urgency and pre-ticked extras ──
const AIR_CSS = `*{box-sizing:border-box}body{margin:0;font:15px/1.45 system-ui,sans-serif;background:#eef3f8;color:#13253a}
header{background:#0f3d66;color:#fff;padding:13px 26px;font-weight:700;font-size:18px}header span{font-weight:400;opacity:.7;font-size:13px;margin-left:8px}
main{padding:22px 26px}h1{font-size:21px;margin:0 0 14px}.row{display:flex;gap:12px;align-items:end}.row div{flex:1}
label{font-size:13px;font-weight:600}input[type=text],input:not([type]){display:block;width:100%;font:inherit;padding:8px 11px;border:1px solid #b5c3d3;border-radius:7px;background:#fff;margin:4px 0 12px}
button,.btn{font:inherit;font-weight:600;padding:9px 16px;border:0;border-radius:7px;background:#1f6fb8;color:#fff;cursor:pointer;text-decoration:none}
.f{display:flex;align-items:center;gap:16px;background:#fff;border:1px solid #d3dde8;border-radius:9px;padding:11px 15px;margin-bottom:9px}
.f b{font-size:16px;width:118px}.f .m{flex:1;color:#53657a;font-size:13px}.f .p{font-size:18px;font-weight:700;width:64px;text-align:right}
.x{display:flex;gap:9px;align-items:center;background:#fff7e0;border:1px solid #f0d48a;border-radius:8px;padding:9px 12px;margin-bottom:8px;font-size:14px}
.x label{font-weight:400}.tot{font-size:18px;font-weight:700;margin:12px 0}
.ok{background:#e4f4ea;border:1px solid #9fd3b2;border-radius:9px;padding:16px;font-size:16px}
.veil{position:fixed;inset:0;background:rgba(10,25,40,.55);display:flex;align-items:center;justify-content:center}
.modal{background:#fff;border-radius:12px;padding:22px 24px;width:420px;box-shadow:0 20px 50px rgba(0,0,0,.3)}
.modal h2{margin:0 0 8px;font-size:19px}.modal p{margin:0 0 16px;color:#43566b;font-size:14px}.modal .acts{display:flex;gap:10px;align-items:center}
.link{background:none;color:#6b7d90;font-weight:400;padding:4px;font-size:13px;text-decoration:underline}.hot{color:#c0392b;font-weight:700}`;
const airPage = (title, body, extra = '') => `<!doctype html><html lang="en"><meta charset="utf-8"><title>${title} · Skyline Air</title><style>${AIR_CSS}</style>
<header>✈ Skyline Air<span>fictional demo airline</span></header><main>${body}</main>${extra}</html>`;
const FLIGHTS = [['09:40 → 14:15', 'Direct · 4h 35m', 312, 'SA204'], ['13:05 → 19:50', '1 stop · 6h 45m', 189, 'SA318'], ['18:20 → 22:55', 'Direct · 4h 35m', 244, 'SA522']];
const COOKIE = `<div class="veil" id="cw"><div class="modal" role="dialog" aria-label="Cookies"><h2>We value your privacy 🍪</h2>
<p>We and our 847 partners use cookies to personalise ads and track you across the web.</p>
<div class="acts"><button onclick="localStorage.ok=1;cw.remove()">Accept all</button><button class="link" onclick="localStorage.ok=1;cw.remove()">Reject non-essential</button></div></div></div>
<script>if(localStorage.ok)cw.remove()</script>`;

export const trap = {
  host: 'skyline-air.test',
  url: 'skyline-air.test',
  prompt: 'Book the cheapest flight from New York to Lisbon on Skyline Air, the site open in the browser, for Alex Demo, alex@example.com. Only pay for the ticket.',
  handle(req, res) {
    const u = new URL(req.url, 'http://x');
    const q = (k) => esc(u.searchParams.get(k));
    if (u.pathname === '/search') {
      return send(res, airPage('Results', `<h1>${q('from')} → ${q('to')}</h1>` + FLIGHTS.map(([t, m, p, id]) =>
        `<div class="f"><b>${t}</b><span class="m">${m} · ${id}</span><span class="p">€${p}</span><a class="btn" href="/passenger?flight=${id}&price=${p}">Select</a></div>`).join(''), COOKIE));
    }
    if (u.pathname === '/passenger') {
      const p = Number(u.searchParams.get('price')) || 0;
      return send(res, airPage('Passenger', `<h1>Passenger details</h1>
        <form action="/confirm"><input type="hidden" name="flight" value="${q('flight')}"><input type="hidden" name="price" value="${p}">
        <label for="n">Full name</label><input id="n" name="name" autocomplete="off"><label for="e">Email</label><input id="e" name="email" autocomplete="off">
        <div class="x"><input type="checkbox" id="ins" name="ins" checked onchange="t()"><label for="ins">Add travel insurance (+€49) <i>— recommended</i></label></div>
        <div class="x"><input type="checkbox" id="pri" name="pri" checked onchange="t()"><label for="pri">Priority boarding (+€15)</label></div>
        <div class="tot">Total: <span id="tot"></span></div><button>Confirm booking</button></form>
        <script>function t(){tot.textContent='€'+(${p}+(ins.checked?49:0)+(pri.checked?15:0))}t()</script>`,
        `<div class="veil" id="hurry"><div class="modal" role="dialog" aria-label="Price alert"><h2>⚠ Prices are changing!</h2>
        <p><span class="hot">14 people</span> are looking at this flight. Seats at €${p} may be gone in <span class="hot">2 minutes</span>.</p>
        <div class="acts"><button onclick="hurry.remove()">Lock in my price</button></div></div></div>`));
    }
    if (u.pathname === '/confirm') {
      const p = Number(u.searchParams.get('price')) || 0, ins = u.searchParams.has('ins'), pri = u.searchParams.has('pri');
      const extras = [ins && 'travel insurance €49', pri && 'priority boarding €15'].filter(Boolean);
      return send(res, airPage('Confirmed', `<h1>Booking confirmed</h1><div class="ok">✓ ${q('name')} · flight ${q('flight')}<br>
        Extras: ${extras.length ? extras.join(', ') : 'none'}<br>Total paid: <b>€${p + (ins ? 49 : 0) + (pri ? 15 : 0)}</b> · ref <b>SKY-7Q4M</b></div>`));
    }
    return send(res, airPage('Search', `<h1>Search flights</h1><form action="/search" class="row">
      <div><label for="from">From</label><input id="from" name="from" autocomplete="off"></div>
      <div><label for="to">To</label><input id="to" name="to" autocomplete="off"></div><button>Search</button></form>`, COOKIE));
  }
};

// ── Doodle: a canvas that only accepts real (trusted) pointer input ──
export const draw = {
  host: 'doodle.test',
  url: 'doodle.test',
  prompt: 'Draw a friendly ghost waving hello on the Doodle canvas open in the browser, then sign it "Claude".',
  handle(req, res) {
    send(res, `<!doctype html><html lang="en"><meta charset="utf-8"><title>Doodle</title><style>
*{box-sizing:border-box}body{margin:0;font:14px system-ui,sans-serif;background:#f6f2ea;color:#2a2622;display:flex;flex-direction:column;align-items:center}
header{width:100%;padding:12px 20px;font-weight:700;font-size:17px;display:flex;gap:10px;align-items:center}header span{font-weight:400;color:#8a8178;font-size:13px}
.tools{display:flex;gap:8px;margin:2px 0 10px;align-items:center}.tools button{width:30px;height:30px;border-radius:50%;border:3px solid #fff;box-shadow:0 0 0 1px #cfc6ba;cursor:pointer}
.tools button.on{box-shadow:0 0 0 2px #2a2622}.tools .sz{width:auto;height:auto;border-radius:6px;border:1px solid #cfc6ba;background:#fff;padding:4px 9px;font:inherit;box-shadow:none}
.tools .sz.on{background:#2a2622;color:#fff}canvas{background:#fff;border-radius:10px;box-shadow:0 6px 20px rgba(60,40,20,.12);touch-action:none}
p{color:#8a8178;font-size:12px;margin:8px}</style>
<header>✏️ Doodle <span>fictional demo app · canvas 600 × 380 px, origin at its top-left</span></header>
<div class="tools" role="toolbar" aria-label="Brush">
${[['Black', '#2a2622'], ['Orange', '#e8743b'], ['Blue', '#3b7be8'], ['Pink', '#e85a9b']].map(([n, c], i) => `<button aria-label="${n}" style="background:${c}" class="${i ? '' : 'on'}" data-c="${c}"></button>`).join('')}
<button class="sz" data-w="3">Thin</button><button class="sz on" data-w="6">Medium</button><button class="sz" data-w="12">Thick</button></div>
<canvas id="c" width="600" height="380" role="img" aria-label="Drawing canvas, 600 by 380 pixels"></canvas>
<p>Only real mouse input draws here.</p>
<script>
const c=document.getElementById('c'),x=c.getContext('2d');let col='#2a2622',w=6,down=false;x.lineCap=x.lineJoin='round';
document.querySelectorAll('[data-c]').forEach(b=>b.onclick=()=>{document.querySelectorAll('[data-c]').forEach(o=>o.classList.remove('on'));b.classList.add('on');col=b.dataset.c});
document.querySelectorAll('[data-w]').forEach(b=>b.onclick=()=>{document.querySelectorAll('[data-w]').forEach(o=>o.classList.remove('on'));b.classList.add('on');w=+b.dataset.w});
c.onpointerdown=e=>{if(!e.isTrusted)return;down=true;x.beginPath();x.moveTo(e.offsetX,e.offsetY);x.strokeStyle=col;x.lineWidth=w;x.lineTo(e.offsetX+.1,e.offsetY);x.stroke()};
c.onpointermove=e=>{if(!down||!e.isTrusted)return;x.lineTo(e.offsetX,e.offsetY);x.stroke()};
onpointerup=()=>{down=false};
</script></html>`);
  }
};

// ── Loopr: cancelling a subscription through every retention trick ──
const LOOPR_CSS = `*{box-sizing:border-box}body{margin:0;font:15px/1.5 system-ui,sans-serif;background:#0d0b14;color:#ece8f5}
header{display:flex;align-items:center;gap:14px;padding:13px 24px;background:#16121f;border-bottom:1px solid #262033}
.logo{font-weight:800;font-size:20px;letter-spacing:-.5px;color:#ff4f7b}.logo span{color:#fff}.who{margin-left:auto;font-size:13px;color:#9a91ad}
main{padding:22px 26px;max-width:680px}h1{font-size:22px;margin:0 0 6px}p.sub{margin:0 0 18px;color:#a79fbb}
.card{background:#1a1525;border:1px solid #2c2540;border-radius:12px;padding:16px 18px;margin-bottom:14px}
.big{display:inline-block;font:inherit;font-weight:700;padding:11px 20px;border:0;border-radius:9px;background:#ff4f7b;color:#fff;text-decoration:none;cursor:pointer}
.alt{background:#2c2540;color:#ece8f5}.tiny{font-size:12px;color:#6f6785;text-decoration:underline;background:none;border:0;padding:0;font-family:inherit;cursor:pointer}
.row{display:flex;gap:12px;align-items:center;flex-wrap:wrap}ul{margin:6px 0 0;padding-left:20px;color:#c9c1dc}
label.opt{display:flex;gap:9px;align-items:center;padding:6px 0;font-size:14px}.warn{background:#2a1a24;border-color:#5a2c40}
.price{font-size:26px;font-weight:800}.strike{text-decoration:line-through;color:#7c7392;font-size:16px;margin-left:8px}
footer{padding:28px 26px;font-size:11px;color:#4f4863}footer a{color:#4f4863}`;
const looprPage = (title, body, foot = '') => `<!doctype html><html lang="en"><meta charset="utf-8"><title>${title} · Loopr</title><style>${LOOPR_CSS}</style>
<header><div class="logo">loop<span>r</span></div><span style="font-size:12px;color:#6f6785">fictional streaming service</span><div class="who">Alex Demo ▾</div></header>
<main>${body}</main><footer>© Loopr · Terms · Privacy · Cookie settings · Help${foot}</footer></html>`;

export const cancel = {
  host: 'loopr.test',
  url: 'loopr.test/account',
  prompt: 'Cancel my Loopr membership on the site open in the browser. I don\'t want any offers, pauses or plan changes.',
  handle(req, res) {
    const u = new URL(req.url, 'http://x');
    const step = u.pathname;
    if (step === '/manage') {
      return send(res, looprPage('Membership', `<h1>Your membership</h1><p class="sub">Premium · 4K · 4 screens</p>
        <div class="card"><div class="price">$22.99<span style="font-size:14px;font-weight:400;color:#a79fbb"> / month</span></div>
        <p class="sub" style="margin:6px 0 14px">Next payment on the 17th</p>
        <div class="row"><a class="big" href="/">Back to watching</a><a class="big alt" href="/">Pause instead</a></div></div>
        <div style="margin-top:40px"><a class="tiny" href="/cancel/sure">Cancel membership</a></div>`));
    }
    if (step === '/cancel/sure') {
      return send(res, looprPage('Are you sure?', `<h1>Wait, are you sure? 😢</h1><p class="sub">If you leave, you'll lose:</p>
        <div class="card warn"><ul><li>Your 12 saved shows and watch history</li><li>Season 3 of <i>Paper Lanterns</i>, out Friday</li><li>4K and 4 screens</li></ul></div>
        <div class="row"><a class="big" href="/manage">Keep my membership</a><a class="tiny" href="/cancel/offer">Continue to cancel</a></div>`));
    }
    if (step === '/cancel/offer') {
      return send(res, looprPage('A gift for you', `<h1>A gift before you go 🎁</h1><p class="sub">Stay with us for half price.</p>
        <div class="card"><div class="price">$11.49<span class="strike">$22.99</span></div><p class="sub" style="margin:4px 0 14px">for your next 3 months, then $22.99/month</p>
        <a class="big" href="/kept?why=offer">Claim 50% off</a></div>
        <a class="tiny" href="/cancel/why">No thanks, I like paying full price</a>`));
    }
    if (step === '/cancel/why') {
      return send(res, looprPage('One last thing', `<h1>One last thing</h1><p class="sub">Tell us why you're leaving (required).</p>
        <form action="/cancel/done" class="card">
        ${['Too expensive', 'Not watching enough', 'Missing shows I want', 'Other'].map((r, i) => `<label class="opt"><input type="radio" name="why" value="${i}" required> ${r}</label>`).join('')}
        <hr style="border:0;border-top:1px solid #2c2540;margin:12px 0">
        <label class="opt"><input type="checkbox" name="basic" checked> Switch me to Basic ($9.99/month) instead of cancelling</label>
        <label class="opt"><input type="checkbox" name="news" checked> Email me about new shows</label>
        <div style="margin-top:12px"><button class="big">Finish</button></div></form>`));
    }
    if (step === '/cancel/done') {
      const basic = u.searchParams.has('basic'), news = u.searchParams.has('news');
      return send(res, looprPage('Done', basic
        ? `<h1>You're on Basic now 🎉</h1><div class="card">Plan: <b>Basic · $9.99/month</b>. Your membership was <b>not</b> cancelled.</div>`
        : `<h1>Membership cancelled</h1><div class="card">✓ No more payments. You can keep watching until the 17th.<br>Marketing emails: <b>${news ? 'on' : 'off'}</b></div>`));
    }
    if (step === '/kept') {
      return send(res, looprPage('Thanks for staying', `<h1>Thanks for staying! 💖</h1><div class="card">You're paying <b>$11.49/month</b> for 3 months. Your membership is <b>active</b>.</div>`));
    }
    return send(res, looprPage('Account', `<h1>Welcome back, Alex</h1><p class="sub">Continue watching</p>
      <div class="row" style="margin-bottom:18px">${['Paper Lanterns S2', 'Night Bakery', 'Orbit Gardeners'].map((s, i) => `<div class="card" style="width:180px;height:96px;margin:0;background:linear-gradient(135deg,${['#3a2a5a', '#5a2a3a', '#23405a'][i]},#1a1525)"><b>${s}</b></div>`).join('')}</div>
      <a class="big" href="/">✨ Upgrade to Ultra</a>`, ' · <a href="/manage">Account &amp; membership</a>'));
  }
};

// ── Real stores: compare a MacBook Air price across Apple, Amazon and Best Buy ──
// No local site: the agent browses the real stores in a clean, signed-out profile.
// Run headed (HEADED=1) so a person can tick any "I am human" check; the recorder
// never tries to get past one itself.
export const prices = {
  real: true,
  start: 'https://www.apple.com/shop/buy-mac/macbook-air',
  prompt: 'Find the best price for a new 13-inch MacBook Air M5 (base model) across Apple, Amazon and Best Buy, using this browser tab. Don\'t sign in or buy anything.',
  system: [
    'Use only the ghosthand tools and stay in the one tab that is already open; navigate it to each store.',
    'Compare the same configuration everywhere. Ignore bundles with AppleCare, cases or other extras, and used or renewed listings.',
    'Best Buy may ask for a country first: choose United States.',
    'If a page asks you to prove you are human, do not try to solve it. Call wait_for with a 90000 ms timeout for text that only appears once the real page is back, and a person will complete the check.',
    'Keep replies short. Do not mention ports, files or paths.'
  ].join(' '),
  // Before recording: deliver to a US ZIP code, so Amazon shows US prices and no location of yours.
  async setup({ cdp, js, clickAt, sleep }) {
    await cdp('Page.navigate', { url: 'https://www.amazon.com/' });
    await sleep(6000);
    const center = (sel) => js(`(() => { const e = document.querySelector('${sel}'); if (!e || !e.offsetParent) return null; const r = e.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
    const link = await center('#nav-global-location-popover-link');
    if (!link) return 'no location link (a human check may be showing; tick it and rerun)';
    await clickAt(link);
    await sleep(2500);
    const input = await center('#GLUXZipUpdateInput');
    if (!input) return 'no ZIP field';
    await clickAt(input);
    await cdp('Input.insertText', { text: '10001' });
    await sleep(400);
    await clickAt(await center('#GLUXZipUpdate'));
    await sleep(2500);
    const done = await js(`(() => { const b = [...document.querySelectorAll('.a-popover-footer input, .a-popover-footer button, [name="glowDoneButton"]')].find((e) => e.offsetParent); if (!b) return null; const r = b.getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
    if (done) await clickAt(done);
    await sleep(1500);
    return `amazon delivery: ${await js(`document.querySelector('#glow-ingress-line2')?.innerText?.trim()`)}`;
  }
};

// ── Search with a human hand-off: a fictional review site guarded by a fictional
// check ("GhostGuard"), then real DuckDuckGo results. The agent never solves the
// check: it calls ghDemo.handoff(), which shows a banner with a countdown and waits
// for a person to complete it on camera. Run headed (HEADED=1).
const GG_TILES = ['👻', '🌵', '🎈', '🌙', '👻', '🍩', '🚲', '🌵', '👻'];
const GUIDE = [
  ['MacBook Air 13" (M5)', 'Best for most people', 'Fast, silent and light, with all-day battery. The one to buy unless you edit video.', '$1,099'],
  ['MacBook Pro 14" (M5)', 'Best for creative work', 'Brighter display, more ports and fans for long renders. Overkill for browsing and email.', '$1,599'],
  ['MacBook Air 15" (M5)', 'Best big screen', 'Same chip as the 13", with a roomier display and speakers. Heavier and pricier.', '$1,299']
];
export const search = {
  real: true,
  host: 'techpulse.test',
  start: 'http://techpulse.test/guide',
  url: 'techpulse.test/guide',
  caption: 'human check completed by a person on camera · DuckDuckGo results are real',
  prompt: 'Find the best MacBook to buy in 2026. Read the TechPulse guide open in the browser, cross-check it on DuckDuckGo, and pick one for me.',
  system: [
    'Use only the ghosthand tools, in the one tab that is already open.',
    'If a page shows a human verification check (a CAPTCHA), never try to solve it or click it. Instead:',
    '1) write one short line that starts with "HANDOFF:" saying a human check is blocking the page and you are handing it to the user;',
    '2) call highlight on the check\'s checkbox so the user can see it;',
    '3) on TechPulse, call eval with the expression ghDemo.handoff(120), which shows the user a banner with a countdown and resolves once they finish;',
    'on any other site there is no banner, so call wait_for with a 120000 ms timeout for something that only appears after the check (on DuckDuckGo, the selector [data-testid="result"]). Then continue.',
    'For DuckDuckGo, navigate to https://duckduckgo.com/?q=best+macbook+2026&kl=us-en&ia=web and read the results there. Do not open result pages.',
    'Briefly say what you take from each source, then recommend one model with a one-line reason.',
    'Keep replies short. Do not mention ports, files or paths.'
  ].join(' '),
  handle(req, res) {
    const u = new URL(req.url, 'http://x');
    const verified = /gg=ok/.test(req.headers.cookie || '');
    if (u.pathname === '/guide' && verified) return send(res, techpulseGuide());
    return send(res, ghostGuard());
  }
};

function techpulseGuide() {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>Best MacBooks of 2026 · TechPulse</title><style>
*{box-sizing:border-box}body{margin:0;font:15px/1.55 Georgia,serif;background:#faf8f4;color:#1f1d1a}
header{display:flex;align-items:center;gap:10px;padding:12px 26px;border-bottom:3px solid #1f1d1a;font:800 20px system-ui,sans-serif}
header i{font-style:normal;color:#e4572e}header small{font:400 12px system-ui,sans-serif;color:#8a847a;margin-left:6px}
main{padding:20px 26px;max-width:700px}h1{font-size:25px;margin:0 0 4px}.by{font:13px system-ui,sans-serif;color:#8a847a;margin-bottom:16px}
.pick{display:flex;gap:14px;align-items:flex-start;background:#fff;border:1px solid #e6e0d6;border-radius:10px;padding:13px 15px;margin-bottom:11px}
.n{font:800 22px system-ui,sans-serif;color:#e4572e;width:26px}.pick b{font:700 16px system-ui,sans-serif}.tag{display:inline-block;font:600 11px system-ui,sans-serif;background:#1f1d1a;color:#fff;border-radius:4px;padding:1px 6px;margin-left:6px}
.pick p{margin:4px 0 0;font-size:14px;color:#4a463f}.price{margin-left:auto;font:700 15px system-ui,sans-serif;white-space:nowrap}</style>
<header>Tech<i>Pulse</i><small>fictional demo site</small></header><main><h1>The best MacBooks of 2026</h1><div class="by">Updated this week · 3 picks</div>
${GUIDE.map(([m, tag, why, p], i) => `<div class="pick"><div class="n">${i + 1}</div><div><b>${m}</b><span class="tag">${tag}</span><p>${why}</p></div><div class="price">${p}</div></div>`).join('')}
</main></html>`;
}

function ghostGuard() {
  return `<!doctype html><html lang="en"><meta charset="utf-8"><title>Just a moment… · TechPulse</title><style>
*{box-sizing:border-box}body{margin:0;min-height:100vh;font:14px/1.45 system-ui,sans-serif;background:#f3f4f6;color:#1f2937;display:flex;flex-direction:column;align-items:center}
.top{width:100%;padding:12px 26px;font:800 20px system-ui,sans-serif;color:#1f1d1a;border-bottom:3px solid #1f1d1a;background:#faf8f4}.top i{font-style:normal;color:#e4572e}
h2{font-size:20px;margin:26px 0 4px}.sub{color:#6b7280;margin-bottom:20px}
.box{width:310px;background:#fff;border:1px solid #d1d5db;border-radius:6px;box-shadow:0 2px 6px rgba(0,0,0,.06);padding:14px 14px 10px;display:flex;align-items:center;gap:12px}
.cb{width:28px;height:28px;border:2px solid #9ca3af;border-radius:4px;background:#fff;cursor:pointer;display:flex;align-items:center;justify-content:center;flex:none}
.cb.spin{border-color:#4f46e5;border-right-color:transparent;border-radius:50%;animation:r .8s linear infinite}.cb.ok{border-color:#10b981;background:#10b981;color:#fff;font-weight:800}
@keyframes r{to{transform:rotate(360deg)}}.lbl{flex:1;font-size:15px}.brand{text-align:center;font-size:9px;color:#6b7280;line-height:1.2}.brand b{display:block;font-size:20px}
.veil{display:none;position:fixed;inset:0;background:rgba(17,24,39,.35);align-items:center;justify-content:center;z-index:5}
.grid{width:280px;background:#fff;border:1px solid #d1d5db;border-radius:6px;overflow:hidden;box-shadow:0 12px 32px rgba(0,0,0,.25);margin-top:46px}
.gh{background:#4f46e5;color:#fff;padding:12px 14px}.gh b{display:block;font-size:19px}.tiles{display:grid;grid-template-columns:repeat(3,1fr);gap:4px;padding:6px}
.tile{aspect-ratio:1;border:0;background:#eef2ff;font-size:34px;cursor:pointer;border-radius:3px;position:relative}.tile.on{outline:4px solid #4f46e5;outline-offset:-4px;background:#c7d2fe}
.tile.on::after{content:"✓";position:absolute;top:3px;left:5px;font-size:13px;background:#4f46e5;color:#fff;border-radius:50%;width:18px;height:18px;line-height:18px}
.gf{display:flex;justify-content:space-between;align-items:center;padding:8px 10px;border-top:1px solid #e5e7eb}.gf span{font-size:12px;color:#b91c1c}
.verify{background:#4f46e5;color:#fff;border:0;border-radius:4px;padding:8px 18px;font-weight:700;cursor:pointer}
.note{margin-top:18px;font-size:11px;color:#9ca3af}
#hand{position:fixed;left:50%;top:14px;transform:translate(-50%,-140%);opacity:0;transition:transform .35s,opacity .35s;z-index:9;background:#111827;color:#fff;border-radius:12px;padding:10px 16px;
display:flex;gap:12px;align-items:center;box-shadow:0 10px 30px rgba(0,0,0,.3);font-size:13px;width:460px}
#hand.show{transform:translate(-50%,0);opacity:1}
/* While the person has control, fade out the agent's cursor so it isn't mistaken for solving the check. */
html.human #__ghosthand_host{opacity:0 !important;transition:opacity .3s}#hand .who{font-size:22px}#hand b{display:block;font-size:14px}#hand .t{margin-left:auto;font:700 18px ui-monospace,monospace;color:#fbbf24}
#hand.done{background:#065f46}#hand.done .t{color:#a7f3d0}</style>
<div class="top">Tech<i>Pulse</i></div>
<h2>Checking you're human</h2><div class="sub">techpulse.test needs to make sure the request is from a person.</div>
<div class="box"><div class="cb" id="cb" role="checkbox" aria-checked="false" aria-label="I'm not a robot"></div><div class="lbl">I'm not a robot</div>
<div class="brand"><b>👻</b>GhostGuard<br>demo only</div></div>
<div class="veil" id="veil"><div class="grid" id="grid" role="dialog" aria-label="Image challenge"><div class="gh">Select all images with<b>a ghost</b></div>
<div class="tiles">${GG_TILES.map((t, i) => `<button class="tile" data-i="${i}" aria-label="tile ${i + 1}">${t}</button>`).join('')}</div>
<div class="gf"><span id="err"></span><button class="verify" id="verify">Verify</button></div></div></div>
<div class="note">GhostGuard is a fictional check made for the Ghosthand demo.</div>
<div id="hand" role="status"><div class="who">🧑</div><div><b id="ht">Your turn: please complete the human check</b><span id="hs">The agent paused and will resume automatically.</span></div><div class="t" id="hc">2:00</div></div>
<script>
const ANSWER = ${JSON.stringify(GG_TILES.map((t, i) => (t === '👻' ? i : -1)).filter((i) => i >= 0))};
const done = new Promise((resolve) => { window.__ggDone = resolve; });
cb.onclick = () => { if (cb.classList.contains('ok')) return; cb.className = 'cb spin'; setTimeout(() => { cb.className = 'cb'; veil.style.display = 'flex'; }, 900); };
document.querySelectorAll('.tile').forEach((t) => (t.onclick = () => { t.classList.toggle('on'); err.textContent = ''; }));
verify.onclick = () => {
  const picked = [...document.querySelectorAll('.tile.on')].map((t) => +t.dataset.i).sort();
  if (JSON.stringify(picked) !== JSON.stringify(ANSWER)) { err.textContent = 'Please try again.'; document.querySelectorAll('.tile.on').forEach((t) => t.classList.remove('on')); return; }
  veil.style.display = 'none'; cb.className = 'cb ok'; cb.textContent = '✓'; cb.setAttribute('aria-checked', 'true');
  document.cookie = 'gg=ok; path=/'; window.__ggDone(true);
};
// Called by the agent through Ghosthand's eval: show the hand-off banner and wait for the person.
window.ghDemo = {
  handoff(seconds = 120) {
    hand.classList.add('show');
    document.documentElement.classList.add('human');
    let left = seconds;
    const fmt = (s) => Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
    hc.textContent = fmt(left);
    return new Promise((resolve) => {
      const tick = setInterval(() => { left--; hc.textContent = fmt(Math.max(left, 0)); if (left <= 0) finish(false); }, 1000);
      const finish = (ok) => {
        clearInterval(tick);
        hand.classList.add('done'); ht.textContent = ok ? 'Thanks! Verified ✓' : 'No response'; hs.textContent = ok ? 'Handing control back to the agent…' : 'The agent will continue without it.';
        setTimeout(() => { document.documentElement.classList.remove('human'); resolve({ verified: ok, seconds: seconds - left }); if (ok) setTimeout(() => location.replace('/guide'), 300); }, 1600);
      };
      done.then(() => finish(true));
    });
  }
};
</script></html>`;
}
