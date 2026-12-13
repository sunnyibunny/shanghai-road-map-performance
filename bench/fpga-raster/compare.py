import argparse
import json
from pathlib import Path
import re
import subprocess


def run(command):
    completed = subprocess.run(command, text=True, capture_output=True, check=False)
    if completed.returncode:
        raise RuntimeError(f"{command!r}\n{completed.stdout}\n{completed.stderr}")
    return completed.stdout


parser = argparse.ArgumentParser()
parser.add_argument("result_dir", nargs="?", default="results/fpga-raster")
parser.add_argument("--iverilog", default="iverilog")
parser.add_argument("--vvp", default="vvp")
parser.add_argument("--ivl-dir")
parser.add_argument("--lanes", nargs="+", type=int, default=(1, 2, 4))
parser.add_argument("--pipelined", type=int, choices=(0, 1), default=0)
args = parser.parse_args()
root = Path(args.result_dir)
rtl = Path(__file__).parent
fixtures = json.loads((root / "fixtures.json").read_text())
result = []

for lanes in args.lanes:
    if lanes not in (1, 2, 4, 8) or 64 % lanes:
        raise ValueError(f"Unsupported lane count: {lanes}")
    image = root / f"raster-{lanes}.vvp"
    run([args.iverilog, *([] if not args.ivl_dir else ["-B", args.ivl_dir]),
         "-g2012", "-s", "compare_tb", f"-Pcompare_tb.LANES={lanes}",
         f"-Pcompare_tb.PIPELINED={args.pipelined}",
         "-o", str(image), str(rtl / "raster.v"), str(rtl / "compare_tb.v")])
    for fixture in fixtures:
        name = fixture["name"]
        for stall in (0, 1):
            output = run([args.vvp, *([] if not args.ivl_dir else ["-M", args.ivl_dir]),
                          str(image), f"+edges={root / (name + '.edges.hex')}",
                          f"+mask={root / (name + '.bits.hex')}",
                          f"+count={fixture['edges']}", f"+stall={stall}"])
            match = re.search(r"RESULT lanes=(\d+) pixels=(\d+) cycles=(\d+) edges=(\d+) stall=(\d+)", output)
            if not match:
                raise RuntimeError(output)
            actual_lanes, pixels, cycles, edges, actual_stall = map(int, match.groups())
            groups = pixels // lanes
            expected = (edges + 2 + 2 * args.pipelined) * groups + ((groups + 2) // 3 if stall else 0)
            if (actual_lanes != lanes or pixels != 4096 or edges != fixture["edges"] or
                    actual_stall != stall or cycles != expected):
                raise RuntimeError(f"Unexpected counters: {output}")
            result.append(dict(fixture=name, lanes=lanes, pixels=pixels,
                               cycles=cycles, edges=edges, stalls=bool(stall),
                               pixels_per_cycle=pixels / cycles,
                               pipelined=bool(args.pipelined)))
            print(name, output.splitlines()[0], flush=True)

(root / "simulation.json").write_text(json.dumps(result, indent=2) + "\n")
