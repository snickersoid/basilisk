import os
from cutout import cutout, find, ART

# match by unique UUID fragment -> temp output name
MAP = {
    "dd876a40": "share",
    "8d81c18f": "hint",
    "bacb8cfc": "warn",
    "455468db": "faceted_a",  # deposit or withdraw (decide after preview)
    "ef56e58c": "faceted_b",
}
OUT = os.path.join(ART, "ui")
for frag, out in MAP.items():
    src = find(frag)
    if not src:
        print(f"  !! NOT FOUND: {frag}")
        continue
    cutout(src, os.path.join(OUT, f"{out}.png"))
