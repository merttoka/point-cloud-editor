import { describe, it, expect } from 'vitest'
import { readPly, readPlyWith } from './ply'
import { buildDataset } from './build'
import { mulberry32 } from './math'
import type { Columns } from './columns'
import type { ParseOpts, Parser } from './types'
import { validateManifest } from '../loader/manifest'

type Fmt = 'ascii' | 'le' | 'be'
type Row = (number | number[])[]                                       // a list property takes an array
interface El { name: string; props: string[]; rows: Row[]; count?: number }   // props as in the header: 'float x', 'list uchar int vertex_indices'
const FORMAT = { ascii: 'ascii', le: 'binary_little_endian', be: 'binary_big_endian' }
const FMTS: Fmt[] = ['ascii', 'le', 'be']

function put(v: DataView, at: number, type: string, x: number, le: boolean): number {
  switch (type) {
    case 'char': case 'int8': v.setInt8(at, x); return 1
    case 'uchar': case 'uint8': v.setUint8(at, x); return 1
    case 'short': case 'int16': v.setInt16(at, x, le); return 2
    case 'ushort': case 'uint16': v.setUint16(at, x, le); return 2
    case 'int': case 'int32': v.setInt32(at, x, le); return 4
    case 'uint': case 'uint32': v.setUint32(at, x, le); return 4
    case 'float': case 'float32': v.setFloat32(at, x, le); return 4
    case 'double': case 'float64': v.setFloat64(at, x, le); return 8
    default: throw new Error(`test: type ${type}`)
  }
}
// a float column printed at f32 precision, so the text and binary files hold the same numbers
const txt = (type: string, x: number) => String(/^float(32)?$/.test(type) ? Math.fround(x) : x)

function ply(fmt: Fmt, els: El[], eol = '\n'): Blob {
  const head = ['ply', `format ${FORMAT[fmt]} 1.0`, 'comment written by ply.test.ts', 'obj_info none',
    ...els.flatMap((e) => [`element ${e.name} ${e.count ?? e.rows.length}`, ...e.props.map((p) => `property ${p}`)]), 'end_header'].join(eol) + eol
  if (fmt === 'ascii') {
    const lines = els.flatMap((e) => e.rows.map((r) => r.map((x, i) => (Array.isArray(x) ? [x.length, ...x].join(' ') : txt(e.props[i].split(' ')[0], x))).join(' ')))
    return new Blob([head, lines.join(eol) + eol])
  }
  const v = new DataView(new ArrayBuffer(1 << 20)), le = fmt === 'le'
  let at = 0
  for (const e of els) for (const r of e.rows) r.forEach((x, i) => {
    const t = e.props[i].split(' ')
    if (Array.isArray(x)) { at += put(v, at, t[1], x.length, le); for (const k of x) at += put(v, at, t[2], k, le) } else at += put(v, at, t[0], x, le)
  })
  return new Blob([head, new Uint8Array(v.buffer, 0, at)])
}
const pts = (fmt: Fmt, props: string[], rows: Row[], eol?: string) => ply(fmt, [{ name: 'vertex', props, rows }], eol)

const flat = (c: Columns) => ({ n: c.n, seen: c.seen, offset: c.offset, x: [...c.x], y: [...c.y], z: [...c.z], intensity: c.intensity && [...c.intensity], cls: [...c.cls] })
async function read(b: Blob, parser: Parser = readPly, opts?: ParseOpts) {
  const p = await parser(b, () => {}, opts)
  return { ...flat(p.writer.finish()), notes: p.notes, crs: p.crs }
}
const fails = (b: Blob, re: RegExp) => expect(readPly(b, () => {})).rejects.toThrow(re)

const UNITS = 'PLY has no units; coordinates taken as metres, Z up.'
const LUMA = 'No intensity in the file; using colour brightness.'
const PROPS = ['float x', 'float y', 'float z', 'ushort intensity', 'uchar classification']
const ROWS = [[1.5, 2.25, 3.125, 100, 2], [10.1, -4.2, 0.3, 65535, 5], [-7.75, 8.5, 9, 0, 6], [0.1, 0.2, 0.7, 4000, 255]]
const f = Math.fround

function random(n: number, seed = 1): number[][] {
  const r = mulberry32(seed)
  return Array.from({ length: n }, (_, i) => [1000 + r() * 200, 2000 + r() * 100, r() * 30, Math.floor(r() * 65535), [2, 5, 6][i % 3]])
}

