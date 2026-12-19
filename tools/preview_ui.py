import os
from PIL import Image, ImageDraw

UI = os.path.join(r"d:\11.03.2026\_!Crownville\basilisk\client\public\art", "ui")
names = ["mint", "harvest", "flag", "chest_open", "sheet", "basilisk_crowned",
         "emblem", "nest2", "tab_market", "tab_wallet", "tab_friends",
         "tab_tasks", "scrap", "craft"]

cell = 240
cols = 4
rows = (len(names) + cols - 1) // cols
sheet = Image.new("RGB", (cols * cell, rows * cell), (16, 20, 28))
d = ImageDraw.Draw(sheet)
for i, n in enumerate(names):
    p = os.path.join(UI, f"{n}.png")
    if not os.path.exists(p):
        continue
    im = Image.open(p).convert("RGBA")
    im.thumbnail((cell - 40, cell - 40))
    x = (i % cols) * cell
    y = (i // cols) * cell
    sheet.paste(im, (x + (cell - im.width)//2, y + (cell - im.height)//2 - 8), im)
    d.text((x + 8, y + cell - 18), n, fill=(180, 200, 220))
out = r"d:\11.03.2026\_!Crownville\basilisk\tools\preview_ui.png"
sheet.save(out)
print(out, sheet.size)
