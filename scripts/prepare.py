import hashlib
import json
import os
import time
import urllib.request
from collections import Counter
from pathlib import Path

import osmium

ROOT = Path(__file__).resolve().parents[1]
SNAPSHOT = Path(os.environ.get('SHANGHAI_SNAPSHOT', ROOT / 'data' / 'snapshot.json'))
DATA = SNAPSHOT.parent
OUT = Path(os.environ.get('SHANGHAI_GENERATED', ROOT / 'generated'))
snapshot = json.loads(SNAPSHOT.read_text(encoding='utf-8'))
source = DATA / snapshot['file']


def verify(path):
    with path.open('rb') as handle:
        digest = hashlib.file_digest(handle, 'sha256').hexdigest()
    if digest != snapshot['sha256']:
        raise ValueError(f'Snapshot hash mismatch: {path} {digest}')


if not source.exists():
    partial = source.with_suffix('.part')
    urllib.request.urlretrieve(snapshot['url'], partial)
    verify(partial)
    partial.replace(source)
verify(source)

classes = json.loads(Path(os.environ.get('SHANGHAI_STYLE', ROOT / 'web' / 'roads.json')).read_text(encoding='utf-8'))
allowed = {road for group in classes for road in group['widths']}
# Windows builds of libosmium can fail to open a non-ASCII filename.
osm_input = osmium.io.FileBuffer(source.read_bytes(), 'pbf') if os.name == 'nt' and not str(source).isascii() else source
with osmium.io.Reader(osm_input) as reader:
    header = reader.header()
started = time.perf_counter()
counts = Counter()
skipped = Counter()
extent = [180, 90, -180, -90]
OUT.mkdir(exist_ok=True)
partial = OUT / 'roads.tmp'
with partial.open('w', encoding='utf-8', newline='\n') as handle:
    handle.write('{"type":"FeatureCollection","features":[\n')
    first = True
    for way in osmium.FileProcessor(osm_input).with_locations().with_filter(osmium.filter.EntityFilter(osmium.osm.WAY)):
        road = way.tags.get('highway')
        if road not in allowed or way.tags.get('area') == 'yes':
            continue
        if any(not node.location.valid() for node in way.nodes):
            skipped['missing_node'] += 1
            continue
        coordinates = []
        for node in way.nodes:
            point = (node.lon, node.lat)
            if not coordinates or coordinates[-1] != point:
                coordinates.append(point)
        if len(coordinates) < 2:
            skipped['degenerate'] += 1
            continue
        xs, ys = zip(*coordinates)
        extent = [min(extent[0], min(xs)), min(extent[1], min(ys)),
                  max(extent[2], max(xs)), max(extent[3], max(ys))]
        feature = {'type': 'Feature', 'id': way.id, 'properties': {'highway': road},
                   'geometry': {'type': 'LineString', 'coordinates': coordinates}}
        if not first:
            handle.write(',\n')
        handle.write(json.dumps(feature, separators=(',', ':')))
        first = False
        counts[road] += 1
    handle.write('\n]}\n')
target = OUT / 'roads.geojson'
partial.replace(target)
metadata = {'replication_timestamp': header.get('osmosis_replication_timestamp'),
            'header_bbox': str(header.box()), 'road_bbox': extent,
            'total': sum(counts.values()), 'by_highway': counts, 'excluded': skipped,
            'seconds': round(time.perf_counter() - started, 3), 'bytes': target.stat().st_size}
with target.open('rb') as handle:
    metadata['sha256'] = hashlib.file_digest(handle, 'sha256').hexdigest()
(OUT / 'roads-meta.json').write_text(json.dumps(metadata, indent=2), encoding='utf-8')
print(json.dumps(metadata, indent=2))
