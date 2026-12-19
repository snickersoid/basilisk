import os
from cutout import cutout, find, ART

# unique filename fragment -> output basename (saved to art/ui/)
MAP = {
    "glowing_basilisk_egg_next_to_a_faceted_blue_TON": "mint",
    "golden_pickaxe_striking": "harvest",
    "golden_quest_flag_banner": "flag",
    "small_open_golden_chest_with_a_glowing_green": "chest_open",
    "sheet_of_9_matching_mobile_game_UI_icons": "sheet",
    "cute_crowned_emerald-green_basilisk": "basilisk_crowned",
    "horizontal_emblem_badge_coiled_platinum-and-gold": "emblem",
    "cozy_twig_nest_cradling_one_glowing_green": "nest2",
    "small_market_stall_with_a_striped_awning": "tab_market",
    "leather_coin_pouch_overflowing": "tab_wallet",
    "two_cute_baby_green_basilisks_sitting": "tab_friends",
    "rolled_quest_scroll_with_a_golden_checkmark": "tab_tasks",
    "glowing_green-and-gold_magical_flame_rising": "scrap",
    "three_small_glowing_eggs_merging": "craft",
}

OUT = os.path.join(ART, "ui")
os.makedirs(OUT, exist_ok=True)
for frag, out in MAP.items():
    src = find(frag)
    if not src:
        print(f"  !! NOT FOUND: {frag}")
        continue
    cutout(src, os.path.join(OUT, f"{out}.png"))
