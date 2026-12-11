"""Generates build/icon.png (1024px) and build/icon.ico (16-256px).

Usage: python3 scripts/make-icon.py   (requires Pillow)
The icon is a green tile with a white chat bubble holding two-way arrows,
for a WhatsApp <-> ERP bridge. Edit and re-run to rebrand.
"""
from pathlib import Path
from PIL import Image, ImageDraw

S = 1024
GREEN = (18, 140, 94, 255)
WHITE = (255, 255, 255, 255)

out = Path(__file__).resolve().parent.parent / "build"
out.mkdir(exist_ok=True)

img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
d = ImageDraw.Draw(img)

d.rounded_rectangle((40, 40, S - 40, S - 40), radius=220, fill=GREEN)

# Chat bubble with a tail at the bottom-left.
d.ellipse((190, 210, 834, 770), fill=WHITE)
d.polygon([(270, 640), (200, 840), (420, 730)], fill=WHITE)

# Two-way arrows inside the bubble.
w = 46
d.line((330, 420, 650, 420), fill=GREEN, width=w)
d.polygon([(640, 350), (730, 420), (640, 490)], fill=GREEN)
d.line((374, 570, 694, 570), fill=GREEN, width=w)
d.polygon([(384, 500), (294, 570), (384, 640)], fill=GREEN)

img.save(out / "icon.png")

# Runtime assets packaged with the app (window + system tray icons).
assets = Path(__file__).resolve().parent.parent / "electron" / "assets"
assets.mkdir(exist_ok=True)
img.save(assets / "icon.ico", sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (256, 256)])
img.resize((32, 32), Image.LANCZOS).save(assets / "tray.png")
img.resize((64, 64), Image.LANCZOS).save(assets / "tray@2x.png")
img.save(out / "icon.ico", sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
print(f"wrote {out / 'icon.png'} and {out / 'icon.ico'}")
