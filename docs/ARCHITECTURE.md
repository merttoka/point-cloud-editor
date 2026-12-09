# Architecture

## Overview

```
 Vancouver LiDAR 2022 tile (LAS, 51.5M pts)
        │  tools/preprocess.py  (quantise, chunk, subsample → 20M full + 2M demo)
        ▼
 GitHub release v0.1-data  {demo,full}-{manifest.json,points.bin}
        │  scripts/fetch-data.mjs  (npm run data:*; on Vercel: npm run build:vercel)
        ▼
 public/data/<name>/{manifest.json,points.bin}   ── served same-origin under /point-cloud/app/
        │  loader.worker.ts  (HTTP Range per chunk; single-fetch fallback on 200)
        │         ▲
        │         └── a file the user opens: import.worker.ts (.las · .ply · text · export .zip
        │             → same manifest + words, in memory) → the loader's single-fetch path over a Blob
        ▼
 storage buffers: qpos (8 B/pt) · flags (1 B/pt) · segIds (1 B/pt) · masks (36 B)
                                  CPU: flags + segIds mirrors (Uint8Array)
        │
        ├─► render   ChunkSprites (256 sprite draws, TSL colour/shading) → PostPass (EDL) → canvas
        ├─► compute  hash: count → scan → scatter  →  normals (radius PCA)  →  ao
        │            writes normals · ao; read back only by verify
        └─► edit     pick / lasso kernels (GPU) · isolate / hide / delete / split / undo (mirror → upload)
                         │
                         ▼
                     export: loader worker compacts + zips → export.zip (same manifest/bin layout)
```

`src/viewer/` holds the component; `src/App.tsx` + `src/harness.ts` are the page around it (URL params, `?bench=1` handle, theme messages).

## Panel sliders

`ui/Slider.tsx`, `Slider.module.css` and `sliderMath.ts` are a hand-kept copy of portfolio-web-labs' `src/components/Slider.*`, on a CSS module and `--pcv-*` tokens so `src/viewer/` stays self-contained; the commit each came from is in its header, and the behaviour is documented in that repo's ARCHITECTURE. A hidden native range input keeps keyboard and screen-reader support, so `PointCloudViewer`'s `INPUT` guard still leaves its keys alone. Its name comes from a `<label htmlFor>`, not a wrapping label, which would name the first stepper. `sliderMath.test.ts` is the copy's test, run here too.

## Deferred

Known gaps carried across phases. Each entry names the owner phase (or "any") and what triggers the fix.

**Hosting / embedding**
- Decided in phase 6 (§ Bench and deploy): the app is its own Vercel project and fetches both datasets at build time, so the browser never touches the CORS-less release URLs. The Lab proxies `/point-cloud/app/*` to it, same-origin. Live since 2026-09-26; `check_hosting.py --no-cors` passes on the project URL and through the Lab proxy (§ Bench and deploy › Hosting). Remaining gap: the data is served `immutable` at unversioned paths, so a data change needs a new folder or release tag (owner: any).
- The release-URL acceptance lines ("passes on both bins", Phase 2 "full set streams with 206 from the release URL") stay unmet by design. The browser only ever loads same-origin data.
- Data under `/point-cloud/app/data/` is served `immutable` for a year at unversioned paths. A changed dataset needs a new folder name (or release tag), or clients keep the old bytes. Owner: any (next data change).

**Renderer / GPU lifetime**
- r3f 9.7 never calls `gl.dispose()` on a `WebGPURenderer` at `<Canvas>` unmount; the renderer lives until page unload (see "GPU lifetime"). A dataset swap (phase 8) keeps the renderer and drops the old buffers to the garbage collector: nothing calls `GPUBuffer.destroy()`, because three 0.186 only frees a standalone storage attribute through the private `renderer._attributes.delete()`. Measured: after the four references that pinned old datasets were removed, the heap returns to the open dataset's own size on every swap (§ Local files, Memory). Still open: freeing is by GC, not deterministic, and nothing guards against the next long-lived closure pinning a dataset again; an explicit release in `PointBuffers.dispose()` would. Owner: any (matters for an embedder that mounts/unmounts the viewer repeatedly).
- `RenderPipeline` + its pass target (Phase 3) join the renderer leak: `PostHandle.dispose()` disposes both on `<PostPass>` unmount, but the renderer itself is never disposed, so in practice neither ever runs today (no unmount path in the app). Owner: same as above.
- `DatasetLimitCheck` reads `renderer.backend.device.limits` — a second backend read beyond the `compatibilityMode` one the spec allows. Replace with `renderer.getDevice?.()`/adapter limits captured in the factory if three exposes one. Owner: any.
- ~~`<Scene>` has no `key={manifestUrl}`.~~ **Done (phase 8)**: the dataset-specific children of `<Canvas>` are one `DatasetScene` keyed by `Loaded.id`; the canvas, renderer, HUD and post pass stay mounted.

**Local files (phase 8)**
- LAZ (needs a decoder dependency that is not on the approved list); COPC / EPT. Refused with the command that decompresses it.
- Colour is read only as an intensity fallback (PLY / text without an intensity column); there is no RGB attribute in the point format.
- No units or up-axis control: a file without a unit is metres, Z up. A Y-up PLY opens on its side.
- `ColumnWriter`'s f32 mode takes its origin from the first point. A text file whose first line is far from the rest (`0 0 0`, then UTM) loses precision (f32 step 0.5 m at 5.4e6). Fix in the writer (origin from the first block's median).
- Opening a file discards unsaved edits without asking; Export first. The import runs with the previous dataset still in memory.
- `\r`-only line endings (old Mac) are not split in text / ASCII PLY; decimal-comma CSV is not read.
- `import.worker.ts`, `useImport.ts` and the drop / Open UI have no unit test (worker + DOM); browser-verified.
- A PLY vertex with a missing or non-numeric coordinate is dropped without a note (the text reader reports skipped lines).
- From the phase 8 review, not done: `mulberry32` exists twice (`import/math.ts`, `edit/plane.ts`) and the ASPRS class names three times (`import/build.ts`, `render/colormaps.ts`, `preprocess.py`); a local source is threaded through `useLoader` as `binUrl: ''` + `local` + `blob?` instead of one `points: string | Blob`; import progress re-renders the whole viewer (up to 81 times per file); the zip path holds the archive, its entries and the re-chunked copy at once (about 700 MB at 20M, estimated); a text file has no expected count, so its columns grow by doubling; `normalizeIntensity` sorts a copy where a u16 histogram would do.

