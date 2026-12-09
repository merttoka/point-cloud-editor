import { describe, it, expect } from 'vitest'
import { mulberry32, percentile, rint } from './math'
import { ColumnWriter } from './columns'
import { cellKey, chunkOrder, gridFor, gridSide } from './chunks'
import { buildDataset, normalizeIntensity, rechunk } from './build'
import { unpackAttr, unpackWords, dequantize } from '../format/quant'
import { validateManifest } from '../loader/manifest'

describe('math', () => {
  it('rint rounds half to even like np.rint', () => {
    expect([0.5, 1.5, 2.5, 3.5, -0.5, -1.5, -2.5, 2.4, 2.6].map(rint).map((v) => v + 0)).toEqual([0, 2, 2, 4, 0, -2, -2, 2, 3])
  })
  it('percentile matches np.percentile (linear)', () => {
    const s = Float64Array.from({ length: 10_000 }, (_, i) => i)
    expect(percentile(s, 1)).toBeCloseTo(99.99, 10)
    expect(percentile(s, 99)).toBeCloseTo(9899.01, 10)
    expect(percentile([5], 50)).toBe(5)
    expect(percentile([1, 2, 4], 50)).toBe(2)
    expect(percentile([1, 2, 4], 75)).toBe(3)
  })
  it('mulberry32 is deterministic and in [0, 1)', () => {
    const a = mulberry32(7), b = mulberry32(7)
    for (let i = 0; i < 100; i++) { const v = a(); expect(v).toBe(b()); expect(v >= 0 && v < 1).toBe(true) }
  })
})

describe('ColumnWriter', () => {
  it('grows from a small start and keeps every point under the cap', () => {
    const w = new ColumnWriter({ coords: 'i32', intensity: 'u16', expected: 2 })
    for (let i = 0; i < 1000; i++) w.push(i, -i, 2 * i, i, i & 255)
    const c = w.finish()
    expect(c.n).toBe(1000); expect(c.seen).toBe(1000)
    expect(c.x[999]).toBe(999); expect(c.y[999]).toBe(-999); expect(c.intensity![500]).toBe(500); expect(c.cls[300]).toBe(300 & 255)
  })
  it('f32 columns are relative to the first point and skip non-finite points', () => {
    const w = new ColumnWriter({ coords: 'f32', intensity: 'none' })
    w.push(NaN, 0, 0, 0, 0)
    w.push(491000.25, 5458000.5, 12, 0, 2)
    w.push(491001.25, 5458002.5, Infinity, 0, 2)
    w.push(491001.25, 5458002.5, 13, 0, 2)
    const c = w.finish()
    expect(c.n).toBe(2); expect(c.offset).toEqual([491000.25, 5458000.5, 12])
    expect([c.x[1], c.y[1], c.z[1]]).toEqual([1, 2, 1]); expect(c.intensity).toBeNull()
  })
  it('past the cap it keeps a uniform reservoir sample', () => {
    const w = new ColumnWriter({ coords: 'i32', intensity: 'none', cap: 1000, seed: 3 })
    for (let i = 0; i < 100_000; i++) w.push(i, 0, 0, 0, 0)
    const c = w.finish()
    expect(c.n).toBe(1000); expect(c.seen).toBe(100_000)
    expect(new Set(c.x).size).toBe(1000)
    const mean = Array.from(c.x).reduce((a, b) => a + b, 0) / 1000
    expect(mean).toBeGreaterThan(45_000); expect(mean).toBeLessThan(55_000)
    expect([...c.x].filter((v) => v >= 50_000).length).toBeGreaterThan(420)
  })
})

