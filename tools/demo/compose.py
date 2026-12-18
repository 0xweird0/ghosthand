#!/usr/bin/env python3
"""Compose a README demo GIF from browser frames and an agent session.

    compose.py frames.json events.json out.gif [options.json]

frames.json: [{"file", "t"}]. events.json: events from agents.mjs, timed with "t".
options.json (all optional): {"url": address bar text, "crop": [x, y, w, h],
"browser_w": width to show the page at, "caption": footer text, "model": label,
"style": "claude" or "opencode", "speed": playback speed, default 1,
"caption_extra": text added to the caption, "crop_x"/"crop_w": keep only that
vertical strip of the page}. Frames may carry their page "url".

Left: a Claude Code or OpenCode style terminal drawn from the real session.
Right: a browser window with the recorded page. Quiet gaps are shortened.
"""
import json
import sys
import textwrap
from bisect import bisect_right
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

FPS, GAP, HOLD = 12, 0.6, 4.0
PAD, GUT = 28, 22
TW, TH = 540, 600               # terminal window
BAR = 34                        # window title bar height
BG, SHADOW = (233, 228, 220), (205, 197, 186)
T_BG, T_BAR, FG, DIM, ACC, OK, ERR = "#1a1a1a", "#2b2b2b", "#ececec", "#8b8b8b", "#d97757", "#5ac58c", "#e06c75"


def font(size, bold=False):
    cands = [
        Path.home() / ".local/share/fonts/JetBrainsMono" / f"JetBrainsMonoNerdFontMono-{'Bold' if bold else 'Regular'}.ttf",
        Path("/usr/share/fonts/truetype/jetbrains-mono") / f"JetBrainsMono-{'Bold' if bold else 'Regular'}.ttf",
        Path("/usr/share/fonts/truetype/dejavu") / f"DejaVuSansMono{'-Bold' if bold else ''}.ttf",
    ]
    for c in cands:
        if c.exists():
            return ImageFont.truetype(str(c), size)
    return ImageFont.load_default(size)


def ui_font(size):
    for c in ["/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"]:
        if Path(c).exists():
            return ImageFont.truetype(c, size)
    return font(size)


def symbol_font(size):
    """A font with Claude Code's symbols (⏺ ⎿ ✻ …), which coding fonts often lack."""
    for c in ["/usr/share/fonts/truetype/freefont/FreeMono.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf"]:
        if Path(c).exists():
            return ImageFont.truetype(c, size + 2)
    return None


MONO, BOLD, UI, SYM = font(13), font(13, True), ui_font(12), symbol_font(13)
CW = MONO.getlength("M")        # monospace cell width
COLS = int((TW - 40) / CW)
LH = 18                         # line height
SYMBOLS = set("⏺⎿✻✢✳✶✽…⇒")


def mtext(d, xy, text, fnt, fill):
    """Draw monospace text on the character grid, taking SYMBOLS from SYM."""
    x, y = xy
    if not SYM or not any(ch in SYMBOLS for ch in text):
        d.text((x, y), text, font=fnt, fill=fill)
        return
    run, rx = "", x
    for ch in text:
        if ch in SYMBOLS:
            if run:
                d.text((rx, y), run, font=fnt, fill=fill)
            d.text((x, y), ch, font=SYM, fill=fill)
            run = ""
        else:
            if not run:
                rx = x
            run += ch
        x += CW
    if run:
        d.text((rx, y), run, font=fnt, fill=fill)


def short(v, n=34):
    s = json.dumps(v, ensure_ascii=False) if not isinstance(v, str) else f'"{v}"'
    s = " ".join(s.split())
    return s if len(s) <= n else s[: n - 1] + "…"


def tool_line(name, args, style):
    shown = ", ".join(f"{k}: {short(v)}" for k, v in args.items() if k not in ("tabId", "speed"))
    if style == "opencode":
        return f"ghosthand_{name}  {shown}"
    return f"ghosthand - {name} (MCP)({shown})"


def result_text(output):
    lines = [l.strip() for l in str(output).splitlines() if l.strip()]
    if not lines:
        return "done"
    more = f" (+{len(lines) - 1} lines)" if len(lines) > 1 else ""
    first = lines[0].split(" — ")[0]
    return (first[:44] + "…" if len(first) > 45 else first) + more


