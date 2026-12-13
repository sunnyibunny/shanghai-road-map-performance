import hashlib
import json
import math
import os
import time
import unicodedata
from collections import Counter, defaultdict
from pathlib import Path

import osmium

ROOT = Path(__file__).resolve().parents[1]
SNAPSHOT = Path(os.environ.get('SHANGHAI_SNAPSHOT', ROOT / 'data' / 'snapshot.json'))
DATA = SNAPSHOT.parent
OUT = Path(os.environ.get('SHANGHAI_GENERATED', ROOT / 'generated')) / 'basemap'
START = time.perf_counter()
snapshot = json.loads(SNAPSHOT.read_text(encoding='utf-8'))
source = DATA / snapshot['file']
with source.open('rb') as handle:
    if hashlib.file_digest(handle, 'sha256').hexdigest() != snapshot['sha256']:
        raise ValueError('Basemap source snapshot SHA-256 mismatch')

features = []
pois = []
excluded = Counter()
factory = osmium.geom.GeoJSONFactory()


def name(tags):
    return tags.get('name:zh-Hans') or tags.get('name:zh') or tags.get('name') or ''


def poi(tags):
    if tags.get('railway') == 'station' and (tags.get('station') == 'subway' or tags.get('subway') == 'yes'):
        return 'metro'
    if tags.get('amenity') in {'hospital', 'school', 'college', 'university'}:
        return 'hospital' if tags['amenity'] == 'hospital' else 'school'
    if tags.get('amenity') in {'library', 'theatre', 'arts_centre', 'community_centre'} or (
        tags.get('tourism') == 'museum' or tags.get('leisure') in {'sports_centre', 'stadium'}
    ):
        return 'culture'
    return None


def feature(kind, identity, geometry, label='', **properties):
    return {'type': 'Feature', 'id': int(identity[1:])*3+'nwr'.index(identity[0]),
            'geometry': geometry, 'properties': {'kind': kind, 'osm': identity, 'name': label, **properties}}


def point(x, y):
    return {'type': 'Point', 'coordinates': [x, y]}


def ring_area(ring):
    return abs(sum(a[0]*b[1]-b[0]*a[1] for a, b in zip(ring, ring[1:]))) / 2


def polygon_area(polygon):
    return max(0, ring_area(polygon[0])-sum(ring_area(ring) for ring in polygon[1:]))


def interior(polygon):
    # Find the longest interior interval on several horizontal cuts, excluding holes.
    bottom = min(y for _, y in polygon[0])
    top = max(y for _, y in polygon[0])
    best = None
    for fraction in (0.25, 0.5, 0.75):
        y = bottom+(top-bottom)*fraction
        cuts = sorted(x1+(y-y1)*(x2-x1)/(y2-y1) for ring in polygon
                      for (x1,y1),(x2,y2) in zip(ring,ring[1:]) if (y1>y)!=(y2>y))
        for a,b in zip(cuts[::2],cuts[1::2]):
            if best is None or b-a>best[0]:
                best = (b-a,(a+b)/2,y)
    if best is None:
        raise ValueError('Degenerate polygon')
    return point(*best[1:])


