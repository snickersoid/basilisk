"""Background removal for Basilisk MJ assets.

All icon sources sit on a near-white background (border mean ~250, std ~2).
We use *border-connected* flood removal so interior whites (platinum diamond
scales, silver metallic sheen, egg highlights, glints) are PRESERVED — only
white that is connected to the image edge is cut. Edges get a soft alpha
feather so the cutout reads cleanly on the dark UI.

The full-scene background ('bg') is a dark painting and is copied as-is.
"""
import glob
import os
import sys
import numpy as np
from PIL import Image, ImageFilter

DL = r"C:\Users\zarya\Downloads"
ART = r"d:\11.03.2026\_!Crownville\basilisk\client\public\art"

# source-name fragment -> output basename
ICONS = {
    "cute_baby_basilisk_hatchling": "common",
    "adolescent_silver_basilisk": "silver",
    "majestic_golden_basilisk": "gold",
    "legendary_apex_platinum": "platinum",
    "single_glowing_magical_basilisk_egg": "egg",
    "single_faceted_diamond-blue_TON_crystal_gem_glossy__0208428d": "gem",
    "cozy_basilisk_nest_woven_twig": "nest",
    "open_treasure_chest_overflowing": "chest",
    "game_logo_emblem_for_Basilisk": "logo",
}
SCENE = {
    "stylized_dark_fantasy_game_background": "bg",
}

# A pixel is "floodable" (background or MJ ground-shadow) when it is light AND
# near-neutral (low color spread). The subject is either saturated (green/gold
# scales) or has dark scale outlines, both of which STOP the flood, so the
# border-connected flood eats the white bg + the grey contact shadow without
# entering the creature. Everything flooded -> fully transparent.
MIN_CHANNEL = 150        # min(r,g,b) >= this  (light enough to be bg/shadow)
MAX_SPREAD = 38          # max-min <= this     (near-neutral, not a saturated scale)


def flood_background(near_white):
    """Boolean mask of near-white pixels connected to the image border."""
    h, w = near_white.shape
    cur = np.zeros((h, w), dtype=bool)
    # seed = border pixels that are near-white
    cur[0, :] |= near_white[0, :]
    cur[-1, :] |= near_white[-1, :]
    cur[:, 0] |= near_white[:, 0]
    cur[:, -1] |= near_white[:, -1]
    # iterative 4-connected dilation constrained to the near-white mask
    while True:
        prev_count = cur.sum()
        nxt = cur.copy()
        nxt[1:, :] |= cur[:-1, :]
        nxt[:-1, :] |= cur[1:, :]
        nxt[:, 1:] |= cur[:, :-1]
        nxt[:, :-1] |= cur[:, 1:]
        nxt &= near_white
        cur = nxt
        if cur.sum() == prev_count:
            break
    return cur


def cutout(path, out_path):
    im = Image.open(path).convert("RGB")
    rgb = np.asarray(im).astype(np.float32)
    h, w, _ = rgb.shape

    min_ch = rgb.min(axis=2)
    max_ch = rgb.max(axis=2)
    spread = max_ch - min_ch

    floodable = (min_ch >= MIN_CHANNEL) & (spread <= MAX_SPREAD)
    bg = flood_background(floodable)

    alpha = np.ones((h, w), dtype=np.float32)
    alpha[bg] = 0.0
    alpha8 = (alpha * 255.0).astype(np.uint8)

    out = np.dstack([rgb.astype(np.uint8), alpha8])
    img = Image.fromarray(out, "RGBA")
    # smooth the alpha edge a touch
    a = img.getchannel("A").filter(ImageFilter.GaussianBlur(1.0))
    img.putalpha(a)

    # auto-crop to content + small padding, center on a square canvas
    bbox = img.getchannel("A").point(lambda v: 255 if v > 12 else 0).getbbox()
    if bbox:
        cropped = img.crop(bbox)
        cw, ch = cropped.size
        pad = int(max(cw, ch) * 0.06)
        side = max(cw, ch) + pad * 2
        canvas = Image.new("RGBA", (side, side), (0, 0, 0, 0))
        canvas.paste(cropped, ((side - cw) // 2, (side - ch) // 2), cropped)
        img = canvas

    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    img.save(out_path)
    opaque_pct = (alpha8 > 200).mean() * 100
    print(f"  -> {os.path.basename(out_path):14s} {img.size[0]}x{img.size[1]}  opaque~{opaque_pct:4.1f}%")


def find(fragment):
    matches = glob.glob(os.path.join(DL, f"zaryashka_*{fragment}*.png"))
    return matches[0] if matches else None


def main():
    os.makedirs(ART, exist_ok=True)
    print("== icons (background removed) ==")
    for frag, out in ICONS.items():
        src = find(frag)
        if not src:
            print(f"  !! NOT FOUND: {frag}")
            continue
        cutout(src, os.path.join(ART, f"{out}.png"))

    print("== scene background (copied as-is) ==")
    for frag, out in SCENE.items():
        src = find(frag)
        if not src:
            print(f"  !! NOT FOUND: {frag}")
            continue
        Image.open(src).convert("RGB").save(os.path.join(ART, f"{out}.png"))
        print(f"  -> {out}.png (no removal)")


if __name__ == "__main__":
    main()