def build(events, style):
    """Turn agent events into terminal snapshots: [(t, [(kind, text), ...])]."""
    blocks, snaps, where = [], [], {}
    for e in events:
        kind = e["type"]
        if kind in ("prompt", "text"):
            text = e["text"].strip().replace("**", "").replace("`", "")
            if kind == "text" and text.upper().startswith("HANDOFF:"):
                # The agent handing a step to the person, drawn as a notice.
                blocks.append(("handoff", text.split(":", 1)[1].strip()))
            else:
                blocks.append((kind, text))
        elif kind == "tool":
            where[e["id"]] = len(blocks)
            blocks.append(("tool", tool_line(e["name"], e.get("input", {}), style)))
        elif kind == "result" and e["id"] in where:
            # Put the result under its call, even if other calls came in between.
            i = where.pop(e["id"])
            blocks.insert(i + 1, ("err" if e.get("error") else "res", result_text(e.get("output", ""))))
            where = {k: (v + 1 if v > i else v) for k, v in where.items()}
        elif kind == "done":
            blocks.append(("done", ""))
        snaps.append((e["t"], list(blocks)))
    return snaps


def wrap(text, width, first="", rest=""):
    out = []
    for para in text.split("\n"):
        hang = "  " if para.lstrip().startswith(("- ", "* ")) or para[:3].rstrip(".").isdigit() else ""
        out += textwrap.wrap(para, width - len(rest), subsequent_indent=hang) or [""]
    return [(first if i == 0 else rest) + l for i, l in enumerate(out)]


def window(w, h, title, dark):
    """A window with rounded corners, title bar and traffic lights; returns (img, mask)."""
    img = Image.new("RGB", (w, h), T_BG if dark else "#ffffff")
    d = ImageDraw.Draw(img)
    d.rectangle([0, 0, w, BAR], fill=T_BAR if dark else "#e8e6e3")
    for i, c in enumerate(["#ff5f57", "#febc2e", "#28c840"]):
        d.ellipse([14 + i * 20, BAR / 2 - 6, 26 + i * 20, BAR / 2 + 6], fill=c)
    if title:
        d.text((w / 2, BAR / 2), title, font=UI, fill="#a8a8a8" if dark else "#6b6b6b", anchor="mm")
    mask = Image.new("L", (w, h), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, w - 1, h - 1], 11, fill=255)
    return img, mask


HAND_BG, HAND_FG = "#3a2a06", "#fbbf24"


def waiting_on_person(blocks):
    """True while the last thing on screen is an unanswered hand-off call."""
    return bool(blocks) and blocks[-1][0] == "tool" and "handoff" in blocks[-1][1]


def handoff_rows(text):
    """A boxed notice: title row, wrapped text, closing row."""
    body = wrap(text, COLS - 4, "", "")
    return [("hand_top", "HUMAN CHECK · handing over to you")] + [("hand", l) for l in body] + [("hand_end", ""), ("", "")]


def draw_handoff_row(d, x0, y, kind, line):
    right = TW - 18
    d.rectangle([x0, y - 2, right, y + LH - 1], fill=HAND_BG)
    d.rectangle([x0, y - 2, x0 + 3, y + LH - 1], fill=HAND_FG)
    if kind == "hand_top":
        mtext(d, (x0 + 12, y), line, BOLD, HAND_FG)
    elif kind == "hand":
        mtext(d, (x0 + 12, y), line, MONO, "#fde68a")


def render_terminal(blocks, spin, model, style):
    return (render_opencode if style == "opencode" else render_claude)(blocks, spin, model)


