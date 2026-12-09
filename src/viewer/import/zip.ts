import { strFromU8, unzipSync } from 'fflate'
import { validateManifest, type Manifest } from '../loader/manifest'
import { BYTES_PER_POINT, WORDS_PER_POINT } from '../format/quant'
import { MAX_POINTS } from './columns'
import { rechunk } from './build'

export interface Dataset { manifest: Manifest; words: Uint32Array; seg: Uint8Array | null; notes: string[] }

const isManifest = (name: string) => name === 'manifest.json' || name.endsWith('/manifest.json')
const depth = (name: string) => name.split('/').length

/**
 * A dataset zip, as Export writes it: `manifest.json` + the points file it names (+ the segments file). Entries are looked
 * up by name inside the archive and sized from the directory before anything is inflated, so a hostile zip can neither
 * point outside itself nor expand past what its own manifest declares.
 */
export function readZip(zip: Uint8Array): Dataset {
  let files: Record<string, Uint8Array>
  try { files = unzipSync(zip, { filter: (f) => isManifest(f.name) && f.originalSize < 64 << 20 }) } catch { throw new Error('This zip could not be read.') }
  const name = Object.keys(files).sort((a, b) => depth(a) - depth(b))[0]
  if (!name) throw new Error('This zip has no manifest.json. Open a zip written by Export, or a .las / .ply / .xyz file.')
  let manifest: Manifest
  try { manifest = validateManifest(JSON.parse(strFromU8(files[name]))) } catch (err) { throw new Error(`The zip's manifest.json is not valid (${err instanceof Error ? err.message : String(err)}).`) }
  const n = manifest.pointCount
  const counts = [n, ...manifest.chunks.flatMap((c) => [c.offset, c.count])]
  if (!counts.every((v) => Number.isInteger(v) && v >= 0)) throw new Error("The zip's manifest.json is not valid (point counts must be whole numbers).")
  if (n === 0) throw new Error('This dataset has no points.')
  if (n > MAX_POINTS) throw new Error(`This dataset has ${n.toLocaleString('en-US')} points; the limit is ${MAX_POINTS.toLocaleString('en-US')}.`)

  const dir = name.slice(0, name.length - 'manifest.json'.length)
  const pointsName = dir + manifest.file
  const want: Record<string, number> = { [pointsName]: n * BYTES_PER_POINT }
  const segName = manifest.segments?.length && manifest.segmentsFile ? dir + manifest.segmentsFile : null
  if (segName) want[segName] = n
  const sizes: Record<string, number> = {}
  const got = unzipSync(zip, { filter: (f) => { if (!(f.name in want)) return false; sizes[f.name] = f.originalSize; return f.originalSize === want[f.name] } })

  const bytes = got[pointsName]
  if (!bytes) throw new Error(pointsName in sizes ? `${manifest.file} is ${sizes[pointsName].toLocaleString('en-US')} bytes; ${n.toLocaleString('en-US')} points need ${(n * BYTES_PER_POINT).toLocaleString('en-US')}.` : `The zip has no ${manifest.file}.`)
  const words = bytes.byteOffset % 4 === 0 ? new Uint32Array(bytes.buffer, bytes.byteOffset, n * WORDS_PER_POINT) : new Uint32Array(bytes.slice().buffer)

  const notes: string[] = []
  const seg = segName ? got[segName] ?? null : null
  if (manifest.segments?.length && !seg) {
    notes.push('The segments file is missing or the wrong size; opened without segments.')
    const { segments: _s, segmentsFile: _f, ...rest } = manifest
    manifest = rest
  }
  return { ...rechunk(manifest, words, seg), notes }
}
