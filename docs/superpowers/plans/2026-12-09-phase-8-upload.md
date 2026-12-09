# Phase 8 plan: open a local point cloud

Spec: `docs/superpowers/specs/2026-12-09-phase-8-upload-design.md`. Branch `phase-8-upload`, stacked on `claude/pointcloud-nov3-notes-d5ecba` (PR #2).

1. **Core** — `import/columns.ts` (writer, reservoir), `import/math.ts` (`rint`, `percentile`, `mulberry32`), `import/chunks.ts` (`chunkOrder`, grid), `import/build.ts` (`buildDataset`, `rechunk`), `import/types.ts`. Unit tests.
2. **Local source in the loader** — `DatasetSource = string | LocalDataset`; worker `start` with a Blob; segments bytes without a fetch; swap reset. Node test for the blob fetch through `fetchAll`.
3. **Tier 1** — `import/zip.ts` + round-trip test with `buildZip`; `import/index.ts` sniffing; `import.worker.ts`.
4. **UI** — drop overlay, Open button, progress / error message, Close link. Browser check of the swap matrix before any parser.
5. **Tier 2 parsers** (independent, one subagent each): `import/las.ts` + units + golden fixtures, `import/ply.ts`, `import/xyz.ts`.
6. **Gates** — `tsc`, vitest, build, pytest (fixture generator), xbrowser before / after, Chrome + WebKit interaction, ~1-unit PLY.
7. **Docs** — README, ARCHITECTURE (Phase 8 section, numbers), master spec A14. Draft PR, Todoist comment.