describe('chunks', () => {
  it('gridSide scales with the point count and stops at 16', () => {
    expect([100, 8000, 100_000, 2_000_000, 20_000_000].map(gridSide)).toEqual([1, 1, 4, 16, 16])
  })
  it('gridFor: fixed cell like preprocess.py, adaptive otherwise, degenerate span is one cell', () => {
    expect(gridFor(127.5, 127.5, 200_000, 64)).toEqual({ cell: 64, ncx: 2, ncy: 2 })
    const g = gridFor(1000, 500, 2_000_000)
    expect(g.cell).toBe(62.5); expect(g.ncx).toBe(16); expect(g.ncy).toBe(8)
    expect(gridFor(0, 0, 10)).toEqual({ cell: 1, ncx: 1, ncy: 1 })
    expect(() => gridFor(1e9, 1e9, 10, 1)).toThrow(/too large/)
  })
  it('cellKey folds the max edge into the last cell', () => {
    const g = gridFor(128, 128, 1, 64)
    expect(cellKey(g, 0, 0)).toBe(0); expect(cellKey(g, 64, 0)).toBe(1); expect(cellKey(g, 128, 128)).toBe(3)
  })
  it('chunkOrder groups by cell, skips empty cells, permutes inside a cell', () => {
    const keys = Uint32Array.from({ length: 3000 }, (_, i) => (i % 3) * 2)   // cells 0, 2, 4 of 6
    const { order, ranges } = chunkOrder(keys, 6, 1)
    expect(ranges).toEqual([{ offset: 0, count: 1000 }, { offset: 1000, count: 1000 }, { offset: 2000, count: 1000 }])
    expect(new Set(order).size).toBe(3000)
    ranges.forEach((r, c) => { for (let j = r.offset; j < r.offset + r.count; j++) expect(keys[order[j]]).toBe(c * 2) })
    const first = Array.from(order.subarray(0, 1000))
    expect(first).not.toEqual(first.slice().sort((a, b) => a - b))   // shuffled, not in file order
    expect(chunkOrder(keys, 6, 1).order).toEqual(order)             // and reproducible
  })
})

function cloud(n: number, seed = 1) {
  const r = mulberry32(seed)
  const w = new ColumnWriter({ coords: 'f32', intensity: 'u16' })
  for (let i = 0; i < n; i++) w.push(1000 + r() * 200, 2000 + r() * 100, r() * 30, Math.floor(r() * 65535), [2, 5, 6][i % 3])
  return w.finish()
}

