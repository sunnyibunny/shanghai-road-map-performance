"""Measure and optionally remove strictly occluded interiors in tile coordinates."""

import json
import sys

from shapely import make_valid, orient_polygons, set_precision, union_all
from shapely.geometry import Polygon, box


def polygon_parts(geometry):
    if geometry.is_empty:
        return []
    if geometry.geom_type == "Polygon":
        return [geometry]
    if hasattr(geometry, "geoms"):
        return [part for child in geometry.geoms for part in polygon_parts(child)]
    return []


def decode(rings):
    return union_all([
        part
        for shell, *holes in rings
        for part in polygon_parts(make_valid(Polygon(shell, holes)))
    ])


payload = json.load(sys.stdin)
extent = payload["extent"]
setback = payload["setback"]
core = box(0, 0, extent, extent)
output = {}
for key, features in payload["tiles"].items():
    decoded = [(f, decode(f["polygons"])) for f in features]
    green = union_all([shape for f, shape in decoded if f["kind"] == "green"])
    water = union_all([shape for f, shape in decoded if f["kind"] == "water"])
    admin_cover = union_all([green, water])
    covers = {"admin": admin_cover, "water": green}
    interiors = {kind: set_precision(cover.buffer(-setback), 1) for kind, cover in covers.items()}
    stats = {kind: dict(coreArea=0, rawOverlap=0, removedArea=0, inputVertices=0, outputVertices=0)
             for kind in covers}
    candidate = []
    for f, shape in decoded:
        kind = f["kind"]
        if kind not in covers:
            continue
        inside = shape.intersection(core)
        metrics = stats[kind]
        metrics["coreArea"] += inside.area
        metrics["rawOverlap"] += inside.intersection(covers[kind]).area
        interior = interiors[kind]
        if shape.intersection(interior).area > 0:
            trimmed = orient_polygons(set_precision(shape.difference(interior), 1))
            polygons = [
                [list(poly.exterior.coords), *[list(r.coords) for r in poly.interiors]]
                for poly in polygon_parts(trimmed)
            ]
        else:
            trimmed = shape
            polygons = f["polygons"]
        metrics["removedArea"] += inside.area - trimmed.intersection(core).area
        metrics["inputVertices"] += sum(len(r) for poly in f["polygons"] for r in poly)
        metrics["outputVertices"] += sum(len(r) for poly in polygons for r in poly)
        if payload["build"] and polygons:
            candidate.append({"kind": kind, "polygons": polygons})
    output[key] = {"stats": stats, "candidate": candidate}

json.dump(output, sys.stdout, separators=(",", ":"))
