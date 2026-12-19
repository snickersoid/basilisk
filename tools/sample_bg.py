import glob, os
from PIL import Image
import numpy as np

names = {
    "cute_baby_basilisk_hatchling": "common",
    "adolescent_silver_basilisk": "silver",
    "majestic_golden_basilisk": "gold",
    "legendary_apex_platinum": "platinum",
    "single_glowing_magical_basilisk_egg": "egg",
    "single_faceted_diamond-blue_TON_crystal_gem_glossy__0208428d": "gem",
    "cozy_basilisk_nest_woven_twig": "nest",
    "open_treasure_chest_overflowing": "chest",
    "game_logo_emblem_for_Basilisk": "logo",
    "stylized_dark_fantasy_game_background": "bg",
}
dl = r"C:\Users\zarya\Downloads"
for key, out in names.items():
    matches = glob.glob(os.path.join(dl, f"zaryashka_*{key}*.png"))
    if not matches:
        print(f"{out:10s} NOT FOUND  ({key})")
        continue
    p = matches[0]
    im = Image.open(p).convert("RGB")
    a = np.asarray(im)
    h, w, _ = a.shape
    corners = [a[0, 0], a[0, w-1], a[h-1, 0], a[h-1, w-1]]
    border = np.concatenate([a[0, :], a[h-1, :], a[:, 0], a[:, w-1]]).reshape(-1, 3)
    print(f"{out:10s} {w}x{h}  corners={[tuple(int(x) for x in c) for c in corners]}  border_mean={tuple(int(x) for x in border.mean(0))}  border_std={tuple(int(x) for x in border.std(0))}  file={os.path.basename(p)}")
