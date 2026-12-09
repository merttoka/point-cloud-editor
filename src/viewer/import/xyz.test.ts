import { describe, it, expect } from 'vitest'
import { readXyz, readXyzWith } from './xyz'
import { buildDataset } from './build'
import { BLOCK_BYTES, type ParseOpts } from './types'
import { validateManifest } from '../loader/manifest'

const UNITS = 'Text file has no units; coordinates taken as metres, Z up.'
const LUMA = 'No intensity in the file; using colour brightness.'
const NOT_POINTS = 'This does not look like a point list (expected "x y z" per line).'

async function read(text: string, block = BLOCK_BYTES, opts?: ParseOpts) {
  const progress: number[] = []
  const { writer, notes, crs } = await readXyzWith(block)(new Blob([text]), (f) => progress.push(f), opts)
  const c = writer.finish()
  const xyz = Array.from({ length: c.n }, (_, i) => [c.x[i] + c.offset[0], c.y[i] + c.offset[1], c.z[i] + c.offset[2]])
  return { c, xyz, notes, crs, progress, intensity: c.intensity && Array.from(c.intensity), cls: Array.from(c.cls) }
}
const rows = (n: number, row: (i: number) => string) => Array.from({ length: n }, (_, i) => row(i)).join('\n') + '\n'

describe('readXyz: delimiters and line noise', () => {
  it.each([
    ['spaces', '1 2 3\n4   5  6\n'],
    ['tabs', '1\t2\t3\n4\t\t5\t6\n'],
    ['mixed whitespace, indented', '  1 \t2 3  \n\t4 5\t6\n'],
    ['commas', '1,2,3\n4,5,6\n'],
    ['commas with spaces and a trailing comma', '1, 2 ,3,\n 4 , 5,6,\n'],
    ['semicolons', '1;2;3\n4; 5;6\n'],
  ])('%s', async (_, text) => {
    const r = await read(text)
    expect(r.xyz).toEqual([[1, 2, 3], [4, 5, 6]])
    expect(r.notes).toEqual([UNITS]); expect(r.crs).toBeUndefined(); expect(r.intensity).toBeNull(); expect(r.cls).toEqual([0, 0])
  })
  it('reads \\r\\n, a BOM, comments, blank lines and a last line without a newline', async () => {
    const r = await read('﻿# survey 12\r\n\r\n// note\r\n1 2 3\r\n   \r\n  # indented comment\r\n4 5 6\r\n//trailing\r\n7 8 9')
    expect(r.xyz).toEqual([[1, 2, 3], [4, 5, 6], [7, 8, 9]]); expect(r.notes).toEqual([UNITS])
  })
  it('a BOM before a header or a count line does not hide it', async () => {
    expect((await read('﻿z,y,x\n3,2,1\n')).xyz).toEqual([[1, 2, 3]])
    expect((await read('﻿1\n1 2 3\n')).xyz).toEqual([[1, 2, 3]])
  })
  it('scientific notation, signs and bare decimals', async () => {
    const r = await read('-1.5e2 +2E-1 .5\n1e3 -2.5e-1 -0\n-.25E+1,7.,0\n')   // the last line has one whitespace token: malformed
    expect(r.c.offset).toEqual([-150, 0.2, 0.5])
    expect(r.xyz[1][0]).toBeCloseTo(1000, 3); expect(r.xyz[1][1]).toBeCloseTo(-0.25, 6); expect(r.xyz[1][2]).toBeCloseTo(0, 6)
    expect(r.c.n).toBe(2)
    expect((await read('-.25E+1,7.,0\n')).c.offset).toEqual([-2.5, 7, 0])
  })
  it('large UTM-like values keep sub-millimetre precision', async () => {
    const pts = Array.from({ length: 500 }, (_, i) => [491000.1234 + i * 1.7321, 5458000.9876 + i * 0.4142, 12.3456 - i * 0.01])
    const r = await read(pts.map((p) => p.map((v) => v.toFixed(4)).join(' ')).join('\n'))
    expect(r.c.n).toBe(500); expect(r.c.offset).toEqual([491000.1234, 5458000.9876, 12.3456])
    expect(r.c.x).toBeInstanceOf(Float32Array)
    let worst = 0
    r.xyz.forEach((p, i) => p.forEach((v, a) => { worst = Math.max(worst, Math.abs(v - +pts[i][a].toFixed(4))) }))
    expect(worst).toBeLessThan(1e-4)
  })
})

