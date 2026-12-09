import { describe, it, expect } from 'vitest'
import { importFile, sniff } from './index'
import { validateManifest } from '../loader/manifest'
import { buildZip, exportManifest } from '../edit/export'

const head = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0))
const never = () => {}

describe('sniff', () => {
  it('goes by magic bytes, then by extension, then tries text', () => {
    expect(sniff(head('PK\x03\x04'), 'cloud.las')).toBe('zip')
    expect(sniff(head('LASF'), 'renamed.bin')).toBe('las')
    expect(sniff(head('ply\n'), 'x')).toBe('ply'); expect(sniff(head('ply\r'), 'x')).toBe('ply')
    expect(sniff(head('1 2 '), 'points.xyz')).toBe('text'); expect(sniff(head('x,y,'), 'points.csv')).toBe('text')
    expect(sniff(head('poly'), 'notes')).toBe('text')
    expect(sniff(head('\0\0\0\0'), 'a.PLY')).toBe('ply'); expect(sniff(head('\0\0\0\0'), 'a.las')).toBe('las')
    expect(() => sniff(head('\0\0\0\0'), 'tile.LAZ')).toThrow(/LAZ is compressed/)
  })
})

describe('importFile', () => {
  it('text → a valid dataset named after the file, with the parser notes', async () => {
    const text = Array.from({ length: 500 }, (_, i) => `${491000 + i * 0.5} ${5458000 + (i % 37)} ${i % 11} ${i % 255}`).join('\n')
    const seen: number[] = []
    const d = await importFile(new Blob([text]), 'survey.v2.xyz', (f) => seen.push(f))
    expect(() => validateManifest(JSON.parse(JSON.stringify(d.manifest)))).not.toThrow()
    expect(d.manifest.name).toBe('survey.v2'); expect(d.manifest.source).toBe('survey.v2.xyz'); expect(d.manifest.pointCount).toBe(500)
    expect(d.manifest.bounds.min).toEqual([491000, 5458000, 0]); expect(d.words.length).toBe(1000); expect(d.seg).toBeNull()
    expect(d.notes.some((n) => /metres/.test(n))).toBe(true)
    expect(seen.at(-1)).toBe(0.8); expect(seen.every((f, i) => i === 0 || f >= seen[i - 1])).toBe(true)
  })
  it('says when the cap subsampled the file', async () => {
    const text = Array.from({ length: 300 }, (_, i) => `${i} ${i * 2} ${i % 5}`).join('\n')
    const d = await importFile(new Blob([text]), 'big.txt', never, { cap: 100 })
    expect(d.manifest.pointCount).toBe(100)
    expect(d.notes).toContain('Kept a random 100 of 300 points (the limit).')
  })
  it('zip → the exported dataset; empty and LAZ files are refused with a reason', async () => {
    const text = Array.from({ length: 200 }, (_, i) => `${i} ${i % 13} ${i % 7}`).join('\n')
    const src = await importFile(new Blob([text]), 'a.xyz', never)
    const zip = buildZip(src.words, exportManifest(src.manifest, 200, [0, 0, 0], [65535, 65535, 65535]))
    const d = await importFile(new Blob([zip as Uint8Array<ArrayBuffer>]), 'export.zip', never)
    expect(d.manifest.name).toBe('a (export)'); expect(d.manifest.pointCount).toBe(200)
    await expect(importFile(new Blob([]), 'a.las', never)).rejects.toThrow(/empty/)
    await expect(importFile(new Blob([new Uint8Array(400)]), 'tile.laz', never)).rejects.toThrow(/LAZ is compressed/)
  })
})
