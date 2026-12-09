// Numeric helpers that reproduce numpy, so the importer matches tools/preprocess.py bit for bit.

/** `np.rint`: round half to even (Math.round goes half up). */
export function rint(v: number): number {
  const r = Math.round(v)
  return r - v === 0.5 && r % 2 !== 0 ? r - 1 : r
}

/** `np.percentile(sorted, q)` with the default linear method, including numpy's lerp form for t ≥ 0.5. */
export function percentile(sorted: ArrayLike<number>, q: number): number {
  const n = sorted.length
  const pos = (n - 1) * (q / 100)
  const lo = Math.floor(pos), hi = Math.min(lo + 1, n - 1), t = pos - lo
  const a = sorted[lo], d = sorted[hi] - a
  return t >= 0.5 ? sorted[hi] - d * (1 - t) : a + d * t
}

/** Seeded PRNG in [0, 1); the import is deterministic per file. */
export function mulberry32(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