**Loader**
- After ≥1 chunk uploaded, a worker `error` leaves `status` at `'loading'` forever (only `error` text is set; the loading card gates on `!error` as well, so it hides). Owner: any UI that needs a real terminal state.
- `url` is not re-synced to a fresh `response.url` after an origin retry; the discovery fetch is not retried; a mid-flight abort is untested; sibling workers are not cancelled on a chunk error. All cost/coverage only.
- `loader.worker.ts` `if (msg.pos)` seeding and the worker entry have no unit test (module workers aren't testable under the node vitest env); browser-verified via the first-five-chunk log.
- `validateManifest` accepts `count ≤ 0`, non-integers and `pointCount === 0` (→ `storage(..., 0)`).

**Viewer UI**
- ~~`id="hud"` on the viewer root child duplicates with several viewers on one page.~~ **Done (phase 6)**: the HUD element is `data-pcv-hud`, and scripted checks read the bench handle (`frame()`, `state()`), not the DOM.
- No unit tests for `Panel`, `useLoader`; `ASPRS_FALLBACK` is named in the Phase 2 Interfaces but the code uses `ASPRS_COLORS[-1]`.
- `dpr?: number` on `PointCloudViewer` (Phase 3, `?dpr=` on the dev harness, clamped `[0.5, 4]`) exists to drive perf-row measurement (DPR 2 numbers below) without editing source; not exercised as a public embedding API beyond that.

**Post-processing**
- ~~20M EDL cost at 100 % budget sits below the HUD EMA's ±1 ms toggle-to-toggle noise; a GPU timestamp query around the pipeline's `render()` would give a real per-pass number.~~ **Done (phase 6)**: `renderGpuMs` (render-pass timestamp query, `render/PostPass.tsx`). It exceeds the frame time at 10M/20M, see § Bench and deploy.
- `PCFSoftShadowMap has been removed` fires once per `renderer.setSize` (every resize and every `dpr` change), on top of the one-time Phase 2 warning; pre-existing r3f default shadow config, benign, could be silenced with an explicit `shadows={false}` on `<Canvas>`. Owner: any.

**Compute (Phase 4)**
- Hash buffers (`cellStart` 16.8 MB, `cellCursor` 16.8 MB, `blockSums`, `sorted` 80 MB at 20M) stay allocated after a build (three has no API to free a `StorageBufferAttribute`'s GPU buffer; `Node.dispose()` only emits an event). Rebuilds reuse them; with `normals` 80 MB + `ao` 20 MB they are the ~214 MB the renderer-leak entry above counts. Owner: same as the renderer leak.
- Verify is disabled above `BENCH_CAP` (2M): the CPU bench runs a per-chunk prefix subsample there, whose neighbourhoods differ from the full set, so the readbacks are not comparable. A same-subset GPU build (or a full 20M CPU run, ~2.5 min extrapolated) would enable it. Owner: any.
- `scanBlockSums` is a single-thread serial loop over `T/256` block sums (16,384 at 20M; 1.70 ms for the whole scan row) — the serial floor if `T` grows past 2²². Owner: any larger tile.
- Build wall time exceeds the GPU sum by ~35–50 ms at 2M and ~950 ms at 20M (each `timedCompute` awaits `computeAsync` then `resolveTimestampsAsync`, interleaved with 35 ms render frames); the panel shows both, only `gpu` is the kernel cost. A single command encoder for all passes would close the gap. Owner: any (out of scope for phase 6, P6-10).
- StrictMode mounts `<ComputeRunner>` twice; the first pipeline's hash buffers linger until unload in DEV only (same `dispose()` limitation).
- CPU bench pins the loader worker (~11 s at 2M, 14.5 s for the 20M subsample); a `dispose` during a bench terminates the worker and the pending promise resolves `null`.
- Panel "Benchmark (CPU, N pts)" title shows `min(total, BENCH_CAP)` = 2,000,000 on the full set while the actual subsample is 1,999,872 (256 × floor(2M/256)); the table row uses the real `bench.n`.

**Editing (Phase 5)**
- 20M lasso readback (`getArrayBufferAsync(flags)`, 20 MB) measured 135–173 ms in phase 5, above the spec's 100 ms fallback trigger. The phase 6 bench row reads 80.7 ms (earlier range not reproduced, cause unknown). The partial-range fallback (`getArrayBufferAsync(attr, null, offset, count)` over the polygon's visible index range) is unsound for replace mode — the kernel clears `selected`/split bits over the whole buffer — so the full readback stays; a bbox-limited add/subtract path would still need the whole-buffer clear on replace. Owner: any.
- `pick.ms` (HUD `pick ms`) is wall time from `resetPick` submit to the 8-byte readback, so at 20M it is 15–146 ms of queue wait behind in-flight 33 ms render frames plus two 20M-thread passes, not kernel cost (2.1 ms at 2M). A `timedCompute` variant would isolate the GPU part. Owner: any (phase 6 publishes the wall number, median of 5).
- `pickDepth` / `pickIndex` share 12 duplicated WGSL lines (guards, decode, project, radius, distance); only the last statement differs. Owner: any.
- `Scene ↔ EditRunner` import cycle: `EditRunner` imports `homePose` from `Scene.tsx`, which mounts `<EditRunner>`; `homePose` is called at pick time only (same pattern as `useLoader`), harmless under Vite/ESM but a lint trap. Move `homePose` to `render/camera.ts`. Owner: any.
- Undoing a `split` restores the flag bytes but leaves `edit.split.fitted = true` / `inlierRatio` and the chosen `splitSide` (verified at 20M: after undo the store still reads `fitted: true, inlierRatio 0.053`), so a following side-A op runs against an empty set. `undo()`/`redo()` should reset `edit.split` (or rederive `fitted` from the bytes). Owner: any.
- `editor.split()`'s `selectedPositions` is two full-N scans over the mirror (count, then fill a `Float32Array` of selected positions) before the 50k sample is drawn — 489 ms wall for a 16.8M-point selection at 20M (the fit itself is 200 RANSAC iterations on 50k points). A reservoir sample in the scan loop would drop the arrays. Owner: any.
- ~~The toolbar (bottom-left) overlaps the Panel's bottom rows (HUD checkbox) below ≈ 860 px viewport height.~~ **Changed (phase 7)**: the Panel sits in the right-hand scroll column; at 1277×804 the toolbar ends at x 943 and the column starts at x 1025 (§ Layers › UI).
- 20M export peak worker memory is unverified: the worker holds the transferred `qpos` (160 MB) + flags (20 MB) copies, the compacted output (≤ 160 MB) and the zip (same size, stored), ≈ 3 × 160 MB transiently; measured only as wall time (398 ms for 17.4M points). Owner: any.
- ~~The DEV handle (`__pcvEdit.api.exportZip`) can export while `status === 'loading'` and would zip zeros for chunks not yet uploaded; the toolbar gates Export on `ready`.~~ **Stale**: no `__pcvEdit` global exists; the bench handle (`window.__pcv`) exposes no `exportZip`, and `api.exportZip` is reachable only from the Toolbar's Export button, disabled until `status === 'ready'` (set only after every chunk uploads) — the race is not reachable today. Owner: any (revisit if `exportZip` is ever exposed on the bench handle before `ready`).

**Bench handle (Phase 6)**
- `runAll({ skipCpu: false })` runs the CPU bench twice, because `verify()` re-runs it after `cpuBench()`. The runbook avoids this (`skipCpu: true`, then separate `cpuBench()` / `verify()` evaluates). Owner: any.
- `lasso()` / `pick()` return the previous store values (`gpuMs`, `readbackMs`, `pickMs`, `selected`) when the api call returns early (not ready, busy). Owner: any.
- The `onApi` effect in `PointCloudViewer.tsx` has no cleanup, so a host that keeps a handle across a dataset switch holds a stale one. Owner: any (with dataset switching).
- `api.orbit` (`render/Scene.tsx`) has no cancellation: an unmount mid-orbit leaves its step loop moving the camera until it finishes. Bench-only. Owner: any.

**Layers (Phase 7)**
- The `.side` column's own scrollbar cannot be dragged (`pointer-events: none`); wheel and overlay scrollbars work. After a segment solo, only "Show all" restores the unsegmented points (no row for them). Owner: any (UI polish).
- Toolbar Export under Playwright MCP closes the MCP connection (download), so a 20M export size needs a manual download. Owner: any.
- Automatic instances (connected components over the hash) are parked. A `segId` per point and the segment list model are in place, so an instance pass only has to write ids and rows. Owner: any.
- Classes ≥ 31 share mask bit 31 (`min(cls, 31)`): hiding one hides them all. Vancouver carries classes ≤ 18; a tile with 64+ would need a wider class mask. Owner: any (first such tile).
- `refresh()` recounts segments with a full pass over `segBytes` + flags after every edit while any segment exists (ruling 3), on top of `scanFlags`. Fold it into `scanFlags` if it shows in 20M edit timings. Owner: any.
- Layer visibility is not persisted: export writes the segment table and ids, re-open shows every layer. Owner: any.
- The segment colour control is the browser's native `<input type="color">` picker (looks different per browser, no palette). Owner: any (UI polish).

**Tools (Phase 1)**
- `check_hosting.walk()` has only a DNS-failure test (no local-http-server redirect test); `evaluate([])` raises; hop-cap exhaustion is silent.
- `--stats` zero-intensity "no division warning" is not asserted; `rec.astype("<u2")` makes a redundant 160 MB copy; the DNS-failure test does a live `.invalid` lookup (slow on sandboxed resolvers).
- `--import` derives the tile URL from the zip stem (`--url` overrides); a malformed zip prints a raw traceback.

## Bench and deploy (phase 6)

Spec: `docs/superpowers/specs/2026-09-15-phase-6-perf-docs-design.md` (Amendments P6-1–P6-10). Runbook: `scripts/bench.md`. Rows: `docs/bench/2026-09-25-m4max.json`.

Label change against the sections below: the phase 6 numbers are from **Chrome 153 via Playwright MCP (headed)** on a **120 Hz** display (8.33 ms vsync floor; an empty rAF loop measures 8.30 ms). Phases 0–5 say "headless Chromium" for the same Playwright MCP setup, which was in fact headed, and they were measured on a 240 Hz display (4.17 ms floor). Their numbers are left as recorded.

### Bench handle (`bench/handle.ts`)
- `PointCloudViewer` takes `onApi?: (h: BenchHandle) => void`. Once per loaded dataset it calls `onApi` with `createBenchHandle(store, api, editor)`. The harness (`src/App.tsx`) sets `window.__pcv` only under `?bench=1`. `src/viewer/` parses no URL and sets no global: zero `__pcv` and zero `import.meta.env.DEV` under it.
- Everything else the handle needs is a bench-only slot on `ViewerApi` (`classStats`, `renderGpuMs`, `frame`, `orbit`, `uploadLog`, `canvas`, and `cpuPick` / `cpuLasso` from `createCpuReference` in `bench/cpuReference.ts`, the CPU references for the GPU kernels). Each producer installs its slot on mount and clears it on unmount; the handle reads `api.*` lazily, so one built before `<Scene>` mounts still works.
- `handle.ts` is a pure module (type-only imports of three-facing code) with vitest coverage in `handle.test.ts`. `memoryBytes(pointCount)` is the computed-memory formula: `qpos` 8 B/pt, `flags` and `ao` `ceil(N/4)×4` B, `normals` 4 B/pt, and the hash (`cellStart` T+1, `cellCursor` T, `blockSums` T/256, `sorted` N; 4 B each).
- `runAll` runs in the page: one `browser_evaluate` per dataset produces a whole row. There is no external polling while 160 MB streams (the Playwright tab crashes, and the console buffer caps around 184 entries), and there is no MCP round-trip inside a timed interval. The sequence is settle → frame → `orbit` → frame → EDL off/on → `renderGpuMs` → `compute` → lasso (vs `cpuLasso`) → 5 picks. `cpuBench()` and `verify()` take about 15 s each at 2M, so the runbook calls them in their own evaluates (`skipCpu: true`) to stay under the MCP timeout.

### `renderGpuMs` (`render/PostPass.tsx`)
- It waits one rAF, then `resolveTimestampsAsync(TimestampQuery.RENDER)`. three's `WebGPUTimestampQueryPool._resolveQueries` groups queries by their `:f<frame>` uid suffix and returns the total for the last frame id; that id is ticked by three's own internal animation loop, not by r3f's render calls, so the value covers whatever render-pass timestamps landed under the most recently ticked frame id, not necessarily exactly one r3f frame's passes.
- Measured: 6.95 / 25.49 / 52.82 ms (2M / 10M / 20M) against frames of 8.35 / 16.77 / 33.74 ms. At 10M and 20M the sum exceeds the frame time. The cause is not established. Two plausible, unverified causes: a pass's begin/end interval overlaps neighbouring work on the tile-based GPU, or — below 60 fps — three's frame id and r3f's renders drift, so one frame id can cover more than one frame's passes. So use it to compare runs, and do not add it to frame time.

### Measured (2026-09-25)
The rows are in the JSON (the README tables are generated from it). Against the earlier sections:

| quantity | phase 6 row | earlier | reading |
|---|---|---|---|
| 2M frame | 8.37 → 8.35 ms | 4.17 ms | display vsync (120 vs 240 Hz), not a regression |
| 20M frame, home pose (100 %) | 33.19 ms | 33.2–33.3 ms (phase 5) | same |
| 20M EDL off / on (100 %; 50 %) | 34.12 / 33.73; 16.72 / 16.09 ms | 33.7 / 33.0; 17.1 / 17.4 ms (phase 3) | still inside noise |
| 2M compute total | 81.85 ms | 80–83 ms | same |
| 20M hash (count + scan + scatter) | 4.92 ms (10M row: 12.52) | 9.05 ms | one sample each; scatter swings 2.2–9.8 ms |
| 20M ao | 570.88 ms (10M row: 583.01) | 685 ms | faster in both rows; cause unknown |
| 2M verify max | 32.27° at 6× | 81.23° at 3× | radius change, not a regression |
| 2M CPU hash | 26.8 ms | 17–19 ms | one sample |
| 20M lasso flags readback | 80.7 ms | 135–173 ms (phase 5) | not reproduced, cause unknown |
| 20M pick, wall | median 113 ms (21–122) | 37–146 ms, mean 96 | same queue-wait regime |

- A dev-server smoke row taken with other tabs open read 142 ms for the 2M compute total, against 81.85 ms in a clean browser. The runbook now closes every other tab first.
- The 2M `cpuBench`, `verify` and `rssDeltaKB` come from the first demo load of the session (viewport 1277×804). The rest of the row is from a re-run at 1277×860. None of those three depend on the viewport.

### Hosting (`vercel.json`, `vite.config.ts`)
- The standalone Vercel project is `point-cloud-editor`. `buildCommand` is `npm run build:vercel` (`data:demo` + `data:full` + `build`, so both datasets are fetched at build time), output `dist`. `base` is `/point-cloud/app/` in dev, preview and build alike.
- Vercel serves `dist/` at `/`, so a rewrite maps `/point-cloud/app/:path*` → `/:path*`. Responses under `/point-cloud/app/data/` carry `Cache-Control: public, max-age=31536000, immutable` and `Access-Control-Allow-Origin: https://lab.merttoka.com`.
- In the Lab repo, `vercel.json` routes a 308 from `/point-cloud/app` to `/point-cloud/app/`, then the proxy `/point-cloud/app/(.*)` → the project, both ahead of `{ "handle": "filesystem" }`. The `/point-cloud` page renders the Lab header and a full-height iframe (`?theme=` at mount, then `postMessage({ type: 'pcv-theme' })`, which `themeFromMessage` in `src/harness.ts` accepts from its own origin only). That commit is made but not pushed. The proxy gives the Vercel host same-origin trust on `lab.merttoka.com`, so the project must exist and be owned before the Lab push.
- `check_hosting.py --no-cors http://localhost:4173/point-cloud/app/data/demo/points.bin` (`vite preview`): `range 206` PASS, `content-range` PASS (`bytes 0-15/16000000`, 16 B body), `accept-ranges` PASS.
- Production, 2026-09-26, `…/data/full/points.bin` on `point-cloud-editor.vercel.app` and on `lab.merttoka.com` (through the proxy): both `range 206` PASS, `content-range` `bytes 0-15/160000000`, `accept-ranges: bytes`; the manifest carries `cache-control: public, max-age=31536000, immutable` and `access-control-allow-origin: https://lab.merttoka.com` on both origins; `/point-cloud/app` 308s to the slash form. One deploy fix was needed: the bare directory URL rewritten to `/` returned NOT_FOUND, so `vercel.json` now rewrites `/point-cloud/app` and `/point-cloud/app/` to `/index.html` explicitly and files through `:path+`.

### Media (`docs/media/`)
- `record(seconds)` records `canvas.captureStream(30)` with `MediaRecorder` (VP9) and downloads the result. The hero script (`scripts/bench.md` § Media) orbits, lassoes, splits and toggles EDL over 12 s: 4.28 MB raw at 1280×720, 30 fps.
- ffmpeg (`-an`) turns that into `hero.webm` (VP9 1.5 Mb/s, 1.97 MB) and `hero.mp4` (x264 CRF 23, 0.69 MB, Safari fallback).
- The PNGs (`overview`, `classification`, `normals-ao`, `lasso`, `split`) are `browser_take_screenshot` captures at 1280×720, DPR 1.
- The hero's scripted lasso selects about 96 % of the points, so the split shot is mostly one side. `split.png` is the clearer view.

## Layers (phase 7)

Spec: `docs/superpowers/specs/2026-09-26-phase-7-layers-design.md`. Plan and rulings: `docs/superpowers/plans/2026-09-26-phase-7-layers.md` § Rulings (numbers cited below). Every class the tile carries is a row; a segment is a named, exclusive group of points saved from the selection (≤ 255). Class and segment visibility are two masks read by the vertex stage, the select kernels and the CPU ops.

### Buffers and masks (`render/PointBuffers.ts`, `render/layerMasks.ts`)
`segIds` packs one u8 segment id per point four to a word, the same layout as `flags` (`ceil(N/4)×4` B, 20 MB at 20M; 0 = unsegmented). `segBytes = new Uint8Array(segIds.array.buffer)` is the CPU mirror and the source of truth; the GPU never writes it. `uploadSegRange(minIdx, maxIdx)` uploads one word-aligned range, like `uploadFlagsRange`. The masks live on `PointBuffers.masks` (ruling 1), so the material, the select pipeline, the editor and the CPU reference share one object: 9 `u32` words, word 0 the class mask (bit `min(cls, 31)`, so classes ≥ 31 share bit 31 — ruling 7), words 1–8 the segment mask (bit per id, bit 0 = unsegmented points). Bit set = visible; all start `0xffffffff`. Mutate with `setClassVisible` / `setSegmentVisible`, then `masks.upload()` writes the whole 36 B.

### Vertex stage (`render/pointMaterial.ts`)
`clsBit` and `segBit` are each 0 or 1 and multiply the size term: `sizeNode = sizePx × shown × float(clsBit × segBit)`, with `shown = 1 − step(0.5, fbyte & (HIDDEN|DELETED))`. A masked point collapses exactly like a hidden one, and the size term is multiplies only, so no branch holds the first read of `positionView` (the phase 0 rule); the WGSL dump shows it inlined into the clip-space line with every var it reads assigned outside a branch. The Segments colour mode is mode 3 of the `t` select (`t = segId / 255`) over a 256×1 sRGB `DataTexture` LUT (`LutKind 'segments'`), the same `texture()` path as the class LUT, in place of the spec's packed-colour storage buffer (ruling 2): no extra storage read, and the sRGB decode comes from the texture format. Entry 0 is grey `#8a8a8a` and never changes; `setSegmentColor(id, hex)` writes one texel and sets `needsUpdate`.

Observed finding (Task 4): the material's original class read, `packed.shiftRight(8)` chained onto `packed = w.y.shiftRight(16)`, rendered class colour mode as one flat grey and never gated the class mask bit on this machine (three 0.186.0, Chrome, WebGPU). A controlled fresh-reload test reproduced it. The single shift `w.y.shiftRight(24)` is arithmetically identical and fixed the colour mode; the flat grey was the same codegen fault as the mask bug below, seen through the colour chain.

**Fixed 2026-09-30 (`e561242`) — the mask read the colour chain's branch-local vars.** The colour-mode `select()` (`mode == 1/2/3`) is the first use of `cls` and of the segment-id byte, so the builder assigned them inside those branches (WGSL dump: `nodeVar5` under `mode == 2`, `nodeVar7` under `mode == 3`) while the size term — straight-line code after the branch — read them for the mask bits. Outside the matching colour mode both read 0, so every point took class 0's / segment 0's bit: hiding a class did nothing, hiding class 0 or soloing any layer blanked the view, and class masks looked correct in class colour mode only (which is why Task 4 recorded them working and Task 8 did not). `minU(cls, 31)` was never at fault — it emits `min( …, 31u )` correctly. The mask now reads its own class byte (`qposNode.element(gi).y >> 24 & 0xff`) and its own segment id, both inlined into the size term; the colour chain keeps its branch-local vars. `fbyte` was unaffected because its first use is a straight-line varying. Verified at 2M in **height** colour mode: hide every class → empty canvas, hide class 6 → buildings gone, solo class 6 → buildings only (`.playwright-mcp/p7-fix-*.png`). Guard: `__pcv.shaderWgsl()` + the mask codegen check in `scripts/bench.md`.

### Kernels (`compute/wgsl/select.ts`, `bench/cpuReference.ts`)
`pcvLayerOk(masks, segIds, w1, i)` joins the visibility guard of `pcvPickDepthBits` (pick) and `lassoSelect`: class bit `min((w1 >> 24) & 0xff, 31)` of `masks[0]` and bit `seg & 31` of `masks[1 + seg >> 5]`. Both buffers are bound once when the pipeline is built; a mask change is an upload, not a rebind. The CPU reference's `visible(i)` adds the same rule through `isVisible` (`render/layerMasks.ts`). Bench-only `api.selectionClasses()` counts the selection per class (ruling 8).

### Editor (`edit/editor.ts`, `edit/layers.ts`)
`maskVis()` returns the identity predicate `ALL` while every mask word is `0xffffffff`, else `layerOk(i)`. The subject ops (`isolate`, `hide`, `del`, `split`, segment claim) take it, so a selected point in a hidden layer is not a subject (ruling 6) and unmasked ops keep phase 5's cost. `refresh()` recounts segments (`countSegments`, one pass over `segBytes` + flags, only while segments exist) instead of decrementing inside `del` (ruling 3): count = points carrying the id that are not `DELETED`, so undo/redo of a delete and a re-claim by a newer segment stay correct. Class counts are computed once before `ready` and never change. Undo boundaries: `selectLayer` goes through the ring as a whole-buffer push (a fully masked layer is a no-op with no entry — ruling 11); segment save / delete / rename / recolour and visibility (`setLayerVisible`, `soloLayer`, `showAllLayers`) are outside it. Save, delete and `selectLayer` need `ready()` because they write the byte mirrors; rename, recolour and visibility work any time the buffers exist (ruling 5). `saveSegment` takes the lowest free id, and a reused id starts visible. `deleteSegment` returns its points to id 0 and makes bit 0 visible again, so freed points stay on screen after a segment solo.

### Export / import (`edit/export.ts`, `loader/manifest.ts`, `loader/useLoader.ts`)
Export adds `segments.bin` (one byte per point, the compacted order of `points.bin`) and two optional manifest fields, `segments` (`{ id, name, color }[]`, every row including count-0 ones — ruling 10) and `segmentsFile`. A plain export has neither key (the phase 5 layout, unchanged); `segments.bin` is stored at level 0 like `points.bin`. `validateManifest` checks both fields when present. On load, `useLoader`'s `finish()` counts classes, fetches `segmentsFile`, checks the length equals `pointCount`, and runs `applySegmentBytes` (copies the bytes into the mirror, drops ids missing from the table with one warning) before it sets `ready` (ruling 4), so `loadMs` includes both. A missing or short `segments.bin` logs `console.warn` and the dataset opens with `segments: []`.

### UI (`ui/LayersPanel.tsx`, `PointCloudViewer.module.css`)
The Panel and the Layers card share a right-hand column (`.side`: absolute, `top/right/bottom: 8px`, `overflow-y: auto`) that scrolls on its own (ruling 9). The column is `pointer-events: none` and its cards `auto`, so the canvas under the empty part still picks. Rows, eye and footer buttons `preventDefault` on mousedown, so the viewer root keeps focus. The name and colour inputs take focus normally, and the root's `INPUT`/`SELECT` guard in `onKeyDown` stops `Delete` or letters typed there from firing ops (checked: `Delete` in the name input leaves `deleted` at 0). Row click selects (`⇧` add, `⌥` subtract), double-click solos, eye toggles; a segment solo leaves classes visible and hides unsegmented points. Two open edges from the final review: the column's own scrollbar cannot be dragged (the column is `pointer-events: none`; wheel and overlay scrollbars work), and after a segment solo only "Show all layers" (or the toolbar's Show all / `U`) brings the unsegmented points back, because they have no row; `layers.masked`, written where the editor uploads the mask words, is how the toolbar knows. At 1277×804 the toolbar (x 8–943) and the column (x 1025–1269, scrolling 1,144 px of content in 788) no longer overlap (`p7-t8-1277x804-column.png`). That held only while the toolbar's text was short: the bar is now bounded by `max-width: calc(100% - var(--pcv-side-w) - 24px)` (`--pcv-side-w` is the column width, set on the root) and wraps beside the column, and the HUD takes the same bound. Bar right edge / column left edge with a selection, a lasso and a pick on screen: 778 / 1188 at 1440×900, 764 / 772 at 1024×768, 540 / 548 at 800×600, 400 / 408 at 660×500.

Compact viewer: a `ResizeObserver` on the root sets `data-compact` when it is under `COMPACT` (640 × 480 px, either side; the root, not the window, so a small embed counts). Then the column is `hidden` behind a Settings toggle (top-right, `cardsOpen`, closed by default) and opens from `top: 44px` to `bottom: 60px`, and the toolbar is one `nowrap` row spanning the width, scrolling sideways; an error message and a live Show all (`data-attention`) are ordered to the row's start, where they can't be scrolled out of sight. Checked in WebKit iPhone 14 emulation, portrait 390×664 → landscape 750×340 → portrait: canvas uncovered each way, cards open and close; 1280×800 unchanged.

### Measured
Rows: `docs/bench/2026-09-26-phase-7.json` (re-measured 2026-09-30 after the mask fix; the superseded dev-server rows are kept as `void-*`). Chrome 153 via Playwright MCP, **`vite preview`** on 4173 — the server phase 6 used, so the 20M frame compares directly — 1277×860, DPR 1, 2 px, 240 Hz display this session, one tab, console 0 errors. The Task 8 evaluate: settle → `frameAll` → hide every class but 6 → `frameBuildingOnly` → 30–70 % lasso vs `cpuLasso` → `saveSegment` → Segments mode → segment solo → show all → `selectLayer(class 2)` → undo → `deleteSegment`.

| | 2M | 20M |
|---|---|---|
| load ms | 289 | 350 |
| frame ms: all / building-only / Segments mode (building-only) / segment solo | 4.17 / 4.19 / 4.18 / 4.10 | 32.75 / 24.13 / 23.15 / 19.13 |
| lasso 30–70 %, building-only: gpu / readback / selected vs `cpuLasso` | 0.13 / 3.7 ms / 805,679 = 805,679 | 1.11 / 101.4 ms / 8,058,742 vs 8,058,747 |
| lasso 25–75 %, no masks | — | 19,143,782 = 19,143,782 |
| `selectLayer` (class 2) / `saveSegment` / `deleteSegment` / `undo` ms | 25.9 / 22.9 / 6.3 / 9.4 | 174.5 / 212.3 / 47.5 / 80.2 |
| `selectionClasses()` under building-only masks | `{"6": 805,679}` | `{"6": 8,058,742}` |

20M frame against phase 6 (33.19 ms, same server): **32.75 ms all-visible**, so the layers code costs no measurable frame time. Masking is free to draw and cheaper to fill — building-only takes 20M to **24.13 ms** and a segment solo (8.06M visible) to 19.13 ms, with `draws` fixed at 257: masked points collapse to zero-size quads, they are not culled. All four 2M states sit on the 4.17 ms vsync floor. The 30–70 % lasso differs from `cpuLasso` by 5 points (3×10⁻⁷) with masks on **and** off, and by none at 25–75 %: f32-vs-f64 ties on the polygon edge, inherited from phase 5's projection, not the masks.

2M, earlier tasks (dev server, 1277×860):
- Task 5, building-only masks, 30–70 % lasso: 805,679 selected = `cpuLasso`, `selectionClasses()` keys `["6"]`. All layers visible: 1,676,881 = `cpuLasso` across 6 classes.
- Task 6: two segments (10,392 and 377,707 points) round-trip export → re-open with identical counts and colours; `segments.bin` = `pointCount` bytes; a plain export has neither optional key. A missing `segments.bin` opens with `segments: []` and one console warning. The vite dev server answers 200 + `index.html` for a missing file, so the warning reads "745 bytes for 2000000 points" (caught by the length guard); production answers 404, same path.
- Class counts. Demo: 1: 260,748 · 2: 469,916 · 3: 3,958 · 5: 303,220 · 6: 951,068 · 7: 11,090. Full: 1: 2,612,297 · 2: 4,690,990 · 3: 39,768 · 5: 3,031,959 · 6: 9,513,799 · 7: 111,187 (sum 20,000,000).

Screenshots (`.playwright-mcp/`, 2M): `f1-original-classmode-before.png` / `f1-original-hide-class6.png` (the chained-shift finding) and `f1-fixed-classmode-before.png` / `f1-fixed-hide-class6.png`, `f2-hide-class2-classmode.png`, `p7-hide-ground.png`, `p7-segments-mode.png`, `p7-solo.png`, `p7-lasso-building-only.png`, `p7-reopen-segments.png`, `p7-layers-select-building.png`, `p7-layers-solo.png`; Task 8: `p7-t8-2m-hide-class0.png`, `p7-t8-2m-hide-class6.png`, `p7-t8-2m-hide-class6-d31ca28.png`, `p7-t8-20m-hide-class0.png`, `p7-t8-20m-building-only-mask.png`, `p7-t8-20m-classmode.png`, `p7-t8-1277x804-column.png`; `docs/media/layers.png` (1280×720, two segments, Segments colour mode).

## Local files (phase 8)

Spec: `docs/superpowers/specs/2026-12-09-phase-8-upload-design.md` (amendment A14). A file the user opens is turned, in a worker in the page, into the app's own format (`manifest` + packed words, optional segment bytes) and handed to the unchanged loader. Nothing is uploaded. No new dependency: `fflate` reads the zip, everything else is hand-written.

```
 drop / Open / O ─► useImport ─► import.worker.ts ─► importFile(file, name)
                                                       sniff (magic bytes, then extension)
                     ┌─────────────────────────────────┼──────────────────────────┐
                  readZip                     readLas · readPly · readXyz      .laz → refused
              (export.zip → words)        File.slice blocks → ColumnWriter
                     │                                 │  (typed columns, reservoir cap 20M)
                  rechunk                        buildDataset   (port of preprocess.py's tail)
                     └───────────────┬─────────────────┘
                     LocalDataset { manifest, points: Blob, segments, notes }
                                     ▼
              useLoader(local ?? manifestUrl) ─► loader.worker (blobFetch → whole-file path) ─► PointBuffers
```

### Parsers (`import/las.ts`, `ply.ts`, `xyz.ts`, `units.ts`)
Each is a `Parser`: it reads the file in 8 MB `Blob.slice` blocks and pushes points into a `ColumnWriter`, so a file is never held whole. LAS 1.2–1.4, point formats 0–10, uncompressed: header offsets and record layouts were checked field by field against laspy 2.7; the point count is the 1.4 u64 unless it is 0; formats 0–5 mask the class to 5 bits; EVLRs after the points are never read as records; the GeoKey count comes from the record length (laspy writes 0 in the directory header for hand-set keys). `units.ts` ports `preprocess.py`'s unit logic (WKT wins over GeoKeys, z inherits the horizontal unit); the one difference is a file with no unit, which Python refuses and the browser takes as metres with a note. PLY: ASCII and binary, either byte order, any property order, lists skipped; x/y/z required, `intensity` / `scalar_Intensity` or colour luma, `classification` / `class` / `label`. Text: `.xyz` / `.csv` / `.txt` / `.pts`, delimiter and header detected from the first data line, a PTS count line skipped, more than half malformed lines in the first 1,000 is a refusal. A declared point count never sizes an allocation on its own; it is clamped to what the file's bytes can hold.

### Columns and the tail (`import/columns.ts`, `build.ts`, `chunks.ts`, `math.ts`)
`ColumnWriter` holds `x y z intensity class` as typed columns. LAS coordinates stay the file's raw i32 with the header's scale and offset; PLY and text become f32 relative to the first point (the origin is kept in f64). Past 20M points it switches to reservoir sampling (Algorithm R, seeded), so the result is a uniform sample whatever the file's order, in one pass. `buildDataset` is the port of `preprocess.py` after its read: metres as `(col·scale + offset)·unit` in f64 (the same expression laspy + numpy evaluate, which is what makes the goldens exact), bounds, half-even `rint` quantisation to u16, p1–p99 intensity with numpy's linear percentile, cell keys, a counting sort into chunks and a seeded Fisher–Yates inside each chunk. The shuffle is required, not cosmetic: budget draws a prefix of every chunk, so a chunk in scan order would thin from one edge.
The chunk grid is adaptive: `g = clamp(round(√(N / 8000)), 1, 16)` cells per side over the larger xy span, so a 60k file gets 9 draws and anything from 2M up gets at most 256. The fixed 64 m cell of `preprocess.py` is a parameter kept for the parity tests; it would give a 1-unit PLY one chunk and a 10 km strip thousands.

### Export zips (`import/zip.ts`)
`readZip` takes the archive Export writes: the shallowest `manifest.json`, then `points.bin` and the optional `segments.bin` by the names the manifest gives, looked up inside the archive only. It is untrusted input: the manifest goes through `validateManifest`, 0 or more than 20M points is refused, and each entry's declared size is compared with `pointCount` before it is inflated. Export writes one chunk in source order, so `rechunk` regrids it (same adaptive grid over the points' own extent, same shuffle) and carries the segment bytes through the same permutation. A zip whose `segments.bin` is missing opens without segments, with a note.

### Loader and swap (`loader/fetchChunks.ts`, `loader/useLoader.ts`, `render/Scene.tsx`)
The loader worker's `start` message takes an optional `blob`; `blobFetch(blob)` answers every request with it, which lands in `fetchAll`'s existing "200 without `Content-Range`" branch, so chunk order, camera priority and upload are the code the network path already tests. `useLoader` takes `string | LocalDataset`. A change of source runs `datasetReset`: status, counts, undo, layers, bench and compute state go back to their defaults, shading returns to flat (normals are gone) and the segments colour mode falls back to height. Segment bytes for a local dataset come from memory through the same `applySegmentBytes` path as a fetched `segments.bin`.
Finding: with the dataset children updated in place, a swap took 16 s for a 60k file and crashed the tab from the 2M demo. The dev build of the reconciler bundled in r3f logs every changed prop of an updated component to the browser's performance track (`performance.measure` per key), and `buffers` carries typed arrays with millions of keys. Keying the dataset children per dataset (`Loaded.id`, minted by the loader) makes the swap a remount: 150–500 ms. That logging is development-build code; the remount is kept for every build because it is also the simpler contract (no effect has to handle "same component, different dataset"), and the production build was run through the same open / swap / Close flow in Chrome and WebKit.

### UI (`PointCloudViewer.tsx`, `ui/Overlays.tsx`, `ui/Panel.tsx`, `ui/Toolbar.tsx`, `ui/keys.ts`)
Three ways in: drop a file on the viewer, the toolbar's Open, or `O` (a hidden `<input type="file">`; focus returns to the viewer root so keys keep working). Drag events are handled on the root only and only for file drags. One import runs at a time; opening another file terminates the running worker. The panel shows "Local file · Close" and the import's notes (unit conversion, subsampling, missing intensity) under the name; Close returns to `manifestUrl`. A refused file leaves the open dataset untouched and shows the reason with Dismiss. The page bundle imports only `import/types.ts`; the parsers live in the worker chunk.

### Tests
`import/*.test.ts`, 87 tests: `math` against numpy values, the writer's cap and reservoir, chunk grid and order, each parser with block boundaries forced inside small files, zip refusals, `sniff`. Four LAS goldens (`import/fixtures/`, 242 kB, written by `tools/make_import_fixtures.py` with laspy and the real `preprocess.py`: plain 1.2, GeoKeys with ftUS, 1.4 WKT in ftUS, 1.4 format 7 with extra bytes) are compared with the TypeScript result on point count, bounds (exact f64), class map, CRS, the chunk list and every chunk's records as a sorted multiset. All four match with no tolerance. EVLRs, truncated files, the 1.4 count fields and the LAZ refusals are covered by synthetic headers built in `las.test.ts`.

### Measured (2026-12-09, M4 Max, DPR 1; file chosen → `ready`)

| File | Points | Chrome 159, dev server | Chrome 159, `vite preview` | WebKit 27.2, `vite preview` |
|---|---|---|---|---|
| `export.zip` (17.8 MB, 1 segment) | 1,978,986 → 255 chunks | 341 ms | 395 ms | 217 ms |
| LAS 1.2, ftUS WKT (15 MB) | 500,000 → 64 chunks | 264 ms | 97 ms | 160 ms |
| LAS 1.2 (84 MB) | 3,000,000 → 256 chunks | 600 ms | not run | not run |
| LAS 1.2 (500 MB) | 25,000,000 → 20,000,000 kept | 3.6 s | not run | not run |
| PLY binary (4.5 MB, ±0.4 units) | 300,000 → 34 chunks | 215 ms | 109 ms | 115 ms |
| CSV (2.1 MB) | 60,000 → 9 chunks | 139 ms | 55 ms | 64 ms |

- Parse alone, node: LAS 13–15 ns/point (4M points in 52–62 ms); binary PLY 3M points in 0.43 s, ASCII 1.1 s; text 5.7M lines/s whitespace, 4.0M lines/s CSV.
- The 0.8-unit PLY lassoes (102,206 points) and builds normals + AO (radius 0.009): nothing in the viewer assumes metres-scale extents.
- Re-opened export at budget 50 % thins evenly (the re-chunk); its segment comes back with its count (1,009,358), and undo depth is 0.
- Firefox (headless, Playwright `moz-firefox`) has no WebGPU adapter, on `main` as well; not a phase 8 change.
- Bundle: page chunk 1,912.15 kB (533.09 kB gzip), `loader.worker` 16.75 kB, `import.worker` 28.03 kB.

### Memory
Measured by alternating the 20M-capped LAS and the 60k CSV in one page of the production build (`vite preview`, Chrome 159, forced GC before each sample; main-thread JS heap / GPU process footprint):

| | demo (2M) | 20M loaded | 60k loaded (after a 20M) |
|---|---|---|---|
| before the fix, cycles 2–10 | 54 MB / 784 MB | 765 MB / 1.88–2.50 GB | 649 MB / 1.41–2.03 GB |
| after, 9 cycles over two runs | 54 MB / 788–797 MB | 429–431 MB / 1.56–2.32 GB | 15–16 MB / 0.81–1.55 GB |

The first measurement showed two swapped-out 20M datasets (about 300 MB of CPU arrays each) staying alive. A heap snapshot (unminified build, shortest retainer path from the GC roots to every array over 4 MB) found four references, all closures, none of them a cache:

1. `close`, handed to the panel, was created in the viewer's render scope. Every closure made in one call shares a context, so it held that render's `loaded`: the dataset being replaced. Now `useImport` owns the opened dataset and `close`.
2. The cleanup of `useLoader`'s open effect (`cancelled = true`) lives until the source next changes and was created in the render where it changed, again holding the previous `loaded`. The open step is now the module function `openSource`.
3. r3f keeps the first render's `children` of `<Canvas>` for the life of the canvas, and they carried `buffers` as props: the first dataset was never collected. The per-dataset children are now one `DatasetScene` that takes the dataset from a ref, once, at mount. (Context was tried first: r3f re-creates the provider inside the canvas, and the outgoing subtree re-rendered against the new value, which is the 18 s dev-build update the key exists to avoid. Reading the ref on every render had the same effect, since the canvas is a separate React root.)
4. r3f's store is a zustand store, whose `getInitialState` keeps the first `internal` object and with it the first list of `useFrame` subscribers, including the first dataset's camera feed and its closure over `handle`. The feed is now `CameraFeed`, mounted once outside the per-dataset children; nothing per-dataset subscribes to frames.

After the four, the heap with the 60k file open is below the demo's. The GPU footprint moves in a band without a trend; it is released by the browser when the attributes are collected, not by a call (`PointBuffers.dispose()` only emits node events; three 0.186 has no public call that destroys a standalone storage attribute). The dev server was not re-measured.

## Viewer (phase 2)

Machine: Apple M4 Max, macOS 25.6.0, Chromium (Playwright MCP), Vite dev server on `localhost:5173`. Demo manifest: 2,000,000 pts / 256 chunks, 16 MB `points.bin`. Full manifest: 20,000,000 pts / 256 chunks, 160 MB `points.bin` (`npm run data:full`; already present for this task, 160,000,000-byte `points.bin` verified via `ls -l`).

### Loader (`src/viewer/loader/`)

`useLoader` fetches the manifest on the main thread, allocates `PointBuffers`/`PointMaterialHandle` sized to `manifest.pointCount`, then spawns `loader.worker.ts` (a module `Worker`) and posts a `start` message carrying `binUrl`, the per-chunk `ChunkRef[]` (centred `centre` for distance sort), and a seeded initial camera `pos` — `homePose(manifest).pos` (exported from `Scene.tsx`: `normalize(1, -1, 0.8)` times the fit distance for the 50° home fov), the same pose `CameraRig.fit` frames the dataset from — so `ChunkQueue.pop()` is sorted for that camera from chunk 1 instead of defaulting to `[0, 0, 0]`. First 5 chunk indices **before** seeding (default cam `[0,0,0]`, nearest to bounds centre, Task 5): `119, 135, 151, 118, 120`. After seeding — demo (2M): `15, 14, 31, 30, 13`; full (20M): `13, 12, 15, 14, 31`. Both land in the large-x/small-y corner of the bounds (chunk centres x≈491,860–491,980 of a 491,000–492,000 range, y≈5,458,032–5,458,096 of a 5,458,000–5,459,000 range) — matches the seeded camera direction `(1, -1, 0.8)`. The worker also accepts throttled `camera` messages (re-sorts the queue) and `dispose` (aborts in-flight fetches).

Inside the worker, `fetchAll` (`fetchChunks.ts`) fetches the first chunk alone to decide the mode: a `206` + `Content-Range` response means Range is supported, and its `response.url` (post-redirect — e.g. past a GitHub Release `302`) is reused as the base URL for every subsequent chunk request instead of `binUrl`, skipping the redirect hop per chunk; if a request against that reused URL later fails (e.g. a time-limited signed asset URL expiring), the loader retries once against the original `binUrl` before giving up. A `200` without `Content-Range` means Range isn't supported: the loader fetches the whole file once and slices every remaining chunk out of it locally, rather than re-fetching per chunk. Once the first chunk resolves the mode, a pool of `concurrency` (default 4) workers drains the priority queue; each chunk's `ArrayBuffer` transfers back to the main thread (`postMessage(..., [words.buffer])`, zero-copy).

Load timing (Task 5, demo 2M/256 chunks, warm local dev server on `localhost`): first non-zero `loaded` at **135 ms** (sample `1,362,301/2,000,000`; acceptance < 1 s), full `loaded 2,000,000/2,000,000` at **363 ms** (< 400 ms; acceptance < 3 s) — full demo load finishes well under half a second on localhost.

### Buffers and upload path (`render/PointBuffers.ts`)

One global `qpos` `StorageBufferAttribute` (`Uint32Array`, N×2 words) and one `flags` `StorageBufferAttribute` (`ceil(N/4)` words), allocated once at manifest load — not one attribute per chunk (spec A3). `uploadRange(offset, words)` does `qpos.array.set(words, offset*2)` then `qpos.addUpdateRange(offset*2, words.length)` + `needsUpdate = true`: a true partial-range copy, not a full-buffer re-upload (confirmed below). The main-thread `Uint32Array` backing `qpos` is the only persistent CPU copy of point data (spec A6); the loader worker keeps nothing once a chunk's buffer transfers out.

- **Per-chunk CPU upload cost** (the `array.set` + `addUpdateRange` call only, not the GPU upload which three does lazily on the next render; measured via dev-only `window.__pcvUploadMs`, read with `browser_evaluate`):
  - 2M (256 chunks, ~7.8k pts/chunk): n=256, median 0.000 ms, max 0.100 ms.
  - 20M (256 chunks, ~78k pts/chunk): n=256, median 0.000 ms, max 0.200 ms.
  - Sub-millisecond at both scales, scaling with per-chunk byte size rather than total buffer size — confirms `uploadRange` does a true partial-range copy, not a full-buffer `.set()`.
- **One-time first-upload frame**: the first `needsUpdate` after data starts arriving still pays one single large frame (upload + pipeline/bind-group creation, not per-chunk cost) — **216 ms** at 2M, **187 ms** at 20M; every later per-chunk upload folds into ordinary partial-range writes with no separate frame-time spike (a full-buffer 16 MB/160 MB re-upload per chunk would instead show ~256 repeated multi-ms spikes, not one).

### Material (`render/pointMaterial.ts`)

One shared `PointsNodeMaterial` across every chunk sprite. Global point index = `userData('chunkBase').add(instanceIndex)`, computed once per vertex; `qposNode.element(gi)` and `flagsNode.element(gi >> 2)` are **storage-buffer reads done in the vertex stage** (not compute) — bit-unpacked the same way compute would (`x/y/z` from `qpos`, `intensity`/`class` from its high word, hidden/deleted flag byte from `flags`). Colour `t` (chosen per `colorMode`: height/intensity/class) is derived from those same vertex-stage reads and wrapped in `vertexStage(t)` before the LUT `texture()` lookup — `vertexStage` pins the storage reads (and the value derived from them) to the vertex stage so the colour node evaluates once per vertex, not per fragment. `sizeNode = sizePx × shown` (a `select` until phase 7, see § Layers): hidden/deleted points (`FLAG_HIDDEN|FLAG_DELETED`) get size 0, collapsing the sprite quad to zero fragments (spec A8) rather than relying on off-screen translation, which isn't a reliable hide at f32 clip precision. LUT textures (`render/colormaps.ts`) are `DataTexture`s with `colorSpace = SRGBColorSpace` — values are authored as sRGB bytes and decoded on sample. The turbo polynomial's blue-channel `TB2` coefficient was corrected from `41.04993063` to `27.34824973` (commit `90c3934`) — the original value produced a wrong blue curve, caught by the colormap test threshold.

### Chunk sprites (`render/ChunkSprites.tsx`)

One `THREE.Sprite` per chunk, all sharing the one `PointsNodeMaterial`, but each gets its **own** `PlaneGeometry` purely to carry a manually-set `boundingBox`/`boundingSphere` from that chunk's manifest AABB (three can't derive point-cloud bounds itself). `Sprite.intersectsFrustum` is overridden to `frustum.intersectsObject(sprite)` — stock `Sprite` culling (`frustum.intersectsSprite`) checks a unit sphere at the object origin and ignores geometry bounds entirely (phase 0 finding: an off-screen chunk still drew `tris 1` instead of culling). Each sprite's instance `count = buffers.loaded[i] ? Math.ceil(c.count × budget) : 0` — 0 until that chunk's data has uploaded, otherwise the point-budget slider's fraction of the chunk's point count, written straight onto the sprites from a `store.subscribe` callback (registered in a `useEffect`, early-outs unless `budget` or `loaded` changed) so a chunk is visible in the frame it lands without a React render per chunk (draw call count stays fixed; only instance count changes with budget).

