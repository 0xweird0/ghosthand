#!/usr/bin/env python3
"""Generate Ghosthand icons (16/32/48/128 + 512 for the store).

Dark gradient tile, glowing cursor, and a fading "ghost" trail of copies behind
it. The trail is dropped at small sizes where it would only smear.
"""
from PIL import Image, ImageChops, ImageDraw, ImageFilter

ARROW = [(2.4, 2.2), (2.4, 22.4), (8.2, 16.9), (11.9, 25.6),
         (15.6, 24.0), (12.0, 15.6), (19.7, 15.6)]

CYAN = (56, 189, 248)
VIOLET = (129, 140, 248)
INK = (8, 15, 28, 255)
SS = 8  # supersample factor


def lerp(a, b, t):
    return tuple(round(x + (y - x) * t) for x, y in zip(a, b))


def vgradient(n, top, bottom):
    col = Image.new("RGBA", (1, n))
    for y in range(n):
        col.putpixel((0, y), lerp(top, bottom, y / (n - 1)) + (255,))
    return col.resize((n, n))


def dgradient(n, c0, c1):
    """Diagonal (top-left -> bottom-right) gradient."""
    small = Image.new("RGBA", (64, 64))
    for y in range(64):
        for x in range(64):
            small.putpixel((x, y), lerp(c0, c1, (x + y) / 126) + (255,))
    return small.resize((n, n), Image.BICUBIC)


def arrow_points(n, cx, cy, height):
    """Arrow polygon whose bounding box is `height` tall, centred on (cx, cy)."""
    x0, y0 = min(p[0] for p in ARROW), min(p[1] for p in ARROW)
    x1, y1 = max(p[0] for p in ARROW), max(p[1] for p in ARROW)
    s = height / (y1 - y0)
    ox = cx - ((x0 + x1) / 2) * s
    oy = cy - ((y0 + y1) / 2) * s
    return [(x * s + ox, y * s + oy) for x, y in ARROW]


def mask_of(n, pts):
    m = Image.new("L", (n, n), 0)
    ImageDraw.Draw(m).polygon(pts, fill=255)
    return m


def render(size: int) -> Image.Image:
    n = size * SS
    small = size <= 32
    img = Image.new("RGBA", (n, n), (0, 0, 0, 0))

    # ── tile: gradient fill, gradient rim, soft top highlight ──
    pad = int(n * 0.04)
    radius = int(n * 0.23)
    tile_mask = Image.new("L", (n, n), 0)
    ImageDraw.Draw(tile_mask).rounded_rectangle(
        [pad, pad, n - pad - 1, n - pad - 1], radius=radius, fill=255)

    fill = vgradient(n, (17, 28, 52), (6, 10, 22))
    img.paste(fill, (0, 0), tile_mask)

    # rim: gradient ring = tile minus a slightly smaller tile
    rim_w = max(SS, int(n * (0.028 if small else 0.022)))
    inner = Image.new("L", (n, n), 0)
    ImageDraw.Draw(inner).rounded_rectangle(
        [pad + rim_w, pad + rim_w, n - pad - rim_w - 1, n - pad - rim_w - 1],
        radius=max(1, radius - rim_w), fill=255)
    ring = ImageChops.subtract(tile_mask, inner)
    img.paste(dgradient(n, CYAN, VIOLET), (0, 0), ring)

    if not small:
        # faint sheen across the upper third
        sheen = Image.new("RGBA", (n, n), (0, 0, 0, 0))
        sd = ImageDraw.Draw(sheen)
        sd.ellipse([-n * 0.2, -n * 0.75, n * 1.2, n * 0.42], fill=(120, 190, 255, 26))
        sheen.putalpha(ImageChops.multiply(sheen.getchannel("A"), tile_mask))
        img.alpha_composite(sheen)

    # ── cursor + trail ──
    if small:
        main = arrow_points(n, n * 0.47, n * 0.50, n * 0.66)
        trail = []
    else:
        main = arrow_points(n, n * 0.43, n * 0.43, n * 0.50)
        step = n * 0.115
        trail = [
            (arrow_points(n, n * 0.43 + step * k, n * 0.43 + step * k, n * 0.50), a)
            for k, a in ((3, 0.10), (2, 0.20), (1, 0.38))
        ]

    for pts, alpha in trail:
        ghost = Image.new("RGBA", (n, n), CYAN + (0,))
        ghost.putalpha(mask_of(n, pts).point(lambda v, a=alpha: int(v * a)))
        glow = ghost.filter(ImageFilter.GaussianBlur(n * 0.02))
        img.alpha_composite(glow)
        img.alpha_composite(ghost)

    # glow behind the main cursor
    gl = Image.new("RGBA", (n, n), CYAN + (0,))
    gl.putalpha(mask_of(n, main).point(lambda v: int(v * 0.95)))
    img.alpha_composite(gl.filter(ImageFilter.GaussianBlur(n * (0.05 if small else 0.04))))

    # cursor body: white -> pale blue gradient with a crisp ink outline
    body_mask = mask_of(n, main)
    outline_w = max(2, int(n * (0.022 if small else 0.016)))
    outer = Image.new("L", (n, n), 0)
    ImageDraw.Draw(outer).polygon(main, fill=255, outline=255, width=outline_w)
    img.paste(Image.new("RGBA", (n, n), INK), (0, 0), outer)
    body = vgradient(n, (255, 255, 255), (186, 230, 253))
    img.paste(body, (0, 0), body_mask)

    # nothing (glow, trail) may spill outside the tile
    img.putalpha(ImageChops.multiply(img.getchannel("A"), tile_mask))

    return img.resize((size, size), Image.LANCZOS)


if __name__ == "__main__":
    import sys
    out = sys.argv[1] if len(sys.argv) > 1 else "."
    for s in (16, 32, 48, 128):
        render(s).save(f"{out}/icon-{s}.png")
        print(f"icon-{s}.png")
    if len(sys.argv) > 2:  # optional: store-size icon
        render(512).save(sys.argv[2])
        print(sys.argv[2])
