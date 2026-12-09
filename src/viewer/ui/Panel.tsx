import { Fragment, useId } from 'react'
import { useStore, useViewerStore, type ColorMode, type Colormap, type EdlState, type Shading } from '../state/store'
import type { ViewerApi } from '../render/Scene'
import { BENCH_CAP, spacingOf } from '../compute/params'
import { compareResults } from '../compute/verify'
import Slider from './Slider'
import styles from './Panel.module.css'

/** `file`: set while a local file is open; its notes say what the import assumed, `close` returns to the built-in dataset. */
export function Panel({ api, file }: { api: ViewerApi; file?: { notes: string[]; close: () => void } | null }) {
  const id = useId()
  const store = useViewerStore()
  const manifest = useStore((s) => s.manifest)
  const status = useStore((s) => s.status)
  const loaded = useStore((s) => s.loaded)
  const error = useStore((s) => s.error)
  const budget = useStore((s) => s.budget)
  const pointSize = useStore((s) => s.pointSize)
  const colorMode = useStore((s) => s.colorMode)
  const colormap = useStore((s) => s.colormap)
  const showHud = useStore((s) => s.showHud)
  const edl = useStore((s) => s.edl)
  const compute = useStore((s) => s.compute)
  const shading = useStore((s) => s.shading)
  const bench = useStore((s) => s.bench)

  const total = manifest?.pointCount ?? 0
  const spacing = manifest ? spacingOf(manifest.bounds, manifest.pointCount) : 0
  const radius = compute.radiusMul * spacing
  const canBuild = status === 'ready' && compute.status !== 'running' && (compute.status !== 'built' || compute.builtRadius !== radius)
  const frac = total ? loaded.points / total : 0
  const budgetPct = Math.round(budget * 100)
  const setEdl = (patch: Partial<EdlState>) => store.set({ edl: { ...store.get().edl, ...patch } })
  const benchN = Math.min(total, BENCH_CAP)
  const canVerify = compute.status === 'built' && total <= BENCH_CAP && bench.status !== 'running' && !!api.readback && !!api.cpuBench
  const gpuSum = (passes: string[]) => {
    const rows = compute.timings.filter((t) => passes.includes(t.pass))
    if (rows.length === 0) return '—'
    return rows.some((t) => t.gpuMs === null) ? 'n/a' : rows.reduce((a, t) => a + (t.gpuMs ?? 0), 0).toFixed(2)
  }
  const runBench = () => { void api.cpuBench?.(radius) }
  const runVerify = async () => {
    if (!api.cpuBench || !api.readback) return
    const [cpu, gpu] = await Promise.all([api.cpuBench(compute.builtRadius ?? radius), api.readback()])
    if (!cpu) return
    const verify = compareResults(gpu.normals, gpu.ao, cpu.normals, cpu.ao, cpu.n)
    store.set({ bench: { ...store.get().bench, verify } })
  }
  return (
    <div className={styles.panel}>
      <div className={styles.name}>{manifest?.name ?? 'loading…'}</div>
      {file && <div className={styles.muted}>Local file · <button className={styles.link} onClick={file.close} onMouseDown={(e) => e.preventDefault()}>Close</button></div>}
      {file?.notes.map((n) => <div key={n} className={styles.muted}>{n}</div>)}
      <div className={styles.muted}>{loaded.points.toLocaleString()} / {total.toLocaleString()} pts · {loaded.chunks}/{manifest?.chunks.length ?? 0} chunks</div>
      <div className={styles.bar}><div className={styles.fill} style={{ width: `${frac * 100}%` }} /></div>
      {error && <div className={styles.muted}>{error}</div>}
      <div className={styles.row}><label htmlFor={`${id}-budget`}>Budget</label><span>{budgetPct}%</span>
        <Slider id={`${id}-budget`} min={0} max={100} step={1} value={budgetPct} label="budget" valueText={`${budgetPct}%`} onChange={(v) => store.set({ budget: v / 100 })} /></div>
      <div className={styles.row}><label htmlFor={`${id}-point-size`}>Point size</label><span>{pointSize}px</span>
        <Slider id={`${id}-point-size`} min={1} max={8} step={1} value={pointSize} label="point size" valueText={`${pointSize} pixels`} onChange={(v) => store.set({ pointSize: v })} /></div>
      <label className={styles.row}><span>Colour</span>
        <select value={colorMode} onChange={(e) => store.set({ colorMode: e.target.value as ColorMode })}>
          <option value="height">Height</option><option value="intensity">Intensity</option><option value="class">Classification</option>
          <option value="segments">Segments</option>
        </select></label>
      {colorMode !== 'class' && colorMode !== 'segments' && (
        <label className={styles.row}><span>Colormap</span>
          <select value={colormap} onChange={(e) => store.set({ colormap: e.target.value as Colormap })}>
            <option value="viridis">Viridis</option><option value="turbo">Turbo</option><option value="grayscale">Grayscale</option>
          </select></label>
      )}
      <div className={styles.group}>
        <div className={styles.groupTitle}>Lighting</div>
        <label className={styles.row}><span>EDL</span>
          <input type="checkbox" checked={edl.enabled} onChange={(e) => setEdl({ enabled: e.target.checked })} /></label>
        <div className={styles.row}><label htmlFor={`${id}-edl-radius`}>Radius</label><span>{edl.radiusPx.toFixed(1)}px</span>
          <Slider id={`${id}-edl-radius`} min={1} max={4} step={0.5} value={edl.radiusPx} disabled={!edl.enabled} label="lighting radius" valueText={`${edl.radiusPx.toFixed(1)} pixels`} onChange={(v) => setEdl({ radiusPx: v })} /></div>
        <div className={styles.row}><label htmlFor={`${id}-edl-strength`}>Strength</label><span>{edl.strength.toFixed(1)}</span>
          <Slider id={`${id}-edl-strength`} min={0} max={4} step={0.1} value={edl.strength} disabled={!edl.enabled} label="lighting strength" valueText={edl.strength.toFixed(1)} onChange={(v) => setEdl({ strength: v })} /></div>
      </div>
      <div className={styles.group}>
        <div className={styles.groupTitle}>Compute</div>
        <div className={styles.muted}>All {total.toLocaleString()} points, independent of budget.</div>
        <div className={styles.row}><label htmlFor={`${id}-compute-radius`}>Radius</label><span>{compute.radiusMul.toFixed(1)}× = {radius.toFixed(2)} m</span>
          <Slider id={`${id}-compute-radius`} min={2} max={10} step={0.5} value={compute.radiusMul} disabled={compute.status === 'running'} label="compute radius" valueText={`${compute.radiusMul.toFixed(1)} times, ${radius.toFixed(2)} metres`}
            onChange={(v) => store.set({ compute: { ...store.get().compute, radiusMul: v } })} /></div>
        <button className={styles.button} disabled={!canBuild} onClick={() => api.build?.(radius)}>
          {compute.status === 'running' ? 'Building…' : compute.status === 'built' && compute.builtRadius === radius ? 'Built' : 'Build normals + AO'}
        </button>
        {compute.status === 'error' && <div className={styles.muted}>{compute.error}</div>}
        {compute.timings.length > 0 && (
          <div className={styles.table}>
            <span>pass</span><span>submit</span><span>gpu</span>
            {compute.timings.map((t) => <Fragment key={t.pass}><span>{t.pass}</span><span>{t.submitMs.toFixed(2)}</span><span>{t.gpuMs === null ? 'n/a' : t.gpuMs.toFixed(2)}</span></Fragment>)}
            <span>total</span><span>{compute.timings.reduce((a, t) => a + t.submitMs, 0).toFixed(2)}</span>
            <span>{compute.timings.some((t) => t.gpuMs === null) ? 'n/a' : compute.timings.reduce((a, t) => a + (t.gpuMs ?? 0), 0).toFixed(2)}</span>
            <span className={styles.muted}>wall</span><span /><span>{compute.elapsedMs?.toFixed(0)} ms</span>
          </div>
        )}
        <label className={styles.row}><span>Shading</span>
          <select value={shading} onChange={(e) => store.set({ shading: e.target.value as Shading })}>
            <option value="flat">Flat</option>
            <option value="lit" disabled={compute.status !== 'built'}>Normal-lit</option>
            <option value="litAo" disabled={compute.status !== 'built'}>Lit + AO</option>
            <option value="normals" disabled={compute.status !== 'built'}>Normals (debug)</option>
          </select></label>
      </div>
      <div className={styles.group}>
        <div className={styles.groupTitle}>Benchmark (CPU, {(bench.n || benchN).toLocaleString()} pts)</div>
        {bench.status === 'running'
          ? <button className={styles.button} onClick={() => api.cancelBench?.()}>Cancel ({Math.round(bench.progress * 100)}%)</button>
          : <button className={styles.button} disabled={status !== 'ready' || !api.cpuBench} onClick={runBench}>Run CPU</button>}
        {bench.cpuMs && (
          <div className={styles.table}>
            <span>pass</span><span>GPU ms{bench.n !== total && ' (all)'}</span><span>CPU ms{bench.n !== total && ' (cap)'}</span>
            <span>hash</span><span>{gpuSum(['count', 'scan', 'scatter'])}</span><span>{bench.cpuMs.hash.toFixed(0)}</span>
            <span>normals</span><span>{gpuSum(['normals'])}</span><span>{bench.cpuMs.normals.toFixed(0)}</span>
            <span>ao</span><span>{gpuSum(['ao'])}</span><span>{bench.cpuMs.ao.toFixed(0)}</span>
          </div>
        )}
        <button className={styles.button} disabled={!canVerify} onClick={() => void runVerify()}>Verify GPU vs CPU</button>
        {total > BENCH_CAP && <div className={styles.muted}>Verify needs the same points on both sides — demo set only.</div>}
        {bench.verify && <div className={styles.muted}>n {bench.verify.n.toLocaleString()} · median {bench.verify.medianDeg.toFixed(3)}° · max {bench.verify.maxDeg.toFixed(2)}° · AO MAE {bench.verify.aoMae.toFixed(4)} · non-finite {bench.verify.nonFinite} · +Z {bench.verify.degenerate.toLocaleString()}</div>}
      </div>
      <label className={styles.row}><span>HUD</span>
        <input type="checkbox" checked={showHud} onChange={(e) => store.set({ showHud: e.target.checked })} /></label>
    </div>
  )
}
