# Phase 8: open a local point cloud

Picked by Mert from the Nov 3 review scopes: upload tiers 1 + 2. Client-side only; no file leaves the browser. No new dependencies (`fflate` is already approved).

## Goal

Drop a file on the viewer (or press **Open**) and edit it like the built-in dataset.

| Tier | Input | How |
|---|---|---|
| 1 | The `.zip` that **Export** writes (`manifest.json` + `points.bin` + optional `segments.bin`) | `fflate` unzip, validate, re-chunk if it is one chunk |
| 2 | Uncompressed LAS 1.2–1.4 (point formats 0–10), PLY (ascii / binary LE / BE), text XYZ / CSV / TXT / PTS | Worker port of `tools/preprocess.py` |

Out: LAZ (needs a decoder outside the approved deps; a clear error names the fix), COPC / EPT, RGB as its own attribute (the 8 B/point format has none; RGB becomes luminance → intensity when a file has no intensity), a units toggle, Y-up detection.

## Shape

```text
File ──▶ import.worker.ts
           sniff (magic bytes, then extension)
           ├─ zip  ─▶ readZip ─▶ manifest + words (+ seg) ─▶ rechunk if 1 chunk
           └─ las | ply | xyz ─▶ ColumnWriter (reservoir cap 20M) ─▶ buildDataset
         ◀── LocalDataset { manifest, points: Blob, segments: Uint8Array | null, notes }
PointCloudViewer: source = local ?? manifestUrl
useLoader(source): string → fetchManifest (unchanged); LocalDataset → manifest as given,
  loader worker `start` carries the Blob; `fetchAll` runs with an injected fetch that answers
  200 without Content-Range, so its existing whole-file path slices the chunks.
```

- **Columns** (`import/columns.ts`): `x y z` as `Int32Array` (LAS raw ints) or `Float32Array` (relative to the first point), each with `scale`, `offset`, `unit` so `value = (col·scale + offset)·unit` in f64, the same expression laspy + `preprocess.py` evaluate. `intensity` `Uint16Array | Float32Array`, `cls` `Uint8Array`. Non-finite points are skipped. Above the cap the writer reservoir-samples (uniform, seeded), so a 600 MB LAS never sits in memory whole; files are read in `Blob.slice` blocks.
- **Tail** (`import/build.ts`), one for every format, mirroring `preprocess.py`: bounds → quantise (`rint`, half-even) → intensity p1–p99 (`np.percentile` linear) → `intensity | class << 8` → chunk grid → counting sort by cell + seeded shuffle inside each chunk (budget draws a per-chunk prefix, so the order inside a chunk must be random) → manifest.
- **Chunk grid**: `preprocess.py` uses a fixed 64 m cell, right for a 1 km tile. Chunks are draw calls, so an upload gets `g × g` cells over the larger xy span with `g = clamp(round(√(N / 8000)), 1, 16)` (2M → 16 × 16, like the demo). The fixture tests pass `cell = 64` to compare against Python.
- **Units**: LAS reads the linear unit from the WKT VLR / EVLR, else GeoKeys 3076 / 4099 (port of `resolve_units`); none found → metres, said in the notes. PLY / text are taken as metres, Z up.
- **Zip**: entries are looked up by name inside the archive (never as URLs); `points.bin` must be `pointCount × 8` bytes and `segments.bin` `pointCount` bytes by the directory's `originalSize` before anything is inflated; > 20M points is refused. A one-chunk dataset (every export) is re-chunked with the same grid + shuffle, `segments.bin` carried through the permutation.
- **Swap**: opening a dataset resets `edit`, `compute`, `bench`, `layers`, shading → flat and a `segments` colour mode → height. Unsaved edits of the previous dataset are discarded (no confirm; Export first).
- **UI**: drop anywhere on the viewer root (overlay names the formats; `dragover` and `drop` are prevented so an iframe host never navigates to the file); an **Open** button beside Export; progress and errors in the toolbar message; when a local file is open the Panel shows its name with a **Close** link back to the built-in dataset.

## Tests

- vitest (node): columns / reservoir, `rint`, percentile, chunk order, `buildDataset`, each parser on synthetic bytes, zip round trip through `buildZip`, the worker-side blob fetch through `fetchAll`.
- Golden fixtures: `tools/make_import_fixtures.py` writes small LAS files with laspy (the three `conftest.py` CRS variants + one with extra bytes and a VLR) and runs `preprocess.py --cell-size 64`; the TS importer must match the manifest and, per chunk, the sorted records.
- Browser: Chrome + WebKit (Firefox has no WebGPU adapter here): export → re-open, LAS, PLY at ~1 unit extent, swap resets, budget 50% on a re-opened export, toolbar bound at the four widths + compact.

## Amendment

Master spec gets **A14 Local files**: the viewer may load a dataset from memory; `manifestUrl` stays the default source.
