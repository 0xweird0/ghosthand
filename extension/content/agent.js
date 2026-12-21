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
    byRef: new Map(),        // ref -> WeakRef<Element>
    refOf: new WeakMap(),    // Element -> ref
    frameIds: new WeakMap(), // <iframe> element -> its frameId, once linked
    host: null,              // the cursor's shadow host
    pos: { x: Math.round(innerWidth / 2), y: Math.round(innerHeight / 2) },
    speed: 'normal',         // normal | fast | instant — set per message by the SW
    active: null,            // deep active element, captured once per snapshot
    rect: null               // last rect visibility() measured, reused by the walker
  };

  // ──────────────────────────────────────────────────────── small utils ──
  // ──────────────────────────────────────────────────────── shadow DOM ──
  // Content scripts may open closed roots too (chrome.dom). Only custom
  // elements are asked, since that is where closed roots live in practice.
  // ──────────────────────────────────────────────────────────── host ──
  // In Chrome this runs as the extension's content script and takes commands
  // over runtime messaging. In Firefox the bridge injects it into a private
  // WebDriver BiDi sandbox and calls globalThis.__ghosthandHandle directly.
  const IN_EXTENSION = typeof chrome !== 'undefined' && !!(chrome.runtime && chrome.runtime.onMessage);

  // Closed shadow roots: Chrome's chrome.dom opens them for content scripts.
  // In Firefox the bridge finds them through WebDriver BiDi, which can see
  // them, and hands each one in (see __ghosthandAddRoots below).
  const closedRoots = new WeakMap(); // host -> closed ShadowRoot (Firefox)
  const openOrClosed = IN_EXTENSION && chrome.dom && chrome.dom.openOrClosedShadowRoot
    ? (el) => { try { return chrome.dom.openOrClosedShadowRoot(el); } catch (_) { return null; } }
    : (el) => closedRoots.get(el) || null;

  function shadowOf(el) {
    return el.shadowRoot || (el.localName.includes('-') ? openOrClosed(el) : null);
  }

  // Children in rendered (flat-tree) order: a host shows its shadow tree, a
  // <slot> shows what is assigned to it (or its fallback content).
  function kids(el) {
    if (el.localName === 'slot') {
      const assigned = el.assignedElements({ flatten: true });
      if (assigned.length) return assigned;
    }
    const sr = shadowOf(el);
    return sr ? sr.children : el.children;
  }

  // a contains b, crossing shadow boundaries.
  function composedContains(a, b) {
    for (let n = b; n; n = n.parentNode || n.host) if (n === a) return true;
    return false;
  }

  function deepElementFromPoint(x, y) {
    let el = document.elementFromPoint(x, y);
    for (let i = 0; el && i < 32; i++) {
      const sr = shadowOf(el);
      const inner = sr && sr.elementFromPoint(x, y);
      if (!inner || inner === el) break;
      el = inner;
    }
    return el;
  }

  function deepActiveElement() {
    let a = document.activeElement;
    while (a && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement;
    return a;
  }

  // Every shadow root in the document, nested ones included.
  function allShadowRoots() {
    const out = [];
    const visit = (root) => {
      const w = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
      for (let n = w.nextNode(); n; n = w.nextNode()) {
        const sr = shadowOf(n);
        if (sr) { out.push(sr); visit(sr); }
      }
    };
    visit(document.documentElement);
    return out;
  }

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
    S.rect = r; // reused by the tree walker, so each node is measured once
    if (r.width < 1 || r.height < 1) return el.childElementCount ? 'pass' : 'hide';
    return 'show';
  }

  // Kept for wait_for and other single-element checks.
  const visible = (el) => visibility(el) === 'show';

  function inViewport(r, margin = 200) {
    return r.bottom > -margin && r.top < innerHeight + margin &&
           r.right > -margin && r.left < innerWidth + margin;
  }

  // " @x,y wxh": center and size in viewport pixels, at the end of a line so
  // the SW can shift it by a frame's offset with an end-anchored regex.
  const rectTag = (r) =>
    ` @${Math.round(r.left + r.width / 2)},${Math.round(r.top + r.height / 2)} ${Math.round(r.width)}x${Math.round(r.height)}`;

  function roleOf(el) {
    const explicit = (el.getAttribute('role') || '').trim().split(/\s+/)[0];
    if (explicit) return explicit.replace(/[^A-Za-z-]/g, '') || 'generic';
    if (el.tagName === 'INPUT') return INPUT_ROLE[(el.getAttribute('type') || 'text').toLowerCase()] || 'textbox';
    return ROLE[el.tagName] || (el.localName === 'svg' ? 'graphics' : 'generic'); // SVG tag names are lowercase
  }

  function labelText(el) {
    try {
      if (el.labels && el.labels.length) return clean(el.labels[0].textContent);
    } catch (_) {}
    const l = el.closest('label');
    if (l) return clean(l.textContent);
    const id = el.getAttribute('id');
    if (id) {
      const f = el.getRootNode().querySelector(`label[for="${CSS.escape(id)}"]`);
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
      const root = el.getRootNode();
      const t = lb.split(/\s+/)
        .map((id) => root.getElementById(id))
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
    return { name: hintName(el, role), leaf: false };
  }

  // Last resort for elements with no text at all, typically icon-only
  // buttons. Tried in order: a tooltip attribute; an <img alt>; on the icon
  // itself an SVG <title>/aria-label, a glyph attribute (data-icon,
  // data-glyph, <ion-icon name>) or a sprite id (<use href="#icon-bell">);
  // then an icon class ("icon-bell", "fa-trash", "friends-icon"). Only
  // reached when every other name source came up empty, so normal nodes
  // never pay for it.
  const TOOLTIP_ATTRS = ['title', 'data-tooltip', 'data-tooltip-content', 'data-title', 'data-tip',
    'data-original-title', 'tooltip', 'mattooltip'];
  const GLYPH_ATTRS = ['data-icon', 'data-glyph', 'data-icon-name', 'data-testid'];
  const ICON_PREFIX = /^(?:icon|ico|fa|fas|far|bi|mdi|ti|lucide|glyph|svg-icon)[-_]([a-z][\w-]*)$/i;
  const ICON_SUFFIX = /^([a-z][\w-]*?)[-_]icon$/i;
  // Class names that describe layout or style, not what the icon means.
  const ICON_NOISE = /^(?:solid|regular|light|thin|duotone|brands?|lg|sm|xs|xl|[0-9]+x|fw|spin|default|glyph)$|(?:^|[-_])(?:button|btn|size|wrapper|wrap|container|small|medium|large)(?:[-_]|$)/i;
  const STYLE_SUFFIX = /[-_](?:fill|filled|outline|outlined|solid|line|regular|bold|thin|sharp|round(?:ed)?)$/i;
  const words = (s) => trunc(clean(String(s).replace(STYLE_SUFFIX, '').replace(/[-_]+/g, ' ')), 60);
  const attrText = (el, names) => {
    for (const a of names) { const v = el.getAttribute(a); if (v && clean(v)) return v; }
    return '';
  };

  function iconFromClasses(el) {
    for (const c of el.classList) {
      const m = ICON_PREFIX.exec(c) || ICON_SUFFIX.exec(c);
      if (m && !ICON_NOISE.test(m[1])) return words(m[1]);
    }
    return '';
  }

  // Name of an icon element (<svg>, <i>, <span class="icon">, <ion-icon>…)
  // from what it declares; class names are a separate, weaker fallback.
  function iconName(icon) {
    if (icon.localName === 'svg') {
      const t = icon.querySelector('title');
      if (t && clean(t.textContent)) return trunc(clean(t.textContent), 80);
      const al = icon.getAttribute('aria-label');
      if (al && clean(al)) return trunc(clean(al), 80);
    }
    const glyph = attrText(icon, icon.localName.includes('-') ? [...GLYPH_ATTRS, 'name'] : GLYPH_ATTRS);
    if (glyph) return words(glyph);
    const use = icon.localName === 'svg' && icon.querySelector('use');
    const href = (use && (use.getAttribute('href') || use.getAttribute('xlink:href'))) || '';
    return href.includes('#') ? words(href.slice(href.lastIndexOf('#') + 1).replace(/^(?:icon|svg)[-_]/i, '')) : '';
  }

  function hintName(el, role) {
    const tip = attrText(el, TOOLTIP_ATTRS);
    if (tip) return trunc(clean(tip), 80);
    if (!INTERACTIVE.has(role) && role !== 'image' && role !== 'graphics') return words(attrText(el, GLYPH_ATTRS));
    const img = el.querySelector('img[alt]:not([alt=""])');
    if (img && clean(img.alt)) return trunc(clean(img.alt), 80);
    const icons = [el, ...el.querySelectorAll('svg, i, [class*="icon" i], [data-icon], [data-glyph]')];
    for (const icon of icons) { const n = iconName(icon); if (n) return n; }
    for (const icon of icons) { const n = iconFromClasses(icon); if (n) return n; }
    return '';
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
    if (el === S.active) out.push('focused');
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
    const frames = []; // iframes found, for the SW to expand: { ref, frameId, line, depth }
    let count = 0;
    let truncated = false;
    S.active = deepActiveElement();

    function walkChildren(el, depth) {
      for (const c of kids(el)) {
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
      const rect = S.rect;
      if (viewportOnly && !inViewport(rect)) return;

      const isFrame = el.tagName === 'IFRAME' || el.tagName === 'FRAME';
      const role = isFrame ? 'iframe' : roleOf(el);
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
      if (opts.rects) line += rectTag(rect);
      lines.push(line);
      count++;

      if (isFrame) {
        // The SW snapshots the frame itself and splices it in under this line.
        // frameId is -1 until the frame has introduced itself (see 'announce').
        frames.push({ ref, frameId: S.frameIds.get(el) ?? -1, line: lines.length - 1, depth });
        return;
      }
      if (leaf) return;
      walkChildren(el, depth + 1);
    }

    walk(document.body || document.documentElement, 0);

    return {
      text: lines.join('\n'),
      nodes: count,
      frames,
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
    // A cursor left by an earlier copy of this script (extension reloaded,
    // new Firefox session) would otherwise stay frozen on the page.
    const stale = document.getElementById('__ghosthand_host');
    if (stale) stale.remove();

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
    S.$arrow = root.querySelector('.arrow');
    S.$ring = root.querySelector('.ring');
    S.$box = root.querySelector('.box');
    S.$tag = root.querySelector('.tag');

    // SPA re-renders can nuke our host; put it back, unless a newer copy of
    // this script removed it and put its own in place.
    new MutationObserver(() => {
      if (S.host && !S.host.isConnected && !document.getElementById('__ghosthand_host')) {
        document.documentElement.appendChild(S.host);
      }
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

    // Hidden tabs barely run animations, so a glide there could stall the
    // click for seconds. Nobody can see it anyway: jump.
    const reduce = S.speed === 'instant' || document.visibilityState !== 'visible' ||
      matchMedia('(prefers-reduced-motion: reduce)').matches;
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

  const outOfView = (r) => r.top < 8 || r.bottom > innerHeight - 8 || r.left < 0 || r.right > innerWidth;

  async function bringIntoView(el) {
    if (!outOfView(el.getBoundingClientRect())) return;
    // 'instant' beats a page's smooth-scroll CSS. Firefox, though, undoes an
    // instant scroll a frame later while a text field has focus (it scrolls
    // back towards the field); 'auto' sticks there, so retry with that.
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    await nextFrame();
    if (outOfView(el.getBoundingClientRect())) {
      el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'auto' });
      await nextFrame();
    }
  }

  // Two animation frames, so layout and scroll have settled. A hidden tab
  // never runs requestAnimationFrame (and lays out synchronously anyway), so
  // there just yield once.
  function nextFrame() {
    if (document.visibilityState !== 'visible') return new Promise((res) => setTimeout(res, 0));
    return new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
  }

  // ─────────────────────────────────────────────────────── hit testing ──
  // A trusted click lands on whatever is on top at that point. If that is not
  // the target (cookie banner, modal backdrop, sticky header), try other
  // points on the target before giving up, and name what is in the way.
  const PROBES = [[0.5, 0.5], [0.25, 0.5], [0.75, 0.5], [0.5, 0.25], [0.5, 0.75],
    [0.15, 0.15], [0.85, 0.15], [0.15, 0.85], [0.85, 0.85]];

  function receivesClick(el, hit) {
    if (!hit) return true; // outside the viewport: nothing to compare against
    if (composedContains(el, hit) || composedContains(hit, el)) return true;
    const label = hit.closest && hit.closest('label');
    return !!(label && label.control === el);
  }

  function describe(el) {
    const role = roleOf(el);
    const { name } = nameOf(el, role);
    return `[${refFor(el)}] ${role}${name ? ` "${trunc(name, 60)}"` : ''} <${el.tagName.toLowerCase()}>`;
  }

  function findClickablePoint(el) {
    const r = el.getBoundingClientRect();
    let firstHit = null;
    for (const [fx, fy] of PROBES) {
      const x = Math.round(clamp(r.left + r.width * fx, 1, innerWidth - 1));
      const y = Math.round(clamp(r.top + r.height * fy, 1, innerHeight - 1));
      const hit = deepElementFromPoint(x, y);
      if (receivesClick(el, hit)) return { x, y, rect: r };
      firstHit = firstHit || hit;
    }
    return { covered: firstHit };
  }

  // The page may still be settling (scroll anchoring after content above
  // changed, a layout shift): before calling the target covered, look again
  // a frame later.
  async function clickablePoint(el, ref) {
    let p = findClickablePoint(el);
    if (p.covered) {
      await nextFrame();
      p = findClickablePoint(el);
    }
    if (p.covered) throw new Error(`ref ${ref} is covered by ${describe(p.covered)} — close or click that first, or pass trusted=false`);
    return p;
  }

  // ──────────────────────────────────────────────────────────── frames ──
  // Content scripts cannot ask which frameId an <iframe> element has. The SW
  // works it out from each frame's index in window.frames ('linkFrames'). For
  // iframes inside shadow DOM, which window.frames leaves out, the child posts
  // its id to its parent window instead ('announce'), the parent matches
  // event.source to one of its iframes and reports the link to the SW.
  const frameElements = () => deepQueryAll('iframe,frame');

  // querySelectorAll over the document and every shadow root.
  function deepQueryAll(sel) {
    const out = [...document.querySelectorAll(sel)];
    for (const sr of allShadowRoots()) out.push(...sr.querySelectorAll(sel));
    return out;
  }

  // The <input type=file> an upload targets: the ref itself, its label's
  // control, one inside it, or the only one near it (drop zones often keep a
  // hidden input beside the visible button). No ref: the page's only one.
  function fileInputFor(ref) {
    const isFile = (el) => el && el.localName === 'input' && el.type === 'file';
    if (ref == null) {
      const all = deepQueryAll('input[type=file]');
      if (all.length === 1) return all[0];
      throw new Error(all.length ? `${all.length} file inputs on this page — pass the ref of one, or of its label or button`
        : 'no file input on this page');
    }
    const el = elFor(ref);
    if (isFile(el)) return el;
    const label = el.localName === 'label' ? el : el.closest('label');
    if (label && isFile(label.control)) return label.control;
    const sr = shadowOf(el);
    const inside = el.querySelector('input[type=file]') || (sr && sr.querySelector('input[type=file]'));
    if (inside) return inside;
    for (let up = el.parentElement, i = 0; up && i < 3; up = up.parentElement, i++) {
      const near = up.querySelectorAll('input[type=file]');
      if (near.length === 1) return near[0];
      if (near.length > 1) break;
    }
    throw new Error(`ref ${ref} is not a file input, and no single file input belongs to it`);
  }

  if (IN_EXTENSION) addEventListener('message', (e) => {
    const d = e.data;
    if (!d || typeof d.__gcWhoami !== 'number' || typeof d.nonce !== 'string' || !e.source) return;
    const el = frameElements().find((f) => f.contentWindow === e.source);
    if (!el) return;
    S.frameIds.set(el, d.__gcWhoami);
    chrome.runtime.sendMessage({ __gc: 'frame-link', child: d.__gcWhoami, nonce: d.nonce }).catch(() => {});
  });

  function frameIdsFor(refs) {
    const out = {};
    for (const ref of refs) {
      const w = S.byRef.get(String(ref));
      const el = w && w.deref();
      out[ref] = (el && S.frameIds.get(el)) ?? -1;
    }
    return out;
  }

  // Position of a child frame's content box in this frame's viewport.
  function frameOffset(frameId) {
    const el = frameElements().find((f) => S.frameIds.get(f) === frameId);
    if (!el) throw new Error(`frame ${frameId} not found in its parent — take a new snapshot`);
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return {
      x: r.left + el.clientLeft + parseFloat(cs.paddingLeft || 0),
      y: r.top + el.clientTop + parseFloat(cs.paddingTop || 0)
    };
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
    return { hovered: ref, desc: describe(el) };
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
  // Visible text node containing `text` somewhere in a shadow root.
  function shadowHasText(sr, text) {
    if (!sr.textContent.includes(text)) return false;
    const w = document.createTreeWalker(sr, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      if (n.data.includes(text) && n.parentElement && visible(n.parentElement)) return true;
    }
    return false;
  }

  // A visible input/textarea whose value contains text (shadow roots included).
  function fieldHasText(roots, text) {
    const scopes = [document, ...roots];
    for (const root of scopes) {
      for (const f of root.querySelectorAll('input:not([type=hidden]):not([type=password]), textarea')) {
        if (f.value && f.value.includes(text) && visible(f)) return true;
      }
    }
    return false;
  }

  function opWait({ text, selector, timeoutMs = 8000 } = {}) {
    const t0 = performance.now();
    return new Promise((resolve, reject) => {
      let done = false;
      let queued = false;
      // Shadow roots are found lazily (only when the light DOM misses), at
      // most every 400ms, and observed too: a document-level
      // MutationObserver does not see changes inside them.
      let roots = [];
      let rootsAt = -1e9;
      const watched = new WeakSet();
      const shadowRoots = () => {
        if (performance.now() - rootsAt > 400) {
          roots = allShadowRoots();
          rootsAt = performance.now();
          for (const sr of roots) if (!watched.has(sr)) { watched.add(sr); mo.observe(sr, MO_OPTS); }
        }
        return roots;
      };
      const elapsed = () => Math.round(performance.now() - t0);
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
          let el = document.querySelector(selector);
          if (!el || !visible(el)) {
            el = null;
            for (const sr of shadowRoots()) {
              const e = sr.querySelector(selector);
              if (e && visible(e)) { el = e; break; }
            }
          }
          if (el) return finish(resolve, { found: 'selector', selector, ms: elapsed() });
        }
        if (text) {
          const b = document.body;
          if (b && b.textContent.includes(text) && b.innerText.includes(text)) {
            return finish(resolve, { found: 'text', text, ms: elapsed() });
          }
          const roots = shadowRoots();
          if (roots.some((sr) => shadowHasText(sr, text))) {
            return finish(resolve, { found: 'text', text, inShadow: true, ms: elapsed() });
          }
          if (fieldHasText(roots, text)) {
            return finish(resolve, { found: 'text', text, inField: true, ms: elapsed() });
          }
        }
      };
      const schedule = () => {
        if (queued) return;
        queued = true;
        setTimeout(check, 40);
      };
      const MO_OPTS = { subtree: true, childList: true, characterData: true, attributes: true };
      const mo = new MutationObserver(schedule);
      mo.observe(document.documentElement, MO_OPTS);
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
      // noGlide: the element is in a child frame and the SW draws the cursor
      // in the top frame instead, so only scroll and hit-test here.
      case 'approach': {
        const el = elFor(a.ref);
        await bringIntoView(el);
        const { x, y, rect } = await clickablePoint(el, a.ref);
        const out = {
          x, y, left: rect.left, top: rect.top,
          w: Math.round(rect.width), h: Math.round(rect.height), tag: el.tagName.toLowerCase(), desc: describe(el)
        };
        if (a.noGlide) return out;
        await glideTo(x, y);
        showBox(rect, a.label || 'click');
        // The SW fires the real click right after we return; ripple with it.
        if (a.ripple) setTimeout(() => ripple(x, y), 15);
        return out;
      }
      // Cursor at viewport coordinates: glide there, or jump (used per point while dragging).
      case 'cursor': {
        if (a.glide) await glideTo(a.x, a.y);
        else { ensureCursor(); place(a.x, a.y); }
        if (a.box) showBox(a.box, a.label);
        if (a.ripple) ripple(a.x, a.y);
        // hit: what is under the point, so an x,y click can say what it hit.
        if (!a.hit) return { x: a.x, y: a.y };
        // Report the control, not the icon or span inside it that was hit.
        const el = deepElementFromPoint(a.x, a.y);
        const control = el && (el.closest(INTERACTIVE_SEL) || el);
        return { x: a.x, y: a.y, hit: control ? describe(control) : '(nothing — outside the page)' };
      }
      case 'markFileInput': {
        const input = fileInputFor(a.ref);
        input.setAttribute('data-gh-upload', a.nonce);
        return { input: describe(input) };
      }
      case 'unmarkFileInput':
        for (const el of deepQueryAll(`[data-gh-upload="${a.nonce}"]`)) el.removeAttribute('data-gh-upload');
        return { ok: true };
      case 'visibility':
        return document.visibilityState;
      case 'frameOffset':
        return frameOffset(a.frameId);
      case 'frameIdsFor':
        return frameIdsFor(a.refs || []);
      // Firefox: the bridge maps each iframe's window to its BiDi context and
      // hands back one frame number per iframe, in frameElements() order.
      case 'frameWindows':
        return frameElements().map((f) => f.contentWindow);
      // Firefox: insert text into the focused field the way Chrome's
      // Input.insertText does (trusted input events, no key presses), in one
      // step instead of a key event per character.
      case 'insertText': {
        const el = deepActiveElement();
        if (!el || el === document.body || el === document.documentElement) return { inserted: false };
        if (el.isContentEditable) {
          const sel = getSelection();
          if (!sel.rangeCount || !el.contains(sel.getRangeAt(0).startContainer)) {
            const r = document.createRange();
            r.selectNodeContents(el);
            r.collapse(false);
            sel.removeAllRanges();
            sel.addRange(r);
          }
        }
        const read = () => ('value' in el ? el.value : el.textContent);
        const before = read();
        return { inserted: document.execCommand('insertText', false, a.text) && read() !== before };
      }
      // The linked child frame under a point, and the point in its viewport.
      case 'frameAt': {
        const el = deepElementFromPoint(a.x, a.y);
        const id = el && /^i?frame$/.test(el.localName) ? S.frameIds.get(el) : undefined;
        if (id == null) return null;
        const o = frameOffset(id);
        return { frameId: id, x: a.x - o.x, y: a.y - o.y };
      }
      case 'linkFrameOrder': {
        frameElements().forEach((f, i) => { if (a.ids[i] > 0) S.frameIds.set(f, a.ids[i]); });
        return frameIdsFor(a.refs || []);
      }
      case 'linkFrames': {
        // byIndex: { index in window.frames -> frameId }
        const els = frameElements();
        let linked = 0;
        for (const [idx, id] of Object.entries(a.byIndex || {})) {
          const w = window.frames[Number(idx)];
          const el = w && els.find((f) => f.contentWindow === w);
          if (el) { S.frameIds.set(el, id); linked++; }
        }
        return { linked };
      }
      case 'announce':
        if (window.parent === window) return { top: true };
        window.parent.postMessage({ __gcWhoami: S.frameId, nonce: a.nonce }, '*');
        return { announced: S.frameId };
      case 'focus': {
        const el = elFor(a.ref);
        await bringIntoView(el);
        const { x, y, rect } = center(el);
        if (!a.noGlide) {
          await glideTo(x, y);
          showBox(rect, a.label || 'type');
        }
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
        return { x, y, left: rect.left, top: rect.top, w: Math.round(rect.width), h: Math.round(rect.height) };
      }

      default:
        throw new Error(`unknown command: ${msg.cmd}`);
    }
  }

  // The controller knows which frame it addressed; take it from every
  // message so refs are globally unique from the very first snapshot.
  function run(msg) {
    if (typeof msg.frameId === 'number') S.frameId = msg.frameId;
    if (msg.speed) S.speed = msg.speed;
    return handle(msg).then(
      (result) => ({ ok: true, result }),
      (err) => ({ ok: false, error: String((err && err.message) || err) }));
  }

  if (IN_EXTENSION) {
    chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
      if (!msg || msg.__gc !== true) return;
      run(msg).then(sendResponse);
      return true;
    });
  } else {
    // Custom elements not offered to the bridge yet: it checks each one for a
    // closed shadow root (BiDi can see them, page code can't) and hands the
    // roots in. Commands that walk shadow DOM (msg.reveal) first return any
    // new hosts instead of running; the bridge reveals them and asks again.
    const offered = new WeakSet();
    const newHosts = () => {
      const out = [];
      const visit = (root) => {
        for (const el of root.querySelectorAll('*')) {
          if (!el.localName.includes('-')) continue;
          const sr = shadowOf(el);
          if (sr) visit(sr);
          else if (!offered.has(el)) { offered.add(el); out.push(el); }
        }
      };
      visit(document);
      return out;
    };
    globalThis.__ghosthandHandle = (msg) => {
      const hosts = msg.reveal ? newHosts() : [];
      return hosts.length ? Promise.resolve({ hosts }) : run(msg);
    };
    globalThis.__ghosthandAddRoots = (pairs) => { for (const [host, root] of pairs) closedRoots.set(host, root); };
    // For uploads: the element markFileInput tagged, as a BiDi node reference.
    globalThis.__ghosthandTagged = (nonce) => deepQueryAll(`[data-gh-upload="${nonce}"]`)[0] || null;
  }
})();
