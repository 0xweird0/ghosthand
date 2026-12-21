#!/usr/bin/env python3
"""Render the GitHub social preview (1280x640): python3 tools/social-preview.py [out.png]"""
import sys
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).resolve().parent.parent
OUT = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "docs" / "social-preview.png"
W, H = 1280, 640
FONTS = Path("/usr/share/fonts/truetype/noto")
bold = lambda s: ImageFont.truetype(str(FONTS / "NotoSans-Bold.ttf"), s)
regular = lambda s: ImageFont.truetype(str(FONTS / "NotoSans-Regular.ttf"), s)
medium = lambda s: ImageFont.truetype(str(FONTS / "NotoSans-Medium.ttf"), s)

# background: deep navy with a soft blue glow behind the logo
img = Image.new("RGB", (W, H), (11, 16, 32))
glow = Image.new("RGB", (W, H), (0, 0, 0))
ImageDraw.Draw(glow).ellipse((60, 120, 480, 540), fill=(40, 90, 200))
img = Image.blend(img, glow.filter(ImageFilter.GaussianBlur(120)), 0.45)
d = ImageDraw.Draw(img)

# logo
logo = Image.open(ROOT / "docs" / "logo.png").convert("RGBA").resize((300, 300), Image.LANCZOS)
img.paste(logo, (120, 170), logo)

# text
x = 480
d.text((x, 150), "Ghosthand", font=bold(104), fill=(241, 245, 249))
d.text((x, 290), "A visible cursor for AI agents", font=medium(44), fill=(203, 213, 225))
d.text((x, 346), "in your real browser", font=medium(44), fill=(203, 213, 225))

# chips
chips = [("Chrome", (59, 130, 246)), ("Firefox", (255, 113, 57)), ("MCP", (217, 119, 87)), ("100% local", (34, 197, 94))]
cx, cy, f = x, 448, medium(28)
for label, color in chips:
    w = d.textlength(label, font=f)
    d.rounded_rectangle((cx, cy, cx + w + 40, cy + 52), radius=26, outline=color, width=3)
    d.text((cx + 20, cy + 7), label, font=f, fill=(241, 245, 249))
    cx += w + 40 + 16

d.text((x, 550), "github.com/0xweird0/ghosthand", font=regular(26), fill=(100, 116, 139))
OUT.parent.mkdir(parents=True, exist_ok=True)
img.save(OUT, optimize=True)
print(OUT, img.size)
