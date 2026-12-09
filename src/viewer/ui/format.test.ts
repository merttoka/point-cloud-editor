import { describe, it, expect } from 'vitest'
import { compact, hudText } from './format'

describe('compact', () => {
  it('keeps small counts exact and shortens large ones', () => {
    expect(compact(0)).toBe('0'); expect(compact(2248)).toBe('2,248'); expect(compact(9999)).toBe('9,999')
    expect(compact(12_345)).toBe('12.3k'); expect(compact(827_388)).toBe('827k')
    expect(compact(1_172_612)).toBe('1.17M'); expect(compact(2_000_000)).toBe('2.00M'); expect(compact(20_000_000)).toBe('20.0M')
  })
  it('never prints 1000k or 100.0k at the unit edges', () => {
    expect(compact(99_960)).toBe('100k'); expect(compact(999_499)).toBe('999k'); expect(compact(999_500)).toBe('1.00M')
  })
})

describe('hudText', () => {
  const base = { ms: 8.3349, draws: 257, tris: 4_000_001, loaded: 2_000_000, total: 2_000_000, budget: 1, lasso: null, pickMs: null }
  it('stacks short lines instead of one long row', () => {
    expect(hudText(base)).toBe('120 fps · 8.33 ms\n257 draws · 4,000,001 tris\n2.00M pts · budget 100%')
  })
  it('shows progress while chunks stream, and the last lasso / pick timings once they exist', () => {
    expect(hudText({ ...base, loaded: 500_000, budget: 0.5 }).split('\n')[2]).toBe('500k / 2.00M pts · budget 50%')
    expect(hudText({ ...base, lasso: { gpuMs: 0.2, readbackMs: 1.4 }, pickMs: 1.72 }).split('\n').slice(3)).toEqual(['lasso 0.20 ms gpu · 1 ms readback', 'pick 1.7 ms'])
    expect(hudText({ ...base, lasso: { gpuMs: null, readbackMs: 12 } }).split('\n')[3]).toBe('lasso n/a ms gpu · 12 ms readback')
  })
})