describe('readXyz: columns', () => {
  it('header names pick the columns in any order, case and quoting', async () => {
    const r = await read('intensity,z,y,x\n10,3,2,1\n20,6,5,4\n')
    expect(r.xyz).toEqual([[1, 2, 3], [4, 5, 6]]); expect(r.intensity).toEqual([10, 20]); expect(r.notes).toEqual([UNITS])
    const q = await read('"X" "Y" "Z" \'Reflectance\' GPS_Time "Classification" Red Green Blue\n1 2 3 0.5 99 6 255 0 0\n4 5 6 0.25 99 2 0 0 255\n')
    expect(q.xyz).toEqual([[1, 2, 3], [4, 5, 6]]); expect(q.intensity).toEqual([0.5, 0.25]); expect(q.cls).toEqual([6, 2])
    expect(q.notes).not.toContain(LUMA)
    const s = await read('label;scalar_intensity;x;y;z\n5;7;1;2;3\n')
    expect(s.xyz).toEqual([[1, 2, 3]]); expect(s.intensity).toEqual([7]); expect(s.cls).toEqual([5])
    const short = await read('x y z i c\n1 2 3 4 5\n')
    expect(short.intensity).toEqual([4]); expect(short.cls).toEqual([5])
  })
  it('a CloudCompare //X Y Z R G B comment header names the columns', async () => {
    const r = await read('//X Y Z R G B\n1 2 3 255 0 0\n4 5 6 0 255 0\n7 8 9 10 20 30\n')
    expect(r.xyz).toEqual([[1, 2, 3], [4, 5, 6], [7, 8, 9]])
    expect(r.intensity![0]).toBeCloseTo(0.299 * 255, 4); expect(r.intensity![1]).toBeCloseTo(0.587 * 255, 4)
    expect(r.intensity![2]).toBeCloseTo(2.99 + 11.74 + 3.42, 4)
    expect(r.notes).toContain(LUMA)
    // Four columns would be intensity by position; the header says otherwise.
    const c = await read('# exported\n// Z Y X Class\n3 2 1 6\n')
    expect(c.xyz).toEqual([[1, 2, 3]]); expect(c.cls).toEqual([6]); expect(c.intensity).toBeNull()
    // A // line that names no x, y, z is a comment, and a real header beats a comment one.
    expect((await read('// made by a scanner\n1 2 3\n')).xyz).toEqual([[1, 2, 3]])
    expect((await read('//X Y Z\nz y x\n3 2 1\n')).xyz).toEqual([[1, 2, 3]])
  })
  it('without a header the column count decides', async () => {
    const three = await read('1 2 3\n')
    expect(three.intensity).toBeNull(); expect(three.cls).toEqual([0])
    const four = await read('1 2 3 40\n4 5 6 50\n')
    expect(four.intensity).toEqual([40, 50]); expect(four.cls).toEqual([0, 0])
    const five = await read('1 2 3 40 2\n4 5 6 50 6\n')
    expect(five.intensity).toEqual([40, 50]); expect(five.cls).toEqual([2, 6])
    const six = await read('1,2,3,255,255,255\n4,5,6,0,0,0\n')
    expect(six.intensity![0]).toBeCloseTo(255, 3); expect(six.intensity![1]).toBe(0); expect(six.notes).toEqual([UNITS, LUMA])
    for (const text of ['1 2 3 -100 255 0 0\n4 5 6 900 0 0 255\n', '1 2 3 -100 255 0 0 0.1 0.2 0.3\n4 5 6 900 0 0 255 0.1 0.2 0.3\n']) {
      const seven = await read(text)
      expect(seven.xyz).toEqual([[1, 2, 3], [4, 5, 6]]); expect(seven.intensity).toEqual([-100, 900]); expect(seven.notes).toEqual([UNITS])
    }
  })
  it('a PTS count line is not a point', async () => {
    const r = await read('3\n1 2 3 -1200 10 20 30\n4 5 6 0 10 20 30\n7 8 9 2047 10 20 30\n')
    expect(r.c.n).toBe(3); expect(r.xyz[0]).toEqual([1, 2, 3]); expect(r.intensity).toEqual([-1200, 0, 2047]); expect(r.notes).toEqual([UNITS])
    expect((await read('# scan\n2\nx y z\n1 2 3\n4 5 6\n')).xyz).toEqual([[1, 2, 3], [4, 5, 6]])
    expect((await read('99999999999999\n1 2 3\n')).c.n).toBe(1)   // a lying count does not size the columns
  })
  it('class is rounded and clamped; a bad intensity or class is 0, not a malformed line', async () => {
    const r = await read('1 2 3 10 2\n1 2 3 10 1.6\n1 2 3 10 300\n1 2 3 10 -4\n1 2 3 n/a ?\n')
    expect(r.cls).toEqual([2, 2, 255, 0, 0]); expect(r.intensity).toEqual([10, 10, 10, 10, 0]); expect(r.notes).toEqual([UNITS])
  })
})

