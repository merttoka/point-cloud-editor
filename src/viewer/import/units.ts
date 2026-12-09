// Port of the unit / CRS logic in tools/preprocess.py (unit_factor, units_from_wkt, units_from_geokeys, resolve_units, crs_string).

export const FT_US = 1200 / 3937
export const FT_INTL = 0.3048

export interface GeoKey { id: number; value: number }
export interface Units { xy: number; z: number; source: 'wkt' | 'geokeys' | 'none' }
type Pair = [h: number | null, v: number | null]

const UNIT_RE = /(?<![A-Z])(?:LENGTH)?UNIT\["([^"]+)"/g   // the lookbehind keeps ANGLEUNIT / SCALEUNIT out
const VERT_RE = /VERT_?CS\[|VERTCRS\[/
const GEOTIFF_UNITS: Record<number, number> = { 9001: 1, 9002: FT_INTL, 9003: FT_US }

/** Metres per unit for a WKT unit name; null for anything that is not metres or feet. */
export function unitFactor(name: string): number | null {
  const n = name.toLowerCase()
  if (/survey|ftus|foot_us|us foot/.test(n)) return FT_US
  if (/foot|feet/.test(n)) return FT_INTL
  if (/kilo|centi|milli/.test(n)) return null
  return n.includes('met') ? 1 : null
}

const unitNames = (s: string) => Array.from(s.matchAll(UNIT_RE), (m) => m[1])

/** [horizontal, vertical]: the last UNIT before VERT_CS is the projected linear unit (GEOGCS's degree comes earlier). */
export function unitsFromWkt(wkt: string): Pair {
  const vert = wkt.search(VERT_RE)
  const h = unitNames(vert < 0 ? wkt : wkt.slice(0, vert))
  const v = vert < 0 ? [] : unitNames(wkt.slice(vert))
  return [h.length ? unitFactor(h[h.length - 1]) : null, v.length ? unitFactor(v[0]) : null]
}

/** ProjLinearUnitsGeoKey (3076) and VerticalUnitsGeoKey (4099); the last entry of each wins, as in the Python loop. */
export function unitsFromGeokeys(keys: readonly GeoKey[]): Pair {
  let h: number | null = null, v: number | null = null
  for (const k of keys) {
    if (k.id === 3076) h = GEOTIFF_UNITS[k.value] ?? null
    else if (k.id === 4099) v = GEOTIFF_UNITS[k.value] ?? null
  }
  return [h, v]
}

/**
 * WKT wins over GeoKeys (a WKT without a unit does not fall through to them); z takes the horizontal unit when it has
 * none of its own. preprocess.py raises without a horizontal unit; a browser has no `--units` flag, so that is metres here.
 */
export function resolveUnits(wkt: string | null, geokeys: readonly GeoKey[] | null): Units {
  const [h, v] = wkt ? unitsFromWkt(wkt) : geokeys ? unitsFromGeokeys(geokeys) : [null, null]
  if (h === null) return { xy: 1, z: v ?? 1, source: 'none' }
  return { xy: h, z: v ?? h, source: wkt ? 'wkt' : 'geokeys' }
}

export function crsString(wkt: string | null, geokeys: readonly GeoKey[] | null): string {
  if (wkt) return wkt
  if (!geokeys) return 'unknown'
  const k = geokeys.find((g) => g.id === 3072)
  return `geokeys:ProjectedCSTypeGeoKey=${k ? `EPSG:${k.value}` : 'none'}`
}
