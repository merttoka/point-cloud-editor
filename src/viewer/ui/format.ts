// Short forms for the HUD and the toolbar: the exact numbers stay in the Panel and in tooltips.
export function compact(n: number): string {
  if (n < 10_000) return n.toLocaleString('en-US')
  if (n < 999_500) return `${(n / 1e3).toFixed(n < 99_950 ? 1 : 0)}k`
  return `${(n / 1e6).toFixed(n < 9_995_000 ? 2 : 1)}M`
}

export interface HudInput {
  ms: number; draws: number; tris: number
  loaded: number; total: number; budget: number
  lasso: { gpuMs: number | null; readbackMs: number } | null
  pickMs: number | null
}

// One short line per topic, stacked: the HUD stays a narrow column however wide the numbers get.
export function hudText(h: HudInput): string {
  const pts = h.loaded < h.total ? `${compact(h.loaded)} / ${compact(h.total)}` : compact(h.total)
  const lines = [
    `${(1000 / h.ms).toFixed(0)} fps · ${h.ms.toFixed(2)} ms`,
    `${h.draws} draws · ${h.tris.toLocaleString('en-US')} tris`,   // exact: 2N + 1 at full budget is a draw-path check
    `${pts} pts · budget ${Math.round(h.budget * 100)}%`,
  ]
  if (h.lasso) lines.push(`lasso ${h.lasso.gpuMs?.toFixed(2) ?? 'n/a'} ms gpu · ${h.lasso.readbackMs.toFixed(0)} ms readback`)
  if (h.pickMs !== null) lines.push(`pick ${h.pickMs.toFixed(1)} ms`)
  return lines.join('\n')
}