describe('readXyz: bad input', () => {
  it('skips malformed lines and says how many', async () => {
    const r = await read('1 2 3 4\n1 2\nfoo bar baz qux\n1 x 3 4\n4 5 6 7\n1 2 3\n7 8 9 1\n1 2 NaN 4\n1 Infinity 3 4\n1 1 1 1\n2 2 2 2\n3 3 3 3\n')
    expect(r.xyz).toEqual([[1, 2, 3], [4, 5, 6], [7, 8, 9], [1, 1, 1], [2, 2, 2], [3, 3, 3]])
    expect(r.c.seen).toBe(6); expect(r.notes).toEqual([UNITS, 'Skipped 6 malformed lines.'])
    const csv = await read('1,2,3\n4,,6\n7,8,\n , ,\n1,2,3\n4,5,6\n7,8,9\n1,2,3\n')
    expect(csv.c.n).toBe(5); expect(csv.notes).toContain('Skipped 3 malformed lines.')
  })
  it('a file that is mostly not points is refused', async () => {
    await expect(read('1 2 3\nlorem ipsum dolor\nsit amet\n')).rejects.toThrow(NOT_POINTS)
    await expect(read('x y z\nlorem ipsum dolor\n')).rejects.toThrow(NOT_POINTS)
    await expect(read(rows(499, (i) => `${i} 0 0`) + rows(600, () => 'a b c'))).rejects.toThrow(NOT_POINTS)
    // Only the first 1000 data lines are judged; half exactly is not "more than half".
    const late = await read(rows(1000, (i) => `${i} 0 0`) + rows(3000, () => 'a b c'))
    expect(late.c.n).toBe(1000); expect(late.notes).toContain('Skipped 3000 malformed lines.')
    expect((await read(rows(500, (i) => `${i} 0 0`) + rows(500, () => 'a b c'))).c.n).toBe(500)
    await expect(read('1 2 3 ' + 'x'.repeat(70_000), 4096)).rejects.toThrow(NOT_POINTS)   // no newline in sight
  })
  it('a header without x, y or z, or a first line with fewer than 3 columns, is an error', async () => {
    await expect(read('x,y,intensity\n1,2,3\n')).rejects.toThrow(/No x, y and z columns in the header "x,y,intensity"/)
    await expect(read('Dear reader,\nthis is prose.\n')).rejects.toThrow(/No x, y and z columns/)
    await expect(read('# c\n\n1 2\n')).rejects.toThrow('Line 3 has fewer than 3 columns.')
    await expect(read('2\n5\n6\n')).rejects.toThrow('Line 2 has fewer than 3 columns.')
    await expect(read('1,2,\n')).rejects.toThrow('Line 1 has fewer than 3 columns.')
  })
  it('an empty file, or one with no data lines, yields no points for the caller to report', async () => {
    for (const text of ['', '\n\n', '# nothing\n// here\n', 'x y z\n', '12\n']) {
      const r = await read(text)
      expect(r.c.n).toBe(0); expect(r.notes).toEqual([UNITS])
      expect(() => buildDataset(r.c, { name: 'e' })).toThrow(/no points/)
    }
    expect((await read('')).progress).toEqual([])
  })
})

