import os
from PIL import Image

ART = r"d:\11.03.2026\_!Crownville\basilisk\client\public\art"
BAK = r"d:\11.03.2026\_!Crownville\basilisk\tools\art-backup"
names = ["common", "silver", "gold", "platinum", "egg", "gem", "nest", "chest", "logo"]

cell = 220
rows = len(names)
sheet = Image.new("RGB", (cell * 2 + 90, cell * rows), (18, 22, 30))
from PIL import ImageDraw
d = ImageDraw.Draw(sheet)

def place(img, x, y):
    im = Image.open(img).convert("RGBA")
    im.thumbnail((cell - 16, cell - 16))
    sheet.paste(im, (x + (cell - im.width)//2, y + (cell - im.height)//2), im)

for i, n in enumerate(names):
    y = i * cell
    d.text((6, y + cell//2), n, fill=(200, 200, 200))
    bp = os.path.join(BAK, f"{n}.png")
    if os.path.exists(bp):
        place(bp, 80, y)
    place(os.path.join(ART, f"{n}.png"), 80 + cell, y)

d.text((80 + 60, 2), "OLD (backup)", fill=(255, 180, 120))
d.text((80 + cell + 60, 2), "NEW (cut)", fill=(120, 220, 160))
out = r"d:\11.03.2026\_!Crownville\basilisk\tools\compare.png"
sheet.save(out)
print(out, sheet.size)
