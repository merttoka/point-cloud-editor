import type { Manifest, ManifestChunk } from '../loader/manifest'
import { BYTES_PER_POINT, QMAX, WORDS_PER_POINT, dequantize, packAttr, packWords, type Bounds } from '../format/quant'
import type { Columns, V3 } from './columns'
import { cellKey, chunkOrder, gridFor } from './chunks'
import { percentile, rint } from './math'

// Mirrors tools/preprocess.py ASPRS (the manifest's classMap; the Layers card falls back to its own table).
const ASPRS: Record<number, string> = {
  0: 'Never Classified', 1: 'Unclassified', 2: 'Ground', 3: 'Low Vegetation', 4: 'Medium Vegetation', 5: 'High Vegetation',
  6: 'Building', 7: 'Low Point (Noise)', 9: 'Water', 10: 'Rail', 11: 'Road Surface', 13: 'Wire - Guard', 14: 'Wire - Conductor',
  15: 'Transmission Tower', 16: 'Wire-Structure Connector', 17: 'Bridge Deck', 18: 'High Noise',
}
export const className = (code: number) => ASPRS[code] ?? `Class ${code}`

export interface BuildOpts { name: string; source?: string; license?: string; crs?: string; cell?: number; seed?: number }
export interface Built { manifest: Manifest; words: Uint32Array }

const empty = (): Bounds => ({ min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] })

/** preprocess.py `normalize_intensity`: p1–p99 stretch to u8; a flat (or absent) column is all zeros. */
export function normalizeIntensity(src: Uint16Array | Float32Array | null, n: number): Uint8Array {
  const out = new Uint8Array(n)
  if (!src || n === 0) return out
  const sorted = src.slice().sort()
  const p1 = percentile(sorted, 1), p99 = percentile(sorted, 99)
  if (!(p99 > p1)) return out
  for (let i = 0; i < n; i++) out[i] = Math.min(255, Math.max(0, rint((src[i] - p1) / (p99 - p1) * 255)))
  return out
}

/**
 * The tail every format shares, in preprocess.py's order of operations: bounds → quantise → intensity → chunk grid →
 * sort by cell + shuffle → manifest. Words are written straight into their final order, so the cloud exists once as
 * columns and once as words.
 */
export function buildDataset(c: Columns, o: BuildOpts): Built {
  const n = c.n
  if (n === 0) throw new Error('no points found in the file')
  const cols = [c.x, c.y, c.z]
  const at = (a: number, i: number) => (cols[a][i] * c.scale[a] + c.offset[a]) * c.unit[a]

  const mn: V3 = [0, 0, 0], mx: V3 = [0, 0, 0], span: V3 = [1, 1, 1]
  for (let a = 0; a < 3; a++) {
    let lo = Infinity, hi = -Infinity
    for (let i = 0; i < n; i++) { const v = at(a, i); if (v < lo) lo = v; if (v > hi) hi = v }
    mn[a] = lo; mx[a] = hi; span[a] = hi > lo ? hi - lo : 1   // degenerate axis: the numerator is 0 everywhere, q stays 0
  }

  const grid = gridFor(mx[0] - mn[0], mx[1] - mn[1], n, o.cell)
  const keys = new Uint32Array(n)
  for (let i = 0; i < n; i++) keys[i] = cellKey(grid, at(0, i) - mn[0], at(1, i) - mn[1])
  const { order, ranges } = chunkOrder(keys, grid.ncx * grid.ncy, o.seed)

  const i8 = normalizeIntensity(c.intensity, n)
  const hist = new Uint32Array(256)
  const words = new Uint32Array(n * WORDS_PER_POINT)
  const q: V3 = [0, 0, 0]
  const chunks: ManifestChunk[] = ranges.map((r) => {
    const b = empty()
    for (let j = r.offset; j < r.offset + r.count; j++) {
      const i = order[j]
      for (let a = 0; a < 3; a++) {
        const v = at(a, i)
        if (v < b.min[a]) b.min[a] = v
        if (v > b.max[a]) b.max[a] = v
        q[a] = Math.min(QMAX, Math.max(0, rint((v - mn[a]) / span[a] * QMAX)))
      }
      const [w0, w1] = packWords(q[0], q[1], q[2], packAttr(i8[i], c.cls[i]))
      words[j * 2] = w0; words[j * 2 + 1] = w1
      hist[c.cls[i]]++
    }
    return { offset: r.offset, count: r.count, bounds: b }
  })

  const classMap: Record<string, string> = {}
  hist.forEach((k, code) => { if (k > 0) classMap[String(code)] = className(code) })
  const manifest: Manifest = {
    version: 1, name: o.name, source: o.source, license: o.license, crs: o.crs, units: 'm',
    bounds: { min: mn, max: mx }, pointCount: n, bytesPerPoint: BYTES_PER_POINT, file: 'points.bin', classMap, chunks,
  }
  return { manifest, words }
}

/**
 * A one-chunk dataset (every Export) keeps the source's point order, so a budget prefix would cut it spatially instead of
 * thinning it. Re-grid over the points' own extent and shuffle, carrying the segment bytes through the same permutation.
 */
export function rechunk(manifest: Manifest, words: Uint32Array, seg: Uint8Array | null, seed = 1): { manifest: Manifest; words: Uint32Array; seg: Uint8Array | null } {
  const n = manifest.pointCount
  if (manifest.chunks.length !== 1 || n < 2) return { manifest, words, seg }
  const { min, max } = manifest.bounds
  let x0 = QMAX, x1 = 0, y0 = QMAX, y1 = 0
  for (let i = 0; i < n; i++) {
    const w = words[i * 2], x = w & 0xffff, y = w >>> 16
    if (x < x0) x0 = x; if (x > x1) x1 = x
    if (y < y0) y0 = y; if (y > y1) y1 = y
  }
  const sx = (max[0] - min[0]) / QMAX, sy = (max[1] - min[1]) / QMAX
  const grid = gridFor((x1 - x0) * sx, (y1 - y0) * sy, n)
  if (grid.ncx * grid.ncy === 1) return { manifest, words, seg }
  const keys = new Uint32Array(n)
  for (let i = 0; i < n; i++) { const w = words[i * 2]; keys[i] = cellKey(grid, ((w & 0xffff) - x0) * sx, ((w >>> 16) - y0) * sy) }
  const { order, ranges } = chunkOrder(keys, grid.ncx * grid.ncy, seed)
  const out = new Uint32Array(words.length)
  const segOut = seg && new Uint8Array(n)
  const chunks: ManifestChunk[] = ranges.map((r) => {
    const lo = [QMAX, QMAX, QMAX], hi = [0, 0, 0]
    for (let j = r.offset; j < r.offset + r.count; j++) {
      const i = order[j], w0 = words[i * 2], w1 = words[i * 2 + 1]
      out[j * 2] = w0; out[j * 2 + 1] = w1
      if (segOut) segOut[j] = seg[i]
      const p = [w0 & 0xffff, w0 >>> 16, w1 & 0xffff]
      for (let a = 0; a < 3; a++) { if (p[a] < lo[a]) lo[a] = p[a]; if (p[a] > hi[a]) hi[a] = p[a] }
    }
    const dq = (v: number[]) => v.map((p, a) => dequantize(p, min[a], max[a])) as V3
    return { offset: r.offset, count: r.count, bounds: { min: dq(lo), max: dq(hi) } }
  })
  return { manifest: { ...manifest, chunks }, words: out, seg: segOut }
}