describe('readXyz: streaming', () => {
  const text = '﻿# höhe über NN — 高さ 🏔 \r\n//X Y Z Intensity\r\n' + rows(40, (i) => `${491000 + i * 0.5}\t${5458000 - i}  ${(i * 0.25).toFixed(2)} ${i}\r`) + '\n# ende 🏁\n491100 5458100 99 7'
  it('any block size gives the same points, across split lines and split UTF-8 sequences', async () => {
    const whole = await read(text)
    expect(whole.c.n).toBe(41); expect(whole.xyz[40]).toEqual([491100, 5458100, 99]); expect(whole.intensity![40]).toBe(7); expect(whole.notes).toEqual([UNITS])
    for (const block of [1, 2, 3, 4, 5, 7, 16, 61, 1000]) {
      const r = await read(text, block)
      expect(r.xyz).toEqual(whole.xyz); expect(r.intensity).toEqual(whole.intensity); expect(r.notes).toEqual(whole.notes)
    }
  })
  it('reports progress per block, ending at 1', async () => {
    const size = new Blob([text]).size
    const { progress } = await read(text, 100)
    expect(progress).toHaveLength(Math.ceil(size / 100)); expect(progress[0]).toBeCloseTo(100 / size, 12); expect(progress.at(-1)).toBe(1)
    expect(progress.every((f, i) => i === 0 || f > progress[i - 1])).toBe(true)
  })
  it('honours opts.cap and opts.seed', async () => {
    const big = rows(5000, (i) => `${i} 0 0`)
    const a = await read(big, 4096, { cap: 100, seed: 9 }), b = await read(big, BLOCK_BYTES, { cap: 100, seed: 9 }), c = await read(big, 4096, { cap: 100, seed: 10 })
    expect(a.c.n).toBe(100); expect(a.c.seen).toBe(5000)
    expect(a.xyz).toEqual(b.xyz); expect(a.xyz).not.toEqual(c.xyz)
    expect(Math.max(...a.xyz.map((p) => p[0]))).toBeGreaterThan(2500)
  })
  it('the default reader feeds buildDataset a valid dataset', async () => {
    const src = 'X,Y,Z,Intensity,Classification\n' + rows(20_000, (i) => `${(491000 + (i * 7919) % 100_003 / 500).toFixed(3)},${(5458000 + (i * 104_729) % 100_019 / 1000).toFixed(3)},${(i % 300 / 10).toFixed(2)},${i % 4096},${[2, 5, 6][i % 3]}`)
    const parsed = await readXyz(new Blob([src]), () => {})
    const { manifest, words } = buildDataset(parsed.writer.finish(), { name: 't', crs: parsed.crs })
    expect(() => validateManifest(JSON.parse(JSON.stringify(manifest)))).not.toThrow()
    expect(manifest.pointCount).toBe(20_000); expect(words.length).toBe(40_000); expect(manifest.chunks.length).toBeGreaterThan(1)
    expect(manifest.classMap).toEqual({ '2': 'Ground', '5': 'High Vegetation', '6': 'Building' })
    expect(manifest.bounds.min[0]).toBeCloseTo(491000, 3); expect(manifest.bounds.max[2]).toBeCloseTo(29.9, 3)
    expect(parsed.notes).toEqual([UNITS])
  })
})
