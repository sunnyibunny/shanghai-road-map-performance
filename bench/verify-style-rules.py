"""Verify the documented subset of the exported MapLibre road styles."""
import copy
import json
import re
import sys
from decimal import Decimal
from pathlib import Path

import z3


def load(path):
    return json.loads(path.read_text(encoding="utf-8"), parse_float=Decimal)


def save(path, value):
    path.write_text(json.dumps(value, indent=2, default=float) + "\n", encoding="utf-8")


def require(condition, message):
    if not condition:
        raise ValueError(message)


def real(value):
    require(type(value) in (int, Decimal) and Decimal(value).is_finite(), f"Unsupported numeric value: {value}")
    return z3.RealVal(str(value))


def color(value):
    require(isinstance(value, str) and re.fullmatch(r"#[\da-fA-F]{6}", value), f"Unsupported color: {value}")
    return int(value[1:], 16)


zoom = z3.Real("zoom")
highway = z3.String("highway")
present = z3.Bool("highway_present")
get_highway = ["get", "highway"]


def width_value(expr):
    if not isinstance(expr, list):
        return real(expr)
    require(len(expr) >= 5 and len(expr) % 2 == 1 and expr[:2] == ["match", get_highway],
            f"Unsupported line-width value: {expr}")
    cases = expr[2:-1:2]
    require(all(isinstance(key, str) for key in cases) and len(cases) == len(set(cases)),
            f"Unsupported match labels: {cases}")
    result = real(expr[-1])
    for key, value in reversed(list(zip(cases, expr[3:-1:2]))):
        result = z3.If(z3.And(present, highway == key), real(value), result)
    return result


def width(expr):
    if not isinstance(expr, list):
        return width_value(expr)
    require(len(expr) >= 7 and len(expr) % 2 == 1 and expr[:3] == ["interpolate", ["linear"], ["zoom"]],
            f"Unsupported line-width expression: {expr}")
    stops = [real(value) for value in expr[3::2]]
    values = [width_value(value) for value in expr[4::2]]
    require(all(z3.is_true(z3.simplify(a < b)) for a, b in zip(stops, stops[1:])), "Non-increasing zoom stops")
    result = values[-1]
    for left, right, low, high in reversed(list(zip(stops, stops[1:], values, values[1:]))):
        interpolated = low + (high - low) * (zoom - left) / (right - left)
        result = z3.If(zoom < right, interpolated, result)
    return z3.If(zoom <= stops[0], values[0], result)


def compile_layer(layer, vector):
    layer_id = layer["id"]
    require(set(layer) <= {"id", "type", "source", "source-layer", "minzoom", "layout", "filter", "paint"},
            f"Unsupported layer fields in {layer_id}: {set(layer)}")
    require(layer["type"] == "line" and layer["source"] == "roads", f"Unsupported layer type: {layer_id}")
    require(layer.get("source-layer") == ("roads" if vector else None), f"Wrong source layer: {layer_id}")
    require(layer.get("layout") == {"line-cap": "round", "line-join": "round"},
            f"Unsupported layout in {layer_id}")
    predicate = layer["filter"]
    require(isinstance(predicate, list), f"Unsupported filter in {layer_id}: {predicate}")
    if len(predicate) == 3 and predicate[:2] == ["in", get_highway]:
        literal = predicate[2]
        require(isinstance(literal, list) and len(literal) == 2 and literal[0] == "literal",
                f"Unsupported in haystack in {layer_id}: {literal}")
        keys = literal[1]
    elif len(predicate) == 5 and predicate[:2] == ["match", get_highway] and (
            predicate[3] is True and predicate[4] is False):
        keys = predicate[2]
    else:
        raise ValueError(f"Unsupported filter in {layer_id}: {predicate}")
    require(isinstance(keys, list) and all(isinstance(s, str) for s in keys) and len(keys) == len(set(keys)),
            f"Unsupported filter keys in {layer_id}: {keys}")
    paint = layer["paint"]
    require(set(paint) == {"line-color", "line-width"}, f"Unsupported paint properties in {layer_id}")
    return (layer_id, z3.And(present, zoom >= real(layer["minzoom"]),
                            z3.Or([highway == key for key in keys])),
            color(paint["line-color"]), width(paint["line-width"]))


