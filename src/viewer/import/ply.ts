import { ColumnWriter } from './columns'
import { rint } from './math'
import { BLOCK_BYTES, type Parsed, type Parser } from './types'

type Read = (v: DataView, at: number, le: boolean) => number
type Scalar = readonly [size: number, read: Read]

const I8: Scalar = [1, (v, o) => v.getInt8(o)], U8: Scalar = [1, (v, o) => v.getUint8(o)]
const I16: Scalar = [2, (v, o, le) => v.getInt16(o, le)], U16: Scalar = [2, (v, o, le) => v.getUint16(o, le)]
const I32: Scalar = [4, (v, o, le) => v.getInt32(o, le)], U32: Scalar = [4, (v, o, le) => v.getUint32(o, le)]
const F32: Scalar = [4, (v, o, le) => v.getFloat32(o, le)], F64: Scalar = [8, (v, o, le) => v.getFloat64(o, le)]
const TYPES = new Map<string, Scalar>([
  ['char', I8], ['int8', I8], ['uchar', U8], ['uint8', U8], ['short', I16], ['int16', I16], ['ushort', U16], ['uint16', U16],
  ['int', I32], ['int32', I32], ['uint', U32], ['uint32', U32], ['float', F32], ['float32', F32], ['double', F64], ['float64', F64],
])

interface Prop { name: string; type: string; list: boolean }
interface Element { name: string; count: number; props: Prop[] }
interface Header { format: 'ascii' | 'le' | 'be'; elements: Element[]; dataStart: number }

const FORMATS: Record<string, Header['format']> = { ascii: 'ascii', binary_little_endian: 'le', binary_big_endian: 'be' }
const HEAD_FIRST = 64 << 10, HEAD_MAX = 1 << 20

const INTENSITY = ['intensity', 'scalar_intensity', 'reflectance', 'scalar_reflectance']
const CLASS = ['classification', 'scalar_classification', 'class', 'label', 'scalar_label']
const RGB = [['red', 'green', 'blue'], ['r', 'g', 'b'], ['diffuse_red', 'diffuse_green', 'diffuse_blue']]

const NOTE_UNITS = 'PLY has no units; coordinates taken as metres, Z up.'
const NOTE_LUMA = 'No intensity in the file; using colour brightness.'
const short = (n: number, m: number) => `File is shorter than its header says; read ${n} of ${m} points.`

async function readHeader(file: Blob): Promise<Header> {
  // latin1 keeps one char per byte, so string indices are file offsets even when a comment is not ASCII
  const latin1 = new TextDecoder('latin1')
  let text = '', end: RegExpExecArray | null = null
  for (let size = HEAD_FIRST; !end; size *= 2) {
    text = latin1.decode(await file.slice(0, size).arrayBuffer())
    if (!/^ply\r?\n/.test(text)) throw new Error('This is not a PLY file.')
    end = /\nend_header(\r?\n|$)/.exec(text)
    if (end && end[1] === '' && size < file.size) end = null   // the newline may sit in the next block
    if (!end && size >= Math.min(file.size, HEAD_MAX)) throw new Error('This PLY header never ends (no end_header in the first 1 MB).')
  }
  let format: Header['format'] | undefined
  const elements: Element[] = []
  for (const line of text.slice(0, end.index).split(/\r?\n/)) {
    const t = line.trim().split(/\s+/)
    if (t[0] === 'format') {
      format = Object.hasOwn(FORMATS, t[1] ?? '') ? FORMATS[t[1]] : undefined
      if (!format) throw new Error(`Unsupported PLY format "${t.slice(1).join(' ')}".`)
    } else if (t[0] === 'element') elements.push({ name: (t[1] ?? '').toLowerCase(), count: Number(t[2]), props: [] })
    else if (t[0] === 'property' && elements.length) {
      const list = t[1] === 'list'
      elements[elements.length - 1].props.push({ name: (t[list ? 4 : 2] ?? '').toLowerCase(), type: (t[1] ?? '').toLowerCase(), list })
    }
  }
  if (!format) throw new Error('This PLY header has no format line.')
  return { format, elements, dataStart: end.index + end[0].length }
}

const count = (e: Element): number => {
  if (!Number.isInteger(e.count) || e.count < 0) throw new Error(`PLY element "${e.name}" has an invalid count.`)
  return e.count
}
const scalar = (p: Prop): Scalar => {
  const s = TYPES.get(p.type)
  if (!s) throw new Error(`Unknown PLY property type "${p.type}" (${p.name}).`)
  return s
}
const cls8 = (v: number) => (v > 0 ? (v < 255 ? rint(v) : 255) : 0)   // also maps NaN to 0; a Uint8Array would wrap 300 to 44

