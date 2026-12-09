import { MAX_POINTS } from './columns'
import { buildDataset } from './build'
import { LAZ, readLas } from './las'
import { readPly } from './ply'
import { readXyz } from './xyz'
import { readZip, type Dataset } from './zip'
import type { ParseOpts, Parser, Progress } from './types'

export type Kind = 'zip' | 'las' | 'ply' | 'text'

/** Magic bytes first (a renamed file still opens), then the extension; anything else is tried as text. */
export function sniff(head: Uint8Array, name: string): Kind {
  const s = String.fromCharCode(...head.subarray(0, 4))
  if (s === 'PK\x03\x04') return 'zip'
  if (s === 'LASF') return 'las'
  if (s.startsWith('ply') && (head[3] === 10 || head[3] === 13)) return 'ply'
  const ext = name.slice(name.lastIndexOf('.') + 1).toLowerCase()
  if (ext === 'laz') throw new Error(LAZ)
  return ext === 'las' ? 'las' : ext === 'ply' ? 'ply' : ext === 'zip' ? 'zip' : 'text'
}

const PARSERS: Record<Exclude<Kind, 'zip'>, Parser> = { las: readLas, ply: readPly, text: readXyz }
const stem = (name: string) => name.replace(/\.[^.]+$/, '') || name

/** File → dataset in the app's own format. Runs in the import worker; pure enough to run under vitest. */
export async function importFile(file: Blob, name: string, onProgress: Progress, opts?: ParseOpts): Promise<Dataset> {
  if (file.size === 0) throw new Error('The file is empty.')
  const kind = sniff(new Uint8Array(await file.slice(0, 4).arrayBuffer()), name)
  if (kind === 'zip') {
    const zip = new Uint8Array(await file.arrayBuffer())
    onProgress(0.5)
    return readZip(zip)
  }
  const parsed = await PARSERS[kind](file, (f) => onProgress(f * 0.8), { cap: MAX_POINTS, ...opts })
  const cols = parsed.writer.finish()
  onProgress(0.8)
  const notes = parsed.notes.slice()
  if (cols.seen > cols.n) notes.push(`Kept a random ${cols.n.toLocaleString('en-US')} of ${cols.seen.toLocaleString('en-US')} points (the limit).`)
  const { manifest, words } = buildDataset(cols, { name: stem(name), source: name, crs: parsed.crs })
  return { manifest, words, seg: null, notes }
}
