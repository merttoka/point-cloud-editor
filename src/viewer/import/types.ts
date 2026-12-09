import type { Manifest } from '../loader/manifest'
import type { ColumnWriter } from './columns'

/** A dataset held in memory instead of behind a manifest URL: what the import worker hands the loader. */
export interface LocalDataset {
  manifest: Manifest
  points: Blob                    // points.bin bytes, pointCount × 8
  segments: Uint8Array | null     // one id per point, when the manifest lists segments
  notes: string[]                 // shown in the panel while the file is open: subsampling, assumed units, skipped data
}

export type Progress = (frac: number) => void
export interface ParseOpts { cap?: number; seed?: number }

/** A parser fills its own ColumnWriter (it knows the coordinate kind and the declared count) and reports what it assumed. */
export interface Parsed { writer: ColumnWriter; crs?: string; notes: string[] }
export type Parser = (file: Blob, onProgress: Progress, opts?: ParseOpts) => Promise<Parsed>

export const ACCEPT = '.las,.ply,.xyz,.csv,.txt,.pts,.zip'
export const FORMATS = '.las · .ply · .xyz · .csv · .txt · .pts · export .zip'

export const BLOCK_BYTES = 8 << 20   // files are read in Blob.slice blocks of this size, never whole

/** Walks `n` fixed-size records from byte `start`, a block at a time: `each` gets a view over `k` whole records. */
export async function eachBlock(file: Blob, start: number, stride: number, n: number, blockBytes: number, onProgress: Progress, each: (v: DataView, k: number) => void): Promise<void> {
  const per = Math.max(1, Math.floor(blockBytes / stride))   // a block smaller than one record still advances
  for (let done = 0; done < n;) {
    const k = Math.min(per, n - done), a = start + done * stride
    each(new DataView(await file.slice(a, a + k * stride).arrayBuffer()), k)
    done += k
    onProgress(done / n)
  }
}
