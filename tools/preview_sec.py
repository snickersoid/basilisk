import os
from PIL import Image, ImageDraw

UI = os.path.join(r"d:\11.03.2026\_!Crownville\basilisk\client\public\art", "ui")
names = ["share", "hint", "warn", "faceted_a", "faceted_b"]
cell = 280
sheet = Image.new("RGB", (cell * len(names), cell), (16, 20, 28))
d = ImageDraw.Draw(sheet)
for i, n in enumerate(names):
    im = Image.open(os.path.join(UI, f"{n}.png")).convert("RGBA")
    im.thumbnail((cell - 40, cell - 40))
    x = i * cell
    sheet.paste(im, (x + (cell - im.width)//2, (cell - im.height)//2 - 8), im)
    d.text((x + 8, cell - 18), n, fill=(200, 210, 230))
out = r"d:\11.03.2026\_!Crownville\basilisk\tools\preview_sec.png"
sheet.save(out)
print(out, sheet.size)
