import { describe, it, expect } from 'vitest'
import { readLas, readLasWith } from './las'
import { buildDataset } from './build'
import { FT_INTL, FT_US } from './units'
import type { V3 } from './columns'
import type { Manifest } from '../loader/manifest'

// The repo has no @types/node (pinned deps), so the one fs call the fixtures need is typed here.
declare const process: { getBuiltinModule(id: 'node:fs'): { readFileSync(path: URL): Uint8Array } }
const fixture = (f: string) => new Uint8Array(process.getBuiltinModule('node:fs').readFileSync(new URL(`./fixtures/${f}`, import.meta.url)))

/** The 8-byte records of one chunk as a sorted multiset: the shuffle inside a chunk differs from numpy's by design. */
const records = (bytes: Uint8Array, c: { offset: number; count: number }) =>
  new BigUint64Array(bytes.buffer, bytes.byteOffset + c.offset * 8, c.count).slice().sort()

const NO_UNIT = 'No linear unit in the LAS header; coordinates taken as metres.'
const GOLDEN: [name: string, unit: V3, notes: string[]][] = [
  ['plain', [1, 1, 1], [NO_UNIT]],                                                                       // format 1, flag bits set
  ['geokeys', [FT_US, FT_US, 1], ['Horizontal coordinates converted from US survey feet to metres.']],   // format 1, GeoKeys (laspy leaves the key count 0)
  ['wkt_ftus', [FT_US, FT_US, FT_US], ['Converted from US survey feet to metres.']],                     // format 6, 1.4, WKT VLR
  ['extra', [1, 1, 1], []],                                                                              // format 7 + extra bytes, class 40
]

describe('readLas against preprocess.py (tools/make_import_fixtures.py)', () => {
  it.each(GOLDEN)('%s: same manifest and, per chunk, the same records', async (name, unit, notes) => {
    const want = JSON.parse(new TextDecoder().decode(fixture(`${name}.manifest.json`))) as Manifest
    const bin = fixture(`${name}.points.bin`)
    const parsed = await readLas(new Blob([fixture(`${name}.las`)]), () => {})
    const cols = parsed.writer.finish()
    expect(cols.unit).toEqual(unit); expect(parsed.notes).toEqual(notes)
    const { manifest, words } = buildDataset(cols, { name, cell: 64, crs: parsed.crs })
    expect(manifest.pointCount).toBe(want.pointCount)
    expect(manifest.bounds).toEqual(want.bounds)     // exact f64: both sides evaluate (X · scale + offset) · unit
    expect(manifest.classMap).toEqual(want.classMap)
    expect(manifest.crs).toBe(want.crs)
    expect(manifest.chunks).toEqual(want.chunks)     // offset, count and bounds of every chunk
    const got = new Uint8Array(words.buffer, words.byteOffset, words.byteLength)
    expect(got.length).toBe(bin.length)
    for (const c of want.chunks) expect(records(got, c)).toEqual(records(bin, c))
  })
})

interface Vlr { user: string; id: number; body: Uint8Array }
interface Spec { minor?: number; format?: number; stride?: number; n?: number; declared?: number; legacyCount?: boolean; vlrs?: Vlr[]; evlrs?: Vlr[] }

const enc = (s: string) => new TextEncoder().encode(s)
const wkt = (s: string): Vlr => ({ user: 'LASF_Projection', id: 2112, body: enc(s + '\0') })
const geokeys = (...keys: [id: number, value: number][]): Vlr =>
  ({ user: 'LASF_Projection', id: 34735, body: new Uint8Array(Uint16Array.from([1, 1, 0, keys.length, ...keys.flatMap(([id, v]) => [id, 0, 1, v])]).buffer) })

/**
 * A minimal LAS file. Point i is X = i, Y = -i, Z = 2i, intensity = i, class byte = i (so the flag bits of formats 0–5
 * are set from 32 up); every other point byte is 0xff, as are the extra bytes of a longer stride.
 */
