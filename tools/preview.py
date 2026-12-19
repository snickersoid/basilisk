import os
from PIL import Image

ART = r"d:\11.03.2026\_!Crownville\basilisk\client\public\art"
names = ["common", "silver", "gold", "platinum", "egg", "gem", "nest", "chest", "logo"]

cell = 300
cols = 3
rows = (len(names) + cols - 1) // cols
# dark UI-like background with subtle checker so halos are visible
sheet = Image.new("RGB", (cols * cell, rows * cell), (18, 22, 30))
px = sheet.load()
for y in range(sheet.height):
    for x in range(sheet.width):
        if ((x // 16) + (y // 16)) % 2 == 0:
            r, g, b = px[x, y]
            px[x, y] = (r + 8, g + 8, b + 10)

for i, n in enumerate(names):
    p = os.path.join(ART, f"{n}.png")
    im = Image.open(p).convert("RGBA")
    im.thumbnail((cell - 24, cell - 24))
    cx = (i % cols) * cell + (cell - im.width) // 2
    cy = (i // cols) * cell + (cell - im.height) // 2
    sheet.paste(im, (cx, cy), im)

out = r"d:\11.03.2026\_!Crownville\basilisk\tools\preview.png"
sheet.save(out)
print(out, sheet.size)
