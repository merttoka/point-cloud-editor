import type { Manifest } from '../loader/manifest'
import type { ColumnWriter } from './columns'

/** A dataset held in memory instead of behind a manifest URL: what the import worker hands the loader. */
export interface LocalDataset {
  manifest: Manifest
  points: Blob                    // points.bin bytes, pointCount × 8
  segments: Uint8Array | null     // one id per point, when the manifest lists segments
  notes: string[]                 // shown once after opening: subsampling, assumed units, skipped data
}

export type Progress = (frac: number) => void
export interface ParseOpts { cap?: number; seed?: number }

/** A parser fills its own ColumnWriter (it knows the coordinate kind and the declared count) and reports what it assumed. */
export interface Parsed { writer: ColumnWriter; crs?: string; notes: string[] }
export type Parser = (file: Blob, onProgress: Progress, opts?: ParseOpts) => Promise<Parsed>

export const ACCEPT = '.las,.ply,.xyz,.csv,.txt,.pts,.zip'
export const FORMATS = '.las · .ply · .xyz · .csv · .txt · .pts · export .zip'

export const BLOCK_BYTES = 8 << 20   // files are read in Blob.slice blocks of this size, never whole