function las(o: Spec = {}): Uint8Array<ArrayBuffer> {
  const { minor = 2, format = 1, n = 10, declared = n, vlrs = [], evlrs = [] } = o
  const wide = (format & 0x3f) >= 6
  const stride = o.stride ?? (wide ? 30 : 28)
  const head = minor === 4 ? 375 : minor === 3 ? 235 : 227
  const points = head + vlrs.reduce((s, r) => s + 54 + r.body.length, 0)
  const tail = points + n * stride
  const out = new Uint8Array(tail + evlrs.reduce((s, r) => s + 60 + r.body.length, 0))
  const v = new DataView(out.buffer)
  out.set(enc('LASF')); v.setUint8(24, 1); v.setUint8(25, minor)
  v.setUint16(94, head, true); v.setUint32(96, points, true); v.setUint32(100, vlrs.length, true)
  v.setUint8(104, format); v.setUint16(105, stride, true)
  if (minor === 4 && !o.legacyCount) v.setBigUint64(247, BigInt(declared), true)
  else v.setUint32(107, declared, true)
  if (evlrs.length) { v.setBigUint64(235, BigInt(tail), true); v.setUint32(243, evlrs.length, true) }
  ;[0.01, 0.01, 0.01, 100, 200, 300].forEach((f, i) => v.setFloat64(131 + i * 8, f, true))
  let p = head
  for (const r of vlrs) {
    out.set(enc(r.user), p + 2); v.setUint16(p + 18, r.id, true); v.setUint16(p + 20, r.body.length, true)
    out.set(r.body, p + 54); p += 54 + r.body.length
  }
  out.fill(0xff, points, tail)
  for (let i = 0; i < n; i++, p += stride) {
    v.setInt32(p, i, true); v.setInt32(p + 4, -i, true); v.setInt32(p + 8, 2 * i, true); v.setUint16(p + 12, i, true)
    v.setUint8(p + (wide ? 16 : 15), i)
  }
  for (const r of evlrs) {
    out.set(enc(r.user), p + 2); v.setUint16(p + 18, r.id, true); v.setBigUint64(p + 20, BigInt(r.body.length), true)
    out.set(r.body, p + 60); p += 60 + r.body.length
  }
  return out
}

const read = (bytes: Uint8Array<ArrayBuffer>, opts?: { cap?: number; seed?: number }, blockBytes?: number, progress: number[] = []) =>
  (blockBytes ? readLasWith(blockBytes) : readLas)(new Blob([bytes]), (f) => progress.push(f), opts)

describe('readLas header and records', () => {
  it('reads the header transform and the point fields, masking the flag bits of formats 0–5', async () => {
    const p = await read(las({ n: 300 }))
    const c = p.writer.finish()
    expect(c.n).toBe(300); expect(c.seen).toBe(300)
    expect(c.scale).toEqual([0.01, 0.01, 0.01]); expect(c.offset).toEqual([100, 200, 300]); expect(c.unit).toEqual([1, 1, 1])
    expect(c.x).toBeInstanceOf(Int32Array); expect(c.intensity).toBeInstanceOf(Uint16Array)
    for (const i of [0, 1, 31, 32, 255, 299]) expect([c.x[i], c.y[i], c.z[i], c.intensity![i], c.cls[i]]).toEqual([i, 0 - i, 2 * i, i, i & 31])
    expect(p.crs).toBe('unknown'); expect(p.notes).toEqual([NO_UNIT])
  })
  it('formats 6–10 use the whole classification byte at 16; 1.3 and every format parse', async () => {
    const c = (await read(las({ minor: 4, format: 6, n: 300 }))).writer.finish()
    for (const i of [0, 31, 40, 255, 299]) expect([c.x[i], c.intensity![i], c.cls[i]]).toEqual([i, i, i & 255])
    const sizes = [20, 28, 26, 34, 57, 63, 30, 36, 38, 59, 67]
    for (let f = 0; f <= 10; f++) {
      const d = (await read(las({ minor: f >= 6 ? 4 : 3, format: f, stride: sizes[f], n: 50 }))).writer.finish()
      expect([d.n, d.z[49], d.cls[49]]).toEqual([50, 98, f >= 6 ? 49 : 49 & 31])
    }
  })
  it('walks the file in blocks of whole records when the stride does not divide the block', async () => {
    const bytes = las({ n: 1000, stride: 33 })   // format 1 + 5 extra bytes
    for (const block of [100, 10, 33 * 1000, undefined]) {   // 3 records, less than one record, the whole file, the default
      const progress: number[] = []
      const c = (await read(bytes, undefined, block, progress)).writer.finish()
      expect(c.n).toBe(1000)
      for (let i = 0; i < 1000; i++) if (c.x[i] !== i || c.y[i] !== -i || c.z[i] !== 2 * i || c.intensity![i] !== i || c.cls[i] !== (i & 31)) throw new Error(`point ${i} at block ${block}`)
      expect(progress).toHaveLength(block === 100 ? 334 : block === 10 ? 1000 : 1)
      expect(progress.at(-1)).toBe(1); expect(progress).toEqual(progress.slice().sort((a, b) => a - b))
    }
  })
  it('clamps the count to the records the file holds and says so', async () => {
    const bytes = las({ n: 100 })
    const p = await read(bytes.slice(0, bytes.length - 10 * 28 - 5), undefined, 28 * 7)
    const c = p.writer.finish()
    expect(c.n).toBe(89); expect(c.x[88]).toBe(88)
    expect(p.notes).toEqual([NO_UNIT, 'The header declares 100 points but the file holds 89; read 89.'])
    expect((await read(las({ n: 10 }))).notes).toEqual([NO_UNIT])
  })
  it('honours the reservoir cap', async () => {
    const c = (await read(las({ n: 1000 }), { cap: 100, seed: 3 }, 28 * 64)).writer.finish()
    expect(c.n).toBe(100); expect(c.seen).toBe(1000)
    expect(new Set(c.x).size).toBe(100); expect(Math.max(...c.x)).toBeGreaterThan(100)
    c.x.forEach((x, i) => expect([c.y[i], c.intensity![i]]).toEqual([0 - x, x]))   // a kept point keeps all its fields
  })
})