- **`userData('chunkBase')`**: worked. HUD shows `tris 4000001` at 2M (`2 × 2,000,000 + 1`) and `tris 40000001` at 20M (`2 × 20,000,000 + 1`) with the one shared `PointsNodeMaterial`, confirming the per-object `userData('chunkBase')` correctly offsets `instanceIndex` into the shared storage buffer per chunk (Task 5) — shipped with no per-chunk-material fallback needed.
- **Draw calls at 100 % budget**: 257 at both 2M and 20M (256 chunk sprites + 1 renderer output blit).

### Store (`state/store.ts`)

Hand-rolled `createStore`/`useSyncExternalStore` store (no zustand, spec A7) — a plain object plus a `Set` of subscriber callbacks. `PointCloudViewer` creates **one store per viewer instance** via `useMemo` and provides it through `StoreContext`, so multiple viewers can coexist on a page without sharing state; `useViewerStore()` / `useStore(selector)` read it from inside that provider.

### Theming (`theme/tokens.module.css`)

`--pcv-*` custom properties on the viewer's root element consume Lab's own tokens (`--bg`, `--text-primary`, `--accent`, …) when embedded, falling back to a standalone dark palette when those aren't defined; a `[data-theme="light"]` block on the same root overrides the light variant. The viewer never reads Lab's token names directly, only its own `--pcv-*` layer, keeping it copy-paste embeddable per spec.