def render_claude(blocks, spin, model):
    img, mask = window(TW, TH, "claude", True)
    d = ImageDraw.Draw(img)
    x0, y = 18, BAR + 14
    # Welcome box, in the style of Claude Code's start screen.
    bw = TW - 36
    d.rounded_rectangle([x0, y, x0 + bw, y + 58], 6, outline=ACC, width=1)
    mtext(d, (x0 + 14, y + 10), "✻", BOLD, ACC)
    d.text((x0 + 14 + 2 * CW, y + 10), "Welcome to Claude Code!", font=BOLD, fill=FG)
    d.text((x0 + 14 + 2 * CW, y + 32), f"{model} · MCP: ghosthand", font=MONO, fill=DIM)
    y += 74

    rows, pinned = [], 0
    done = bool(blocks) and blocks[-1][0] == "done"
    for kind, text in blocks:
        if kind == "prompt":
            rows += [("prompt", l) for l in wrap(text, COLS, "> ", "  ")] + [("", "")]
            pinned = len(rows)
        elif kind == "text":
            rows += [("text", l) for l in wrap(text, COLS, "⏺ ", "  ")] + [("", "")]
        elif kind == "handoff":
            rows += handoff_rows(text)
        elif kind == "tool":
            rows += [("tool", l) for l in wrap(text, COLS, "⏺ ", "  ")]
        elif kind in ("res", "err"):
            rows += [(kind, l) for l in wrap(text, COLS, "  ⎿  ", "     ")] + [("", "")]
    if not done:
        status = "Waiting for you…" if waiting_on_person(blocks) else "Working…"
        rows.append(("spin", "✢✳✶✻✽✻✶✳"[spin % 8] + f" {status} (esc to interrupt)"))
    bottom = TH - 74
    fit = (bottom - y) // LH
    if len(rows) > fit:
        rows = rows[:pinned] + [("dim", "  …")] + rows[pinned:][-(fit - pinned - 1):]
    for kind, line in rows:
        if kind.startswith("hand"):
            draw_handoff_row(d, x0, y, kind, line)
        elif kind == "tool":
            mtext(d, (x0, y), line[:1], MONO, OK)
            mtext(d, (x0 + 2 * CW, y), line[2:], BOLD, FG)
        elif kind == "text" and line.startswith("⏺"):
            mtext(d, (x0, y), "⏺", MONO, FG)
            mtext(d, (x0 + 2 * CW, y), line[2:], MONO, FG)
        elif kind == "spin":
            cut = line.index("(")
            mtext(d, (x0, y), line[:cut], MONO, ACC)
            mtext(d, (x0 + cut * CW, y), line[cut:], MONO, DIM)
        else:
            color = {"dim": DIM, "res": DIM, "err": ERR}.get(kind, FG)
            mtext(d, (x0, y), line, BOLD if kind == "prompt" else MONO, color)
        y += LH
    # Input box and hint, as at the bottom of Claude Code.
    d.rounded_rectangle([x0, bottom + 8, x0 + bw, bottom + 40], 6, outline="#555555", width=1)
    d.text((x0 + 12, bottom + 24), ">", font=MONO, fill=DIM, anchor="lm")
    d.text((x0 + 2, TH - 16), "? for shortcuts", font=MONO, fill=DIM, anchor="lm")
    return img, mask


OC_BG, OC_PANEL, OC_ACC, OC_TOOL = "#0b0b0e", "#16161b", "#fab283", "#9d7cd8"