describe('readLas CRS records', () => {
  it('1.4: u64 count with a zero legacy field, WKT in an EVLR, and the points stop where the EVLRs start', async () => {
    const evlrs = [{ user: 'other', id: 7, body: new Uint8Array(13) }, wkt('PROJCS["e",UNIT["foot",0.3048]]')]
    const p = await read(las({ minor: 4, format: 6, n: 10, evlrs }))
    expect(p.writer.finish().n).toBe(10)
    expect(p.crs).toBe('PROJCS["e",UNIT["foot",0.3048]]')
    expect(p.writer.unit).toEqual([FT_INTL, FT_INTL, FT_INTL]); expect(p.notes).toEqual(['Converted from international feet to metres.'])
    const over = await read(las({ minor: 4, format: 6, n: 10, declared: 12, evlrs }))   // 60 EVLR bytes would pass for two records
    expect(over.writer.finish().n).toBe(10); expect(over.notes[1]).toMatch(/declares 12 points but the file holds 10/)
  })
  it('1.4 falls back to the legacy count when the u64 one is 0', async () => {
    expect((await read(las({ minor: 4, format: 1, n: 10, legacyCount: true }))).writer.finish().n).toBe(10)
  })
  it('a WKT VLR wins over GeoKeys and over an EVLR; GeoKeys give units and an EPSG string', async () => {
    const keys = geokeys([1024, 1], [3072, 26910], [3076, 9003], [4099, 9001])
    const g = await read(las({ vlrs: [{ user: 'LASF_Spec', id: 4, body: new Uint8Array(192) }, keys] }))
    expect(g.crs).toBe('geokeys:ProjectedCSTypeGeoKey=EPSG:26910'); expect(g.writer.unit).toEqual([FT_US, FT_US, 1])
    expect(g.notes).toEqual(['Horizontal coordinates converted from US survey feet to metres.'])
    expect(g.writer.finish().x[9]).toBe(9)   // the points start after both VLRs
    const w = await read(las({ minor: 4, vlrs: [keys, wkt('PROJCS["v",UNIT["metre",1]]')], evlrs: [wkt('PROJCS["e",UNIT["foot",0.3048]]')] }))
    expect(w.crs).toBe('PROJCS["v",UNIT["metre",1]]'); expect(w.notes).toEqual([])
  })
})

describe('readLas refusals', () => {
  it('LAZ: a compressed format id or a laszip VLR', async () => {
    await expect(read(las({ format: 1 | 0x80, stride: 28 }))).rejects.toThrow(/^LAZ is compressed and not supported here\. Decompress it first/)
    await expect(read(las({ minor: 4, format: 6 | 0x40 }))).rejects.toThrow(/LAZ is compressed/)
    await expect(read(las({ vlrs: [{ user: 'laszip encoded', id: 22204, body: new Uint8Array(52) }] }))).rejects.toThrow(/LAZ is compressed/)
  })
  it('not a LAS file, a truncated header', async () => {
    await expect(read(enc('ply\nformat ascii 1.0\nelement vertex 3\n'))).rejects.toThrow(/Not a LAS file/)
    await expect(read(new Uint8Array(0))).rejects.toThrow(/Not a LAS file/)
    await expect(read(las().slice(0, 20))).rejects.toThrow(/header is truncated/)
    await expect(read(las().slice(0, 200))).rejects.toThrow(/header is truncated/)
    await expect(read(las({ minor: 4 }).slice(0, 300))).rejects.toThrow(/header is truncated/)
  })
  it('unsupported version, point format, record length; a corrupt header', async () => {
    await expect(read(las({ minor: 1 }))).rejects.toThrow(/LAS 1\.1 is not supported/)
    await expect(read(las({ minor: 5 }))).rejects.toThrow(/LAS 1\.5 is not supported/)
    await expect(read(las({ minor: 4, format: 11, stride: 80 }))).rejects.toThrow(/point format 11 is not supported/)
    await expect(read(las({ format: 3, stride: 28 }))).rejects.toThrow(/format 3 needs 34-byte records; the header says 28/)
    const bad = las(); new DataView(bad.buffer).setUint32(96, 100, true)
    await expect(read(bad)).rejects.toThrow(/header is corrupt/)
    const nan = las(); new DataView(nan.buffer).setFloat64(131, NaN, true)
    await expect(read(nan)).rejects.toThrow(/header is corrupt/)
  })
})