def compile_style(style):
    vector = style["source"]["type"] == "vector"
    layers = [compile_layer(layer, vector) for layer in style["layers"]]
    require(len(layers) == len({layer[0] for layer in layers}), "Duplicate layer ID")
    return {
        "layers": layers,
        "hits": z3.Sum([z3.If(visible, 1, 0) for _, visible, _, _ in layers]),
        "color": z3.Sum([z3.If(visible, rgb, 0) for _, visible, rgb, _ in layers]),
        "width": z3.Sum([z3.If(visible, line_width, 0) for _, visible, _, line_width in layers]),
    }


def evaluated(model, style):
    layers = [{"id": name, "color": f"#{rgb:06x}",
               "width": str(model.eval(line_width, model_completion=True))}
              for name, visible, rgb, line_width in style["layers"]
              if z3.is_true(model.eval(visible, model_completion=True))]
    return {"hit_count": len(layers), "layers": layers}


def main(output, candidate=False, same_layout=False):
    split = load(output / "split.json")
    merged = load(output / "merged.json")
    config = load(output / "roads.json")
    domain = split["zoom_domain"]
    require(split["version"] == merged["version"] == 8 and domain == merged["zoom_domain"],
            "Incompatible style versions or zoom domains")
    require(split["source"] == merged["source"] and (
        split["source"]["type"] == "vector" or
        split["source"]["type"] == "geojson" and split["source"]["feature_count"] > 0),
        "Different or missing road data sources")
    require(domain[0] <= 0 and domain[1] > 18, f"Insufficient live zoom domain: {domain}")
    classes = {}
    for group in config:
        for key in group["widths"]:
            require(key not in classes, f"Duplicate configured highway: {key}")
            classes[key] = (group["minzoom"], color(group["color"]))
    if same_layout:
        require(0 < len(split["layers"]) <= len(classes) and
                [layer["id"] for layer in split["layers"]] == [layer["id"] for layer in merged["layers"]],
                "Candidate changed layer count or order")
    else:
        require(len(split["layers"]) == len(classes) and (
            0 < len(merged["layers"]) <= len(classes) if candidate else len(merged["layers"]) == len(config)),
                "Unexpected split or merged layer count")
    lower, upper = [real(value) for value in domain]
    bounds = z3.And(zoom >= lower, zoom <= upper)
    expected_hits = z3.Sum([z3.If(z3.And(present, highway == key, zoom >= real(minimum)), 1, 0)
                            for key, (minimum, _) in classes.items()])
    expected_color = z3.Sum([z3.If(z3.And(present, highway == key, zoom >= real(minimum)), rgb, 0)
                             for key, (minimum, rgb) in classes.items()])
    a = compile_style(split)
    b = compile_style(merged)
    queries = []
    formulae = output / "smt2"
    formulae.mkdir(exist_ok=True)

    def query(name, difference, expected="unsat", right=b):
        solver = z3.Solver()
        solver.add(bounds, difference)
        (formulae / f"{name}.smt2").write_text(solver.to_smt2(), encoding="utf-8")
        status = str(solver.check())
        record = {"name": name, "expected": expected.upper(), "status": status.upper(),
                  "formula": f"smt2/{name}.smt2"}
        if status == "sat":
            model = solver.model()
            record["counterexample"] = {
                "highway": model.eval(highway, model_completion=True).as_string()
                if z3.is_true(model.eval(present, model_completion=True)) else None,
                "zoom": str(model.eval(zoom, model_completion=True)),
                "expected_hits": model.eval(expected_hits, model_completion=True).as_long(),
                "split": evaluated(model, a), "merged": evaluated(model, right),
            }
        elif status == "unknown":
            record["reason"] = solver.reason_unknown()
        queries.append(record)
        print(f"{name}: {status.upper()} (expected {expected.upper()})")

    for label, style in [("split", a), ("merged", b)]:
        query(label + "-config-hit-count", style["hits"] != expected_hits)
        query(label + "-config-color", z3.And(expected_hits == 1, style["color"] != expected_color))
    both_visible = z3.And(a["hits"] == 1, b["hits"] == 1)
    query("equivalent-visibility", a["hits"] != b["hits"])
    query("equivalent-color", z3.And(both_visible, a["color"] != b["color"]))
    query("equivalent-width", z3.And(both_visible, a["width"] != b["width"]))

    if candidate:
        passed = all(q["status"] == q["expected"] for q in queries)
        save(output / "result.json", {"status": "passed" if passed else "failed", "z3": z3.get_full_version(),
            "zoom_domain": domain, "layer_counts": {"split": len(a["layers"]), "candidate": len(b["layers"])},
            "queries": queries})
        return 0 if passed else 1

    bad_width = copy.deepcopy(merged)
    local = next(layer for layer in bad_width["layers"] if layer["id"] == "local")
    curve = local["paint"]["line-width"]
    match = next(value for stop, value in zip(curve[3::2], curve[4::2]) if stop == 14)
    index = match.index("residential", 2) + 1
    require(match[index] == Decimal("1.05"), "Width mutation no longer matches the original value")
    match[index] = Decimal("1.15")
    save(output / "mutant-width.json", bad_width)
    mutant = compile_style(bad_width)
    query("mutant-width", z3.And(zoom == 14, a["hits"] == 1, mutant["hits"] == 1,
                               a["width"] != mutant["width"]), "sat", mutant)

    bad_visibility = copy.deepcopy(merged)
    local = next(layer for layer in bad_visibility["layers"] if layer["id"] == "local")
    require(local["minzoom"] == 12, "Visibility mutation no longer matches the original threshold")
    local["minzoom"] = 13
    save(output / "mutant-visibility.json", bad_visibility)
    mutant = compile_style(bad_visibility)
    query("mutant-visibility", z3.And(zoom == 12, highway == "residential", present,
                                    mutant["hits"] != expected_hits), "sat", mutant)

    boundaries = []
    for key in ["motorway", "secondary", "residential", "unknown-highway", None]:
        for value in ["7.99", "8", "9.99", "10", "11.99", "12", "13", "14", "16", "18", "19"]:
            solver = z3.Solver()
            solver.add(bounds, zoom == z3.RealVal(value), present == (key is not None), highway == (key or ""))
            require(solver.check() == z3.sat, f"Boundary sample outside zoom domain: {value}")
            model = solver.model()
            boundaries.append({"highway": key, "zoom": value,
                               "expected_hits": model.eval(expected_hits).as_long(),
                               "split": evaluated(model, a), "merged": evaluated(model, b)})
    save(output / "boundary-cases.json", boundaries)
    passed = all(q["status"] == q["expected"] for q in queries)
    save(output / "result.json", {"status": "passed" if passed else "failed", "z3": z3.get_full_version(),
                                 "zoom_domain": domain, "configured_classes": sorted(classes),
                                 "layer_counts": {"split": len(a["layers"]), "merged": len(b["layers"])},
                                 "queries": queries})
    return 0 if passed else 1


if __name__ == "__main__":
    directory = Path(sys.argv[1])
    try:
        same_layout = "--same-layout" in sys.argv[2:]
        sys.exit(main(directory, same_layout or "--candidate" in sys.argv[2:], same_layout))
    except (ValueError, KeyError, TypeError, StopIteration, z3.Z3Exception) as error:
        save(directory / "result.json", {"status": "error", "z3": z3.get_full_version(), "error": str(error)})
        sys.exit(f"Style verification error: {error}")
