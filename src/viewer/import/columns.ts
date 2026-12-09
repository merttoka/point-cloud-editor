import { mulberry32 } from './math'

export type V3 = [number, number, number]
export type Coords = Int32Array | Float32Array

/** Parsed points before quantisation. Metres on axis a: `(coord[i] · scale[a] + offset[a]) · unit[a]`, evaluated in f64. */
export interface Columns {
  n: number
  seen: number                                // points the file offered; > n when the cap subsampled
  x: Coords; y: Coords; z: Coords
  scale: V3; offset: V3; unit: V3
  intensity: Uint16Array | Float32Array | null
  cls: Uint8Array
}

/** Rec. 601 luma: the intensity of a file that has colour and no intensity column. */
export const luma = (r: number, g: number, b: number) => 0.299 * r + 0.587 * g + 0.114 * b
export const NOTE_LUMA = 'No intensity in the file; using colour brightness.'

export const MAX_POINTS = 20_000_000   // measured ceiling (ARCHITECTURE "Memory (20M)"); larger files are subsampled

export interface WriterOpts {
  coords: 'i32' | 'f32'              // i32: raw LAS integers + the header transform; f32: metres relative to the first point
  intensity: 'u16' | 'f32' | 'none'
  expected?: number                  // declared point count, when the header has one
  cap?: number
  seed?: number
}

/** Collects points into typed columns; past `cap` it keeps a uniform reservoir sample, so memory is bounded by the cap, not the file. */
export class ColumnWriter {
  n = 0
  seen = 0
  scale: V3 = [1, 1, 1]
  offset: V3 = [0, 0, 0]
  unit: V3 = [1, 1, 1]
  private x: Coords; private y: Coords; private z: Coords
  private intensity: Uint16Array | Float32Array | null
  private cls: Uint8Array
  private size: number
  private readonly cap: number
  private readonly relative: boolean
  private readonly rand: () => number

  constructor(private readonly o: WriterOpts) {
    this.cap = o.cap ?? MAX_POINTS
    this.relative = o.coords === 'f32'
    this.rand = mulberry32(o.seed ?? 1)
    this.size = Math.max(1, Math.min(this.cap, o.expected ?? 1 << 16))
    this.x = this.coords(this.size); this.y = this.coords(this.size); this.z = this.coords(this.size)
    this.intensity = o.intensity === 'u16' ? new Uint16Array(this.size) : o.intensity === 'f32' ? new Float32Array(this.size) : null
    this.cls = new Uint8Array(this.size)
  }

  private coords(n: number): Coords { return this.o.coords === 'i32' ? new Int32Array(n) : new Float32Array(n) }

  private grow(): void {
    const size = Math.min(this.cap, this.size * 2)
    const more = <T extends Coords | Uint16Array | Uint8Array>(a: T): T => { const b = new (a.constructor as new (n: number) => T)(size); b.set(a as never); return b }
    this.x = more(this.x); this.y = more(this.y); this.z = more(this.z); this.cls = more(this.cls)
    if (this.intensity) this.intensity = more(this.intensity as Uint16Array)
    this.size = size
  }

  /** `x y z` are raw integers for `i32`, metres for `f32`. Non-finite points are dropped. */
  push(x: number, y: number, z: number, intensity: number, cls: number): void {
    if (this.relative) {
      if (!(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z))) return
      if (this.seen === 0) this.offset = [x, y, z]
      const o = this.offset
      x -= o[0]; y -= o[1]; z -= o[2]
    }
    let i = this.n
    if (i === this.cap) {
      i = Math.floor(this.rand() * (this.seen + 1))   // Algorithm R: the k-th point replaces a kept one with probability cap / k
      this.seen++
      if (i >= this.cap) return
    } else {
      if (i === this.size) this.grow()
      this.n++; this.seen++
    }
    this.x[i] = x; this.y[i] = y; this.z[i] = z
    if (this.intensity) this.intensity[i] = Number.isFinite(intensity) ? intensity : 0
    this.cls[i] = cls
  }

  finish(): Columns {
    const n = this.n
    const cut = <T extends Coords | Uint16Array | Uint8Array>(a: T): T => (a.length === n ? a : a.subarray(0, n)) as T
    return { n, seen: this.seen, x: cut(this.x), y: cut(this.y), z: cut(this.z), scale: this.scale, offset: this.offset, unit: this.unit,
      intensity: this.intensity && cut(this.intensity as Uint16Array), cls: cut(this.cls) }
  }
}
