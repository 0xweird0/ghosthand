/*
 * Ghosthand — content script.
 *
 * Responsibilities:
 *   1. Serialize the visible DOM into a compact, ref-addressable text tree.
 *   2. Render a virtual cursor (shadow DOM) and animate it to targets.
 *   3. Execute actions (click / type / key / scroll / hover) with realistic events.
 *
 * Runs in the isolated world, in every frame.
 */
(() => {
  if (window.__gcLoaded) return;
  window.__gcLoaded = true;

  // ─────────────────────────────────────────────────────────── constants ──
  const SKIP = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'LINK', 'META', 'HEAD',
    'BR', 'HR', 'PARAM', 'SOURCE', 'TRACK', 'COLGROUP', 'COL'
  ]);

  const ROLE = {
    A: 'link', BUTTON: 'button', SELECT: 'combobox', TEXTAREA: 'textbox',
    H1: 'heading', H2: 'heading', H3: 'heading', H4: 'heading', H5: 'heading',
    H6: 'heading', IMG: 'image', NAV: 'navigation', MAIN: 'main',
    HEADER: 'banner', FOOTER: 'contentinfo', SECTION: 'region',
    ARTICLE: 'article', ASIDE: 'complementary', FORM: 'form', TABLE: 'table',
    UL: 'list', OL: 'list', LI: 'listitem', LABEL: 'label', DIALOG: 'dialog',
    IFRAME: 'iframe', VIDEO: 'video', AUDIO: 'audio', SVG: 'graphics',
    P: 'paragraph', HGROUP: 'group', FIELDSET: 'group', DETAILS: 'group',
    SUMMARY: 'button', PROGRESS: 'progressbar', OUTPUT: 'status'
  };

  const INPUT_ROLE = {
    submit: 'button', button: 'button', reset: 'button', image: 'button',
    checkbox: 'checkbox', radio: 'radio', file: 'button', range: 'slider',
    number: 'spinbutton', search: 'searchbox', email: 'textbox', tel: 'textbox',
    url: 'textbox', password: 'textbox', text: 'textbox', color: 'button',
    date: 'textbox', 'datetime-local': 'textbox', month: 'textbox',
    time: 'textbox', week: 'textbox'
  };

  const INTERACTIVE = new Set([
    'link', 'button', 'textbox', 'checkbox', 'radio', 'combobox', 'menuitem',
    'tab', 'switch', 'slider', 'searchbox', 'option', 'spinbutton', 'dialog'
  ]);

  // ────────────────────────────────────────────────────────────── state ──
  const S = {
    frameId: 0,
    counter: 1,
    byRef: new Map(),     // ref -> WeakRef<Element>
    refOf: new WeakMap(), // Element -> ref
    host: null,
    shadow: null,
    pos: { x: Math.round(innerWidth / 2), y: Math.round(innerHeight / 2) },
    speed: 'normal',      // normal | fast | instant — set per message by the SW
    lastAction: ''
  };

  // ──────────────────────────────────────────────────────── small utils ──
  const clean = (s) => String(s == null ? '' : s).replace(/[\s\u0000-\u001f\u0085]+/g, ' ').trim();
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const esc = (s) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  const trunc = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

  // Tri-state: 'show' = emit/walk, 'pass' = no box of its own but children may
  // render (display:contents, zero-size wrappers), 'hide' = drop the subtree.
  const HAS_CHECK_VIS = typeof Element.prototype.checkVisibility === 'function';

  function visibility(el) {
    if (!el || el.nodeType !== 1) return 'hide';
    if (SKIP.has(el.tagName)) return 'hide';
    if (el.tagName === 'INPUT' && el.type === 'hidden') return 'hide';
    if (el === S.host) return 'hide';

    if (HAS_CHECK_VIS) {
      if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) {
        // checkVisibility() is false for box-less display:contents wrappers.
        return getComputedStyle(el).display === 'contents' ? 'pass' : 'hide';
      }
    } else {
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return 'hide';
      if (cs.display === 'contents') return 'pass';
      if (parseFloat(cs.opacity) < 0.02) return 'hide';
    }
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return el.childElementCount ? 'pass' : 'hide';
    return 'show';
  }

  // Kept for wait_for and other single-element checks.
  const visible = (el) => visibility(el) === 'show';

  function inViewport(el, margin = 200) {
    const r = el.getBoundingClientRect();
    return r.bottom > -margin && r.top < innerHeight + margin &&
           r.right > -margin && r.left < innerWidth + margin;
  }

  function roleOf(el) {
    const explicit = (el.getAttribute('role') || '').trim().split(/\s+/)[0];
    if (explicit) return explicit.replace(/[^A-Za-z-]/g, '') || 'generic';
    if (el.tagName === 'INPUT') return INPUT_ROLE[(el.getAttribute('type') || 'text').toLowerCase()] || 'textbox';
    return ROLE[el.tagName] || 'generic';
  }

  function labelText(el) {
    try {
      if (el.labels && el.labels.length) return clean(el.labels[0].textContent);
    } catch (_) {}
    const l = el.closest('label');
    if (l) return clean(l.textContent);
    const id = el.getAttribute('id');
    if (id) {
      const f = document.querySelector(`label[for="${CSS.escape(id)}"]`);
      if (f) return clean(f.textContent);
    }
    return '';
  }

  // Roles whose accessible name comes from their contents. Everything else
  // (generic wrappers, landmarks, lists, regions…) only uses its *own* text
  // nodes, so a container never repeats its children's text.
  const NAME_FROM_CONTENT = new Set([
    'link', 'button', 'heading', 'label', 'option', 'listitem', 'paragraph',
    'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'treeitem', 'cell',
    'gridcell', 'columnheader', 'rowheader', 'tooltip', 'status', 'alert',
    'switch', 'checkbox', 'radio', 'legend', 'caption', 'term', 'definition'
  ]);
  // Roles that are usually the click target themselves; their full text is the name.
  const ALWAYS_FULL_TEXT = new Set(['link', 'button', 'heading', 'tab', 'menuitem', 'option', 'label']);

  const INTERACTIVE_SEL = [
    'a[href]', 'button', 'input:not([type=hidden])', 'select', 'textarea', 'summary',
    '[role=button]', '[role=link]', '[role=checkbox]', '[role=radio]', '[role=tab]',
    '[role=menuitem]', '[role=option]', '[role=switch]', '[role=textbox]', '[role=combobox]',
    '[role=slider]', '[role=searchbox]', '[contenteditable=""]', '[contenteditable=true]'
  ].join(',');

  function ownText(el) {
    let s = '';
    for (const n of el.childNodes) if (n.nodeType === 3) s += n.data;
    return clean(s);
  }

  // Returns { name, leaf } — leaf=true means the name already covers the
  // subtree's text, so the walker does not need to descend.
  function nameOf(el, role) {
    const al = el.getAttribute('aria-label');
    if (al && clean(al)) return { name: clean(al), leaf: false };

    const lb = el.getAttribute('aria-labelledby');
    if (lb) {
      const t = lb.split(/\s+/)
        .map((id) => document.getElementById(id))
        .filter(Boolean)
        .map((n) => n.textContent)
        .join(' ');
      if (clean(t)) return { name: clean(t), leaf: false };
    }

    const tag = el.tagName;
    if (tag === 'IMG' || tag === 'AREA') return { name: clean(el.getAttribute('alt') || ''), leaf: true };
    if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') {
      const n = labelText(el) || clean(el.getAttribute('placeholder') || '') || clean(el.getAttribute('title') || '');
      return { name: n, leaf: tag !== 'SELECT' };
    }
    if (tag === 'IFRAME') return { name: clean(el.getAttribute('title') || el.getAttribute('name') || ''), leaf: true };

    if (NAME_FROM_CONTENT.has(role)) {
      // innerText forces layout and walks the subtree, so only pay for it when
      // the subtree holds nothing else worth its own line.
      const nested = el.querySelector(INTERACTIVE_SEL);
      if (!nested || ALWAYS_FULL_TEXT.has(role)) {
        const t = clean(el.innerText || el.textContent || '');
        if (t) return { name: trunc(t, 140), leaf: !nested };
      }
      const own = ownText(el);
      if (own) return { name: trunc(own, 140), leaf: false };
    } else {
      const own = ownText(el);
      if (own) return { name: trunc(own, 140), leaf: false };
    }
    const ttl = el.getAttribute('title');
    return { name: ttl ? clean(ttl) : '', leaf: false };
  }

  function isSensitive(el) {
    const t = (el.getAttribute('type') || '').toLowerCase();
    if (t === 'password') return true;
    const ac = (el.getAttribute('autocomplete') || '').toLowerCase();
    return ['current-password', 'new-password', 'one-time-code', 'cc-number', 'cc-csc'].some((k) => ac.includes(k));
  }

  function stateAttrs(el, role) {
    const out = [];
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') out.push('disabled');
    if (el.tagName === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) {
      out.push(el.checked ? 'checked' : 'unchecked');
    }
    if (el.getAttribute('aria-checked')) out.push('checked=' + el.getAttribute('aria-checked'));
    if (el.getAttribute('aria-expanded')) out.push('expanded=' + el.getAttribute('aria-expanded'));
    if (el.getAttribute('aria-selected') === 'true') out.push('selected');
    if (el.getAttribute('aria-pressed') === 'true') out.push('pressed');
    if (el === document.activeElement) out.push('focused');
    if (el.required || el.getAttribute('aria-required') === 'true') out.push('required');
    if (el.readOnly) out.push('readonly');
    if (role === 'link') {
      const href = el.getAttribute('href');
      if (href) out.push('href="' + trunc(esc(href), 90) + '"');
    }
    if (role === 'heading' && el.getAttribute('aria-level')) out.push('level=' + el.getAttribute('aria-level'));
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT') {
      const v = el.value;
      if (v) out.push('value="' + esc(isSensitive(el) ? '•'.repeat(Math.min(v.length, 12)) : trunc(v, 80)) + '"');
      else if (el.tagName !== 'SELECT') out.push('value=""');
    }
    return out;
  }

  function refFor(el) {
    let r = S.refOf.get(el);
    if (!r) {
      r = S.frameId ? `${S.frameId}:${S.counter++}` : String(S.counter++);
      S.refOf.set(el, r);
      S.byRef.set(r, new WeakRef(el));
    }
    return r;
  }

  function elFor(ref) {
    const w = S.byRef.get(String(ref));
    const el = w && w.deref();
    if (!el || !el.isConnected) throw new Error(`stale ref ${ref} — take a new snapshot`);
    return el;
  }

  // ─────────────────────────────────────────────────────────────── tree ──
  const ALWAYS_KEEP = new Set(['heading', 'dialog', 'alert', 'iframe']);

  function buildTree(opts = {}) {
    const t0 = performance.now();
    const maxNodes = opts.maxNodes || 1200;
    const maxDepth = opts.maxDepth || 24;
    const interactiveOnly = opts.mode === 'interactive';
    const viewportOnly = !!opts.viewportOnly;
    const lines = [];
    let count = 0;
    let truncated = false;

    function walkChildren(el, depth) {
      for (const c of el.children) {
        if (count >= maxNodes) { truncated = true; return; }
        walk(c, depth);
      }
    }

    function walk(el, depth) {
      if (count >= maxNodes) { truncated = true; return; }
      if (depth > maxDepth) return;

      const vis = visibility(el);
      if (vis === 'hide') return;
      if (vis === 'pass') return walkChildren(el, depth);
      if (viewportOnly && !inViewport(el)) return;

      const role = roleOf(el);
      const interactive = INTERACTIVE.has(role);

      // Interactive mode: only actionable nodes + headings/dialogs, unnamed
      // structure is transparent.
      if (interactiveOnly && !interactive && !ALWAYS_KEEP.has(role)) {
        return walkChildren(el, depth);
      }

      const { name, leaf } = nameOf(el, role);

      // Flatten anonymous wrappers: keep the tree tight and token-cheap.
      if (!interactive && !name && (role === 'generic' || role === 'paragraph' || role === 'graphics')) {
        return walkChildren(el, depth);
      }

      const attrs = stateAttrs(el, role);
      const ref = refFor(el);
      let line = (interactiveOnly ? '' : ' '.repeat(depth)) + `[${ref}] ${role}`;
      if (name) line += ` "${esc(name)}"`;
      if (attrs.length) line += ' ' + attrs.join(' ');
      lines.push(line);
      count++;

      if (role === 'iframe') return;
      if (leaf) return;
      walkChildren(el, depth + 1);
    }

    walk(document.body || document.documentElement, 0);

    return {
      text: lines.join('\n'),
      nodes: count,
      truncated,
      ms: Math.round(performance.now() - t0),
      url: location.href,
      title: document.title,
      frameId: S.frameId
    };
  }

  // ───────────────────────────────────────────────────────────── cursor ──
  function ensureCursor() {
    if (S.host && S.host.isConnected) return S.host;

    const host = document.createElement('div');
    host.id = '__ghosthand_host';
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText =
      'position:fixed;left:0;top:0;width:0;height:0;z-index:2147483647;' +
      'pointer-events:none;contain:layout style;';

    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `
      <style>
        :host { all: initial; }
        .layer { position: fixed; inset: 0; pointer-events: none; }
        .arrow {
          position: fixed; left: 0; top: 0; width: 24px; height: 28px;
          transform-origin: 2px 2px;
          will-change: transform;
          filter: drop-shadow(0 2px 4px rgba(0,0,0,.35)) drop-shadow(0 0 10px rgba(56,189,248,.55));
        }
        .arrow svg { display: block; overflow: visible; }
        .ring {
          position: fixed; left: 0; top: 0; width: 0; height: 0;
          border-radius: 50%; pointer-events: none;
          border: 2px solid rgba(56,189,248,.95);
          box-shadow: 0 0 18px rgba(56,189,248,.75), inset 0 0 12px rgba(56,189,248,.35);
          opacity: 0; transform: translate(-50%, -50%) scale(.2);
        }
        .box {
          position: fixed; left: 0; top: 0; box-sizing: border-box;
          border: 2px solid rgba(56,189,248,.95); border-radius: 6px;
          box-shadow: 0 0 0 3px rgba(56,189,248,.18), 0 0 22px rgba(56,189,248,.45);
          opacity: 0; pointer-events: none;
        }
        .tag {
          position: fixed; left: 0; top: 0; pointer-events: none;
          font: 600 11px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace;
          color: #e0f2fe; background: rgba(8,47,73,.92);
          border: 1px solid rgba(56,189,248,.55); border-radius: 5px;
          padding: 2px 7px; white-space: nowrap; opacity: 0;
          transform: translate(14px, 16px);
          transition: opacity .12s ease;
        }
      </style>
      <div class="layer">
        <div class="ring"></div>
        <div class="box"></div>
        <div class="arrow">
          <svg width="24" height="28" viewBox="0 0 24 28">
            <path d="M2.4 2.2 L2.4 22.4 L8.2 16.9 L11.9 25.6 L15.6 24 L12 15.6 L19.7 15.6 Z"
                  fill="#ffffff" stroke="#0b1220" stroke-width="1.6"
                  stroke-linejoin="round" stroke-linecap="round"/>
          </svg>
        </div>
        <div class="tag"></div>
      </div>`;

    document.documentElement.appendChild(host);
    S.host = host;
    S.shadow = root;
    S.$arrow = root.querySelector('.arrow');
    S.$ring = root.querySelector('.ring');
    S.$box = root.querySelector('.box');
    S.$tag = root.querySelector('.tag');

    // SPA re-renders can nuke our host; put it back.
    new MutationObserver(() => {
      if (S.host && !S.host.isConnected) document.documentElement.appendChild(S.host);
    }).observe(document.documentElement, { childList: true });

    place(S.pos.x, S.pos.y);
    return host;
  }

  function place(x, y) {
    S.pos = { x, y };
    if (!S.$arrow) return;
    S.$arrow.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)`;
  }

  // Curved glide: quadratic bezier + slight overshoot, 16 sampled keyframes.
  function glideTo(x, y, { duration } = {}) {
    ensureCursor();
    const from = { ...S.pos };
    const dx = x - from.x;
    const dy = y - from.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 0.5) return Promise.resolve();

    let ms = duration != null
      ? duration
      : clamp(130 + 95 * Math.log2(1 + dist / 40), 130, 420);
    if (S.speed === 'fast') ms = Math.round(ms * 0.35);

    // perpendicular offset for a natural arc
    const bow = Math.min(dist * 0.10, 22) * (dx * dy > 0 ? 1 : -1);
    const nx = -dy / (dist || 1);
    const ny = dx / (dist || 1);
    const cx = (from.x + x) / 2 + nx * bow;
    const cy = (from.y + y) / 2 + ny * bow;

    const N = 16;
    const frames = [];
    for (let i = 0; i <= N; i++) {
      const t = i / N;
      const e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; // easeInOutCubic
      const u = 1 - e;
      const px = u * u * from.x + 2 * u * e * cx + e * e * x;
      const py = u * u * from.y + 2 * u * e * cy + e * e * y;
      // lean into the direction of travel
      const lean = clamp((dx * e) * 0.02, -7, 7) * (t > 0.05 && t < 0.95 ? 1 : 0);
      frames.push({
        transform: `translate(${px.toFixed(1)}px, ${py.toFixed(1)}px) rotate(${lean.toFixed(2)}deg)`,
        offset: t
      });
    }

    const reduce = S.speed === 'instant' || matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduce) {
      place(x, y);
      return Promise.resolve();
    }

    S.pos = { x, y };
    const anim = S.$arrow.animate(frames, { duration: ms, easing: 'linear', fill: 'forwards' });
    return anim.finished.then(() => {
      S.$arrow.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px)`;
      try { anim.cancel(); } catch (_) {}
    }).catch(() => {});
  }

  function ripple(x, y) {
    ensureCursor();
    const r = S.$ring;
    r.style.left = x + 'px';
    r.style.top = y + 'px';
    r.animate(
      [
        { width: '4px', height: '4px', opacity: 0.95, transform: 'translate(-50%,-50%) scale(.4)' },
        { width: '46px', height: '46px', opacity: 0, transform: 'translate(-50%,-50%) scale(1)' }
      ],
      { duration: 520, easing: 'cubic-bezier(.2,.7,.3,1)' }
    );
  }

  function showBox(rect, label) {
    ensureCursor();
    const b = S.$box;
    b.style.left = rect.left + 'px';
    b.style.top = rect.top + 'px';
    b.style.width = rect.width + 'px';
    b.style.height = rect.height + 'px';
    b.animate(
      [{ opacity: 0, transform: 'scale(1.06)' }, { opacity: 1, transform: 'scale(1)' }, { opacity: 0 }],
      { duration: 900, easing: 'ease-out' }
    );
    if (label) flashTag(label, rect.left + rect.width / 2, rect.top);
  }

  function flashTag(text, x, y) {
    ensureCursor();
    const t = S.$tag;
    t.textContent = text;
    t.style.left = x + 'px';
    t.style.top = y + 'px';
    t.style.opacity = '1';
    clearTimeout(t.__hide);
    t.__hide = setTimeout(() => { t.style.opacity = '0'; }, 800);
  }

  function center(el) {
    const r = el.getBoundingClientRect();
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), rect: r };
  }

  async function bringIntoView(el) {
    const r = el.getBoundingClientRect();
    const out = r.top < 8 || r.bottom > innerHeight - 8 || r.left < 0 || r.right > innerWidth;
    if (out) {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
    }
  }

  // ──────────────────────────────────────────────────────────── actions ──
  function mouseSeq(el, p, kind) {
    const base = {
      bubbles: true, cancelable: true, composed: true, view: window,
      clientX: p.x, clientY: p.y, button: 0, detail: 1
    };
    const pointer = (type, extra = {}) =>
      new PointerEvent(type, {
        ...base, pointerId: 1, pointerType: 'mouse', isPrimary: true,
        width: 1, height: 1, pressure: type === 'pointerdown' ? 0.5 : 0, ...extra
      });
    const mouse = (type, extra = {}) => new MouseEvent(type, { ...base, ...extra });

    if (kind === 'move' || kind === 'click') {
      el.dispatchEvent(pointer('pointerover', { buttons: 0 }));
      el.dispatchEvent(mouse('mouseover', { buttons: 0 }));
      el.dispatchEvent(pointer('pointermove', { buttons: 0 }));
      el.dispatchEvent(mouse('mousemove', { buttons: 0 }));
    }
    if (kind !== 'click') return false;

    el.dispatchEvent(pointer('pointerdown', { buttons: 1, pressure: 0.5 }));
    el.dispatchEvent(mouse('mousedown', { buttons: 1 }));
    try { el.focus({ preventScroll: true }); } catch (_) {}
    el.dispatchEvent(pointer('pointerup', { buttons: 0 }));
    el.dispatchEvent(mouse('mouseup', { buttons: 0 }));
    const notPrevented = el.dispatchEvent(mouse('click', { buttons: 0 }));
    return notPrevented;
  }

  function setNativeValue(el, value) {
    const proto = el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value');
    if (setter && setter.set) setter.set.call(el, value);
    else el.value = value;
    el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: value, inputType: 'insertText' }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function typeInto(el, text, { clear = true, submit = false } = {}) {
    el.focus({ preventScroll: true });
    const isField = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement;

    if (isField) {
      const next = clear ? text : (el.value || '') + text;
      setNativeValue(el, next);
    } else if (el.isContentEditable) {
      if (clear) {
        const sel = window.getSelection();
        const range = document.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
      }
      document.execCommand('insertText', false, text);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: text }));
    } else {
      throw new Error('element is not an editable field');
    }

    if (submit) {
      const form = el.form;
      const ev = new KeyboardEvent('keydown', {
        key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true
      });
      el.dispatchEvent(ev);
      if (!ev.defaultPrevented) {
        if (form && form.requestSubmit) form.requestSubmit();
        else if (form) form.submit();
      }
    }
    return true;
  }

  const KEY_ALIASES = {
    enter: { key: 'Enter', code: 'Enter', keyCode: 13 },
    tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
    escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
    esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
    backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
    delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
    arrowup: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
    arrowdown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
    arrowleft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
    arrowright: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
    space: { key: ' ', code: 'Space', keyCode: 32 }
  };

  function sendKey(spec) {
    const parts = String(spec).split('+');
    const raw = parts.pop();
    const mods = parts.map((p) => p.toLowerCase());
    const alias = KEY_ALIASES[raw.toLowerCase()];
    const info = alias || { key: raw.length === 1 ? raw : raw, code: 'Key' + raw.toUpperCase(), keyCode: raw.toUpperCase().charCodeAt(0) };

    const opts = {
      key: info.key,
      code: info.code,
      keyCode: info.keyCode,
      which: info.keyCode,
      bubbles: true,
      cancelable: true,
      composed: true,
      ctrlKey: mods.includes('control') || mods.includes('ctrl'),
      shiftKey: mods.includes('shift'),
      altKey: mods.includes('alt'),
      metaKey: mods.includes('meta') || mods.includes('cmd')
    };

    const target = document.activeElement || document.body;
    target.dispatchEvent(new KeyboardEvent('keydown', opts));
    if (info.key.length === 1 && !opts.ctrlKey && !opts.metaKey) {
      target.dispatchEvent(new KeyboardEvent('keypress', opts));
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
        setNativeValue(target, (target.value || '') + info.key);
      } else if (target.isContentEditable) {
        document.execCommand('insertText', false, info.key);
      }
    }
    target.dispatchEvent(new KeyboardEvent('keyup', opts));
    return true;
  }

  // ────────────────────────────────────────────────────────────── ops ──
  async function opClick(ref, { label } = {}) {
    const el = elFor(ref);
    await bringIntoView(el);
    const { x, y, rect } = center(el);
    await glideTo(x, y);
    showBox(rect, label || 'click');
    ripple(x, y);
    const notPrevented = mouseSeq(el, { x, y }, 'click');

    // Synthetic clicks do not trigger <a> navigation on every engine path.
    if (notPrevented && el.tagName === 'A' && el.href && !el.target) {
      setTimeout(() => { try { location.assign(el.href); } catch (_) {} }, 30);
    }
    await new Promise((r) => setTimeout(r, 60));
    return { clicked: ref, tag: el.tagName.toLowerCase(), text: trunc(clean(el.innerText), 80) };
  }

  async function opType(ref, text, opts = {}) {
    const el = ref ? elFor(ref) : document.activeElement;
    if (!el) throw new Error('no target for typing');
    await bringIntoView(el);
    const { x, y, rect } = center(el);
    await glideTo(x, y);
    showBox(rect, 'type');
    ripple(x, y);
    mouseSeq(el, { x, y }, 'click');
    typeInto(el, text, opts);
    return { typed: text.length, into: el.tagName.toLowerCase(), submit: !!opts.submit };
  }

  async function opHover(ref) {
    const el = elFor(ref);
    await bringIntoView(el);
    const { x, y, rect } = center(el);
    await glideTo(x, y);
    showBox(rect, 'hover');
    mouseSeq(el, { x, y }, 'move');
    return { hovered: ref };
  }

  async function opScroll(ref, { dy = 0, dx = 0 } = {}) {
    if (ref) {
      const el = elFor(ref);
      await bringIntoView(el);
      const { x, y, rect } = center(el);
      await glideTo(x, y);
      showBox(rect, 'scroll');
      el.scrollBy({ top: dy, left: dx, behavior: 'smooth' });
    } else {
      const x = Math.round(innerWidth / 2);
      const y = Math.round(innerHeight / 2);
      await glideTo(x, y);
      window.scrollBy({ top: dy, left: dx, behavior: 'smooth' });
    }
    await new Promise((r) => setTimeout(r, 350));
    return { scrollY: Math.round(scrollY), scrollX: Math.round(scrollX) };
  }

  // Event-driven: re-check only when the DOM changes (coalesced), plus a slow
  // tick for CSS-only changes that mutate nothing. textContent is a cheap
  // pre-filter; innerText (which forces layout) only confirms a hit.
  function opWait({ text, selector, timeoutMs = 8000 } = {}) {
    return new Promise((resolve, reject) => {
      let done = false;
      let queued = false;
      const finish = (fn, v) => {
        if (done) return;
        done = true;
        mo.disconnect();
        clearInterval(slow);
        clearTimeout(timer);
        fn(v);
      };
      const check = () => {
        queued = false;
        if (done) return;
        if (selector) {
          const el = document.querySelector(selector);
          if (el && visible(el)) return finish(resolve, { found: 'selector', selector });
        }
        if (text) {
          const b = document.body;
          if (b && b.textContent.includes(text) && b.innerText.includes(text)) {
            return finish(resolve, { found: 'text', text });
          }
        }
      };
      const schedule = () => {
        if (queued) return;
        queued = true;
        setTimeout(check, 40);
      };
      const mo = new MutationObserver(schedule);
      mo.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true });
      const slow = setInterval(schedule, 500);
      const timer = setTimeout(
        () => finish(reject, new Error(`timeout after ${timeoutMs}ms waiting for ${selector || text}`)),
        timeoutMs
      );
      check();
    });
  }

  function opEval(expression) {
    // Isolated world: can touch the DOM, not page globals.
    // eslint-disable-next-line no-new-func
    const fn = new Function(`"use strict"; return (${expression});`);
    const value = fn();
    let safe;
    try { safe = JSON.parse(JSON.stringify(value === undefined ? null : value)); }
    catch (_) { safe = String(value); }
    return { value: safe };
  }

  function opInfo() {
    return {
      url: location.href,
      title: document.title,
      frameId: S.frameId,
      viewport: { w: innerWidth, h: innerHeight },
      scroll: { x: Math.round(scrollX), y: Math.round(scrollY) },
      refs: S.byRef.size
    };
  }

  // ────────────────────────────────────────────────────────── dispatch ──
  async function handle(msg) {
    const a = msg.args || {};
    switch (msg.cmd) {
      case 'ping': return opInfo();
      case 'snapshot': return buildTree(a);
      case 'click': return opClick(a.ref, a);
      case 'type': return opType(a.ref, a.text ?? '', a);
      case 'key': return { sent: a.keys, ok: sendKey(a.keys) };
      case 'hover': return opHover(a.ref);
      case 'scroll': return opScroll(a.ref, a);
      case 'wait': return opWait(a);
      case 'eval': return opEval(a.expression);
      case 'highlight': {
        const el = elFor(a.ref);
        const { rect } = center(el);
        showBox(rect, a.label || 'here');
        return { highlighted: a.ref };
      }

      // ── two-phase actions: the SW injects the real input over CDP ──
      case 'approach': {
        const el = elFor(a.ref);
        await bringIntoView(el);
        const { x, y, rect } = center(el);
        await glideTo(x, y);
        showBox(rect, a.label || 'click');
        // The SW fires the real click right after we return; ripple with it.
        if (a.ripple) setTimeout(() => ripple(x, y), 15);
        return { x, y, w: Math.round(rect.width), h: Math.round(rect.height), tag: el.tagName.toLowerCase() };
      }
      // Cursor at viewport coordinates: glide there, or jump (used per point while dragging).
      case 'cursor': {
        if (a.glide) await glideTo(a.x, a.y);
        else { ensureCursor(); place(a.x, a.y); }
        if (a.ripple) ripple(a.x, a.y);
        return { x: a.x, y: a.y };
      }
      case 'ripple': {
        ripple(a.x, a.y);
        return { ok: true };
      }
      case 'focus': {
        const el = elFor(a.ref);
        await bringIntoView(el);
        const { x, y, rect } = center(el);
        await glideTo(x, y);
        showBox(rect, a.label || 'type');
        el.focus({ preventScroll: true });
        if (a.clear) {
          if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
            const setter = Object.getOwnPropertyDescriptor(
              el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype,
              'value'
            );
            if (setter && setter.set) setter.set.call(el, '');
            else el.value = '';
            el.dispatchEvent(new Event('input', { bubbles: true }));
          } else if (el.isContentEditable) {
            const range = document.createRange();
            range.selectNodeContents(el);
            const sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(range);
            document.execCommand('delete');
          }
        }
        return { x, y, focused: true, tag: el.tagName.toLowerCase() };
      }
      case 'rect': {
        const el = elFor(a.ref);
        const { x, y, rect } = center(el);
        return { x, y, w: Math.round(rect.width), h: Math.round(rect.height) };
      }

      default:
        throw new Error(`unknown command: ${msg.cmd}`);
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || msg.__gc !== true) return;
    // The SW knows which frame it addressed; take it from every message so
    // refs are globally unique from the very first snapshot.
    if (typeof msg.frameId === 'number') S.frameId = msg.frameId;
    if (msg.speed) S.speed = msg.speed;
    handle(msg)
      .then((result) => sendResponse({ ok: true, result }))
      .catch((err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
    return true;
  });
})();
