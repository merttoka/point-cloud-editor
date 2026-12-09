import { ColumnWriter } from './columns'
import { BLOCK_BYTES, type Parser } from './types'

const X = 0, Y = 1, Z = 2, I = 3, R = 4, G = 5, B = 6, C = 7   // slots of `v`, the values one line yields
const NAMES = new Map<string, number>([
  ['x', X], ['y', Y], ['z', Z], ['intensity', I], ['i', I], ['reflectance', I], ['scalar_intensity', I],
  ['r', R], ['red', R], ['g', G], ['green', G], ['b', B], ['blue', B], ['classification', C], ['class', C], ['label', C], ['c', C],
])
// Headerless files, slot → column by column count 3 | 4 | 5 | 6 | 7+: xyz, +intensity, +class, xyz rgb, xyz intensity rgb (PTS).
const POSITIONAL = [
  [0, 1, 2, -1, -1, -1, -1, -1], [0, 1, 2, 3, -1, -1, -1, -1], [0, 1, 2, 3, -1, -1, -1, 4], [0, 1, 2, -1, 3, 4, 5, -1], [0, 1, 2, 3, 4, 5, 6, -1],
]
const SAMPLE = 1000        // data lines judged before the file is trusted to be a point list
const MAX_LINE = 1 << 16   // chars without a newline: binary or prose, and the carry must not grow with the file
const NOT_POINTS = 'This does not look like a point list (expected "x y z" per line).'

/** Slot → column for a header's names (first match wins), or null when x, y or z is missing. */
function named(tokens: string[]): number[] | null {
  const cols = new Array<number>(8).fill(-1)
  tokens.forEach((t, k) => {
    const slot = NAMES.get(t.replace(/^["']+|["']+$/g, '').toLowerCase())
    if (slot !== undefined && cols[slot] < 0) cols[slot] = k
  })
  return cols[X] < 0 || cols[Y] < 0 || cols[Z] < 0 ? null : cols
}

/** Text XYZ / CSV / TXT / PTS, one point per line, streamed in `blockBytes` slices. */
export const readXyzWith = (blockBytes: number): Parser => async (file, onProgress, opts) => {
  const notes = ['Text file has no units; coordinates taken as metres, Z up.']
  const v = new Float64Array(8)
  let cols: number[] | null = null   // slot → column, from a header or the first data line
  let slot = new Int8Array(0)        // column → slot, -1 for the columns nobody reads
  let need = 0                       // columns a line must have
  let delim = -1                     // char code of `,` or `;`, 0 for runs of whitespace, -1 until a line shows it
  let expected: number | undefined
  let writer: ColumnWriter | null = null
  let luma = false, header = false, first = true
  let lineNo = 0, rows = 0, bad = 0

  /** The lines before the first point: a PTS count, a header; the first data line then fixes the layout and makes the writer. */
  const begin = (t: string): ColumnWriter | null => {
    const top = first
    first = false
    // A wrong count must not size the columns: no point takes fewer than 6 bytes ("0 0 0\n").
    if (top && /^\d+$/.test(t)) { expected = Math.min(+t, Math.ceil(file.size / 6)); return null }
    if (delim < 0) delim = t.includes(',') ? 44 : t.includes(';') ? 59 : 0
    const tok = delim ? t.split(String.fromCharCode(delim)).map((s) => s.trim()) : t.split(/\s+/)
    if (tok[tok.length - 1] === '') tok.pop()   // "1,2,3," is three columns
    if (!header && tok.slice(0, 3).some((s) => s === '' || Number.isNaN(+s))) {
      header = true
      cols = named(tok)
      if (!cols) throw new Error(`No x, y and z columns in the header "${t.slice(0, 60)}" (expected "x y z" per line, or a header naming them).`)
      return null
    }
    if (!cols) {
      if (tok.length < 3) throw new Error(`Line ${lineNo} has fewer than 3 columns.`)
      cols = POSITIONAL[Math.min(tok.length, 7) - 3].slice()
    }
    const c = cols
    if (c[R] < 0 || c[G] < 0 || c[B] < 0) c[R] = c[G] = c[B] = -1
    luma = c[I] < 0 && c[R] >= 0
    if (luma) notes.push('No intensity in the file; using colour brightness.')
    need = Math.max(...c) + 1
    slot = new Int8Array(need).fill(-1)
    c.forEach((k, s) => { if (k >= 0) slot[k] = s })
    return (writer = new ColumnWriter({ coords: 'f32', intensity: c[I] >= 0 || luma ? 'f32' : 'none', expected, cap: opts?.cap, seed: opts?.seed }))
  }

  /** Fills `v` from `s[a, b)` for the columns in use; false when the line ends before the last of them. */
  const scan = (s: string, a: number, b: number): boolean => {
    for (let k = 0; k < need;) {
      while (a < b && s.charCodeAt(a) <= 32) a++
      let e = a
      if (delim) while (e < b && s.charCodeAt(e) !== delim) e++
      else if (a === b) return false
      else while (e < b && s.charCodeAt(e) > 32) e++
      const t = slot[k++]
      if (t >= 0) v[t] = e > a ? +s.slice(a, e) : NaN   // Number('') is 0, and an empty field is not a zero
      if (e === b && k < need) return false
      a = e + 1
    }
    return true
  }

  const judge = () => { if (bad * 2 > rows) throw new Error(NOT_POINTS) }

  const line = (s: string, a: number, b: number): void => {
    lineNo++
    while (a < b && s.charCodeAt(a) <= 32) a++
    if (a === b) return
    const c = s.charCodeAt(a)
    if (c === 35) return
    if (c === 47 && s.charCodeAt(a + 1) === 47) {
      // CloudCompare writes its header as a comment: `//X Y Z R G B`.
      if (!writer && !header) cols = named(s.slice(a + 2, b).trim().split(/[\s,;]+/)) ?? cols
      return
    }
    const w = writer ?? begin(s.slice(a, b).trimEnd())
    if (!w) return
    rows++
    if (scan(s, a, b) && Number.isFinite(v[X] + v[Y] + v[Z])) {
      const k = v[C]
      w.push(v[X], v[Y], v[Z], luma ? 0.299 * v[R] + 0.587 * v[G] + 0.114 * v[B] : v[I], k >= 0 ? Math.min(255, Math.round(k)) : 0)
    } else bad++
    if (rows === SAMPLE) judge()
  }

  const decoder = new TextDecoder('utf-8')
  let carry = ''
  for (let at = 0; at < file.size; at += blockBytes) {
    const end = Math.min(file.size, at + blockBytes)
    const text = carry + decoder.decode(await file.slice(at, end).arrayBuffer(), { stream: true })
    let a = 0
    for (let nl = text.indexOf('\n'); nl >= 0; nl = text.indexOf('\n', a)) { line(text, a, nl); a = nl + 1 }
    carry = text.slice(a)
    if (carry.length > MAX_LINE) throw new Error(NOT_POINTS)
    onProgress(end / file.size)
  }
  carry += decoder.decode()
  if (carry) line(carry, 0, carry.length)
  if (rows < SAMPLE) judge()
  if (bad) notes.push(`Skipped ${bad} malformed lines.`)
  return { writer: writer ?? new ColumnWriter({ coords: 'f32', intensity: 'none', cap: opts?.cap, seed: opts?.seed }), notes }
}

export const readXyz = readXyzWith(BLOCK_BYTES)
