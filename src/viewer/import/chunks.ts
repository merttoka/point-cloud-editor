import { mulberry32 } from './math'

export interface Grid { cell: number; ncx: number; ncy: number }

const POINTS_PER_CHUNK = 8000   // the demo's density: 2M points in 16 × 16 cells
const MAX_SIDE = 16             // chunks are draw calls; 256 is what phases 2–7 measured
const MAX_CELLS = 1 << 20

/** Cells per side for n points: 1 for a small cloud, 16 from ~2M up. */
export function gridSide(n: number): number {
  return Math.min(MAX_SIDE, Math.max(1, Math.round(Math.sqrt(n / POINTS_PER_CHUNK))))
}

/** `cell` given: preprocess.py's fixed grid. Omitted: `gridSide(n)` cells over the larger xy span. */
export function gridFor(spanX: number, spanY: number, n: number, cell?: number): Grid {
  const c = cell ?? (Math.max(spanX, spanY) / gridSide(n) || 1)
  const g = { cell: c, ncx: Math.max(1, Math.ceil(spanX / c)), ncy: Math.max(1, Math.ceil(spanY / c)) }
  if (!(g.ncx * g.ncy <= MAX_CELLS)) throw new Error(`chunk grid ${g.ncx} × ${g.ncy} is too large; use a bigger cell`)
  return g
}

/** Cell of a point at (dx, dy) from the bounds minimum; the max edge folds into the last cell instead of opening a new one. */
export function cellKey(g: Grid, dx: number, dy: number): number {
  return Math.min(Math.floor(dy / g.cell), g.ncy - 1) * g.ncx + Math.min(Math.floor(dx / g.cell), g.ncx - 1)
}

export interface Range { offset: number; count: number }

/**
 * Stable counting sort by cell, then a seeded shuffle inside each cell: the viewer draws a prefix of every chunk for
 * budget < 100%, so the order inside a chunk has to be random. Empty cells produce no chunk.
 */
export function chunkOrder(keys: Uint32Array, cells: number, seed = 1): { order: Uint32Array; ranges: Range[] } {
  const n = keys.length
  const start = new Uint32Array(cells + 1)
  for (let i = 0; i < n; i++) start[keys[i] + 1]++
  for (let c = 0; c < cells; c++) start[c + 1] += start[c]
  const next = start.slice(0, cells)
  const order = new Uint32Array(n)
  for (let i = 0; i < n; i++) order[next[keys[i]]++] = i
  const rand = mulberry32(seed)
  const ranges: Range[] = []
  for (let c = 0; c < cells; c++) {
    const s = start[c], e = start[c + 1]
    if (e === s) continue
    for (let i = e - 1; i > s; i--) {
      const j = s + Math.floor(rand() * (i - s + 1))
      const t = order[i]; order[i] = order[j]; order[j] = t
    }
    ranges.push({ offset: s, count: e - s })
  }
  return { order, ranges }
}