describe('buildDataset', () => {
  it('writes a valid manifest whose chunks tile the cloud', () => {
    const c = cloud(50_000)
    const { manifest, words } = buildDataset(c, { name: 'cloud', cell: 64 })
    expect(() => validateManifest(JSON.parse(JSON.stringify(manifest)))).not.toThrow()
    expect(manifest.pointCount).toBe(50_000); expect(words.length).toBe(100_000)
    expect(manifest.chunks).toHaveLength(8)   // 200 × 100 m at 64 m: 4 × 2
    expect(manifest.classMap).toEqual({ '2': 'Ground', '5': 'High Vegetation', '6': 'Building' })
    const { min, max } = manifest.bounds
    for (const ch of manifest.chunks) {
      for (let j = ch.offset; j < ch.offset + ch.count; j += 97) {
        const [qx, qy, qz, attr] = unpackWords(words[j * 2], words[j * 2 + 1])
        const p = [qx, qy, qz].map((q, a) => dequantize(q, min[a], max[a]))
        for (let a = 0; a < 3; a++) {
          const step = (max[a] - min[a]) / 65535
          expect(p[a]).toBeGreaterThanOrEqual(ch.bounds.min[a] - step); expect(p[a]).toBeLessThanOrEqual(ch.bounds.max[a] + step)
        }
        expect([2, 5, 6]).toContain(unpackAttr(attr).cls)
      }
    }
  })
  it('quantises to the full u16 range and round-trips within half a step', () => {
    const w = new ColumnWriter({ coords: 'i32', intensity: 'none' })
    w.scale = [0.01, 0.01, 0.01]; w.offset = [500, 0, -3]; w.unit = [2, 2, 1]
    const pts = [[0, 0, 0], [1000, 5000, 100], [12345, 2500, 50]]
    pts.forEach(([x, y, z]) => w.push(x, y, z, 0, 1))
    const { manifest, words } = buildDataset(w.finish(), { name: 't' })
    expect(manifest.bounds).toEqual({ min: [1000, 0, -3], max: [(12345 * 0.01 + 500) * 2, 100, -2] })
    const got = new Set<string>()
    for (let j = 0; j < 3; j++) got.add(unpackWords(words[j * 2], words[j * 2 + 1]).slice(0, 3).join())
    expect(got).toEqual(new Set(['0,0,0', `${rint(10 / 123.45 * 65535)},65535,65535`, '65535,32768,32768']))
    expect(manifest.chunks).toHaveLength(1)
  })
  it('a flat axis quantises to 0 and an empty file is an error', () => {
    const w = new ColumnWriter({ coords: 'f32', intensity: 'none' })
    w.push(0, 0, 3, 0, 0); w.push(1, 1, 3, 0, 0)
    const { manifest, words } = buildDataset(w.finish(), { name: 'flat' })
    expect(manifest.bounds.min[2]).toBe(3); expect(manifest.bounds.max[2]).toBe(3)
    expect(words[1] & 0xffff).toBe(0); expect(words[3] & 0xffff).toBe(0)
    expect(() => buildDataset(new ColumnWriter({ coords: 'f32', intensity: 'none' }).finish(), { name: 'e' })).toThrow(/no points/)
  })
  it('normalizeIntensity stretches p1–p99 and zeroes a flat column', () => {
    const out = normalizeIntensity(Uint16Array.from({ length: 10_000 }, (_, i) => i), 10_000)
    expect(out[0]).toBe(0); expect(out[9999]).toBe(255); expect([127, 128]).toContain(out[5000])
    expect(normalizeIntensity(new Uint16Array(100), 100).every((v) => v === 0)).toBe(true)
    expect(normalizeIntensity(null, 5)).toEqual(new Uint8Array(5))
    const f = normalizeIntensity(Float32Array.from({ length: 1000 }, (_, i) => i / 999), 1000)
    expect(f[0]).toBe(0); expect(f[999]).toBe(255)
  })
})

describe('rechunk', () => {
  it('splits a one-chunk dataset into a shuffled grid and carries the segment bytes', () => {
    const c = cloud(40_000, 5)
    const one = buildDataset(c, { name: 'one', cell: 1e6 })
    expect(one.manifest.chunks).toHaveLength(1)
    const seg = Uint8Array.from({ length: 40_000 }, (_, i) => one.words[i * 2] & 0xff)   // a byte derived from the point itself
    const r = rechunk(one.manifest, one.words, seg)
    expect(r.manifest.chunks.length).toBeGreaterThan(1)
    expect(() => validateManifest(JSON.parse(JSON.stringify(r.manifest)))).not.toThrow()
    for (let j = 0; j < 40_000; j++) expect(r.seg![j]).toBe(r.words[j * 2] & 0xff)
    const key = (w: Uint32Array) => Array.from({ length: 40_000 }, (_, i) => `${w[i * 2]}:${w[i * 2 + 1]}`).sort()
    expect(key(r.words)).toEqual(key(one.words))
    const { min, max } = r.manifest.bounds
    for (const ch of r.manifest.chunks) {
      const [qx] = unpackWords(r.words[ch.offset * 2], r.words[ch.offset * 2 + 1])
      const x = dequantize(qx, min[0], max[0])
      expect(x).toBeGreaterThanOrEqual(ch.bounds.min[0] - 1e-9); expect(x).toBeLessThanOrEqual(ch.bounds.max[0] + 1e-9)
    }
  })
  it('leaves multi-chunk datasets alone', () => {
    const b = buildDataset(cloud(20_000), { name: 'm', cell: 64 })
    expect(rechunk(b.manifest, b.words, null).words).toBe(b.words)
  })
})