def render_opencode(blocks, spin, model):
    """In the style of OpenCode's terminal UI."""
    img, mask = window(TW, TH, "opencode", True)
    d = ImageDraw.Draw(img)
    d.rectangle([0, BAR, TW, TH], fill=OC_BG)
    x0, y = 18, BAR + 16
    big = font(22, True)
    d.text((x0, y), "open", font=big, fill="#6f6f78")
    d.text((x0 + big.getlength("open"), y), "code", font=big, fill=FG)
    d.text((x0 + 2, y + 32), f"{model} · MCP: ghosthand", font=MONO, fill=DIM)
    y += 62

    rows, pinned = [], 0
    done = bool(blocks) and blocks[-1][0] == "done"
    for kind, text in blocks:
        if kind == "prompt":
            rows += [("prompt", l) for l in wrap(text, COLS - 2, "", "")] + [("", "")]
            pinned = len(rows)
        elif kind == "text":
            rows += [("text", l) for l in wrap(text, COLS, "", "")] + [("", "")]
        elif kind == "handoff":
            rows += handoff_rows(text)
        elif kind == "tool":
            rows += [("tool", l) for l in wrap(text, COLS - 2, "", "  ")]
        elif kind in ("res", "err"):
            rows += [(kind, l) for l in wrap(text, COLS - 2, "→ ", "  ")] + [("", "")]
    if not done:
        status = "waiting for you" if waiting_on_person(blocks) else "working"
        rows.append(("spin", status + "." * (spin % 4)))
    bottom = TH - 78
    fit = (bottom - y) // LH
    if len(rows) > fit:
        rows = rows[:pinned] + [("dim", "…")] + rows[pinned:][-(fit - pinned - 1):]
    for kind, line in rows:
        if kind.startswith("hand"):
            draw_handoff_row(d, x0, y, kind, line)
        elif kind == "prompt":
            d.rectangle([x0, y - 1, TW - 18, y + LH - 1], fill=OC_PANEL)
            d.rectangle([x0, y - 1, x0 + 2, y + LH - 1], fill=OC_ACC)
            mtext(d, (x0 + 12, y), line, BOLD, FG)
        elif kind == "tool":
            d.rectangle([x0, y - 1, x0 + 1, y + LH - 1], fill="#3a3a44")
            name, _, rest = line.partition("  ")
            mtext(d, (x0 + 12, y), name, BOLD, OC_TOOL)
            mtext(d, (x0 + 12 + (len(name) + 2) * CW, y), rest, MONO, "#b8b8c0")
        elif kind in ("res", "err"):
            d.rectangle([x0, y - 1, x0 + 1, y + LH - 1], fill="#3a3a44")
            mtext(d, (x0 + 12, y), line, MONO, ERR if kind == "err" else DIM)
        elif kind == "spin":
            mtext(d, (x0, y), line, MONO, OC_ACC)
        else:
            mtext(d, (x0, y), line, MONO, DIM if kind == "dim" else FG)
        y += LH
    # Input box and status line, as at the bottom of OpenCode.
    d.rounded_rectangle([x0, bottom + 8, TW - 18, bottom + 42], 4, fill=OC_PANEL)
    d.rectangle([x0, bottom + 8, x0 + 2, bottom + 42], fill=OC_ACC)
    d.text((x0 + 14, bottom + 25), ">", font=MONO, fill=DIM, anchor="lm")
    d.text((x0, TH - 16), "Build", font=BOLD, fill=OC_ACC, anchor="lm")
    d.text((x0 + 6 * CW, TH - 16), model, font=MONO, fill=DIM, anchor="lm")
    d.text((TW - 18, TH - 16), "ctrl+p commands", font=MONO, fill=DIM, anchor="rm")
    return img, mask


def browser_chrome(w, h, url):
    img, mask = window(w, h, "", False)
    d = ImageDraw.Draw(img)
    d.rounded_rectangle([88, 7, w - 16, BAR - 7], 10, fill="#ffffff", outline="#d6d3cf")
    d.rounded_rectangle([102, BAR / 2 - 4, 110, BAR / 2 + 4], 2, outline="#8c8c8c", width=2)
    d.text((120, BAR / 2), url, font=UI, fill="#3c3c3c", anchor="lm")
    return img, mask


