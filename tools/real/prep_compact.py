"""Bake the low-memory visual set from the shipped Grand Canyon images.

Run from any directory: python tools/real/prep_compact.py (requires Pillow).
Terrain elevations, collision data, baked trees and the tiny strata lookup are shared.
"""
import json
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parents[2]
BASE = ROOT / "public/real/grandcanyon"
TARGETS = {"core": 2048, "mid": 2048, "far": 1024,
           "sky_river": 1024, "sky_river_mid": 1024, "scatter": 1024}
DATA = {"sky_river", "sky_river_mid", "scatter"}


def main():
    out = BASE / "compact"
    out.mkdir(exist_ok=True)
    paths = {}
    for stem, size in TARGETS.items():
        name = stem + ".webp"
        paths[name] = "compact/" + name
        with Image.open(BASE / name) as src:
            # The auxiliary textures contain independent numeric channels. Average each
            # sample without sharpening or mixing channels, then encode them losslessly.
            if stem in DATA:
                image = src.resize((size, size), Image.Resampling.BOX)
                image.save(out / name, lossless=True, method=4)
            else:
                image = src.resize((size, size), Image.Resampling.LANCZOS)
                image.save(out / name, quality=85, method=5)
    common = sum((BASE / n).stat().st_size for n in
                 ("core.dem", "mid.dem", "far.dem", "strata.png", "trees.dat"))
    result = {"bytes": common + sum((BASE / p).stat().st_size for p in paths.values()), "images": paths}
    with (ROOT / "src/maps/grandcanyonCompact.json").open("w", encoding="utf-8", newline="\n") as f:
        f.write(json.dumps(result, indent=2) + "\n")
    print("Map assets (bytes), full:", common + sum((BASE / p).stat().st_size for p in paths),
          "compact:", result["bytes"])


if __name__ == "__main__":
    main()
