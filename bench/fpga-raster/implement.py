import argparse
from collections import Counter
import json
from pathlib import Path
import subprocess


def run(command, log):
    with log.open("w", encoding="utf8") as file:
        completed = subprocess.run(command, stdout=file, stderr=subprocess.STDOUT, check=False)
    if completed.returncode:
        raise RuntimeError(f"Command failed ({completed.returncode}): {command!r}; see {log}")


parser = argparse.ArgumentParser()
parser.add_argument("result_dir", nargs="?", default="results/fpga-raster")
parser.add_argument("--yosys", default="yowasp-yosys")
parser.add_argument("--nextpnr", default="yowasp-nextpnr-ice40")
parser.add_argument("--lanes", nargs="+", type=int, default=(1, 2, 4))
parser.add_argument("--pipelined", type=int, choices=(0, 1), default=0)
args = parser.parse_args()
root = Path(args.result_dir)
rtl = Path(__file__).parent / "raster.v"
summary = {}

for lanes in args.lanes:
    if lanes not in (1, 2, 4, 8) or 64 % lanes:
        raise ValueError(f"Unsupported lane count: {lanes}")
    netlist = root / f"ice40-{lanes}.json"
    source = rtl.as_posix()
    target = netlist.as_posix()
    run([args.yosys, "-Q", "-p", f'read_verilog "{source}"; chparam -set LANES {lanes} -set PIPELINED {args.pipelined} raster; '
         f'synth_ice40 -top raster -json "{target}"; stat'], root / f"synthesis-{lanes}.log")
    cells = json.loads(netlist.read_text())["modules"]["raster"]["cells"]
    counts = Counter(cell["type"] for cell in cells.values())
    routes = []
    for seed in (1, 2, 3):
        report = root / f"timing-{lanes}-{seed}.json"
        run([args.nextpnr, "--hx8k", "--package", "ct256", "--json", target, "--freq", "12",
             "--seed", str(seed), "--report", str(report),
             "--asc", str(root / f"ice40-{lanes}-{seed}.asc")], root / f"place-route-{lanes}-{seed}.log")
        payload = json.loads(report.read_text())
        if len(payload["fmax"]) != 1:
            raise RuntimeError(f"Expected one constrained clock in {report}")
        fmax = next(iter(payload["fmax"].values()))["achieved"]
        routes.append(dict(seed=seed, fmax_mhz=fmax, utilization=payload["utilization"]))
        print(f"{lanes} lane(s), seed {seed}: {fmax:.2f} MHz", flush=True)
    summary[str(lanes)] = dict(cells=dict(sorted(counts.items())), placed=routes)

(root / "implementation.json").write_text(json.dumps(summary, indent=2) + "\n")