### Keys

Keyboard shortcuts (`F` refit, `H` toggle HUD, `\` held = key list, `Space` held = orbit while in the lasso tool) are bound via `onKeyDown`/`onKeyUp` on the viewer's root `<div tabIndex={0}>` only — nothing attached to `window`/`document` — so they're focus-scoped and never hijack the host page. The key list (`ui/Overlays.tsx`, `KEYS` table) is local React state, cleared on `keyup` and root `blur`; the same file's `LoadingOverlay` is a centred card (name, bar, `% · pts · chunks`) mounted while `status !== 'ready'` and no error is set.

### GPU lifetime

`PointBuffers.dispose()` calls only `qposNode.dispose()`/`flagsNode.dispose()`, which each dispatch a `'dispose'` event — they do **not** free the underlying GPU buffers themselves. r3f 9.7's `unmountComponentAtNode` never calls `gl.dispose()` on a `WebGPURenderer`: it only calls `renderLists?.dispose`/`forceContextLoss?.()`, and neither exists on that renderer, so `<Canvas>` unmount does **not** dispose the renderer. In practice the GPU buffers (`N×8` + `ceil(N/4)×4` B) and the renderer itself live until the page unloads — a known limitation. Since phase 8 a dataset swap inside one mount drops the old `PointBuffers` (CPU arrays and, through the renderer's WeakMap, their `GPUBuffer`s) to the garbage collector; the renderer is reused. Matters for embedders that mount/unmount `PointCloudViewer` repeatedly: today that leaks a renderer and buffer set per mount.

### Memory (20M)

| | GPU | CPU |
|---|---|---|
| positions (`qpos`) | 160 MB (`N×8` B) | 160 MB (main-thread `Uint32Array`, spec A6) |
| flags | 20 MB (`ceil(N/4)×4` B) | 20 MB (main-thread `Uint32Array` mirror) |
| normals (Phase 4, at load) | 80 MB (`N×4` B, oct u16×2) | 80 MB (zero-filled `Uint32Array` backing the attribute) |
| ao (Phase 4, at load) | 20 MB (`ceil(N/4)×4` B) | 20 MB |
| hash (Phase 4, at first build) | 113.6 MB (`cellStart` 16.8 + `cellCursor` 16.8 + `blockSums` 0.07 + `sorted` 80) | same (attribute backing arrays) |
| `pick` (Phase 5) | 8 B (`atomic<u32>[2]`: depth bits, index) | 8 B |
| `polygon` (Phase 5) | 2 KB (`vec2<f32>[256]`) | 2 KB |
| `chunkTable` (Phase 5) | 2 KB (`vec2<u32>[256]`: offset, visible end) | 2 KB |
| `segIds` (Phase 7) | 20 MB (`ceil(N/4)×4` B, u8 segment id per point) | 20 MB (`segBytes` mirror, same buffer) |
| layer masks (Phase 7) | 36 B (`u32[9]`) | 36 B |
| undo ring (Phase 5) | — | ≤ 256 MB (30 commands; a whole-buffer edit saves N = 20 MB) |

Computed storage total after a 20M build ≈ 394 MB, ≈ 414 MB with phase 7's `segIds`. No other persistent per-point CPU copy: the loader worker transfers each chunk's buffer out and keeps nothing (the CPU bench's subsample copy lives only for the run).

### Type deviations

- `userData('chunkBase', 'uint') as unknown as Node<'uint'>` in `pointMaterial.ts` (carried from Task 4) — `@types/three` declares `userData()`'s return as `UserDataNode` (`Node<unknown>`), and the TSL `Node<T>` alias intersects to `{}` for arithmetic ops when `T` is `unknown`, hiding `.add`. The runtime object is proxy-wrapped with the operator regardless of the declared type, so the cast is purely to satisfy `tsc`; no runtime behaviour change.

### Frame timing, streaming vs settled (Task 6)

- **HUD frame ms, streaming vs settled** (rAF-timestamped trace from navigation, 1.5 s window):
  - 2M: ~19 frames at 3–5 ms (pre-data / empty scene) → one 37.9 ms warm-up frame → **one 216.5 ms outlier frame** → one 21.3 ms tail frame → steady 3.1–5.3 ms for the remaining ~280 frames (240 Hz rAF cap). A separate 200 ms-interval `__pcvUploadMs`-adjacent poll over 4 s post-load held flat at 4.08–4.18 ms. Whole demo load (256 chunks, 2M pts) finishes in well under 200 ms on localhost, so "streaming" and "first upload" are effectively the same few frames.
  - 20M: ~10 frames at 4–5 ms (pre-data) → 33.3 ms, **187.4 ms outlier frame**, 96 ms, 12.5 ms → steady ~29–34 ms/frame thereafter. `budget` hit 100 % at t≈385 ms into the run; a 250 ms-interval poll for ~2 s after that stayed in the same 29–34 ms band (GPU render cost at 20M pts / 40M tris, not upload cost — no further spikes).
  - Conclusion: the first `needsUpdate` pays one single-frame cost (≈190–220 ms depending on scale, evidently upload + pipeline/bind-group creation); every subsequent per-chunk upload is folded into ordinary partial-range writes and produces no separate frame-time spike. This matches "partial upload", not a 16 MB/160 MB full-buffer re-upload per chunk (which would show ~256 repeated multi-ms+ spikes, not one).
  - Both sets load fast enough on localhost (dev server, no real network latency) that a distinct "mid-stream" HUD-ms plateau, separate from settled state, could not be resolved by 200 ms-interval polling alone — only the rAF per-frame trace isolated the single long frame.
- **Concern**: driving the 20M/160 MB load through repeated `page.evaluate` round trips (one per ~200 ms sample, ~60 calls) crashed the Playwright browser tab once (`Error: Target crashed`); switching to a single in-page polling/rAF loop that returns one aggregated result on completion avoided it. Worth keeping in mind for any fuller full-set instrumentation in later tasks.

### Browser verification (Task 8)

Same machine/session as above, `phase-2-viewer` branch. Colour-mode/colormap selects and range inputs driven via native-setter + `dispatchEvent` (React-controlled inputs ignore plain `.value =`).

**Screenshots** (`.playwright-mcp/`, gitignored):
- `p2-t8-class.png` — 2M, Classification mode: buildings amber/orange, streets grey, small vegetation patches green, ground foreground brownish-tan, a few magenta specks (another class).
- `p2-t8-intensity.png` — 2M, Intensity mode, Viridis: purple→teal→yellow by return strength; the ferris wheel (high-reflectivity metal) glows bright yellow-green against a mostly purple/teal scene.
- `p2-t8-turbo.png` — 2M, Height mode, Turbo colormap: blue at ground level rising to green at building tops.
- `p2-t8-grayscale.png` — 2M, Height mode, Grayscale colormap: dark-to-light by elevation, building tops brightest.
- `p2-t8-size6.png` — 2M, point size 6px, budget 100%: visibly larger, blobbier dots vs. the 2px baseline (ferris wheel reads as rounded blobs, not fine dots).
- `p2-t8-light.png` — `theme="light"` (temporary `App.tsx` edit, reverted after): white page background, light panel card, dark panel/HUD text.
- `p2-t8-dark.png` — theme reverted to default: dark background/card/light text restored, confirming a clean HMR revert (no reload, HUD state preserved throughout).
- `p2-t8-full-100.png` — full set (20M), budget 100%, size 2: denser point coverage than the 2M demo at the same view, renders correctly.
- Diagnostic (see bug below): `p2-t8-initial-check.png`, `p2-t8-resize-check.png`, `p2-t8-fresh-nav-1280.png`.

**HUD numbers** (`ms fps draws tris loaded budget`, all 2M unless noted):
| Config | HUD |
|---|---|
| Height/Viridis baseline (100%, size 2) | `4.19 ms 239 fps draws 257 tris 4000001 loaded 2,000,000/2,000,000 budget 100%` |
| Classification | `4.17 ms 240 fps draws 257 tris 4000001 loaded 2,000,000/2,000,000 budget 100%` |
| Intensity/Viridis | `4.17 ms 240 fps draws 257 tris 4000001 loaded 2,000,000/2,000,000 budget 100%` |
| Height/Turbo | `4.19 ms 239 fps draws 257 tris 4000001 loaded 2,000,000/2,000,000 budget 100%` |
| Height/Grayscale | `4.17 ms 240 fps draws 257 tris 4000001 loaded 2,000,000/2,000,000 budget 100%` |
| Budget 10% | `4.14 ms 241 fps draws 257 tris 400253 loaded 2,000,000/2,000,000 budget 10%` |
| Point size 6 (budget 100%) | `4.19 ms 239 fps draws 257 tris 4000001 loaded 2,000,000/2,000,000 budget 100%` |
| `theme="light"` | `4.12 ms 243 fps draws 257 tris 4000001 loaded 2,000,000/2,000,000 budget 100%` |
| Dark (reverted) | `4.17 ms 240 fps draws 257 tris 4000001 loaded 2,000,000/2,000,000 budget 100%` |
| **Full 20M, budget 100%, size 2** | `32.81 ms 30 fps draws 257 tris 40000001 loaded 20,000,000/20,000,000 budget 100%` |
| **Full 20M, budget 50%** | `17.57 ms 57 fps draws 257 tris 20000127 loaded 20,000,000/20,000,000 budget 50%` |

Budget-10% tris check (computed in-page from the manifest, one `browser_evaluate` call, one settle rAF): expected `2 × Σ ceil(count_i × 0.1) + 1 = 400,253`, actual HUD `tris = 400,253` — **exact match**. Budget-50% tris on the full set (`20,000,127`) is consistent with the same formula at 20M pts. Acceptance (≥~15 fps at 20M/DPR 1) met: 30 fps at 100%, 57 fps at 50%.

**Console status**: 0 errors, 2 benign warnings (`THREE.WebGPURenderer: PCFSoftShadowMap has been removed. Using PCFShadowMap instead.`, repeated) through every step-1/2/3 mode, colormap, budget, point-size and theme change, and through both full-set (20M) reads at 100% and 50% budget.

**Bug found — black canvas + continuous WebGPU depth-stencil `GPUValidationError` on a fresh page load.** A plain `page.goto('http://localhost:5173/')` (hard navigation, no prior resize) renders a **fully black canvas** while the HUD/store bookkeeping is otherwise correct throughout (`loaded 2,000,000/2,000,000`, `draws 257`, `tris 4000001`). The console fills with two `Uncaptured WebGPU GPUValidationError`s per frame, continuously, e.g.:
```
THREE.WebGPURenderer: Uncaptured WebGPU GPUValidationError: The depth stencil attachment [TextureView of Texture "depthBuffer"] size (width: 300, height: 150) does not match the size of the other attachments' base plane (width: 1200, height: 1279).
 - While validating depthStencilAttachment.
 - While encoding [CommandEncoder "renderContext_1"].BeginRenderPass([RenderPassDescriptor]).
 - While finishing [CommandEncoder "renderContext_1"].
THREE.WebGPURenderer: Uncaptured WebGPU GPUValidationError: [Invalid CommandBuffer from CommandEncoder "renderContext_1"] is invalid due to a previous error.
 - While calling [Queue].Submit(...)
```
300×150 is the browser's default intrinsic `<canvas>` size — the WebGPURenderer's depth-stencil texture is created at that size and never resized to match the colour attachment, which *does* track the real container size (1200×1279 in one repro, 1280×800 in another — reproduced at two different viewport sizes, so it isn't tied to a specific size). Screenshots: `p2-t8-initial-check.png` (black, first repro) → `p2-t8-resize-check.png` (same scene, now correct, immediately after an explicit `page.setViewportSize(...)`, i.e. a real DOM `resize` event) → `p2-t8-fresh-nav-1280.png` (reproduced again on a second fresh `page.goto` at 1280×800: black, 197 accumulated errors over ~53 s, full trace in `.playwright-mcp/console-2026-09-16T11-12-53-376Z.log`, 25,380 `[ERROR]` lines from that one navigation, until a follow-up resize fixed it). An explicit resize after load — even to the *same* size the page already has — consistently fixes it and errors stop immediately. Both full-set (20M) navigations later fired `browser_resize` right after `page.goto` and before waiting for load, and saw 0 console errors both times, consistent with "an explicit resize event is needed to reconcile the depth-stencil texture; the initial mount-time layout alone isn't enough." This reproduces for a real user loading the page cold without ever resizing their window — not a Playwright artifact. Root cause not investigated further and no code was changed, per task instructions; likely in `Scene.tsx`'s `Canvas`/`WebGPURenderer` `gl` factory (async `renderer.init()` racing the R3F `ResizeObserver`-driven initial `setSize`, or a depth-stencil render target not included in that resize path). **Not previously reported** — Tasks 5 and 6 both got clean renders/`0 errors` on their first navigations; this may be timing-sensitive (async adapter/`renderer.init()` race) or session-state-sensitive (this session's browser window/viewport differed from theirs) rather than fully deterministic.

**Secondary concern — one more Playwright tab crash.** The first attempt to wait for the 20M/160 MB load (a single `browser_evaluate` with an in-page `setTimeout` polling loop, per the Task 6 lesson) still crashed the tab (`Error: Target crashed`), despite that pattern being the one Task 6 found safe. Recovered by re-navigating; the second attempt used `browser_wait_for` with text-match (Playwright-native polling, not an in-page loop) plus an explicit `browser_resize` right after `page.goto`, and completed cleanly with 0 errors. So "single round trip" alone doesn't fully explain/prevent the crash risk from Task 6; this session had also accumulated ~370 MB across `.playwright-mcp/console-*.log` capture files from earlier tasks (one alone is 245 MB), which is a plausible contributing memory-pressure factor. Recommend `browser_wait_for` over an in-page `evaluate` loop for the 160 MB load in future tasks, and periodically clearing `.playwright-mcp/console-*.log` in long sessions.

### Renderer factory under StrictMode (Task 8b)

**Fixed** the black-canvas / per-frame `depthBuffer` 300×150 `GPUValidationError` bug reported above (commit after `c85f978`). Root cause, verified by instrumenting `Scene.tsx`: r3f 9.7 `createRoot().configure()` does `let state = store.getState()` *before* `await glConfig(defaultProps)`, and `<Canvas>` calls `configure()` from a dep-less layout effect, which StrictMode runs twice (mount → cleanup → mount) before the first async factory has resolved. Both runs see `state.gl == null`, so the factory ran 2× on the same canvas (counter: `[gl factory] 2`, `window.__renderers.length === 2`). The second run then finishes on its **stale zustand snapshot**: it creates a second `WebGPURenderer` (its `CanvasTarget` stays at the canvas default 300×150 because r3f's resize subscriber had already run `setSize` on the first one; the second becomes `state.gl` and does all the drawing → colour attachment at the real size, depth texture at 300×150 → the error every frame), a second `PerspectiveCamera(75, 0, …)` and a second `Scene`; its `state.setSize()` finds the store size already equal, so the subscriber never calls `updateCamera` on the new camera → `aspect = 0` → NaN projection matrix → black even with the renderer fixed. Any later resize event re-ran `updateCamera`/`setSize` on the live objects, which is why an explicit resize "fixed" it. Fix (`src/viewer/render/Scene.tsx`): make the renderer, camera, and scene idempotent — the renderer promise is cached per canvas in a `WeakMap<HTMLCanvasElement, Promise<WebGPURenderer>>` (factory still invoked 2× under StrictMode, one renderer), and `<Canvas>` gets stable `camera`/`scene` instances from `useMemo` instead of an options object, so the second run sets the same objects. Verified with Playwright: fresh nav at 1280×800, 1200×1279, 800×600 → 0 console errors (2 benign warnings), points visible, HUD `tris 4000001`; live resize 1280×800 → 900×700 follows with 0 errors. Not a three.js bug; alternatives ruled out: `setSize` before `init()` (`_initialized` guard) — both renderers were initialised; `antialias`/`requiredLimits` — unchanged. Separately: r3f's StrictMode fake-unmount schedules `dispose(state.scene)` plus root removal on the shared store roughly 500 ms later (dev-only; the renderer self-heals on the following real mount) — browser-verified, not a production concern.

## Post-processing (phase 3)

Machine/session as the phase 2 section above unless noted. Demo manifest 2,000,000 pts, full manifest 20,000,000 pts, both at point size 2 px, DPR 1, home pose (all shipped 20M numbers use this configuration — spec review cross-cutting note).

### Pipeline (`render/postprocessing.ts`)

One `THREE.RenderPipeline` per `<Canvas>` (`three/webgpu`; `PostProcessing` is the same class under a name deprecated since r183 — not used). `pass(scene, camera, { samples: 0 })` renders the Phase 2 scene to a `HalfFloatType` colour target (`PassNode` default) and a depth texture; the depth texture is the `DepthTexture` **default (24-bit, `UnsignedIntType` / `depth24plus`, no stencil)** — three 0.186 only promotes the pass depth to `FloatType` when `renderer.reversedDepthBuffer` is set, which this renderer does not set. `pipeline.outputNode` is the EDL shade node (`edlShadeNode`) when enabled, or `scenePass` (the colour texture node, unshaded) when off — off is a colour passthrough through the same pipeline, never a bypass of it. `pipeline.outputColorTransform` stays `true` (default), so ACES tone mapping (r3f's own default, unchanged from Phase 2) and sRGB colour-space conversion run exactly once, after EDL, on the HalfFloat intermediate — matching the Phase 2 canvas render's colour path. Toggling `setEnabled` swaps `outputNode` and sets `pipeline.needsUpdate = true` explicitly: three's `_update` only watches tone-mapping/colour-space changes, so an `outputNode` assignment alone does not mark the pipeline's quad material dirty and the swap would otherwise not take effect until some other state changed.

### r3f handover (`render/PostPass.tsx`)

`<PostPass>` is mounted as the last child of `<Canvas>`, after `<Hud>`. It builds the pipeline in a `useLayoutEffect` keyed on `[gl, scene, camera, store]` — not `useMemo`, because StrictMode double-invokes memo initialisers and would leak a pipeline — declared before `useFrame` (also a layout effect in r3f 9.7), so the handle exists before any frame can fire and no fallback render path is needed; cleanup nulls the ref then disposes. EDL params reach the handle through `useStore((s) => s.edl)` + an effect on `[edl]` (the `ChunkSprites` idiom), so per-chunk `loaded` store traffic never touches the uniforms. `useFrame(cb, 1)` (priority 1) increments `internal.priority`; r3f's own loop only calls `gl.render` when `internal.priority === 0`, so once `<PostPass>` is mounted the pipeline is the sole renderer and r3f's own `gl.render` never runs a second time per frame. `<Hud>` stays at priority 0 (unchanged since Phase 2) and its callback still runs before `<PostPass>`'s priority-1 callback each frame, so it reads and resets the previous frame's `renderer.info` before this frame's draws — same counter semantics as Phase 2, EDL adds nothing to that ordering. Browser-verified: `document.querySelectorAll('canvas').length === 1` and no repeated pipeline/renderer console warnings after the StrictMode mount→cleanup→mount cycle (Task 4 spike).

### Kernel (`render/edl.ts`)

Nine taps per fragment (centre + 8 ring directions at 45°): each is `depthTex.sample(uv).r` (raw depth texture sample, the `GTAONode` idiom) fed through `perspectiveDepthToViewZ(depth, near, far)` — this path is reversed-Z aware (the `Fn` branches on `renderer.reversedDepthBuffer` internally) and is used for **all nine** taps, including the centre; `PassNode.getViewZNode()` was not used because it is a centre-only tap and can't serve the ring. `near`/`far` are the pipeline's own `uniform()`s, written from `camera.near`/`camera.far` every frame in `PostHandle.render()` — the global TSL `cameraNear`/`cameraFar` nodes were not used because inside the pipeline's output quad they resolve to the quad's own orthographic camera, not the scene camera. Ring offset: `dir × radiusPx × dpr / screenSize` (`screenSize` from `three/tsl`, the drawing-buffer size in physical px), so `radiusPx` is a CSS-px control and the visual radius stays constant in CSS px regardless of `dpr`. Shade: `obs = mean_k(max(0, d0 − d_k))` in log2 view-distance, `shade = exp(−strength × obs × 300 / radiusPx)` (Boucheny's 300 constant, keeps `strength ≈ 1` sensible at `radiusPx ≈ 1.5`), output colour `= sceneColour × shade`. Background/silhouette rule: a centre at or beyond `far × 0.999` shades to 1 (untouched sky, no darkening at silhouette edges); a ring tap at or beyond that threshold is treated as `d_k = d0` (contributes 0 to `obs`) so a foreground point's silhouette against the sky doesn't pick up a halo from the background taps. `edlObscurance`/`edlShade` in the same file are the pure-TS reference the TSL node mirrors, covered by vitest; the node itself is browser-verified only (constructs renderer-bound nodes).

### Panel

`.group`/`.groupTitle` CSS module classes (`Panel.module.css`) wrap a "Lighting" group — checkbox EDL (default on), Radius slider (1–4 px, step 0.5, default 1.5), Strength slider (0–4, step 0.1, default 1); both sliders `disabled` (value still shown) while EDL is off. These classes are meant for Phase 4 ("Compute") and Phase 5 ("Editing") groups to reuse. Store: `ViewerState.edl: { enabled: boolean; radiusPx: number; strength: number }`, defaults `true / 1.5 / 1`; a nested patch replaces `edl` whole (`store.set({ edl: { ...store.get().edl, ...patch } })`), consistent with the store's shallow-merge contract.

### Measured

- **Demo (2M), HUD**: EDL on `4.14–4.17 ms 240–242 fps draws 257 tris 4000001`; EDL off `4.17 ms 240 fps draws 257 tris 4000001` — both vsync-capped at the 240 Hz / 4.17 ms floor, so the EDL cost is not resolvable at this scale.
- **20M, 100 % budget**: EDL on medians (3 runs of 3 samples each) `32.04 / 33.04 / 33.83` ms; EDL off medians `33.68 / 33.85 / 33.31` ms. Run-1 delta `32.04 − 33.68 = −1.64 ms`; median-of-medians delta `33.04 − 33.68 = −0.64 ms` — the "on" numbers are not reliably higher than "off" at all, i.e. the true EDL cost is **below the HUD frame-time EMA's own ±1 ms toggle-to-toggle noise floor**; report as "≤ 0.5 ms, not resolvable by HUD EMA" rather than a single precise delta. The ≤ 2.0 ms acceptance gate passes (trivially — the measured deltas are negative or near zero). `off` vs. the Phase 2 baseline row (`32.81 ms`, single run) sits within the same noise band (+0.5–1.0 ms). `draws 257 tris 40000001` in both states.
- **20M, 50 % budget** (smaller GPU/raster cost, so a real EDL delta is more likely to surface above noise): EDL off medians (2 runs) `17.07 / 17.11` ms; EDL on medians `17.49 / 17.22` ms; per-run deltas `+0.42` / `+0.11` ms — consistent with the full-screen 9-tap EDL quad costing roughly 0.1–0.4 ms at 1280×800, which is what disappears into the noise at the vertex/raster-bound 100 % row. `tris 20000127`.
- **`draws`/`tris` with the pipeline**: `draws 257` (256 chunk sprites + 1 pipeline output quad) — the **same count** as the Phase 2 canvas render, where the +1 was the `WebGPURenderer`'s own `_renderOutputLayers` blit. With `RenderPipeline` as the sole renderer (priority handover, above), that blit no longer runs — the pipeline's own output quad replaces it one-for-one rather than adding a second draw. Recorded as measured, not asserted; the design spec's "chunks + 2" expectation did not hold.
- **Off-equivalence** (Playwright screenshot diff, `phase2-off-1280x800.png` vs. an EDL-off capture, canvas region only — panel excluded as `260×520` px top-right plus the HUD text row `y < 30`, corrected from the spec's stale `260×360`, since the panel grew to ~245×495 px with the Lighting group): **`maxDiff 0`, `over1 0`, `over2 0`**, 858,690 sample pixels — bit-exact on the canvas, stronger than the ≤ 1/255-per-channel acceptance bar. (An unrestricted whole-image diff shows `maxDiff` up to 245 from the panel's extra rows and HUD ms-digit text differing between captures — not a rendering difference.)
- **Resize** (900×700, EDL on): no `GPUValidationError`; one extra `PCFSoftShadowMap has been removed` warning (r3f re-applies its default shadow config on every `renderer.setSize`, pre-existing, benign — see Deferred); relief correct, no stretching; HUD `4.21 ms`.
- **DPR 2** (`?dpr=2`, 1280×800 CSS): `canvas.width = 2560`, `canvas.height = 1600`. Demo HUD `4.17 ms 240 fps draws 257 tris 4000001` — same vsync floor as DPR 1 (2M is too light to expose a DPR-driven cost on the demo set). Relief radius equal in CSS px to DPR 1 (offset scales with `dpr`), finer point sampling. Console: 0 errors, `PCFSoftShadowMap` repeated ×3 (one per `setSize`/`setPixelRatio` call during navigation).
- **Console**, all steps above: 0 errors; only the two benign warnings (`THREE.Clock … deprecated`, `PCFSoftShadowMap has been removed`), the latter repeating once per resize/DPR change as noted.

## Compute (phase 4)

Machine/session as above (M4 Max, Chromium via Playwright MCP, DPR 1, size 2 px, home pose). GPU normals + ambient occlusion over **all** loaded points (independent of the render budget) in raw WGSL, three shading modes that consume them, and the same algorithms in TS as a benchmark and correctness oracle. Plan and rulings: `docs/superpowers/plans/2026-09-18-phase-4-compute.md`.

### Buffers (`render/PointBuffers.ts`, `compute/pipeline.ts`)

| buffer | owner | size | 2M | 20M |
|---|---|---|---|---|
| `normals` (oct u16×2 per point, `u32[N]`) | `createPointBuffers`, zero-filled at load | `N×4` B | 8 MB | 80 MB |
| `ao` (u8 per point, 4 per word, `u32[ceil(N/4)]`) | `createPointBuffers`, zero-filled at load | `ceil(N/4)×4` B | 2 MB | 20 MB |
| `cellStart` (`u32[T+1]`, atomic) | pipeline, first build | `(T+1)×4` B | 1.05 MB | 16.8 MB |
| `cellCursor` (`u32[T]`, atomic) | pipeline, first build | `T×4` B | 1.05 MB | 16.8 MB |
| `blockSums` (`u32[T/256]`) | pipeline, first build | `T/64` B | 4 KB | 65.5 KB |
| `sorted` (`u32[N]`, point indices grouped by cell) | pipeline, first build | `N×4` B | 8 MB | 80 MB |

`normals`/`ao` are allocated up front (plan ruling 2: +100 MB at 20M at load, never displayed before a build because the panel gates the lit modes on `compute.status === 'built'`). With `qpos` 160 + `flags` 20 the computed storage total after a 20M build is **≈ 394 MB** (160 + 20 + 80 + 20 + 16.8 + 16.8 + 0.07 + 80), well under the 256 MiB `maxBufferSize` per buffer (the largest single buffer is `qpos` at 160 MB). Hash buffers are never freed (no three API for it) and are reused by rebuilds. Compute never reads `flags`: hidden/deleted points stay in neighbourhoods (spec).

### Hash sizing (A4) and measured occupancy

`T = tableSizeFor(N) = nextPow2(max(1024, N/8))`: **262,144 at 2M, 4,194,304 at 20M** (`compute/params.ts`). Cell size = radius; cell key = `(x·73856093 ^ y·19349663 ^ z·83492791) & (T−1)` on the non-negative bounds-relative integer cell coordinates (kernels work in `q × dqScale`, no centroid — ruling 1, `dequantScale(manifest.bounds)` shared with the material). Collisions merge cells; the `d² ≤ r²` test keeps results exact, collisions only cost candidate work. Measured at 2M, radius 3 × spacing = 2.12 m: **232,825 occupied cells of 262,144 (occupancy 0.888)**, `cellStart[T] = 2,000,000` (Task 5's readback: 232,828 occupied, max 59 points per cell), and the GPU `cellStart` matched the CPU `buildGrid` oracle at **0 of 262,145 entries different** (Task 4 spike). Radius = `radiusMul × spacing`, `spacing = sqrt(areaXY / pointCount)` from the manifest's full count (0.707 m on the demo, 0.224 m on the full set); slider 2–10×, default **6×** (4.24 m demo / 1.34 m full, A11; § Normal quality).

### Pass order and dispatch shapes

`build(radius)` runs seven dispatches, timed as five rows: `zero` (`atomicStore(&cellStart[i], 0)` over `T+1`, ruling 6 — no 16.8 MB CPU upload; not resolved on its own, so its GPU time folds into the **count** row) → **count** (`atomicAdd` per point, `.compute(N, [64])`) → **scan** = `reduceBlocks` (`T/256` threads, serial 256-cell sum each) + `scanBlockSums` (one thread, serial exclusive scan over `T/256` sums: 1,024 at 2M, 16,384 at 20M) + `scanCells` (`T/256` threads, writes `cellStart` exclusive prefix, `cellCursor = cellStart`, `cellStart[T] = N`) → **scatter** (`atomicAdd` on `cellCursor`, writes `sorted`) → **normals** (thread per point) → **ao** (thread per word, `ceil(N/4)` threads, whole-word store). No `var<workgroup>`, no barriers: the block-serial scan is ~8M serial adds at T = 2²² and vitest-verifiable through the CPU mirror (`compute/cpu/hash.ts`); the three dispatches share one "scan" timing row. All point-parallel kernels use `instanceIndex` with an `i ≥ N` guard and `.compute(N, [64])`; three splits dispatches above 65,535 workgroups itself (A9) — verified by the 20M build writing every normal.

### Atomics, helpers, kernel rules

`cellStart`/`cellCursor` are `storage(attr, 'uint', n).toAtomic()` once each — the buffer struct becomes `value: array<atomic<u32>>`, so every `wgslFn` that touches them declares `ptr<storage, array<atomic<u32>>, read_write>` and the non-atomic kernels (`zero`, `reduce`, `scanCells`, `normals`, `ao`) go through `atomicLoad`/`atomicStore` (WGSL has no plain access to an atomic array). Compiled and ran first try; the two-node fallback was not needed. Shared WGSL (`pcvDecodePos`, `pcvCellKey`, `pcvOctEncode`, `pcvOctDecode`, `pcvSmallestEigenvector`) lives in one `wgsl()` code node passed as the `includes` of every `wgslFn` (`compute/wgsl/helpers.ts`). The Phase 0 kernel rules held throughout: every kernel returns `u32` and its call is `.toVar()`-ed (`call()` in `pipeline.ts` casts the untyped `wgslFn` result once); no `toReadOnly()`; `ao` and `flags` writes are thread-per-word; the `qpos` storage node is the same one the material reads.

### Normals and AO

`normalsKernel` (radius PCA, A11): 27-cell neighbourhood (`c0 ± 1`, skipping negative cells), every neighbour within `radius` — no candidate cap, no sort. Single-pass centred covariance of `d = p_j − p_i`: `n` starts at 1 (the point itself, `d = 0`), each neighbour adds to `n`, `s = Σd` and the six unique terms of `Σddᵀ`; `cov = Σddᵀ/n − mmᵀ` with `m = s/n`. Centring on `p_i` bounds every accumulated term by `radius`, so the f32 WGSL sums match the f64 CPU mirror (`compute/cpu/normals.ts`, same neighbour set; summation order differs — GPU `sorted` is atomic-scatter order, CPU grid is index order) without a centroid pre-pass. `n < 4` (fewer than 3 neighbours) → the +Z word; otherwise the 3×3 cyclic Jacobi (8 sweeps, Numerical Recipes rotation, identical in WGSL and TS), oriented to `nz ≥ 0`, oct-encoded as two **unsigned** u16 (`round((p·0.5+0.5)·65535)`, decoded `/65535` on both sides — controller ruling `bb959f2`). Degenerate word is `0x80008000` (WGSL `round(32767.5)` → 32768 half-to-even; in JS the constant must be written unsigned, `(32768 | 32768 << 16) >>> 0`, or it compares as a negative int32 and never matches a `Uint32Array` element). `aoKernel`: per point, `1 − above/total` over neighbours within the radius, "above" = `d·n > eps` with `eps = 0.02 × radius`; `total = 0` → 1; byte = `round(a·255)`. Readback sanity (2M, radius 3×): **+Z 117,789 / 2,000,000** — 117,790 under the previous `K = 16` kNN kernel; ground neighbourhoods never reached the cap.

### Normal quality (phase 4b)

At 20M density (spacing ≈ 0.224 m) the previous `K = 16` cap kept the PCA sample within ~0.5 m of any point whatever the radius, so the slider grew the search neighbourhood without growing the sample. Measure: the DEV `classStats()` hook (`ComputeRunner.tsx`) — per-class histogram of `|n.z|` (10 bins, oct-decoded from `readback()`) plus mean AO, keyed by the classification byte (`word1 >>> 24`). The **wall bin** `[0, 0.1)` on class 6 (building) is the fraction of facade points whose normal reads near-horizontal.

| config | class-6 wall bin, 2M | class-6 wall bin, 20M |
|---|---|---|
| `K = 16` kNN, 3× (2.12 m / 0.67 m) | 0.043 | not measured |
| radius PCA, 3× (2.12 m / 0.67 m) | 0.043 | 0.021 |
| radius PCA, 6× (4.24 m / 1.34 m, default) | 0.109 | 0.078 |

At 2M the 3× disc (~30 neighbours) was never cap-limited, so dropping `K` alone changes nothing there; the gain is the wider default — 3× → 6× raises the wall bin 2.5× at 2M and 3.7× at 20M. Ground (class 2) top bin (`|n.z| > 0.9`): 97.2 % → 97.5 % (radius PCA, 3×, 2M) → ≈99 % (6×, 20M). Acceptance (≥ 0.10 @2M, ≥ 0.07 @20M) is met without the neighbour-averaging smoothing pass the plan costed (a second `normals`-sized buffer, +80 MB at 20M; dropped — `docs/superpowers/plans/2026-09-18-phase-4b-normal-quality.md`, Task 2). Memory is unchanged from the Phase 4 table.

### Shading (`render/pointMaterial.ts`)

`shading` uniform (`flat 0 / lit 1 / litAo 2 / normals 3`, the last a debug view). The vertex stage oct-decodes `normalsNode[gi]`, transforms with `transformNormalToView` for the view-space term, and lights with wrap + fixed sun: `wrap = 0.30 + 0.45·|n_view · v|` (never fully black, camera-facing flip via `abs`) plus `sun = 0.25·max(n_world · L, 0)` for a fixed key light `L = normalize(-0.4, -0.3, 0.85)` (world +Z up; `normalObj` doubles as `n_world` — positions are centred, model matrix identity) — `lambert = wrap + sun` (0.30…1.0). AO byte from `aoNode[gi >> 2]` applies as `sqrt(ao)`, so occlusion shades rather than masking to black. The four modes are one **branchless** blend — `lit = step(0.5, shading)`, `useAo = step(1.5, shading)`, `debugNormals = step(2.5, shading)`, `light = mix(1, lambert · mix(1, sqrt(ao), useAo), lit)` — and `colorNode = mix(lut × vertexStage(light), vertexStage(|normalObj|), debugNormals)`, so the storage reads and the lighting evaluate once per vertex. The nested-`select` version rendered nothing in flat/litAo (three-0.186 finding recorded in the Phase 0 rules below). `lambert` is evaluated in flat mode too; pre-build all-zero normal words decode to `(0,0,−1)`, no NaN. Frame cost (same vertex-stage op count as the earlier headlight, no new branches): 2M `4.17 ms` in flat, lit and lit + AO (vsync floor); 20M `34–37 ms` before the build, `34.7–35.7 ms` after, `35 ms` in lit + AO — `draws 257 tris 40000001` unchanged.

### Timing semantics (`compute/timing.ts`)

`timedCompute` = `performance.now()` around `renderer.computeAsync` (**submit**: CPU encode + submit, does not await GPU completion) then `resolveTimestampsAsync(TimestampQuery.COMPUTE)` (**gpu**: timestamp-query delta, `null` when `hasFeature('timestamp-query')` is false; the renderer is built with `trackTimestamp: true`). Only the resolve result is used, never `renderer.info` (ruling 7 — the HUD resets it). Metal quantises the GPU value to multiples of ~0.0655 ms (0.066 / 0.131 / 0.197 at the hash passes). `elapsedMs` (panel "wall") spans the whole `build()` including the six awaited round-trips; at 2M the warm wall (129–138 ms) exceeds the GPU sum (88–93 ms) by ~40 ms, at 20M the gap is ~950 ms (see Deferred) — cite `gpu`, not wall, as kernel cost.

### CPU path (`compute/cpu/*`, `loader/loader.worker.ts`)

Same algorithms in TS over typed arrays (`decodePositions` + `buildGrid`, `computeNormals`, `computeAo`; vitest: `forEachNeighbour` against a brute-force distance scan, Jacobi on known matrices, oct round-trip < 0.5° (test bound; measured worst over the test's 2,000 PRNG vectors 0.0035° at [0.698, −0.427, −0.575], +Z 0.0012°), exclusive scan vs `reduce`, plane AO = 1, corner AO 0.68, a noisy-facade normal within 10° — 27 tests across `compute/params.test.ts`, `compute/cpu/*.test.ts`, `compute/verify.test.ts`). Runs in the existing loader worker (ruling 4: `cpuBench`/`cancelBench` on `LoaderIn`, `benchProgress`/`benchDone`/`benchCancelled` on `LoaderOut`), cooperative in 100k-point slices with a `setTimeout(0)` yield so a cancel lands between slices; results transferred back. Input = `benchWords(qpos.array, chunks, min(N, BENCH_CAP))`: the whole array when `N ≤ 2M` (then `slice()`d so the attribute's own buffer is never transferred), else the first `floor(n/chunks)` points of every chunk packed contiguously without padding — 256 × 7,812 = **1,999,872** points on the full set. The bench posts `store.bench`; DEV hook `window.__pcvBench = { state, run }` (separate from `window.__pcvCompute = { build, readback, tableSize, timings, state, cpuCellStart, classStats }`, owned by `<ComputeRunner>`'s effect). `classStats()` awaits `readback()` and builds the per-class `|n.z|` histogram + mean AO of § Normal quality. `readback()` throws before the first build (`getArrayBufferAsync` on an attribute no pipeline has bound). Cancel verified: Cancel ~3 s in → `status 'cancelled', progress 0.43`, re-run works.

### Verify (`compute/verify.ts`)

`compareResults(gpuNormals, gpuAo (packed words), cpuNormals, cpuAo, n)` → sign-insensitive angle per point (`acos(|a·b|)`), median/max, `+Z` count on the GPU side, AO MAE normalised to [0,1], non-finite count. Enabled only when `pointCount ≤ BENCH_CAP` (same point set on both sides); on the full set the panel shows "Verify needs the same points on both sides — demo set only." Result (2M, radius 3×): `n 2,000,000 · median 0.000° · max 81.23° · AO MAE 0.0001 · non-finite 0 · +Z 117,789`. GPU and CPU sum the identical neighbour set, so the only disagreement is f32 (WGSL) vs f64 (JS) Jacobi picking a different smallest eigenvector on near-isotropic neighbourhoods (tail under the kNN kernel, same order of magnitude: ≤ 0.1° 1,999,570 · (0.1, 1]° 217 · (1, 5]° 123 · (5, 20]° 76 · > 20° 14, fraction > 1° = 1.07e-4; max then 80.77°). AO: 52,676 of 2M bytes differ, 51,808 by exactly 1 LSB (WGSL `round()` is ties-to-even, `Math.round` is half-up), 868 by more (points whose normal differs). Verify reports MAE with no gate; the median is the acceptance number.

### Measured

**Pre-4b (`K = 16` kNN, radius 3 × spacing = 2.12 m demo / 0.67 m full)** — kept for the per-pass hash rows. GPU = timestamp query per pass; console 0 errors in every run (2 benign warnings on the demo, 3 on the full set — `PCFSoftShadowMap` fires once per StrictMode mount).

| pass | 2M gpu ms (Task 5 / Task 6 / this task) | 20M gpu ms (cold / warm) | CPU ms @2M (3 runs) | CPU ms, 20M subsample (1,999,872 pts) |
|---|---|---|---|---|
| count | 0.07 / — / 0.07 | 1.44 / 1.84 | — | — |
| scan | 0.13 / — / 0.20 | 1.64 / 1.70 | — | — |
| scatter | 0.20 / — / 0.13 | 5.51 / 5.51 | — | — |
| hash (sum) | 0.40 / 0.52 / 0.40 | 8.59 / 9.05 | 17.4 / 17.3 / 18.6 | 17.4 |
| normals (`K = 16`) | 55.31 / 55.64 / 55.25 | 814.42 / 818.15 | 5,751 / 6,247 / 5,781 | 7,167 |
| ao | 36.96 / 31.78 / 31.52 | 717.03 / 704.25 | 4,662 / 4,638 / 4,868 | 6,906 |
| total gpu | 92.67 / 87.94 / 87.17 | 1,540.04 / 1,531.45 | | |
| wall | 129 / — / 138 ms | 2,519 / 2,488 ms | ~11 s | 14.5 s |

**Shipped (radius PCA, 6 × spacing = 4.24 m demo / 1.34 m full):**

| pass | 2M gpu ms | 20M gpu ms | CPU ms @2M (3 runs) | CPU ms, 20M subsample (1,999,872 pts, 2 runs) |
|---|---|---|---|---|
| hash | (0.52) | (9.05) | 17 / 18 / 19 | 18 / 14 |
| normals (radius PCA) | 34–36 (36.37 single run) | 630 | 6,587 / 7,834 / 7,630 | 4,582 / 4,663 |
| ao | 46 (46.33 single run) | 685 | 6,363 / 6,329 / 6,099 | 4,220 / 4,029 |
| total gpu | 80–83 | 1,321 | | |
| wall | 121–130 ms | 2,536 ms | 13.0 / 14.2 / 13.8 s | 8.8 / 8.7 s |

- 2M target < 200 ms GPU: met — 87–93 ms (kNN, 3×) → 59 ms (radius PCA, 3×) → 80–83 ms (radius PCA, 6×): dropping the 16-slot register sort saves more than doubling the radius costs. First build after a reload includes pipeline compile (pre-4b: normals 56.75, ao 36.70, wall 208 ms; hash-only 181.8 ms cold → 20.1 ms warm).
- 20M at the same 3×: `normals` 818 → 743 ms, `ao` 704 → 667 ms without the register sort (likely spilled on Metal); at 6× `normals` 630 ms (still under the capped kernel), `ao` 685 ms (more candidates per point), total 1,321 ms, wall 2,536 ms. `T = 4,194,304`; `builtRadius` 0.6708 m (3×) / 1.3416 m (6×).
- Class-6 `|n.z|` wall bin (the normal-quality evidence, § Normal quality): 0.021 (20M, 3×) → 0.078 (20M, 6×); class-2 top bin ≈ 0.99 at the 6× default.
- CPU at 6× vs kNN at 3×: 2M normals 5.8 → 6.6–7.8 s, ao 4.7 → 6.1–6.4 s (≈4× the neighbours per point, no cap). The 20M subsample is *faster* than the demo (4.6 / 4.1 s): a 1-in-10 chunk prefix has a tenth of the full density at the same 1.34 m radius, so far fewer neighbours per point — the same reason Verify can't run on it.
- Screenshots (`.playwright-mcp/`): pre-4b `shading-flat.png`, `shading-lit.png`, `shading-litao.png`, `shading-litao-close.png` (2M, EDL off close-up: facets from compute shading alone, no 16×16 chunk-grid seams), `shading-litao-20m.png` (20M, Lit + AO, EDL on, HUD `36.07 ms 28 fps draws 257 tris 40000001`, panel table visible); 4b `4b-normals-before.png` / `4b-litao-before.png` (`K = 16` baseline), `4b-normals-pca.png` / `4b-litao-pca.png` (radius PCA, 3×), `4b-litao-x6.png` / `4b-lit-x6.png` / `4b-litao-x6-close.png` (radius PCA, 6× default, wrap + sun shading).
- Panel: Compute group (radius slider `2–10×` step 0.5 with the metre readout, default 6×, Build button → "Building…"/"Built", timing table submit/gpu per pass + total + wall, Shading select flat / lit / lit + AO / normals (debug), the last three disabled until built; Build re-enables when the radius moves — ruling 5); Benchmark group (Run CPU / Cancel with progress %, GPU-vs-CPU ms table labelled `(all)`/`(cap)` when the bench ran on a subsample, Verify button gated on built + `N ≤ 2M`, summary line).

## Editing (phase 5)

Machine/session as above (M4 Max, Chromium via Playwright MCP, DPR 1, size 2 px, 1277×860 canvas, home pose). Click pick and lasso select as WGSL compute over the rendered prefix of every chunk, CPU ops on a byte mirror of the flags buffer, RANSAC/PCA plane split, an undo ring of byte slices, and a worker-side export to the v1 zip layout. Plan and rulings: `docs/superpowers/plans/2026-09-19-phase-5-editing.md` § "Rulings on the spec-review items" (rulings 1–20 cited by number below).

### Flags mirror and upload path (`render/PointBuffers.ts`, `edit/flags.ts`)

`flagBytes = new Uint8Array(flags.array.buffer)` — byte *i* is point *i*, the same little-endian byte the vertex stage unpacks (`byteOf(flagsNode)` = `word >> ((i & 3) × 8) & 0xff`; `flags.test.ts` checks `wordOf` against that packing). Bits: `HIDDEN 1 · SELECTED 2 · DELETED 4 · SPLIT_A 8 · SPLIT_B 16`. `uploadFlagsRange(minIdx, maxIdx)` = `flags.addUpdateRange(minIdx >> 2, (maxIdx >> 2) − (minIdx >> 2) + 1)` + `needsUpdate` (ruling 1) — one word-aligned range per edit; three coalesces the ranges before the next frame's upload. Two directions of sync: CPU ops mutate the mirror and upload; the lasso kernel mutates the GPU buffer and the pipeline copies the readback into the mirror with `flags.array.set(new Uint32Array(buf))` and **no** `needsUpdate` (ruling 9 — the GPU already holds it). If the readback rejects after the kernel ran, `EditRunner` re-uploads the whole mirror so the mirror stays the source of truth.

### Kernels (`compute/wgsl/select.ts`, `edit/selectPipeline.ts`)

Shared prologue `selectHelpers`: `pcvProject` (world = `q × dqScale + (bounds.min − centroid)`, the material's frame; clip = `viewProj × world`; screen px from the CSS viewport, WebGPU `[0, 1]` depth), `pcvVisibleEnd` (binary search of `chunkTable[c] = (offset, offset + ceil(count × budget))`, 256 entries rewritten before every dispatch — ruling 11: only *rendered* points are pickable/selectable, so the budget slider can't edit invisible points), `pcvInPoly` (even-odd crossing test, same rule as `edit/project.ts`). All kernels take `viewProj`/`view` as `mat4x4<f32>` parameters (the spike's vec4-column fallback wasn't needed), forward `ptr<storage, array<…>, read_write>` into the helpers (not inlined), and use raw `atomicMin`/`atomicStore` (no `atomicFunc` wrapper) — all three compiled first try on Metal.

- **Pick** = three dispatches + one 8-byte readback: `resetPick` (`atomicStore` 0xffffffff into `pick[0..1]`, `.compute(2, [1])`, ruling 15 — no CPU upload path to trust) → `pickDepth` (thread per point: skip `i ≥ visibleEnd`, hidden/deleted, behind the camera or outside `[0, 1]` depth; radius `r = max(3, clamp(pointSize × refDist / −viewZ, 1, 8))` px, the material's attenuated size (ruling 3, `refDist = homePose(manifest, fov).dist`); `atomicMin(&pick[0], bitcast<u32>(depth))` — depth is a non-negative f32 so its bits order like the value) → `pickIndex` (same expression, bit-identical depth; `atomicMin(&pick[1], i)` where `bitcast<u32>(depth) == pick[0]`, so ties resolve to the lowest index). `getArrayBufferAsync(pickAttr)` → `index` (`0xffffffff` = miss). GPU vs the CPU reference (`edit/project.ts`, identical matrices via the DEV `api.viewParams`) over 20 cursors at 2M: **18/20 exact-index agreement, 20/20** under "CPU depth of the GPU pick ≤ CPU best + 1e-6 and within r + 0.5 px" — the two exact misses are f32 depth ties (Δ 1.1e-9 / 2.8e-8 in f64, below the f32 ULP near 1.0 ≈ 6e-8), no systematic offset. At budget 0.5 the centre pick lands inside its chunk's rendered prefix.
- **Lasso** = `lassoSelect`, thread per **word** (`ceil(N/4)` threads, ruling: flags writes are thread-per-word): read the word once, test its four points (visible-prefix, not hidden/deleted, in front, inside the polygon's bbox, then `pcvInPoly` against `poly: vec2<f32>[256]` — `MAX_LASSO_VERTS`, the overlay simplifies at 2 px and decimates longer strokes to ≤ 256 vertices by keeping every ⌈n/256⌉-th one), write it back once. Modes: replace clears `SELECTED | SPLIT_A | SPLIT_B` on every byte then sets inside; add ORs; subtract clears inside, and any byte that loses `SELECTED` loses its split tags too. Timed with `timedCompute` (ruling 13) then a full-buffer readback into the mirror.

### Tint (`render/pointMaterial.ts`)

Three weights from the flag byte, `float(fbyte & bit) / bit` (0 or 1, no `select`), packed in one `vertexStage(vec3(sel, a, b))`; `colorNode = mix(mix(mix(base, cSel, sel × 0.7), cA, a), cB, b)` — branchless, so the three storage reads and the blend evaluate once per vertex (Phase 0 rule). `cSel` defaults to `#bf1656` and is overwritten from `--pcv-accent` computed on the viewer root (`PointCloudViewer` effect → `accent` prop → `ChunkSprites` → `handle.setHighlight(accent)`; each viewer reads its own root), so the light theme's accent reaches the shader without a prop; `cA = #2ec4b6`, `cB = #ff9f1c`. Hidden/deleted still collapse the quad (`sizeNode = 0`) and are skipped by every kernel.

### Editor, ops, undo (`edit/editor.ts`, `edit/ops.ts`, `edit/undo.ts`)

`createEditor(buffers, manifest, store)` wraps every CPU op in `run(pushRange, op)`: busy guard → `undo.push(min, max)` (**push before mutate**: the slice is copied from the live mirror) → `op()` returns the touched range or `null` → `dropLast()` on `null` (a no-op edit leaves no undo entry) → `uploadFlagsRange` → `refresh()` (`scanFlags`: counts + selection span in one pass, depths → `store.edit`). Whole-buffer ops (`isolate`, `hide`, `del`, `unhideAll`, `tagSplit`) push `(0, N−1)`; `pick` and `clearSelection` push `selRange ∪ {idx}` where `selRange` is the `[min, max]` index span of the current selection tracked after every edit (ruling 19), so a pick-replace uploads and saves only that span. Op semantics: the *subject* of isolate/hide/delete is `SELECTED` ∧ (`splitSide === 'all'` ∨ the side bit); `isolate` hides every non-subject, non-deleted point (selection kept); `hide`/`del` clear the selection bits on the subject and set `HIDDEN`/`DELETED`. GPU selects go through `beginGpuEdit()` (push `(0, N−1)`, `busy = true`) / `endGpuEdit()` (`busy = false`, refresh) — `busy` serialises everything (ruling 17): ops, undo/redo, new picks/lassos and export are ignored while a GPU select or an export is in flight. Undo ring: dense byte slices, `MAX_COMMANDS 30`, `MAX_BYTES 256 MB`, evicting the oldest on either cap; undo/redo swap the slice with the live bytes and upload the range, so a command costs the same on either stack. A whole-buffer edit costs N bytes: ≈13 such edits at 20M; at 2M the 30-command cap binds first.

### Plane split (`edit/plane.ts`)

`split()` collects the selected points' bounds-relative positions (`selectedPositions`, a full-N scan — see Deferred), draws a `samplePoints` stride sample of ≤ 50,000, and fits RANSAC (200 three-point hypotheses, seeded `mulberry32`, inlier threshold = 2 × `spacingOf(bounds, pointCount)` — 1.41 m demo, 0.45 m full) refined by PCA on the inliers (`smallestEigenvector` from `compute/cpu/normals.ts`, ruling 14 — no second Jacobi; the RANSAC normal's orientation is kept so A/B are stable). `tagSplit` then tags every selected point `SPLIT_A` (signed distance ≥ 0) or `SPLIT_B` over the full buffer; `edit.split = { fitted, inlierRatio }`, the toolbar's side select scopes the next op. Fewer than 3 points or a degenerate fit sets `edit.message`. Test data note: the planned 8-point fixture was collinear in xy (y = 0.375 x), so PCA's smallest axis was in-plane; the shipped test uses a y stride of 13,000.

### Export (`edit/export.ts`, `loader/loader.worker.ts`, `loader/useLoader.ts`)

`api.exportZip()` (busy-gated) slices `qpos.array` and `flagBytes` and transfers both to the loader worker (`export` on `LoaderIn`, ruling 8; 160 + 20 MB at 20M). The worker runs `compactPoints` (two-pass, preallocated: drops `DELETED` only, keeps hidden, preserves order, tracks the quantized min/max), `exportManifest` (version 1, `name (export)`, `source#export`, same bounds/crs/license/classMap, **one chunk** with dequantized bounds) and `buildZip` (`fflate.zipSync`, `points.bin` stored at level 0 + `manifest.json`), transfers the zip back (`exportDone`) and releases its inputs (A6). Main thread: Blob → `<a download="export.zip">`, `busy = false`, `message = exported N points`; `exportError`, a `postMessage` throw and a worker teardown mid-export all clear `busy`. Re-open is a fresh page load (ruling 7): unzip into `public/data/<name>/`, `?data=<name>` (`[a-z0-9-]+`). Verified at 2M: 962,730 deleted → `count 1,037,270`, `points.bin` = 1,037,270 × 8 B, 8,299,088-byte zip, 33.4 ms busy span; re-opened as `?data=export` at 1,037,270/1,037,270, 1/1 chunks, the deleted rectangle visibly cut out. At 20M (2,585,049 deleted): `count 17,414,951`, `points.bin` 139,319,608 B = 17,414,951 × 8, zip **139,320,509 B**, **398 ms** busy span; `unzip -l` + manifest `pointCount 17414951`, 1 chunk (not re-opened at 20M).

### UI (`ui/Toolbar.tsx`, `ui/LassoOverlay.tsx`, `ui/keys.ts`)

`keyAction()` is a pure map (ruling 2: `L Esc I X Delete/Backspace U C S`, `⌘/Ctrl+Z`, `⇧⌘Z`; `F`/`H` unchanged, `H` stays HUD; `U` is `showAll`: `unhideAll` through the undo ring, then `showAllLayers`, which is outside it) on the root's `onKeyDown` (ruling 10, no `activeElement` check) — it bails on modified letters so browser shortcuts pass through and returns early for `SELECT`/`INPUT` targets so the panel's controls don't fire ops. Click pick = `pointerdown` → `pointerup` on the root with < 4 px travel, primary button only; plain = replace (a miss clears the selection), `⇧` = add, `⌥` = subtract (ruling 16, same modes as the lasso). `LassoOverlay` is an SVG sibling of `<Scene>` (`inset: 0`, and explicit `width/height: 100 %` — an `<svg>` is a replaced element and sat at 300×150 without it) that only draws the stroke (`pointer-events: none`). The stroke is read by native pointer listeners on the viewer root (left button or one finger on the canvas, pointer capture on the root; a second finger drops it), so wheel, right-drag and pinch still reach OrbitControls. `EditRunner` keeps the controls enabled and unmaps `mouseButtons.LEFT` / `touches.ONE` in the lasso tool (amendment A13, replacing ruling 6's `controls.enabled = false`); three-stdlib's OrbitControls takes no pointer capture and treats an unmapped button as no gesture. Held `Space` on the focused root flips `edit.tool` to `orbit` and back on keyup or blur (`spring` ref; picks are off meanwhile). Double-click → orbit is decided by where the last press landed, because the capture retargets the `dblclick` itself to the root. A stroke under `MIN_LASSO_AREA` (16 px², `polyArea`) is dropped instead of replacing the selection with nothing. `ops.isolate` returns `null` without a visible subject, so `I` with nothing selected no longer hides every point. `<Canvas>` is pinned `position: absolute; inset: 0` so the r3f wrapper and the overlay share the root box. Toolbar buttons `preventDefault` on mousedown so the root keeps focus; the split-side `<select>` takes focus normally. Two React bugs found in the browser: reading `e.currentTarget` inside a `setState` updater (nulled by then → unmounted the viewer), and the SVG sizing above.

### Measured

Budget 100 %, 1277×860, home pose, console 0 errors throughout (the three benign three.js warnings only). 2M numbers from the implementation tasks; 20M from one session on the full set after `20,000,000/20,000,000` (`?data=full`).

| op | 2M | 20M |
|---|---|---|
| pick, wall (`edit.pickMs`, 5 cursors) | 2.12 mean (7.2 first incl. compile; 3.6–4.9 via the click path) | 36.7 / 90.4 / 102.9 / 103.0 / 145.9 (mean 95.8; Task 6 session 15–144) |
| lasso replace, 30–70 % square: gpu / readback / selected | 0.131 / 12.3 ms / 1,725,277 (`cpuLasso` exact match) | 1.11 / 139.8 ms / 16,772,354 (Task 6 session: 1.11–1.18 / 137–175 / 17,253,695) |
| lasso add, 50–90 % square | 0.066 / 6.8 ms / 1,840,478 | 7.21 (first after a frame; 0.98 on repeat) / 166.8 ms / 18,150,830 |
| lasso subtract, 30–70 % square | 0.131 / 6.4 ms / 115,201 (= add − replace) | 1.11 / 173.2 ms / 1,378,476 (= 18,150,830 − 16,772,354) |
| lasso wall (`api.lasso` → `busy` false: undo copy + kernel + readback + `scanFlags`) | — | 311–378 ms |
| `hide()` on the selection (CPU pass + 20 MB upload + recount) | — | 146.9 ms (16,772,354 hidden) |
| `del()` on a 2,585,049-point selection | — | 123.8 ms |
| `undo()` / `redo()` of a whole-buffer op | — | 51.1 / 41.5 / 51.7 / 50.6 ms |
| `unhideAll()` with nothing hidden (full pass, `dropLast`) | — | 100.9 ms |
| `split()` on the selection | `fitted true, inlierRatio 0.147` (1,676,881 pts) | 489 ms (16,772,354 pts → A 5,916,458 / B 10,855,896, `inlierRatio 0.053`) |
| export (busy span) / zip | 1,037,270 pts, 33.4 ms, 8,299,088 B | 17,414,951 pts, 398 ms, 139,320,509 B |
| frame ms at home pose: no edits / 16.8M selected (tint) / 16.8M split-tagged / 16.8M hidden / 2.6M deleted | 4.17 (vsync floor) in every state | 33.30 / 33.19 / 33.20 / 18.96 / 30.12 |

- The lasso kernel is 1.0–1.2 ms at 20M (thread per word, 5M threads) — the 20 MB readback (135–173 ms) and the CPU bookkeeping (undo copy 20 MB, `scanFlags` one 20M-byte pass) are the cost; see Deferred for why the partial-readback fallback was not taken.
- `pickMs` is wall time including queued render frames; the two 20M-thread passes plus reset are not timestamp-queried. At 2M (4 ms frames) it reads 2–5 ms. The deslop pass batched reset + depth + index into one `computeAsync([...])` submit (one encoder, same-queue order carries the atomic dependency): 2.6–2.9 ms at 2M after the change; the 20M rows above are from the three-submit version.
- The tint adds no measurable frame cost (33.2–33.3 ms with 0 or 16.8M points tinted); hiding 16.8M points drops the frame to 19 ms because collapsed quads rasterise nothing.
- Undo of a `split` leaves `edit.split` stale (Deferred).
- Screenshots (`.playwright-mcp/`, 2M): `task5-1-selected-tint.png` / `task5-2-hidden.png` / `task5-3-undo.png` (tint, hide, undo round-trip), `task-6-lasso-2m.png`, `p5-pick.png`, `p5-lasso-drawing.png` (SVG polygon, accent stroke, dashed), `p5-lasso.png`, `p5-split.png` (teal/orange sides), `p5-isolate.png`, `p5-export.png` (re-opened export with the deleted rectangle cut out).

## Phase 0 spike findings (three 0.186.0)

Machine: Apple M4 Max, macOS 25.6.0, Chromium 153.0.8010.48 (Playwright), WebGPU adapter `apple` / `metal-3`, DPR 1, 240 Hz rAF cap (4.17 ms empty frame). Run: `?n=2000000&size=3|8`.

- Point draw mechanism: **Sprite quads** (`THREE.Sprite` + `PointsNodeMaterial`, `sizeNode` in px, `sizeAttenuation=false`); verts/point = 4 (2 tris); HUD `pts 0  tris 4000001` at 2M (the +1 is the renderer's output-quad pass, see below).
  - Primary path (`THREE.Points` + `PointsNodeMaterial.sizeNode`) rendered but check 5.3 **failed**: `?size=8` identical to `?size=3`, always 1 px. No console error; three's own docs in `PointsNodeMaterial.js` state WebGPU point-list only supports 1 px and `sizeNode` "has no effect when the material is used with Points and a WebGPU backend". HUD on that path: `draws 2  pts 2000000  tris 1`.
  - Brief's fallback used `SpriteNodeMaterial.scaleNode`; per `SpriteNodeMaterial.setupPositionView` that scale is world units × `-viewZ` when `sizeAttenuation=false` (not px). `PointsNodeMaterial` on a `Sprite` takes `setupVertexSprite`, which adds `sizeNode * DPR / (viewport/2) * clip.w` → true pixel size. Used that instead.
- Positions: `StorageInstancedBufferAttribute(Uint32Array, 2)` → `uint32x2` instanced attribute; bit-unpack in vertex (`x = w.x & 0xffff`, `y = w.x >> 16`, `z = w.y & 0xffff`, `cls = (w.y >> 24) & 0xff`). No pipeline/shader errors mentioning `qpos`, `uvec2` or `vertex buffer`.
  `uint16x3` is not a WebGPU vertex format; `uint16x4` would block compute reads (no u16 in WGSL). Words layout = disk bytes.
- Point index in vertex stage: `instanceIndex` (`storage(attr,'uvec2',n).toAttribute()` reads per-instance).
- Bounds: set `geometry.boundingBox/boundingSphere` manually. Points path: culling verified with stock `Points` (`pts 2000000 → 0`). Sprite path: `Sprite.intersectsFrustum` calls `frustum.intersectsSprite` (unit sphere at object origin, ignores geometry bounds); overriding it with `frustum.intersectsObject(sprite)` makes the manual sphere effective — verified `tris 4000001 → 1` with the cloud off-screen, back to `4000001` on return.
- `draws` never reaches 0: `WebGPURenderer` renders to an internal target and blits with a fullscreen quad (`_renderOutputLayers`), which counts as `draws 1  tris 1`. Off-screen HUD = `draws 1  pts 0  tris 1`.
- `renderer.info` counters read 0 from r3f's `useFrame` unless `info.autoReset=false` (set once in `SpikeApp`'s renderer factory) and the app resets after reading (`Hud`): three's internal rAF (`Animation.js`) calls `info.reset()` every tick and races r3f's loop.
- `info.render.timestamp` stays 0 unless `renderer.resolveTimestampsAsync('render')` is awaited; with that it reported 11–17 ms per resolve at 2M/size 3, but resolves span several frames so it is not a per-frame number. Wall clock is the reliable metric for now.
- 2M @ size 3: 4.9–5.7 ms / ~180–200 fps (rAF wall clock, GPU bound above the 4.17 ms vsync). 2M @ size 8: 6.6–7.3 ms / ~140–150 fps. 1 px `Points` path: 4.17 ms / 240 fps (vsync capped).
- Console: 0 errors. Warnings (benign): `THREE.Clock: This module has been deprecated. Please use THREE.Timer instead.` (drei) and `THREE.WebGPURenderer: PCFSoftShadowMap has been removed. Using PCFShadowMap instead.` (r3f default shadow type).
- Type deviations vs brief: `Points` typings lack `count` (runtime uses `object.count` for instance count; `Sprite` has it typed). `extend(THREE as any)` and `__spike` casts as briefed. `window.__spikeCamera/__spikeControls/__spikeGl` exposed from `SpikeApp` for headless checks.

### Compute: raw WGSL (`wgslFn`) writes flags, vertex reads them (Task 4)

Run: `?n=2000000&size=3`. Console: 0 errors (same two benign warnings as above).

- **`wgslFn` storage pointer params work.** `fn classifyEast(qpos: ptr<storage, array<vec2<u32>>, read_write>, flags: ptr<storage, array<u32>, read_write>, word: u32, count: u32)` compiles and runs. `WGSLNodeFunction.js` parses any `ptr<…>` param as type `pointer` (`renderers/webgpu/nodes/WGSLNodeFunction.js`, `resolvedType.startsWith('ptr')`); `FunctionCallNode.generate` emits `&` + the node's property name (`nodes/code/FunctionCallNode.js:107-119`), which for storage buffers is `NodeBuffer_N.value` (`WGSLNodeBuilder.getPropertyName`, storage buffers are wrapped in `struct NodeBuffer_NStruct { value: array<T> }`). Generated call: `nodeVar0 = classifyEast( &NodeBuffer_992.value, &NodeBuffer_993.value, instanceIndex, 2000000u );`. Params are passed as a **named object** (`FunctionCallNode` accepts object or positional array; object matched by param name).
- **Void `wgslFn` calls are silently dropped in three 0.186.** First attempt (`-> void`, call as a bare statement, then with `.toStack()`) compiled to an empty kernel body (`// code … if ( instanceIndex >= … ) { return; }` and nothing else); the flags buffer read back all zeros and no red points. Cause: `FunctionCallNode.generate` returns the call snippet but never emits its own statement line (no `addLineFlowCode`, unlike `AssignNode`/`VarNode`/`LoopNode`/`ExpressionNode`), and `StackNode.build` ignores the return value of `node.build(builder, 'void')`. Fix: kernel returns `u32` and the call is consumed with `.toVar()` (`VarNode` always emits `nodeVar = …`). Rule for Task 6: **every `wgslFn` kernel entry returns a value and is `.toVar()`-ed**, or the store is done in TSL (`flags.element(i).assign(wgslFn(...))`). Not the brief's Step 2 fallback — pure-TSL kernels not needed.
- `toReadOnly()` **must not** be used on a storage node shared between compute and render: `setAccess` mutates the node, and `WGSLNodeBuilder.getNodeAccess` (`renderers/webgpu/nodes/WGSLNodeBuilder.js:1254`) already forces `read` bindings for non-compute stages. Same `storage()` node is bound `var<storage, read_write>` in compute and `read` in vertex with no extra call.
- **Nested `select()` in the vertex stage can hoist a shared node's first read into a branch (Phase 4, Task 5).** `select(shading.equal(0), 1, select(shading.equal(1), lambert, lambert.mul(ao)))` compiled to `if/else`, and the node builder emitted the first evaluation of the cached `modelViewMatrix` / `v_positionView` variables inside the `shading == 1` branch (where `positionView` was first referenced); the clip-space line after the branch read `v_positionView` unassigned on the other two paths, so every quad landed at one off-screen clip position and nothing rendered. Verified via `renderer.debug.getShaderAsync` WGSL dump. Rule: **mode blends in the vertex stage are branchless (`step`/`mix`); never let the first use of `positionView`/`modelViewMatrix` (or any shared cached node) sit inside a `select` branch.** `select` over purely local nodes (the oct-fold branches) is fine.
- **The same trap in reverse (Phase 7, layer masks).** The colour-mode `select()` chain (`mode == 1 / 2 / 3`) is the *first* use of `cls` and of the segment-id byte, so the builder assigned them inside those branches (`nodeVar5` under `mode == 2`, `nodeVar7` under `mode == 3`) while the size term — straight-line code after the branch — read them for the mask bits. Outside the matching colour mode both read 0, so every point took class 0's / segment 0's bit: hiding a class did nothing, hiding class 0 or soloing any layer blanked the view, and whoever tested in class colour mode saw class masks work. Fix: the mask reads its own class byte and segment id (fresh node chains, inlined into the size term), leaving the colour chain's branch-local vars alone. `fbyte` was unaffected because its first use is a straight-line varying. Rule: **a node whose first use sits inside a branch must not be shared with anything outside it** — `__pcv.shaderWgsl()` plus the check in `scripts/bench.md` catches it.
- **Index path:** `instanceIndex` in the vertex stage is the point index (Sprite instancing), `instanceIndex` in compute is `globalId.x` = word index. `flags[idx >> 2] >> ((idx & 3) * 8) & 0xff` gives the point's byte. Verified: east half (x > 500, screen lower-left from the default camera) red, west keeps class colours; GPU readback of the flags buffer counts 998,869 east points = CPU count over `qposAttr.array`. `vertexIndex` not needed.
- **Thread-per-word rule:** flag bytes are packed 4 per u32; the kernel dispatches `ceil(n/4)` threads and each stores one whole word (no atomics, no partial-byte writes). Any later pass writing flags (lasso, select, delete) must also be thread-per-word, or use `atomicOr`/`atomicAnd` on a `storage(...).toAtomic()` node if it needs per-point writes.
- **Timing (2M points, 500k words):** `submit` = CPU encode+submit time of `renderer.computeAsync` (it is `await init(); this.compute(...)`, `Renderer.js:2992-2998`, and does **not** await GPU completion — not a wall-clock kernel time). HUD number 1.0–1.6 ms is the first effect-run dispatch; `<StrictMode>` double-mounts so it is actually the second dispatch (pipeline already cached), the gap is not attributable to pipeline compile without a non-StrictMode measurement. Repeat dispatches from the console: 0.0–0.1 ms; GPU via `resolveTimestampsAsync('compute')` 0.066–0.197 ms (Metal timestamp granularity, values quantise to 0.066/0.131/0.197). `timestamp-query` **available** (`hasFeature('timestamp-query') === true`); `resolveTimestampsAsync` returns the duration and also writes `info.compute.timestamp`. `THREE.TimestampQuery.COMPUTE` exports from `three/webgpu` (`constants.js`, `{ COMPUTE: 'compute', RENDER: 'render' }`). Requires `trackTimestamp: true` at renderer construction.
- `renderer.getArrayBufferAsync(flagsAttr)` works for readback/verification; it throws (`Cannot read properties of undefined (reading 'size')`) if the attribute was never bound by any pipeline yet.
- `StrictMode` double-invokes `useMemo`; debug handles (`window.__spikePoints`) must be set from the effect on the committed object, not inside `useMemo`.
- Type deviations: `StorageBufferNode` is generic in `@types/three` (`StorageBufferNode<'uvec2'>`); a `wgslFn` call is typed as untyped `Node` (no `.toVar`), cast to `Node<'uint'>`.

### Scale (synthetic, M4 Max, Chromium 153.0.8010.48)

Run: `?n=<N>&size=3`, headless Chromium via Playwright MCP, default camera then ~2 s programmatic orbit (camera position rotated around `OrbitControls.target` in 20 steps, `controls.update()` each step), HUD read after a 3–5 s settle. `synthetic gen ms` = `console.time/timeEnd('synthetic')` around `makeSyntheticCloud` in `SpikePoints.tsx`; two values because `<StrictMode>` double-invokes `useMemo`.

| N | frame ms (default → post-orbit) | fps (default → post-orbit) | tris/frame | flags compute submit / gpu ms | synthetic gen ms (×2, StrictMode) | GPU mem MiB (computed buffers) | GPU mem MiB (proxy: GPU-process RSS delta) |
|---|---|---|---|---|---|---|---|
| 2M | 4.82 → 6.37 | 208 → 157 | 4,000,001 | 1.50 / 0.066 | 134.0, 136.4 | 17.2 (pos 16M + flags 2M) | n/a (not isolated; see note) |
| 10M | 25.10 → 24.68 | 40 → 41 | 20,000,001 | 0.90 / 0.262 | 655.1, 736.3 | 85.8 (pos 80M + flags 10M) | baseline before 20M load |
| 20M | 64.94 → 65.03 | 15 → 15 | 40,000,001 | 2.50 / 0.000 (default limits, compute failed) → **1.10 / 0.524 (after `requiredLimits` fix, adapter-clamped, see below)** | 1354.9, 1330.3 | 171.7 (pos 160M + flags 20M) | +77.4 MiB (GPU-process RSS: 225.5 MiB → 302.9 MiB, before→after 20M load) |

Notes:
- **GPU mem MiB (computed)** = `positions N×8 B + flags ceil(N/4)×4 B` (≈ `N×9` bytes), geometry/uniforms negligible, per brief. Not measured VRAM.
- **GPU mem MiB (proxy)** = `ps -eo rss,command` RSS (already KiB) of the Chromium `--type=gpu-process` helper for the session's browser, before vs. after navigating to `?n=20000000` (10M was already loaded as the "before" state). Apple Silicon is unified memory, so process RSS is a loose upper-bound proxy, not a VRAM reading; Chrome's task manager GPU-memory column is unavailable headlessly, per brief. Renderer-process RSS for the tab itself stayed flat (~484–489 MiB) across the 10M→20M transition, consistent with the flags compute buffer failing to allocate rather than the position buffer growing further.
- **Adapter-limit caveat**: compute over a single storage binding of `N×8` B (the `qpos` buffer) needs the adapter's `maxStorageBufferBindingSize` ≥ `N×8`; below that, the binding must be chunked into multiple storage buffers each ≤ the adapter's limit (not implemented here — out of scope for the spike).
- **20M flags-compute allocation failure**: `THREE.WebGPURenderer` throws 4 `Uncaptured WebGPU GPUValidationError`s on every frame once `n=20000000`: the `qpos` storage-buffer binding used by the compute pass is `160,000,000` B, exceeding the device's default `maxStorageBufferBindingSize` (`134,217,728` B = 128 MiB, the WebGPU spec default that three requests unless `requiredLimits` is set at `renderer.init()`). The adapter itself reports `maxStorageBufferBindingSize` / `maxBufferSize` = `4,294,967,292` B (`navigator.gpu.requestAdapter()` → `adapter.limits`), so this is a **default-limits ceiling, not a hardware ceiling** — fixable by requesting a higher `maxStorageBufferBindingSize` in `requiredLimits` when creating the device (Task 6+). Largest N the compute pass supports unmodified: `floor(134,217,728 / 8) = 16,777,216` (2^24) points, since positions are the larger of the two storage bindings (`N×8` B vs `flags` `N` B).
  - The **render path is unaffected**: `qpos` is read in the vertex stage via `.toAttribute()` (an instanced vertex-buffer read, bound under `maxBufferSize`, not `maxStorageBufferBindingSize`), so 20M still renders correctly (`tris 40000001`, matches 2×N+1) — only the flags-compute-driven "east highlight" silently no-ops (flags buffer stays zero, so `isEast` is always false; base class colours still show).
  - Tab did **not** crash: it kept accepting the orbit script and updating the HUD after the errors.
- Console (2M, 10M): 0 errors, 2 benign warnings (same as above). Console (20M): the 4 `GPUValidationError`s above, 6 warnings total (2 benign + WebGPU's own duplicate `[Invalid BindGroup]`/`[Invalid CommandBuffer]` warning echoes), 0 crashes.
- `performance.memory` at 20M (Chromium, post-orbit): `usedJSHeapSize` 278.8 MB / `totalJSHeapSize` 280.3 MB / `jsHeapSizeLimit` 4,395.6 MB — JS heap only, does not include GPU buffers.
- Screenshot: (screenshot taken during the spike; not in repo).
- **Fix: `requiredLimits` raises the 20M compute ceiling, clamped to the adapter.** Default device (above) caps `maxStorageBufferBindingSize` at 128 MiB. `three` 0.186's `WebGPUBackend` forwards `parameters.requiredLimits` straight to `adapter.requestDevice()` (`WebGPUBackend.js:71,97,247`), and `WebGPURenderer`'s constructor forwards its own `parameters` object to the backend unchanged (`WebGPURenderer.js:75`) — so passing `requiredLimits` at `new THREE.WebGPURenderer({...})` construction is enough, no other plumbing needed. `SpikeApp.tsx` now calls `navigator.gpu.requestAdapter()` itself before constructing the renderer and passes `requiredLimits: { maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize }` — i.e. the adapter's *own* reported max, not a hard-coded guess, so `requestDevice()` cannot fail from asking for more than the adapter supports; if `requestAdapter()` returns `null`, `requiredLimits` is omitted entirely and the renderer falls back to whatever default WebGPU picks. Only `maxStorageBufferBindingSize` is requested: the compute-pass error at 20M cited only that limit (128 MiB default), and the default `maxBufferSize` (256 MiB) already covers the 160 MB position buffer needed at 20M, so raising it had no evidence behind it and was dropped. This adapter's (M4 Max, Metal) reported `maxStorageBufferBindingSize` = **`4,294,967,292` B** (~4 GiB, via `navigator.gpu.requestAdapter().limits`), so the requested limit at runtime was that full value, not a fixed 1 GiB.
  - **Result at 20M, re-measured (post round-2 fix, adapter-clamped)**: 0 `GPUValidationError`s (console: 0 errors, 2 benign warnings, same as 2M/10M). `#compute`: `flags compute: 5000000 words, submit 1.10 ms, gpu 0.524 ms` (nonzero, real dispatch). HUD after settle: `65.54 ms  15 fps  draws 2  pts 0  tris 40000001` — frame time/fps unchanged from the render-only numbers in the table above (render path was never the bottleneck here; raising the limit only unblocked the compute pass). East half renders red (screenshot taken during the spike; not in repo), west half keeps class colours — flags buffer is now actually written.

## Phase 1: data pipeline

**Source tile**: Vancouver Open Data 2022 LiDAR, tile `491000_5458000` (downtown), `https://webtransfer.vancouver.ca/opendata/2022LiDAR/491000_5458000.zip`. Licence: Open Government Licence – Vancouver (`https://opendata.vancouver.ca/pages/licence/`). Imported as `data/raw/vancouver-downtown.las`, CRS UTM 10N metres (WKT VLR).

### Point format (`points.bin`)

8 bytes/point: 4 little-endian `uint16` words, `[x, y, z, packed]`.
- `x/y/z`: quantized position. `quantize_cloud` maps the float64 metre AABB to `q = round((p − min) / (max − min) × 65535)` per axis, clamped to `QMAX = 65535`; a degenerate axis (`min == max`) quantizes to all zero. Dequantizing (`p ≈ min + q/65535 × (max − min)`) is accurate to within half a quantization step per axis.
- `packed`: `intensity8 | (cls << 8)`. Intensity is the raw LAS `uint16` intensity normalized to `uint8` by p1–p99 clamping (`p99 == p1`, i.e. no intensity recorded → all zero, no divide-by-zero). Classification is the raw ASPRS `uint8` code, unclamped — `packed >> 8` recovers it directly from a `<u2` read of word 3.

### Manifest schema (`manifest.json`)

```json
{ "version": 1, "name": "vancouver-downtown",
  "source": "https://webtransfer.vancouver.ca/opendata/2022LiDAR/491000_5458000.zip",
  "license": "Open Government Licence – Vancouver",
  "crs": "<WKT string from the tile's WktCoordinateSystemVlr>", "units": "m",
  "bounds": {"min": [491000.0, 5458000.0, -39.07], "max": [491999.999, 5458999.999, 398.347]},
  "pointCount": 20000000, "bytesPerPoint": 8, "file": "points.bin",
  "classMap": {"1": "Unclassified", "2": "Ground", "3": "Low Vegetation",
               "5": "High Vegetation", "6": "Building", "7": "Low Point (Noise)"},
  "chunks": [{ "offset": 0, "count": 78432, "bounds": {"min": [x, y, z], "max": [x, y, z]} }, "..."] }
```
`classMap` lists only classes present in that dataset (both the full and demo manifests carry all six classes above, matching the raw tile). `chunks[i].offset` is in points; `offset_{i+1} = offset_i + count_i`, contiguous and ascending from 0. Chunk `bounds` are tight per-chunk AABBs in metres. `file` resolves relative to the manifest's own URL.

### Chunking

64 m XY grid, anchored at the dataset's own `bounds.min` (not per-chunk). Cell index `(ix, iy) = floor((xy − min) / 64)`, clipped to `ceil(span / 64) − 1` per axis so a point exactly on the max edge folds into the last row/column instead of overflowing a phantom extra cell. Chunks are iterated row-major on `key = iy × nx + ix`; empty cells are omitted entirely (no zero-count entries in `manifest.chunks`). Within each chunk, point order is a seeded shuffle (`numpy.random.default_rng(seed).shuffle`) before writing — so any prefix of a chunk is a uniform random subsample of that chunk. That's what lets the viewer's point-budget slider truncate each chunk's read (fewer bytes fetched per chunk) without introducing spatial or class bias; verified by test: the first 10% of each chunk's classes match the full chunk's class proportions within ±3 pp. `--demo` does not requantize — it takes a seeded global permutation of the already-quantized full-set points and re-chunks, reusing the full set's `bounds` exactly, so full and demo manifests always share identical bounds.

### Unit handling

`resolve_units` resolves horizontal and vertical linear units *separately* (a State Plane tile can carry US-survey-foot XY with NAVD88-metre Z), in this order: explicit `--units`/`--z-units` flags win outright when both are given; otherwise a WKT VLR (`WktCoordinateSystemVlr.string`), searched in both `header.vlrs` **and** `header.evlrs` (the SF 2024 3DEP tile kept it in an EVLR only; `header.evlrs` is `None` on LAS 1.2, so both must be checked); otherwise GeoTIFF keys. The horizontal unit is the last `UNIT[`/`LENGTHUNIT[` keyword before any `VERT_CS[`/`VERTCRS[` block, the vertical unit is the first one after it. `_UNIT_RE = re.compile(r'(?<![A-Z])(?:LENGTH)?UNIT\["([^"]+)"')` matches only whole `UNIT[`/`LENGTHUNIT[` keywords — the negative lookbehind rejects `ANGLEUNIT[` (the GEOGCS degree unit embedded earlier in the same WKT), which would otherwise be picked up as a spurious linear unit. Absent a WKT VLR (older LAS 1.2/1.3 tiles carry GeoTIFF keys instead), `GeoKeyDirectoryVlr` keys are read: `3076` (`ProjLinearUnitsGeoKey`, horizontal) and `4099` (`VerticalUnitsGeoKey`, vertical), values `9001` metre / `9002` international foot / `9003` US survey foot. If neither source resolves a unit, `resolve_units` raises unless the corresponding `--units`/`--z-units` flag was given explicitly.

This machinery was exercised, and ultimately not enough on its own: three USGS 3DEP tiles were vetted and rejected as the dataset source before Vancouver — `la_6482_1836a` (LA 2016), `sf_b23_05050270` (SF 2024), `nyc_sandy_18TWL835045` (NYC Sandy 2013). All three resolve units fine but carry only the 3DEP baseline classification set (1 Unclassified, 2 Ground, 7 Low Point/Noise, 9 Water, 17 Bridge Deck, 18 High Noise) — no building or vegetation classes at all — so none can pass the vetting rule (class 6 Building ≥ 3%, class 5 High Vegetation ≥ 3%, raw count ≥ 5M) regardless of correct unit resolution. Vancouver 2022 open data classifies building and vegetation directly and replaced 3DEP as the source (master spec amendment A10).

### Raw tile

51,494,885 points.

`--stats` class table (Task 5):
```
points: 51,494,885
bounds (m): min [491000.0, 5458000.0, -39.303] max [491999.999, 5458999.999, 398.347]
unit source: wkt (xy ×1.000000, z ×1.000000)
classes:
    1 Unclassified                  6,720,654  13.05%
    2 Ground                       12,081,486  23.46%
    3 Low Vegetation                  102,377   0.20%
    5 High Vegetation               7,807,894  15.16%
    6 Building                     24,495,564  47.57%
    7 Low Point (Noise)               286,910   0.56%
intensity p1/p50/p99: 4 / 157 / 832
```
Load time (Task 5 `--stats` run, cold cache): 1.2 s (51,494,885 points).

### Preprocess build and outputs

**Preprocess build** (`--max-points 20000000 --demo 2000000 --cell-size 64 --name vancouver-downtown`): load 0.9 s (warm cache), `total 8.3 s` (script-reported), wall clock (zsh `time`) `6.51s user 1.20s system 91% cpu 8.409 total`. Well under the spec's 2-minute target for 20M points on an M4 Max.

**Full dataset** (`data/processed/vancouver-downtown/`): 20,000,000 points, 256 chunks, `points.bin` 160,000,000 bytes.

**Demo dataset** (`data/processed/vancouver-downtown/demo/`): 2,000,000 points, 256 chunks, `points.bin` 16,000,000 bytes.

Both share bounds (m): min `[491000.0, 5458000.0, -39.07]` max `[491999.999, 5458999.999, 398.347]`.

### Hosting

Both datasets (`demo-*`, `full-*`) are flat GitHub Release assets on `v0.1-data`; `scripts/fetch-data.mjs` (`npm run data:demo`/`npm run data:full`) downloads and renames them into `public/data/<name>/{manifest.json,points.bin}`, skipping any file whose local size already matches the response `Content-Length`.

`check_hosting.py` against `demo-points.bin` and `full-points.bin` (Task 7, verbatim outcome):
- Redirect chain: `302 github.com/…/releases/download/v0.1-data/<asset>` → `206 release-assets.githubusercontent.com/…` (a signed, time-limited asset URL).
- `range 206`: **PASS** (status 206). `content-range`: **PASS** (`bytes 0-15/16000000` / `bytes 0-15/160000000`, 16-byte body). `accept-ranges` (informational): **PASS** (`bytes`).
- `cors hop 1` (the `github.com` 302) and `cors hop 2` (the `release-assets.githubusercontent.com` 206): **FAIL** on both — no `access-control-allow-origin` header on either hop, for any `Origin` sent.
- Exit code: 1 (CORS failure blocks an otherwise-clean Range result).

**Decision (user)**: keep the release as-is. The viewer loads `public/data/…` same-origin — the release URLs are only ever fetched by `scripts/fetch-data.mjs` during `npm run data:*`, never by the browser directly — so the missing `access-control-allow-origin` on the GitHub asset host does not block anything in-repo. Cross-origin hosting (e.g. a Lab-page embed that fetches the release URLs directly from the browser) is deferred to Phase 6.

**Loader contract** (per spec, for Phase 2+): chunks are fetched via HTTP `Range` requests against `points.bin`, using each chunk's `offset`/`count` from the manifest. If a response comes back `200` instead of `206` (no `Content-Range` — some hosts ignore `Range` on small files or cache misses), the loader falls back to a single full fetch of `points.bin` and slices chunks out of the buffer locally, rather than treating it as an error.

### Memory

`load_cloud` holds the whole tile as float64 XYZ (24 B/point) plus `uint16` intensity and `uint8` classification until `quantize_cloud` converts XYZ to `uint16`; at the raw tile's 51,494,885 points that's ~1.2 GB for XYZ alone while loading — consistent with the spec's ~1 GB-peak-at-20M estimate and the sub-9 s wall time observed (no swapping).
