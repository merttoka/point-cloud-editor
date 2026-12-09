import { describe, it, expect } from 'vitest'
import { FT_INTL, FT_US, crsString, resolveUnits, unitFactor, unitsFromGeokeys, unitsFromWkt } from './units'

// tools/tests/conftest.py WKT_FTUS
const WKT_FTUS =
  'COMPD_CS["NAD83 / California zone 5 (ftUS) + NAVD88 height (ftUS)",' +
  'PROJCS["NAD83 / California zone 5 (ftUS)",GEOGCS["NAD83",DATUM["North_American_Datum_1983",' +
  'SPHEROID["GRS 1980",6378137,298.257222101]],PRIMEM["Greenwich",0],UNIT["degree",0.0174532925199433]],' +
  'PROJECTION["Lambert_Conformal_Conic_2SP"],UNIT["US survey foot",0.304800609601219]],' +
  'VERT_CS["NAVD88 height (ftUS)",VERT_DATUM["North American Vertical Datum 1988",2005],' +
  'UNIT["US survey foot",0.304800609601219],AXIS["Up",UP]]]'
const WKT_M = 'PROJCS["UTM 10N",GEOGCS["NAD83",UNIT["degree",0.0174532925199433]],UNIT["metre",1]]'
const GEOKEYS = [{ id: 1024, value: 1 }, { id: 3076, value: 9003 }, { id: 4099, value: 9001 }]

describe('unitFactor', () => {
  it('maps unit names to metres per unit', () => {
    expect(['US survey foot', 'foot_us', 'ftUS', 'US Foot'].map(unitFactor)).toEqual([FT_US, FT_US, FT_US, FT_US])
    expect(['foot', 'Feet', 'international foot'].map(unitFactor)).toEqual([FT_INTL, FT_INTL, FT_INTL])
    expect(['metre', 'Meter', 'm', 'kilometre', 'centimetre', 'millimeter', 'degree'].map(unitFactor)).toEqual([1, 1, null, null, null, null, null])
    expect(FT_US).toBe(1200 / 3937)
  })
})

describe('unitsFromWkt', () => {
  it('compound ftUS: horizontal and vertical', () => {
    expect(unitsFromWkt(WKT_FTUS)).toEqual([FT_US, FT_US])
  })
  it('PROJCS in metres, no vertical', () => {
    expect(unitsFromWkt(WKT_M)).toEqual([1, null])
  })
  it('WKT2 LENGTHUNIT, before or after the ANGLEUNIT', () => {
    const after = 'PROJCRS["x",BASEGEOGCRS["NAD83",ANGLEUNIT["degree",0.0174532925199433]],' +
      'CS[Cartesian,2],AXIS["(E)",east,LENGTHUNIT["metre",1]],AXIS["(N)",north,LENGTHUNIT["metre",1]]]'
    const before = 'PROJCRS["x",CS[Cartesian,2],AXIS["(E)",east,LENGTHUNIT["metre",1]],AXIS["(N)",north,LENGTHUNIT["metre",1]],' +
      'BASEGEOGCRS["NAD83",ANGLEUNIT["degree",0.0174532925199433]]]'
    expect(unitsFromWkt(after)).toEqual([1, null]); expect(unitsFromWkt(before)).toEqual([1, null])
  })
  it('a geographic CRS has no linear unit; a vertical one alone is still read', () => {
    expect(unitsFromWkt('GEOGCS["NAD83",UNIT["degree",0.0174532925199433]]')).toEqual([null, null])
    expect(unitsFromWkt('COMPD_CS["x",GEOGCS["NAD83",UNIT["degree",0.01]],VERT_CS["h",UNIT["foot",0.3048]]]')).toEqual([null, FT_INTL])
    expect(unitsFromWkt('COMPOUNDCRS["x",PROJCRS["p",LENGTHUNIT["metre",1]],VERTCRS["h",LENGTHUNIT["US survey foot",0.3048006]]]')).toEqual([1, FT_US])
  })
})

describe('unitsFromGeokeys', () => {
  it('reads 3076 / 4099; the last entry wins and an unknown code is no unit', () => {
    expect(unitsFromGeokeys(GEOKEYS)).toEqual([FT_US, 1])
    expect(unitsFromGeokeys([{ id: 3076, value: 9002 }])).toEqual([FT_INTL, null])
    expect(unitsFromGeokeys([{ id: 3076, value: 9001 }, { id: 3076, value: 9036 }])).toEqual([null, null])
    expect(unitsFromGeokeys([])).toEqual([null, null])
  })
})

describe('resolveUnits', () => {
  it('WKT, then GeoKeys, then metres', () => {
    expect(resolveUnits(WKT_FTUS, null)).toEqual({ xy: FT_US, z: FT_US, source: 'wkt' })
    expect(resolveUnits(null, GEOKEYS)).toEqual({ xy: FT_US, z: 1, source: 'geokeys' })
    expect(resolveUnits(WKT_M, GEOKEYS)).toEqual({ xy: 1, z: 1, source: 'wkt' })
    expect(resolveUnits(null, null)).toEqual({ xy: 1, z: 1, source: 'none' })
  })
  it('z falls back to the horizontal unit', () => {
    expect(resolveUnits(null, [{ id: 3076, value: 9002 }])).toEqual({ xy: FT_INTL, z: FT_INTL, source: 'geokeys' })
  })
  it('a WKT without a linear unit does not fall through to the GeoKeys', () => {
    expect(resolveUnits('GEOGCS["NAD83",UNIT["degree",0.0174532925199433]]', GEOKEYS)).toEqual({ xy: 1, z: 1, source: 'none' })
    expect(resolveUnits('', GEOKEYS).source).toBe('geokeys')   // an empty WKT record is no WKT
  })
})

describe('crsString', () => {
  it('matches preprocess.py crs_string', () => {
    expect(crsString(WKT_FTUS, GEOKEYS)).toBe(WKT_FTUS)
    expect(crsString(null, GEOKEYS)).toBe('geokeys:ProjectedCSTypeGeoKey=none')
    expect(crsString(null, [...GEOKEYS, { id: 3072, value: 26910 }, { id: 3072, value: 1 }])).toBe('geokeys:ProjectedCSTypeGeoKey=EPSG:26910')
    expect(crsString(null, null)).toBe('unknown')
  })
})
