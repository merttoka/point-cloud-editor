import { ColumnWriter, type V3 } from './columns'
import { BLOCK_BYTES, type ParseOpts, type Parsed, type Parser, type Progress } from './types'
import { FT_INTL, FT_US, crsString, resolveUnits, type GeoKey, type Units } from './units'

// Uncompressed LAS 1.2–1.4. Every offset below was checked against laspy 2.7 (tools/make_import_fixtures.py writes the goldens).

export const LAZ = 'LAZ is compressed and not supported here. Decompress it first (e.g. `laszip -i in.laz -o out.las` or `pdal translate in.laz out.las`), then open the .las.'
const HEADER_BYTES: Record<number, number> = { 2: 227, 3: 235, 4: 375 }   // by minor version
const RECORD_BYTES = [20, 28, 26, 34, 57, 63, 30, 36, 38, 59, 67]         // point formats 0–10; longer records carry extra bytes
const VLR_HEADER = 54, EVLR_HEADER = 60
const MAX_CRS_BYTES = 1 << 20   // a WKT is a few kB; an EVLR length is a u64 and is not trusted further than this

interface Header {
  headerSize: number; offsetToPoints: number; vlrCount: number
  format: number; recordLength: number; count: number
  scale: V3; offset: V3
  evlrStart: number; evlrCount: number
}
interface Crs { wkt: string | null; geokeys: GeoKey[] | null }

const view = async (file: Blob, a: number, b: number) => new DataView(await file.slice(a, Math.min(b, file.size)).arrayBuffer())

/** NUL-terminated (or field-filling) text. */
function text(v: DataView, at = 0, len = v.byteLength - at): string {
  const b = new Uint8Array(v.buffer, v.byteOffset + at, Math.min(len, v.byteLength - at))
  const end = b.indexOf(0)
  return new TextDecoder().decode(end < 0 ? b : b.subarray(0, end))
}

function parseHeader(v: DataView): Header {
  if (v.byteLength < 4 || text(v, 0, 4) !== 'LASF') throw new Error('Not a LAS file (no LASF signature).')
  if (v.byteLength < 26) throw new Error('The LAS header is truncated.')
  const major = v.getUint8(24), minor = v.getUint8(25)
  const need = major === 1 ? HEADER_BYTES[minor] : undefined
  if (!need) throw new Error(`LAS ${major}.${minor} is not supported (1.2, 1.3 and 1.4 are).`)
  if (v.byteLength < need) throw new Error('The LAS header is truncated.')

  const format = v.getUint8(104), recordLength = v.getUint16(105, true)
  if (format & 0xc0) throw new Error(LAZ)   // LAZ keeps the format in the low bits and sets the high ones
  if (format > 10) throw new Error(`LAS point format ${format} is not supported (0–10 are).`)
  if (recordLength < RECORD_BYTES[format]) throw new Error(`LAS point format ${format} needs ${RECORD_BYTES[format]}-byte records; the header says ${recordLength}.`)

  const headerSize = v.getUint16(94, true), offsetToPoints = v.getUint32(96, true)
  if (headerSize < need || offsetToPoints < headerSize) throw new Error('The LAS header is corrupt (header size or point data offset).')
  const f64 = (at: number): V3 => [v.getFloat64(at, true), v.getFloat64(at + 8, true), v.getFloat64(at + 16, true)]
  const scale = f64(131), offset = f64(155)
  if (![...scale, ...offset].every(Number.isFinite)) throw new Error('The LAS header is corrupt (scale or offset is not a number).')

  // 1.4 writers leave the legacy u32 at 0 (laspy does for every format) and laspy reads only the u64; the u32 is the
  // fallback for a writer that filled just the legacy field.
  const legacy = v.getUint32(107, true)
  const v14 = minor === 4
  return {
    headerSize, offsetToPoints, vlrCount: v.getUint32(100, true), format, recordLength, scale, offset,
    count: v14 ? Number(v.getBigUint64(247, true)) || legacy : legacy,
    evlrStart: v14 ? Number(v.getBigUint64(235, true)) : 0, evlrCount: v14 ? v.getUint32(243, true) : 0,
  }
}

/**
 * GeoKeyDirectory: u16 quads `{ id, tiffTagLocation, count, valueOffset }` after a header quad. The key count comes from
 * the record length, as in laspy, not from the header quad: laspy itself writes 0 there when the keys are set by hand.
 */