describe('readPly', () => {
  it('reads ascii, little-endian and big-endian into the same columns', async () => {
    const [a, l, b] = await Promise.all(FMTS.map((fmt) => read(pts(fmt, PROPS, ROWS))))
    expect(l).toEqual(a); expect(b).toEqual(a)
    expect(a.n).toBe(4); expect(a.seen).toBe(4); expect(a.crs).toBeUndefined(); expect(a.notes).toEqual([UNITS])
    expect(a.offset).toEqual([1.5, 2.25, 3.125])
    expect(a.x).toEqual(ROWS.map((r) => f(f(r[0]) - 1.5))); expect(a.y).toEqual(ROWS.map((r) => f(f(r[1]) - 2.25))); expect(a.z).toEqual(ROWS.map((r) => f(f(r[2]) - 3.125)))
    expect(a.intensity).toEqual([100, 65535, 0, 4000]); expect(a.cls).toEqual([2, 5, 6, 255])
  })

  it('double coordinates keep sub-millimetre precision relative to the first point', async () => {
    const rows = [[491000.25, 5458000.123, 12.5], [491100.3751, 5458090.4567, 30.0012], [490950.0004, 5457930.9999, -4.75]]
    for (const fmt of FMTS) {
      const c = await read(pts(fmt, ['double x', 'double y', 'double z'], rows))
      expect(c.offset).toEqual(rows[0]); expect(c.intensity).toBeNull(); expect(c.cls).toEqual([0, 0, 0])
      rows.forEach((r, i) => { expect(c.offset[0] + c.x[i]).toBeCloseTo(r[0], 4); expect(c.offset[1] + c.y[i]).toBeCloseTo(r[1], 4); expect(c.offset[2] + c.z[i]).toBeCloseTo(r[2], 4) })
    }
  })

  it('maps properties by name in any order and any case, through every scalar type', async () => {
    const props = ['uchar Classification', 'int8 pad', 'double Z', 'uint Scalar_Intensity', 'short Y', 'float nx', 'int X']
    const rows = [[2, -1, 0.5, 70000, -3, 0.25, 10], [6, 1, 1.5, 5, 4, 0.5, -20]]
    for (const fmt of FMTS) {
      const c = await read(pts(fmt, props, rows))
      expect(c.offset).toEqual([10, -3, 0.5]); expect(c.x).toEqual([0, -30]); expect(c.y).toEqual([0, 7]); expect(c.z).toEqual([0, 1])
      expect(c.intensity).toEqual([70000, 5]); expect(c.cls).toEqual([2, 6])
    }
  })

  it('takes intensity and class from the first matching name', async () => {
    const c = await read(pts('le', ['float x', 'float y', 'float z', 'float reflectance', 'float scalar_intensity', 'uchar label', 'uchar class'], [[0, 0, 0, 0.25, 0.75, 9, 3], [1, 1, 1, 0.5, 1, 8, 4]]))
    expect(c.intensity).toEqual([0.75, 1]); expect(c.cls).toEqual([3, 4])
  })

  it('without intensity, colour becomes Rec. 601 luma and says so', async () => {
    const luma = (r: number, g: number, b: number) => f(0.299 * r + 0.587 * g + 0.114 * b)
    for (const names of [['red', 'green', 'blue'], ['r', 'g', 'b'], ['diffuse_red', 'diffuse_green', 'diffuse_blue']]) {
      for (const fmt of FMTS) {
        const c = await read(pts(fmt, ['float x', 'float y', 'float z', ...names.map((n) => `uchar ${n}`)], [[0, 0, 0, 255, 0, 0], [1, 1, 1, 10, 200, 30], [2, 2, 2, 255, 255, 255]]))
        expect(c.intensity).toEqual([luma(255, 0, 0), luma(10, 200, 30), luma(255, 255, 255)]); expect(c.notes).toEqual([UNITS, LUMA])
      }
    }
    const both = await read(pts('be', ['float x', 'float y', 'float z', 'uchar red', 'uchar green', 'uchar blue', 'ushort intensity'], [[0, 0, 0, 255, 0, 0, 7]]))
    expect(both.intensity).toEqual([7]); expect(both.notes).toEqual([UNITS])
    const partial = await read(pts('le', ['float x', 'float y', 'float z', 'uchar red', 'uchar green'], [[0, 0, 0, 255, 0]]))
    expect(partial.intensity).toBeNull(); expect(partial.notes).toEqual([UNITS])
  })

  it('rounds and clamps a float or wide integer class to 0–255', async () => {
    for (const fmt of FMTS) {
      const c = await read(pts(fmt, ['float x', 'float y', 'float z', 'float scalar_Classification'], [[0, 0, 0, 2], [1, 1, 1, 5.4], [2, 2, 2, 300], [3, 3, 3, -3], [4, 4, 4, 17.75]]))
      expect(c.cls).toEqual([2, 5, 255, 0, 18])
      expect((await read(pts(fmt, ['float x', 'float y', 'float z', 'int label'], [[0, 0, 0, 6], [1, 1, 1, 70000], [2, 2, 2, -1]]))).cls).toEqual([6, 255, 0])
    }
  })

  it('skips a fixed-size element before the vertices and ignores faces after them', async () => {
    const want = await read(pts('le', PROPS, ROWS))
    const camera: El = { name: 'camera', props: ['float fov', 'int id', 'uchar flag'], rows: [[1.5, 7, 1], [2.5, 8, 0], [3.5, 9, 1]] }
    const face: El = { name: 'face', props: ['list uchar int vertex_indices', 'uchar tag'], rows: [[[0, 1, 2], 0], [[1, 2, 3, 0], 0]] }
    const odd: El = { name: 'edge', props: ['weird_type tag'], rows: [] }   // nothing after the vertices is validated
    const vertex: El = { name: 'vertex', props: PROPS, rows: ROWS }
    for (const fmt of FMTS) {
      expect(await read(ply(fmt, [camera, vertex]))).toEqual(want)
      expect(await read(ply(fmt, [vertex, face, odd]))).toEqual(want)
      expect(await read(ply(fmt, [camera, vertex, face]))).toEqual(want)
    }
  })

  it('accepts a \\r\\n header, and \\r\\n lines in an ascii body', async () => {
    const want = await read(pts('le', PROPS, ROWS))
    for (const fmt of FMTS) expect(await read(pts(fmt, PROPS, ROWS, '\r\n'))).toEqual(want)
  })

  it('reads a header longer than the first 64 KB', async () => {
    const b = pts('le', PROPS, ROWS)
    const text = await b.text(), cut = text.indexOf('element')
    const long = new Blob([text.slice(0, cut), `comment ${'é'.repeat(50_000)}\n`, b.slice(cut)])   // 100 KB of two-byte characters
    expect(await read(long)).toEqual(await read(b))
  })

  it('gives the same result when blocks split records and lines', async () => {
    const rows = random(300)
    for (const fmt of FMTS) {
      const b = pts(fmt, ['double x', 'double y', 'float z', 'ushort intensity', 'uchar classification'], rows)
      const want = await read(b)
      expect(want.n).toBe(300)
      for (const block of [1, 7, 23, 24, 1000]) expect(await read(b, readPlyWith(block))).toEqual(want)   // the binary record is 23 bytes
    }
  })

  it('parses through a list inside an ascii vertex, blank lines, nan and a missing final newline', async () => {
    const props = ['float x', 'list uchar int neighbours', 'float y', 'float z', 'uchar class']
    const c = await read(pts('ascii', props, [[1, [], 2, 3, 4], [2, [9, 9, 9], 3, 4, 5], [3, [7], 4, 5, 6]]))
    expect(c.offset).toEqual([1, 2, 3]); expect(c.x).toEqual([0, 1, 2]); expect(c.y).toEqual([0, 1, 2]); expect(c.cls).toEqual([4, 5, 6])
    const head = 'ply\nformat ascii 1.0\nelement vertex 4\nproperty float x\nproperty float y\nproperty float z\nproperty uchar class\nend_header\n'
    for (const block of [5, 1 << 20]) {
      const loose = await read(new Blob([head, '\n  1 2 3 2\n\n\t4e0  5.0\t-6 5 \nnan 0 0 1\n7 8'], {}), readPlyWith(block))
      expect(loose.n).toBe(2); expect(loose.offset).toEqual([1, 2, 3]); expect(loose.x).toEqual([0, 3]); expect(loose.z).toEqual([0, -9]); expect(loose.cls).toEqual([2, 5])
      expect(loose.notes).toEqual([UNITS])   // four lines were there: one nan, one too short to be a point
    }
  })

  it('clamps the count to what the file holds and says so', async () => {
    const b = pts('be', PROPS, ROWS)   // 15-byte records
    const cut = await read(b.slice(0, b.size - 20))
    expect(cut.n).toBe(2); expect(cut.notes).toEqual([UNITS, 'File is shorter than its header says; read 2 of 4 points.'])
    expect(cut.x).toEqual((await read(b)).x.slice(0, 2))
    const lying = await read(ply('le', [{ name: 'vertex', props: PROPS, rows: ROWS, count: 4_000_000_000 }]))
    expect(lying.n).toBe(4); expect(lying.notes[1]).toBe('File is shorter than its header says; read 4 of 4000000000 points.')
    const text = await read(ply('ascii', [{ name: 'vertex', props: PROPS, rows: ROWS, count: 9 }]))
    expect(text.n).toBe(4); expect(text.notes[1]).toBe('File is shorter than its header says; read 4 of 9 points.')
    await fails(b.slice(0, b.size - 58), /ends before its first point/)
  })

  it('rejects what it cannot read with a message that names the problem', async () => {
    await fails(new Blob(['hello, world\n1 2 3\n']), /not a PLY/)
    await fails(new Blob([new Uint8Array(70_000)]), /not a PLY/)
    await fails(new Blob(['ply\nformat ascii 1.0\n', 'comment x\n'.repeat(120_000)]), /end_header/)
    await fails(new Blob(['ply\nformat ascii 1.0\nelement vertex 1\nproperty float x\n']), /end_header/)
    await fails(pts('le', ['float x', 'float y'], [[1, 2]]), /no z property/)
    await fails(pts('ascii', ['float intensity'], [[1]]), /no x, y, z property/)
    await fails(pts('le', ['float x', 'float y', 'float z', 'list uchar int n'], [[1, 2, 3, [4]]]), /list property in its vertex element/)
    await fails(pts('ascii', ['float x', 'float y', 'list uchar float z'], [[1, 2, [3]]]), /"z" is a list/)
    await fails(new Blob(['ply\nformat binary_middle_endian 1.0\nelement vertex 1\nproperty float x\nend_header\n']), /Unsupported PLY format "binary_middle_endian 1.0"/)
    await fails(new Blob(['ply\nelement vertex 1\nproperty float x\nend_header\n']), /no format line/)
    await fails(ply('le', [{ name: 'face', props: ['list uchar int vertex_indices'], rows: [[[0, 1, 2]]] }]), /no vertex element/)
    await fails(pts('ascii', PROPS, []), /0 vertices/)
    await fails(ply('le', [{ name: 'vertex', props: PROPS, rows: ROWS, count: -4 }]), /invalid count/)
    await fails(pts('ascii', ['float x', 'float y', 'half z'], [[1, 2, 3]]), /Unknown PLY property type "half"/)
    const strip: El = { name: 'strip', props: ['list int int idx'], rows: [[[0, 1]]] }
    await fails(ply('be', [strip, { name: 'vertex', props: PROPS, rows: ROWS }]), /list in "strip" before the vertices/)
    expect((await read(ply('ascii', [strip, { name: 'vertex', props: PROPS, rows: ROWS }]))).n).toBe(4)
  })

  it('honours the cap with a reservoir sample and reports progress up to 1', async () => {
    const rows = random(1000, 4)
    for (const fmt of FMTS) {
      const b = ply(fmt, [{ name: 'vertex', props: PROPS, rows }, { name: 'face', props: ['list uchar int vertex_indices'], rows: [[[0, 1, 2]]] }])
      const seen: number[] = []
      const p = await readPlyWith(4096)(b, (v) => seen.push(v), { cap: 10, seed: 3 })
      const c = p.writer.finish()
      expect(c.n).toBe(10); expect(c.seen).toBe(1000)
      expect(seen.length).toBeGreaterThan(3); expect(seen.at(-1)).toBe(1)
      seen.forEach((v, i) => { expect(v).toBeGreaterThan(0); expect(v).toBeLessThanOrEqual(1); if (i) expect(v).toBeGreaterThanOrEqual(seen[i - 1]) })
    }
  })

  it('feeds buildDataset a cloud the loader accepts', async () => {
    const rows = random(5000, 2)
    for (const fmt of FMTS) {
      const parsed = await readPlyWith(8192)(pts(fmt, ['double x', 'double y', 'double z', 'ushort intensity', 'uchar classification'], rows), () => {})
      const { manifest, words } = buildDataset(parsed.writer.finish(), { name: 'p' })
      expect(() => validateManifest(JSON.parse(JSON.stringify(manifest)))).not.toThrow()
      expect(manifest.pointCount).toBe(5000); expect(words.length).toBe(10_000)
      expect(manifest.classMap).toEqual({ '2': 'Ground', '5': 'High Vegetation', '6': 'Building' })
      for (let a = 0; a < 3; a++) {
        expect(manifest.bounds.min[a]).toBeCloseTo(Math.min(...rows.map((r) => r[a])), 3)
        expect(manifest.bounds.max[a]).toBeCloseTo(Math.max(...rows.map((r) => r[a])), 3)
      }
    }
  })
})