class Extract(osmium.SimpleHandler):
    def node(self, node):
        tags = node.tags
        label = name(tags)
        place = tags.get('place')
        identity = f'n{node.id}'
        geometry = point(node.lon,node.lat)
        if label and place in {'city','town','suburb','quarter','neighbourhood','village'}:
            rank = 0 if place == 'city' else 1 if place in {'town','suburb'} else 2
            features.append(feature('place',identity,geometry,label,rank=rank,place=place))
        category = poi(tags)
        if category:
            pois.append(feature('poi',identity,geometry,label,category=category))

    def way(self, way):
        kind = way.tags.get('waterway')
        if kind not in {'river','canal','stream','ditch','drain'} or way.tags.get('area') == 'yes':
            return
        try:
            geometry = json.loads(factory.create_linestring(way))
        except (osmium.InvalidLocationError, RuntimeError):
            excluded['waterway_geometry'] += 1
            return
        features.append(feature('waterway',f'w{way.id}',geometry,name(way.tags),
                                category=kind, rank=0 if kind in {'river','canal'} else 1))

    def area(self, area):
        tags = area.tags
        level = tags.get('admin_level')
        category = poi(tags)
        if tags.get('boundary') == 'administrative' and level in {'4','6','8','9','10'}:
            kind = 'admin'
        elif tags.get('natural') == 'water' or tags.get('waterway') == 'riverbank' or tags.get('landuse') == 'reservoir':
            kind = 'water'
        elif tags.get('leisure') in {'park','garden','nature_reserve'} or tags.get('landuse') in {'grass','recreation_ground','village_green'} or tags.get('natural') == 'grassland':
            kind = 'green'
        elif category:
            kind = 'poi'
        else:
            return
        identity = f'{"w" if area.from_way() else "r"}{area.orig_id()}'
        try:
            geometry = json.loads(factory.create_multipolygon(area))
            polygons = geometry['coordinates']
            sizes = [polygon_area(p) for p in polygons]
            if not sizes or max(sizes) <= 0:
                raise ValueError('Area without nondegenerate polygon')
            if kind == 'poi':
                pois.append(feature(kind,identity,interior(polygons[sizes.index(max(sizes))]),name(tags),category=category))
            else:
                extra = {'level':int(level)} if kind == 'admin' else {}
                features.append(feature(kind,identity,geometry,name(tags), area_m2=round(sum(sizes)*1.06e10), **extra))
        except (osmium.InvalidLocationError, RuntimeError, ValueError):
            excluded[kind+'_geometry'] += 1


extract = Extract()
if os.name == 'nt' and not str(source).isascii():
    # Let Python open the Windows path and pass bytes to libosmium.
    extract.apply_buffer(source.read_bytes(), 'pbf', locations=True)
else:
    extract.apply_file(source, locations=True)
by_name = defaultdict(list)
for f in sorted(pois,key=lambda x:('nwr'.index(x['properties']['osm'][0]),x['id'])):
    props = f['properties']
    normalized = ''.join(unicodedata.normalize('NFKC',props['name']).casefold().split())
    x,y = f['geometry']['coordinates']
    key = props['category'],normalized
    if normalized and any(math.hypot((x-a)*95000,(y-b)*111000)<50 for a,b in by_name[key]):
        excluded['poi_near_same_name'] += 1
        continue
    if normalized:
        by_name[key].append((x,y))
    features.append(f)
features.sort(key=lambda f:(f['properties']['kind'],f['id']))
counts = Counter(f['properties']['kind'] for f in features)
if set(counts) != {'admin','water','waterway','green','place','poi'}:
    raise ValueError(f'Incomplete basemap {counts}')
OUT.mkdir(parents=True,exist_ok=True)
target = OUT / 'reference.geojson'
target.write_text(json.dumps({'type':'FeatureCollection','features':features},ensure_ascii=False,separators=(',',':')),encoding='utf-8')
with target.open('rb') as handle:
    digest = hashlib.file_digest(handle,'sha256').hexdigest()
details = lambda kind,key: Counter(str(f['properties'][key]) for f in features if f['properties']['kind']==kind)
report = {'source':snapshot,'sha256':digest,'bytes':target.stat().st_size,
          'counts':dict(counts),'poi':details('poi','category'),'admin':details('admin','level'),
          'waterway':details('waterway','category'),'excluded':dict(excluded),
          'geometry':Counter(f['geometry']['type'] for f in features),
          'origins':Counter(f['properties']['osm'][0] for f in features),
          'seconds':round(time.perf_counter()-START,3)}
(OUT / 'reference-meta.json').write_text(json.dumps(report,indent=2,ensure_ascii=False),encoding='utf-8')
print(json.dumps(report,indent=2,ensure_ascii=True))