/** `blockBytes` is a parameter so tests can split records and lines across blocks. */
export const readPlyWith = (blockBytes: number): Parser => async (file, onProgress, opts): Promise<Parsed> => {
  const { format, elements, dataStart } = await readHeader(file)
  const vi = elements.findIndex((e) => e.name === 'vertex')
  if (vi < 0) throw new Error('This PLY has no vertex element, so there are no points to read.')
  const vertex = elements[vi], props = vertex.props, declared = count(vertex)
  if (declared === 0) throw new Error('This PLY declares 0 vertices.')
  const binary = format !== 'ascii'

  const find = (names: string[]) => { for (const n of names) { const i = props.findIndex((p) => p.name === n); if (i >= 0) return i } return -1 }
  const xyz = ['x', 'y', 'z'].map((n) => find([n]))
  const missing = ['x', 'y', 'z'].filter((_, a) => xyz[a] < 0)
  if (missing.length) throw new Error(`This PLY vertex element has no ${missing.join(', ')} property.`)
  const ii = find(INTENSITY), ci = find(CLASS)
  const rgb = ii < 0 ? RGB.map((set) => set.map((n) => find([n]))).find((s) => s.every((i) => i >= 0)) : undefined
  const used = [...xyz, ...(rgb ?? [ii, -1, -1]), ci]   // slots: x y z, intensity | r g b, class
  for (const i of used) if (i >= 0 && props[i].list) throw new Error(`PLY property "${props[i].name}" is a list, not a number.`)
  for (const p of props) if (!p.list) scalar(p)

  const notes = [NOTE_UNITS]
  if (rgb) notes.push(NOTE_LUMA)
  const make = (expected: number) => new ColumnWriter({ coords: 'f32', intensity: ii >= 0 || rgb ? 'f32' : 'none', expected, cap: opts?.cap, seed: opts?.seed })

  if (binary) {
    const le = format === 'le'
    let skip = 0
    for (const e of elements.slice(0, vi)) {
      if (e.props.some((p) => p.list)) throw new Error(`This binary PLY has a list in "${e.name}" before the vertices, so they cannot be located.`)
      skip += count(e) * e.props.reduce((s, p) => s + scalar(p)[0], 0)
    }
    if (props.some((p) => p.list)) throw new Error('This binary PLY has a list property in its vertex element, which cannot be read.')
    const offsets: number[] = []
    const stride = props.reduce((s, p) => (offsets.push(s), s + scalar(p)[0]), 0)
    const start = dataStart + skip
    const n = Math.min(declared, Math.floor((file.size - start) / stride))
    if (n <= 0) throw new Error('This PLY ends before its first point.')
    if (n < declared) notes.push(short(n, declared))
    const writer = make(n)

    const none: Read = () => 0
    const at = (i: number) => (i < 0 ? 0 : offsets[i]), rd = (i: number) => (i < 0 ? none : scalar(props[i])[1])
    const [ox, oy, oz, oi, og, ob, oc] = used.map(at), [rx, ry, rz, ri, rg, rb, rc] = used.map(rd)
    const mode = rgb ? 2 : ii >= 0 ? 1 : 0, hasCls = ci >= 0
    const per = Math.max(1, Math.floor(blockBytes / stride))   // a block smaller than one record still advances
    for (let done = 0; done < n;) {
      const k = Math.min(per, n - done), a = start + done * stride
      const v = new DataView(await file.slice(a, a + k * stride).arrayBuffer())
      for (let j = 0, p = 0; j < k; j++, p += stride) {
        const inten = mode === 1 ? ri(v, p + oi, le) : mode === 2 ? 0.299 * ri(v, p + oi, le) + 0.587 * rg(v, p + og, le) + 0.114 * rb(v, p + ob, le) : 0
        writer.push(rx(v, p + ox, le), ry(v, p + oy, le), rz(v, p + oz, le), inten, hasCls ? cls8(rc(v, p + oc, le)) : 0)
      }
      done += k
      onProgress(done / n)
    }
    return { writer, notes }
  }

  // ASCII: tokens are consumed per line by property index; a list consumes its count token plus that many items.
  let lead = elements.slice(0, vi).reduce((s, e) => s + count(e), 0), left = declared
  const slot = new Int8Array(props.length).fill(-1), isList = props.map((p) => p.list)
  used.forEach((i, s) => { if (i >= 0) slot[i] = s })
  // every scalar costs at least a digit and a separator, which bounds the allocation a lying header can ask for
  const writer = make(Math.min(declared, Math.ceil((file.size - dataStart) / (2 * props.length))))
  const vals = new Float64Array(7).fill(NaN)
  const scan = (text: string, end: number) => {
    let p = 0, skip = 0, tok = -1, some = false
    for (let i = 0; i < end && left > 0; i++) {
      const ch = text.charCodeAt(i)
      if (ch > 32) { if (tok < 0) tok = i; continue }
      if (tok >= 0) {
        some = true
        if (skip > 0) skip--
        else {
          if (isList[p]) skip = Math.max(0, +text.slice(tok, i) | 0)
          else { const s = slot[p]; if (s >= 0) vals[s] = +text.slice(tok, i) }
          p++
        }
        tok = -1
      }
      if (ch !== 10 || !some) continue   // blank lines are not records
      if (lead > 0) lead--
      else {
        left--
        writer.push(vals[0], vals[1], vals[2], rgb ? 0.299 * vals[3] + 0.587 * vals[4] + 0.114 * vals[5] : vals[3], cls8(vals[6]))
      }
      vals.fill(NaN); p = 0; skip = 0; some = false
    }
  }
  const utf8 = new TextDecoder()
  let carry = ''
  for (let a = dataStart; a < file.size && left > 0; a += blockBytes) {
    const text = carry + utf8.decode(await file.slice(a, a + blockBytes).arrayBuffer(), { stream: true })
    const cut = text.lastIndexOf('\n') + 1
    scan(text, cut)
    carry = text.slice(cut)
    onProgress(Math.min(1, (a + blockBytes) / file.size))
  }
  if (left > 0) { const text = carry + utf8.decode() + '\n'; scan(text, text.length) }   // a last line without a newline
  if (left > 0) notes.push(short(declared - left, declared))
  onProgress(1)
  return { writer, notes }
}

export const readPly: Parser = readPlyWith(BLOCK_BYTES)
