import { patchEdit, useStore, useViewerStore, type SplitSide } from '../state/store'
import type { ViewerApi } from '../render/Scene'
import type { Editor } from '../edit/editor'
import { compact } from './format'
import styles from './Toolbar.module.css'

interface BtnProps { label: string; on: () => void; ready: boolean; disabled?: boolean; active?: boolean; attention?: boolean; title?: string }
// Module-level so React keeps the button identity across renders (a per-render component would remount on every store change).
function Btn({ label, on, ready, disabled, active, attention, title }: BtnProps) {
  // mousedown prevented so a click leaves focus on the viewer root (keys stay scoped there); the <select> keeps default behaviour.
  return <button className={styles.btn} data-active={active} data-attention={attention} disabled={!ready || disabled} onClick={on} onMouseDown={(e) => e.preventDefault()} title={title}>{label}</button>
}

export function Toolbar({ editor, api, onOpen }: { editor: Editor | null; api: ViewerApi; onOpen: () => void }) {
  const store = useViewerStore()
  const edit = useStore((s) => s.edit)
  const masked = useStore((s) => s.layers.masked)
  const status = useStore((s) => s.status)
  const ready = status === 'ready' && !!editor && !edit.busy
  const { selected, hidden, deleted } = edit.counts
  const hasSel = selected > 0
  const filtered = hidden > 0 || masked   // something is out of view: Show all is the way back, so it stands out
  const setEdit = (p: Partial<typeof edit>) => patchEdit(store, p)
  return (
    <div className={styles.bar}>
      <Btn ready={ready} label="Orbit" active={edit.tool === 'orbit'} on={() => setEdit({ tool: 'orbit' })} title="Esc" />
      <Btn ready={ready} label="Lasso" active={edit.tool === 'lasso'} on={() => setEdit({ tool: 'lasso' })} title="L · wheel zooms, right-drag pans, hold Space to orbit" />
      <span className={styles.sep} />
      <Btn ready={ready} label="Isolate" disabled={!hasSel} on={() => editor?.isolate()} title="I · hide everything but the selection" />
      <Btn ready={ready} label="Hide" disabled={!hasSel} on={() => editor?.hide()} title="X" />
      <Btn ready={ready} label="Delete" disabled={!hasSel} on={() => editor?.del()} title="Delete" />
      <Btn ready={ready} label={hidden > 0 ? `Show all · ${compact(hidden)}` : 'Show all'} disabled={!filtered} attention={filtered} on={() => editor?.showAll()}
        title={`U · unhide points and layers${hidden > 0 ? ` (${hidden.toLocaleString()} points hidden)` : ''}`} />
      <Btn ready={ready} label="Clear" disabled={!hasSel} on={() => editor?.clearSelection()} title="C · clear the selection" />
      <span className={styles.sep} />
      <Btn ready={ready} label="Split" disabled={selected < 3} on={() => editor?.split()} title="S · fit a plane through the selection" />
      <select className={styles.select} value={edit.splitSide} disabled={!edit.split.fitted} title="Split side the next op applies to" onChange={(e) => setEdit({ splitSide: e.target.value as SplitSide })}>
        <option value="all">Both</option><option value="A">Side A</option><option value="B">Side B</option>
      </select>
      <span className={styles.sep} />
      <Btn ready={ready} label="Undo" disabled={edit.undoDepth === 0} on={() => editor?.undo()} title="⌘Z" />
      <Btn ready={ready} label="Redo" disabled={edit.redoDepth === 0} on={() => editor?.redo()} title="⇧⌘Z" />
      <Btn ready label="Open" disabled={edit.busy} on={onOpen} title="O · open a .las, .ply, .xyz or an exported .zip (it stays in this browser)" />
      <Btn ready={ready} label="Export" disabled={!api.exportZip} on={() => void api.exportZip?.()} title="Download the edited cloud as a .zip that Open reads back" />
      {hasSel && <span className={styles.muted} title={`${selected.toLocaleString()} points selected`}>{compact(selected)} sel</span>}
      {deleted > 0 && <span className={styles.muted} title={`${deleted.toLocaleString()} points deleted`}>{compact(deleted)} del</span>}
      {edit.message && <span className={`${styles.muted} ${styles.message}`}>{edit.message}</span>}
    </div>
  )
}