function geoKeys(v: DataView): GeoKey[] {
  const keys: GeoKey[] = []
  for (let at = 8; at + 8 <= v.byteLength; at += 8) keys.push({ id: v.getUint16(at, true), value: v.getUint16(at + 6, true) })
  return keys
}

/** Walks up to `count` (E)VLR headers in [pos, end) and reads only the CRS payloads; the first WKT and the first GeoKeys win. */
async function walkVlrs(file: Blob, pos: number, end: number, count: number, extended: boolean, crs: Crs): Promise<void> {
  const head = extended ? EVLR_HEADER : VLR_HEADER
  for (let i = 0; i < count && pos + head <= end; i++) {
    const v = await view(file, pos, pos + head)
    const user = text(v, 2, 16), id = v.getUint16(18, true)
    const len = extended ? Number(v.getBigUint64(20, true)) : v.getUint16(20, true)
    const body = pos + head
    if (user === 'laszip encoded') throw new Error(LAZ)
    if (user === 'LASF_Projection' && len <= MAX_CRS_BYTES && body + len <= end) {
      if (id === 2112 && crs.wkt === null) crs.wkt = text(await view(file, body, body + len))
      else if (id === 34735 && crs.geokeys === null) crs.geokeys = geoKeys(await view(file, body, body + len))
    }
    pos = body + len
  }
}

const FEET = new Map([[FT_US, 'US survey feet'], [FT_INTL, 'international feet']])

function unitNotes(u: Units): string[] {
  const notes = u.source === 'none' ? ['No linear unit in the LAS header; coordinates taken as metres.'] : []
  const xy = FEET.get(u.xy), z = FEET.get(u.z)
  if (xy && xy === z) notes.push(`Converted from ${xy} to metres.`)
  else {
    if (xy) notes.push(`Horizontal coordinates converted from ${xy} to metres.`)
    if (z) notes.push(`Heights converted from ${z} to metres.`)
  }
  return notes
}

/** `blockBytes` is a parameter so the tests can put block boundaries inside a small file. */
export const readLas = (async (file: Blob, onProgress: Progress, opts?: ParseOpts, blockBytes = BLOCK_BYTES): Promise<Parsed> => {
  const h = parseHeader(await view(file, 0, HEADER_BYTES[4]))
  const crs: Crs = { wkt: null, geokeys: null }
  await walkVlrs(file, h.headerSize, Math.min(h.offsetToPoints, file.size), h.vlrCount, false, crs)
  const evlrs = h.evlrCount > 0 && h.evlrStart >= h.offsetToPoints
  if (evlrs && crs.wkt === null) await walkVlrs(file, h.evlrStart, file.size, h.evlrCount, true, crs)
  const units = resolveUnits(crs.wkt, crs.geokeys)
  const notes = unitNotes(units)

  const stride = h.recordLength
  const end = evlrs ? Math.min(h.evlrStart, file.size) : file.size   // EVLRs follow the points; never read them as records
  const count = Math.min(h.count, Math.max(0, Math.floor((end - h.offsetToPoints) / stride)))
  if (count < h.count) notes.push(`The header declares ${h.count} points but the file holds ${count}; read ${count}.`)

  const writer = new ColumnWriter({ coords: 'i32', intensity: 'u16', expected: count, cap: opts?.cap, seed: opts?.seed })
  writer.scale = h.scale; writer.offset = h.offset; writer.unit = [units.xy, units.xy, units.z]
  // Formats 0–5 pack three flag bits above a 5-bit class at byte 15; formats 6–10 have a whole byte at 16.
  const wide = h.format >= 6
  const clsAt = wide ? 16 : 15, clsMask = wide ? 0xff : 0x1f
  const perBlock = Math.max(1, Math.floor(blockBytes / stride))
  for (let done = 0; done < count;) {
    const k = Math.min(perBlock, count - done)
    const at = h.offsetToPoints + done * stride
    const v = new DataView(await file.slice(at, at + k * stride).arrayBuffer())
    for (let o = 0, e = k * stride; o < e; o += stride) {
      writer.push(v.getInt32(o, true), v.getInt32(o + 4, true), v.getInt32(o + 8, true), v.getUint16(o + 12, true), v.getUint8(o + clsAt) & clsMask)
    }
    done += k
    onProgress(done / count)
  }
  return { writer, crs: crsString(crs.wkt, crs.geokeys), notes }
}) satisfies Parser
