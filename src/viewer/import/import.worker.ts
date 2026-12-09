import { importFile } from './index'
import type { LocalDataset } from './types'

export type ImportIn = { file: File }
export type ImportOut =
  | { type: 'progress'; frac: number }
  | { type: 'done'; dataset: LocalDataset }
  | { type: 'error'; message: string }

const ctx = self as unknown as { postMessage(msg: ImportOut, transfer?: Transferable[]): void; onmessage: ((e: MessageEvent<ImportIn>) => void) | null }

ctx.onmessage = async (e) => {
  const { file } = e.data
  let last = -1
  try {
    const d = await importFile(file, file.name, (frac) => { if (frac - last >= 0.01) { last = frac; ctx.postMessage({ type: 'progress', frac }) } })
    // A Blob crosses to the page and on to the loader worker by reference; the words themselves are dropped with this worker.
    const points = new Blob([new Uint8Array(d.words.buffer, d.words.byteOffset, d.words.byteLength) as Uint8Array<ArrayBuffer>])
    ctx.postMessage({ type: 'done', dataset: { manifest: d.manifest, points, segments: d.seg, notes: d.notes } }, d.seg ? [d.seg.buffer] : [])
  } catch (err) {
    ctx.postMessage({ type: 'error', message: err instanceof Error ? err.message : String(err) })
  }
}
