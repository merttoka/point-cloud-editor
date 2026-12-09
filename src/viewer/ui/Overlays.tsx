import { Fragment } from 'react'
import { useStore } from '../state/store'
import type { ImportState } from '../import/useImport'
import { FORMATS } from '../import/types'
import styles from './Overlays.module.css'

export const KEYS: [string, string][] = [
  ['drag / wheel', 'orbit / zoom'],
  ['right-drag', 'pan'],
  ['click / ⇧ / ⌥', 'pick point / add / subtract'],
  ['F', 'refit camera to dataset'],
  ['H', 'toggle HUD'],
  ['O', 'open a file (or drop one)'],
  ['L', 'lasso tool (⇧ add, ⌥ subtract)'],
  ['Space (hold)', 'orbit while in lasso'],
  ['Esc', 'back to orbit'],
  ['I', 'isolate selection'],
  ['X', 'hide selection'],
  ['Delete', 'delete selection'],
  ['U', 'show all points + layers'],
  ['C', 'clear selection'],
  ['S', 'split selection by plane'],
  ['⌘Z / ⇧⌘Z', 'undo / redo'],
  ['\\ (hold)', 'this list'],
]

export function KeysOverlay() {
  return (
    <div className={styles.card}>
      <div className={styles.title}>Keys</div>
      <div className={styles.keys}>{KEYS.map(([k, v]) => <Fragment key={k}><kbd>{k}</kbd><span>{v}</span></Fragment>)}</div>
    </div>
  )
}

// Centred progress card while the manifest + chunks stream in; unmounts on ready/error.
export function LoadingOverlay() {
  const manifest = useStore((s) => s.manifest)
  const loaded = useStore((s) => s.loaded)
  const total = manifest?.pointCount ?? 0
  const frac = total ? loaded.points / total : 0
  return (
    <div className={styles.card}>
      <div className={styles.title}>{manifest?.name ?? 'Loading…'}</div>
      <div className={styles.bar}><div className={styles.fill} style={{ width: `${frac * 100}%` }} /></div>
      <div className={styles.muted}>{Math.round(frac * 100)}% · {loaded.points.toLocaleString()} / {total.toLocaleString()} pts · {loaded.chunks}/{manifest?.chunks.length ?? 0} chunks</div>
    </div>
  )
}

// Opening a local file: the drop target while a file is dragged over the viewer, progress while the worker reads it, and
// the reason when it could not be opened. Only the error state takes clicks.
export function ImportOverlay({ state, dragging, onDismiss }: { state: ImportState; dragging: boolean; onDismiss: () => void }) {
  if (dragging) return (
    <div className={styles.card}>
      <div className={styles.title}>Drop to open</div>
      <div className={styles.muted}>{FORMATS}</div>
      <div className={styles.muted}>The file stays in this browser.</div>
    </div>
  )
  if (!state) return null
  if (state.phase === 'reading') return (
    <div className={styles.card}>
      <div className={styles.title}>Reading {state.name}</div>
      <div className={styles.bar}><div className={styles.fill} style={{ width: `${state.progress * 100}%` }} /></div>
      <div className={styles.muted}>{Math.round(state.progress * 100)}%</div>
    </div>
  )
  return (
    <div className={styles.card} data-interactive role="alert">
      <div className={styles.title}>Could not open {state.name}</div>
      <div>{state.message}</div>
      <button className={styles.btn} onClick={onDismiss} onMouseDown={(e) => e.preventDefault()}>Dismiss</button>
    </div>
  )
}
