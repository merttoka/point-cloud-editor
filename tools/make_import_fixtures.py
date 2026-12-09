#!/usr/bin/env python3
"""Golden fixtures for src/viewer/import/las.test.ts: small LAS files and what preprocess.py makes of them.

Regenerate with `tools/.venv/bin/python tools/make_import_fixtures.py`. Deterministic: a second run rewrites
src/viewer/import/fixtures/ byte for byte (fixed seed, pinned creation date).
"""
from __future__ import annotations

import shutil
import sys
import tempfile
from datetime import date
from pathlib import Path

import laspy
import numpy as np
from laspy.vlrs.known import GeoKeyDirectoryVlr, WktCoordinateSystemVlr

TOOLS = Path(__file__).resolve().parent
sys.path[:0] = [str(TOOLS), str(TOOLS / "tests")]

import preprocess  # noqa: E402
from conftest import CELL, FT_US, WKT_FTUS, _geokey  # noqa: E402

OUT = TOOLS.parent / "src" / "viewer" / "import" / "fixtures"
N = 1500
SPAN = 2 * CELL - 0.5   # just under two cells, so the grid is 2 × 2 at 64 m
WKT_M = 'PROJCS["UTM 10N",GEOGCS["NAD83",UNIT["degree",0.0174532925199433]],UNIT["metre",1]]'

# name → (point format, version, preprocess arguments)
VARIANTS = {
    "plain": (1, "1.2", ["--units", "m", "--z-units", "m"]),   # no CRS: resolve_units raises without the override
    "geokeys": (1, "1.2", []),
    "wkt_ftus": (6, "1.4", []),
    "extra": (7, "1.4", []),
}


def write_las(path: Path, name: str, fmt: int, version: str, rng: np.random.Generator) -> None:
    header = laspy.LasHeader(point_format=fmt, version=version)
    header.creation_date = date(2026, 1, 1)
    header.scales = np.full(3, 0.01)
    header.offsets = np.zeros(3)
    feet = name in ("geokeys", "wkt_ftus")   # native feet: divide so the cloud still spans two 64 m cells
    classes = [2, 5, 6]
    if name == "geokeys":
        g = GeoKeyDirectoryVlr()
        g.geo_keys = [_geokey(1024, 1), _geokey(3076, 9003), _geokey(4099, 9001)]
        header.vlrs.append(g)
    elif name == "wkt_ftus":
        header.vlrs.append(WktCoordinateSystemVlr(WKT_FTUS))
    elif name == "extra":
        header.add_extra_dim(laspy.ExtraBytesParams(name="amplitude", type=np.uint16))
        header.vlrs.append(WktCoordinateSystemVlr(WKT_M))
        header.scales = np.full(3, 0.001)
        header.offsets = np.array([491000.0, 5458000.0, 0.0])
        classes = [2, 5, 6, 40]   # 40 needs the full classification byte of formats 6–10
    las = laspy.LasData(header)
    unit = FT_US if feet else 1.0
    las.x = header.offsets[0] + rng.uniform(0, SPAN / unit, N)
    las.y = header.offsets[1] + rng.uniform(0, SPAN / unit, N)
    las.z = rng.uniform(0, 50, N)
    las.intensity = rng.integers(0, 65535, N, dtype=np.uint16)
    las.classification = rng.choice(np.array(classes, np.uint8), N)
    if name == "plain":   # flag bits share the classification byte in formats 0–5; a reader has to mask them off
        las.synthetic = rng.random(N) < 0.3
        las.key_point = rng.random(N) < 0.3
        las.withheld = rng.random(N) < 0.3
    if name == "extra":
        las.amplitude = rng.integers(0, 65535, N, dtype=np.uint16)
        for c in ("red", "green", "blue"):
            setattr(las, c, rng.integers(0, 65535, N, dtype=np.uint16))
    las.write(path)


def main() -> int:
    OUT.mkdir(parents=True, exist_ok=True)
    rng = np.random.default_rng(7)
    for name, (fmt, version, args) in VARIANTS.items():
        las = OUT / f"{name}.las"
        write_las(las, name, fmt, version, rng)
        with tempfile.TemporaryDirectory() as tmp:
            rc = preprocess.main([str(las), tmp, "--cell-size", str(CELL), "--seed", "1", *args])
            if rc != 0:
                return rc
            shutil.copyfile(Path(tmp) / "points.bin", OUT / f"{name}.points.bin")
            shutil.copyfile(Path(tmp) / "manifest.json", OUT / f"{name}.manifest.json")
    return 0


if __name__ == "__main__":
    sys.exit(main())