def main():
    frames = json.load(open(sys.argv[1]))
    events = json.load(open(sys.argv[2]))
    out = sys.argv[3]
    opt = json.load(open(sys.argv[4])) if len(sys.argv) > 4 else {}
    url = opt.get("url", "")
    model = opt.get("model", "Claude")
    style = opt.get("style", "claude")
    speed = float(opt.get("speed", 1))
    agent_name = "OpenCode" if style == "opencode" else "Claude Code"
    sped = "idle time cut" if speed == 1 else f"idle time cut, played at {speed:g}×"
    extra = f" · {opt['caption_extra']}" if opt.get("caption_extra") else ""
    caption = opt.get("caption", f"Real {agent_name} session · terminal redrawn · {sped}{extra}")

    sample = Image.open(frames[0]["file"])
    crop = opt.get("crop") or [0, 0, *sample.size]
    if opt.get("crop_w"):  # keep a vertical strip of the page, full height
        x = opt.get("crop_x", 0)
        crop = [x, 0, min(opt["crop_w"], sample.size[0] - x), sample.size[1]]
    bw = opt.get("browser_w", crop[2])
    bh = round(crop[3] * bw / crop[2])
    BWW, BWH = bw, bh + BAR
    H = max(TH, BWH)
    W = PAD * 2 + TW + GUT + BWW
    HH = PAD * 2 + H + 24

    bg = Image.new("RGB", (W, HH))
    gd = ImageDraw.Draw(bg)
    gd.rectangle([0, 0, W, HH], fill=BG)
    tpos, bpos = (PAD, PAD + (H - TH) // 2), (PAD + TW + GUT, PAD + (H - BWH) // 2)
    # A hard, soft-coloured shadow: blurred ones turn into rings once quantized.
    for (x, y), (w, h) in [(tpos, (TW, TH)), (bpos, (BWW, BWH))]:
        gd.rounded_rectangle([x + 2, y + 6, x + w + 2, y + h + 6], 12, fill=SHADOW)
    gd.text((W / 2, HH - 18), caption, font=UI, fill="#7a7068", anchor="mm")
    chrome_cache = {}

    def chrome_for(address):
        if address not in chrome_cache:
            chrome_cache[address] = browser_chrome(BWW, BWH, address)
        return chrome_cache[address]

    kept, prev = [], None
    for f in frames:
        with Image.open(f["file"]) as im:
            sig = im.convert("L").crop((crop[0], crop[1], crop[0] + crop[2], crop[1] + crop[3])).resize((96, 64)).tobytes()
        if sig != prev:
            kept.append(f)
        prev = sig
    frames = kept

    snaps = build(events, style)
    t0, t_end = events[0]["t"], max(events[-1]["t"], frames[-1]["t"])
    marks = sorted({t0, t_end, *[f["t"] for f in frames if f["t"] >= t0], *[e["t"] for e in events]})
    real, outt = [marks[0]], [0.0]
    for a, b in zip(marks, marks[1:]):
        real.append(b)
        outt.append(outt[-1] + min(b - a, GAP) / speed)
    total = outt[-1]

    def to_real(o):
        i = max(0, bisect_right(outt, o) - 1)
        if i + 1 >= len(outt):
            return real[-1]
        span = outt[i + 1] - outt[i]
        return real[i] + (o - outt[i]) / span * (real[i + 1] - real[i]) if span else real[i]

    ftimes, stimes = [f["t"] for f in frames], [s[0] for s in snaps]

    def address_of(frame):
        """The page's URL without scheme, query or trailing slash, or the fixed url option."""
        u = frame.get("url") or ""
        if not u.startswith("http"):
            return url
        u = u.split("://", 1)[1].split("?")[0].split("#")[0].rstrip("/")
        return u.removeprefix("www.")[:70]
    page_cache = {}

    def page(fi):
        if fi not in page_cache:
            im = Image.open(frames[fi]["file"]).convert("RGB")
            x, y, w, h = crop
            im = im.crop((x, y, x + w, y + h))
            if (bw, bh) != (w, h):
                im = im.resize((bw, bh), Image.LANCZOS)
            page_cache.clear()
            page_cache[fi] = im
        return page_cache[fi]

    imgs, durs, last_key = [], [], None
    n = int(total * FPS) + 2
    for k in range(n):
        r = to_real(k / FPS) if k < n - 1 else t_end + 1
        fi = max(0, bisect_right(ftimes, r) - 1)
        si = bisect_right(stimes, r) - 1
        blocks = snaps[si][1] if si >= 0 else []
        done = bool(blocks) and blocks[-1][0] == "done"
        key = (fi, si, -1 if done else (k // 3) % 8)
        if key == last_key:
            durs[-1] += round(1000 / FPS)
            continue
        last_key = key
        canvas = bg.copy()
        term, tmask = render_terminal(blocks, k // 3, model, style)
        canvas.paste(term, tpos, tmask)
        chrome_img, chrome_mask = chrome_for(address_of(frames[fi]))
        win = chrome_img.copy()
        win.paste(page(fi), (0, BAR))
        canvas.paste(win, bpos, chrome_mask)
        imgs.append(canvas)
        durs.append(round(1000 / FPS))
    durs[-1] = int(HOLD * 1000)

    pick = imgs[:: max(1, len(imgs) // 16)] + [imgs[-1]]
    sheet = Image.new("RGB", (W, HH * len(pick)))
    for i, im in enumerate(pick):
        sheet.paste(im, (0, i * HH))
    palette = sheet.quantize(255, method=Image.Quantize.MEDIANCUT)
    q = [im.quantize(palette=palette, dither=Image.Dither.NONE) for im in imgs]
    q[0].save(out, save_all=True, append_images=q[1:], duration=durs, loop=0, optimize=True, disposal=1)
    print(f"{len(q)} frames, {sum(durs) / 1000:.1f}s, {W}x{HH} -> {out}")


main()
