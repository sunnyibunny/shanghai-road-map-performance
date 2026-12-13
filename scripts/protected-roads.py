"""List bridge and tunnel OSM way IDs from the pinned Shanghai snapshot."""
import json
import sys
from pathlib import Path
import osmium

source = Path("data/shanghai-260101.osm.pbf")
ids = []
for way in osmium.FileProcessor(source, osmium.osm.WAY):
    if way.tags.get("highway") and any(way.tags.get(k) not in (None, "no") for k in ("bridge", "tunnel")):
        ids.append(way.id)
Path(sys.argv[1]).write_text(json.dumps(sorted(set(ids))), encoding="utf-8")
