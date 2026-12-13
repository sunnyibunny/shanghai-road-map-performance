"""Build versioned glyph subsets for the pinned Shanghai reference layer."""
import hashlib
import json
from pathlib import Path

from fontTools import subset
from fontTools.ttLib import TTFont

source = Path("data/fonts/NotoSansSC.ttf")
reference = Path("generated/basemap/reference.geojson")
dest = Path("generated/fonts")
dest.mkdir(parents=True, exist_ok=True)


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def css_range(points):
    ordered = sorted(points)
    ranges = []
    start = last = ordered[0]
    for code in ordered[1:] + [None]:
        if code == last + 1:
            last = code
            continue
        ranges.append(f"U+{start:X}" + (f"-{last:X}" if last != start else ""))
        start = last = code
    return ",".join(ranges)


primary = set(range(32, 127))
all_points = primary.copy()
for feature in json.loads(reference.read_bytes())["features"]:
    props = feature["properties"]
    points = set(map(ord, props.get("name") or ""))
    all_points.update(points)
    if props["kind"] == "place" and props.get("rank", 99) <= 1:
        primary.update(points)

with TTFont(source) as font:
    missing = all_points - font.getBestCmap().keys()
    all_points -= missing
    primary -= missing

files = {}
for label, points in {"full": all_points, "overview": primary, "detail": all_points - primary}.items():
    with TTFont(source, recalcTimestamp=False) as font:
        options = subset.Options()
        options.name_IDs = ["*"]
        options.name_languages = ["*"]
        builder = subset.Subsetter(options=options)
        builder.populate(unicodes=points)
        builder.subset(font)
        for record in font["name"].names:
            if record.nameID in {1, 3, 4, 6, 16, 18, 20, 21, 25}:
                record.string = "ShanghaiMapSubset-Regular"
        font.flavor = "woff2"
        output = dest / (label + ".woff2")
        font.save(output)
    with TTFont(output) as built:
        if not points <= built.getBestCmap().keys():
            raise ValueError(f"Lost characters in {label}")
    files[label] = {"url": f"/fonts/{label}.woff2", "range": css_range(points),
                    "bytes": output.stat().st_size, "sha256": digest(output), "characters": len(points)}
(dest / "manifest.json").write_text(json.dumps({"sourceSha256": digest(source), "referenceSha256": digest(reference),
    "upstreamMissing": sorted(missing), "files": files}, indent=2), encoding="utf-8")
