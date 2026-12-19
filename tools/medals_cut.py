"""Background removal for the DARK-background rank-medal MJ renders.

Unlike cutout.py (tuned for near-WHITE bg), these coin medals sit on a plain
DARK near-neutral background. We flood border-connected DARK+neutral pixels
(bg + soft drop-shadow) to transparent; the bright/saturated medal (metal rim,
green basilisk, glowing egg) stops the flood, so interior darks are preserved.
"""
import os
import glob
import numpy as np
from PIL import Image, ImageFilter
from cutout import flood_background  # reuse the border-connected flood

DL = r"C:\Users\zarya\Downloads"
ART_UI = r"d:\11.03.2026\_!Crownville\basilisk\client\public\art\ui"

MAX_CHANNEL = 85   # max(r,g,b) <= this  -> dark enough to be bg/shadow
MAX_SPREAD = 34    # max-min <= this     -> near-neutral (not a saturated scale)

# MJ uuid fragment -> output basename (rank medal)
MEDALS = {
    "b87b2dac-4c9b-42ea-8d99-173a95fbb655": "medal-1",  # gold  (#1, crown, golden egg)
    "e2f0b19d-1d28-4004-a12c-989da9e4bf90": "medal-2",  # silver(#2, green egg)
    "016c092b-08ac-43cf-8206-69716a7537f1": "medal-3",  # bronze(#3, amber egg)
}


def cut(path, out):
    im = Image.open(path).convert("RGB")
    rgb = np.asarray(im).astype(np.float32)
    h, w, _ = rgb.shape
    max_ch = rgb.max(axis=2)
    spread = max_ch - rgb.min(axis=2)
    floodable = (max_ch <= MAX_CHANNEL) & (spread <= MAX_SPREAD)
    bg = flood_background(floodable)
    alpha = np.ones((h, w), dtype=np.float32)
    alpha[bg] = 0.0
    a8 = (alpha * 255.0).astype(np.uint8)
    img = Image.fromarray(np.dstack([rgb.astype(np.uint8), a8]), "RGBA")
    a = img.getchannel("A").filter(ImageFilter.GaussianBlur(1.2))
    img.putalpha(a)
    bbox = img.getchannel("A").point(lambda v: 255 if v > 12 else 0).getbbox()
    if bbox:
        c = img.crop(bbox)
        cw, ch = c.size
        pad = int(max(cw, ch) * 0.04)
        side = max(cw, ch) + pad * 2
        canvas = Image.new("RGBA", (side, side), (0, 0, 0, 0))
        canvas.paste(c, ((side - cw) // 2, (side - ch) // 2), c)
        img = canvas
    os.makedirs(os.path.dirname(out), exist_ok=True)
    img.save(out)
    print(f"  -> {os.path.basename(out):10s} {img.size[0]}x{img.size[1]} opaque~{(a8 > 200).mean() * 100:4.1f}%")


for frag, out in MEDALS.items():
    m = glob.glob(os.path.join(DL, f"*{frag}*.png"))
    if not m:
        print("  !! NOT FOUND:", frag)
        continue
    cut(m[0], os.path.join(ART_UI, f"{out}.png"))
