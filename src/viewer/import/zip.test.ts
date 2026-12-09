import { describe, it, expect } from 'vitest'
import { strToU8, zipSync } from 'fflate'
import { readZip } from './zip'
import { buildDataset } from './build'
import { ColumnWriter } from './columns'
import { mulberry32 } from './math'
import { buildZip, compactPoints, exportManifest } from '../edit/export'
import type { Manifest } from '../loader/manifest'

function dataset(n: number) {
  const r = mulberry32(2)
  const w = new ColumnWriter({ coords: 'f32', intensity: 'u16' })
  for (let i = 0; i < n; i++) w.push(r() * 300, r() * 300, r() * 20, Math.floor(r() * 60000), 2)
  return buildDataset(w.finish(), { name: 'src', cell: 64 })
}
const sorted = (w: Uint32Array) => Array.from({ length: w.length / 2 }, (_, i) => `${w[i * 2]}:${w[i * 2 + 1]}`).sort()

describe('readZip', () => {
  it('re-opens what Export writes: same points, re-chunked, segments carried along', () => {
    const src = dataset(30_000)
    const flags = new Uint8Array(30_000); flags[5] = 4   // one deleted point
    const segIn = Uint8Array.from({ length: 30_000 }, (_, i) => (src.words[i * 2] & 1) + 1)
    const c = compactPoints(src.words, flags, 30_000, segIn)
    const segments = [{ id: 1, name: 'even', color: '#ff0000' }, { id: 2, name: 'odd', color: '#00ff00' }]
    const zip = buildZip(c.words, exportManifest(src.manifest, c.count, c.qmin, c.qmax, segments), c.seg)
    const d = readZip(zip)
    expect(d.manifest.pointCount).toBe(29_999)
    expect(d.manifest.chunks.length).toBeGreaterThan(1)          // Export writes one chunk; a budget prefix needs a shuffled grid
    expect(d.manifest.bounds).toEqual(src.manifest.bounds)
    expect(d.manifest.segments).toEqual(segments)
    expect(sorted(d.words)).toEqual(sorted(c.words))
    for (let j = 0; j < d.manifest.pointCount; j++) expect(d.seg![j]).toBe((d.words[j * 2] & 1) + 1)
    expect(d.notes).toEqual([])
  })
  it('finds the dataset inside a folder and keeps a multi-chunk manifest as it is', () => {
    const src = dataset(20_000)
    const zip = zipSync({ 'tile/manifest.json': strToU8(JSON.stringify(src.manifest)), 'tile/points.bin': new Uint8Array(src.words.buffer), 'points.bin': new Uint8Array(8) })
    const d = readZip(zip)
    expect(d.manifest.chunks).toEqual(src.manifest.chunks)
    expect(Array.from(d.words.subarray(0, 64))).toEqual(Array.from(src.words.subarray(0, 64)))
  })
  it('refuses archives that are not a dataset or lie about their size', () => {
    const src = dataset(1000)
    const m = (o: Partial<Manifest> = {}) => strToU8(JSON.stringify({ ...src.manifest, ...o }))
    const bin = new Uint8Array(src.words.buffer)
    expect(() => readZip(new Uint8Array([1, 2, 3]))).toThrow(/could not be read/)
    expect(() => readZip(zipSync({ 'a.txt': strToU8('hi') }))).toThrow(/no manifest\.json/)
    expect(() => readZip(zipSync({ 'manifest.json': strToU8('{"version":2}') }))).toThrow(/not valid/)
    expect(() => readZip(zipSync({ 'manifest.json': m() }))).toThrow(/no points\.bin/)
    expect(() => readZip(zipSync({ 'manifest.json': m(), 'points.bin': bin.subarray(0, 4000) }))).toThrow(/4,000 bytes; 1,000 points need 8,000/)
    expect(() => readZip(zipSync({ 'manifest.json': m({ file: '../points.bin' }), 'points.bin': bin }))).toThrow(/no \.\.\/points\.bin/)
    const big = { ...src.manifest, pointCount: 30_000_000, chunks: [{ ...src.manifest.chunks[0], offset: 0, count: 30_000_000 }] }
    expect(() => readZip(zipSync({ 'manifest.json': strToU8(JSON.stringify(big)) }))).toThrow(/limit is 20,000,000/)
    const none = { ...src.manifest, pointCount: 0, chunks: [{ ...src.manifest.chunks[0], offset: 0, count: 0 }] }
    expect(() => readZip(zipSync({ 'manifest.json': strToU8(JSON.stringify(none)), 'points.bin': new Uint8Array(0) }))).toThrow(/no points/)
  })
  it('opens without segments when their file is missing, and says so', () => {
    const src = dataset(1000)
    const manifest = { ...src.manifest, segments: [{ id: 1, name: 'a', color: '#123456' }], segmentsFile: 'segments.bin' }
    const d = readZip(zipSync({ 'manifest.json': strToU8(JSON.stringify(manifest)), 'points.bin': new Uint8Array(src.words.buffer) }))
    expect(d.seg).toBeNull(); expect(d.manifest.segments).toBeUndefined(); expect(d.manifest.segmentsFile).toBeUndefined()
    expect(d.notes[0]).toMatch(/without segments/)
  })
})
