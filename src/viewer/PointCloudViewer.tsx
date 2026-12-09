import { useEffect, useMemo, useRef, useState, type DragEvent, type FocusEvent, type KeyboardEvent, type PointerEvent } from 'react'
import { StoreContext, createStore, initialState, patchEdit, useStore, useViewerStore, type EditTool } from './state/store'
import { useLoader } from './loader/useLoader'
import { Scene, type ViewerApi } from './render/Scene'
import { Panel } from './ui/Panel'
import { LayersPanel } from './ui/LayersPanel'
import { ImportOverlay, KeysOverlay, LoadingOverlay } from './ui/Overlays'
import { Toolbar } from './ui/Toolbar'
import { LassoOverlay } from './ui/LassoOverlay'
import { keyAction, modeFromEvent } from './ui/keys'
import { createBenchHandle, type BenchHandle } from './bench/handle'
import { createCpuReference } from './bench/cpuReference'
import { useImport } from './import/useImport'
import { ACCEPT, type LocalDataset } from './import/types'
import styles from './PointCloudViewer.module.css'
import tokens from './theme/tokens.module.css'

export type { BenchHandle } from './bench/handle'

/** px: a viewer narrower or shorter than this is laid out for a phone. */
const COMPACT = { width: 640, height: 480 }

export interface PointCloudViewerProps {
  manifestUrl: string     // the built-in dataset; a file the user opens replaces it until they close it
  theme?: 'dark' | 'light'
  className?: string
  dpr?: number            // canvas pixel ratio override (default: device)
  onApi?: (handle: BenchHandle) => void   // bench/automation hook; called once per loaded dataset
}

// One store per viewer instance, provided via context so several viewers can coexist on a page.
export function PointCloudViewer(props: PointCloudViewerProps) {
  const store = useMemo(() => createStore(initialState), [])
  return (
    <StoreContext.Provider value={store}>
      <ViewerInner {...props} />
    </StoreContext.Provider>
  )
}

function ViewerInner({ manifestUrl, theme, className, dpr, onApi }: PointCloudViewerProps) {
  const store = useViewerStore()
  const status = useStore((s) => s.status)
  const error = useStore((s) => s.error)
  const tool = useStore((s) => s.edit.tool)
  const hudEl = useRef<HTMLDivElement>(null)
  const api = useRef<ViewerApi>({ fit: () => {} }).current
  // A file the user opened (drop, Open, O) wins over the prop until closed. It is parsed in a worker and never leaves the page.
  const [local, setLocal] = useState<LocalDataset | null>(null)
  const loaded = useLoader(local ?? manifestUrl, api)
  const imp = useImport(setLocal)
  const fileInput = useRef<HTMLInputElement>(null)
  useEffect(() => { api.pickFile = () => fileInput.current?.click(); return () => { api.pickFile = undefined } }, [api])
  const file = useMemo(() => local && { notes: local.notes, close: () => setLocal(null) }, [local])
  const [dragging, setDragging] = useState(false)
  // Both dragover and drop are prevented for file drags, or the browser (and an embedding iframe) navigates to the file.
  const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer.types).includes('Files')
  const onDragOver = (e: DragEvent<HTMLDivElement>) => { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; setDragging(true) }
  const onDragLeave = (e: DragEvent<HTMLDivElement>) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false) }
  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!hasFiles(e)) return
    e.preventDefault(); setDragging(false)
    const f = e.dataTransfer.files[0]
    if (f) imp.open(f)
  }
  // One handle per dataset, built when the loader hands over buffers so the editor and CPU references exist. The handle
  // reads api.* lazily, so slots the <Canvas> runners fill in later still work. onApi is read through a ref so an inline
  // callback (a new identity every parent render) neither rebuilds the handle nor re-fires "once per dataset".
  const onApiRef = useRef(onApi)
  onApiRef.current = onApi
  useEffect(() => {
    if (!onApiRef.current || !loaded) return
    const dispose = createCpuReference(loaded.buffers, loaded.manifest, api)
    onApiRef.current(createBenchHandle(store, api, loaded.editor))
    return dispose
  }, [loaded, store, api])
  const hasGpu = typeof navigator !== 'undefined' && 'gpu' in navigator
  const [showKeys, setShowKeys] = useState(false)      // held `\`; transient, so not in the store
  // Held Space in the lasso tool: the orbit tool until it is released, so a look around doesn't cost two tool switches.
  const spring = useRef(false)
  const endSpring = () => {
    if (!spring.current) return
    spring.current = false
    if (store.get().edit.tool === 'orbit') patchEdit(store, { tool: 'lasso' })
  }

  // Keys live on the root only (focus-scoped); nothing is attached to window/document.
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const tag = (e.target as HTMLElement).tagName
    if (tag === 'SELECT' || tag === 'INPUT') return   // Panel controls keep their own key behaviour
    if (e.code === 'Backslash') { if (!e.repeat) setShowKeys(true); e.preventDefault(); return }   // code, not key: stable across AltGr layouts on keyup
    if (e.code === 'Space') {
      if (e.target !== e.currentTarget) return        // a focused button or slider keeps its own Space
      if (!e.repeat && store.get().edit.tool === 'lasso') { spring.current = true; patchEdit(store, { tool: 'orbit' }) }
      e.preventDefault(); return                      // never scrolls the host page
    }
    const action = keyAction(e)
    if (!action) return
    const editor = loaded?.editor   // gates itself on status/busy
    const setTool = (tool: EditTool) => { spring.current = false; patchEdit(store, { tool }) }   // an explicit choice outlives a held Space
    switch (action) {
      case 'fit': api.fit(); break
      case 'hud': store.set({ showHud: !store.get().showHud }); break
      case 'open': api.pickFile?.(); break
      case 'lasso': setTool(store.get().edit.tool === 'lasso' ? 'orbit' : 'lasso'); break
      case 'escape': setTool('orbit'); break
      case 'isolate': editor?.isolate(); break
      case 'hide': editor?.hide(); break
      case 'delete': editor?.del(); break
      case 'showAll': editor?.showAll(); break
      case 'clearSelection': editor?.clearSelection(); break
      case 'split': editor?.split(); break
      case 'undo': editor?.undo(); break
      case 'redo': editor?.redo(); break
    }
    e.preventDefault()
  }
  const onKeyUp = (e: KeyboardEvent<HTMLDivElement>) => { if (e.code === 'Backslash') setShowKeys(false); else if (e.code === 'Space') endSpring() }
  // Root onBlur is focusout: skip focus moves between descendants (Panel controls) so a held `\` stays shown.
  const onBlur = (e: FocusEvent<HTMLDivElement>) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) { setShowKeys(false); endSpring() } }

  // Click pick (orbit tool, not while Space only borrows it): down/up on the canvas within 4 px, coordinates in canvas CSS px.
  const down = useRef<{ x: number; y: number } | null>(null)
  const canvasPos = (e: PointerEvent<HTMLDivElement>) => {
    const t = e.target as HTMLElement
    if (t.tagName !== 'CANVAS') return null
    const r = t.getBoundingClientRect()
    return { x: e.clientX - r.left, y: e.clientY - r.top }
  }
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => { down.current = e.button === 0 && store.get().edit.tool === 'orbit' && !spring.current ? canvasPos(e) : null }
  const onPointerUp = (e: PointerEvent<HTMLDivElement>) => {
    const d = down.current; down.current = null
    if (e.button !== 0) return
    const p = canvasPos(e)
    if (!d || !p || Math.hypot(p.x - d.x, p.y - d.y) > 4) return
    void api.pick?.(p.x, p.y, modeFromEvent(e))
  }

  // Selection tint follows the theme accent; read from this root so several viewers each get their own.
  const rootEl = useRef<HTMLDivElement>(null)
  const [accent, setAccent] = useState('')
  useEffect(() => { if (rootEl.current) setAccent(getComputedStyle(rootEl.current).getPropertyValue('--pcv-accent').trim()) }, [theme])

  // A phone-sized viewer (either side under COMPACT px) folds the cards behind a toggle and keeps the toolbar to one
  // scrolling row, so the canvas isn't buried under them. Measured on the root, not the window: a host may embed it small.
  const [compact, setCompact] = useState(false)
  const [cardsOpen, setCardsOpen] = useState(false)
  useEffect(() => {
    const el = rootEl.current
    if (!el) return
    const ro = new ResizeObserver(([e]) => {
      const c = e.contentRect.width < COMPACT.width || e.contentRect.height < COMPACT.height
      setCompact(c)
      if (!c) setCardsOpen(false)   // back to compact later, the cards start folded again
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const message = !hasGpu ? 'WebGPU not available in this browser.' : status === 'error' ? error : null
  return (
    <div className={`${tokens.root} ${styles.root} ${className ?? ''}`} data-theme={theme} data-compact={compact} data-tool={tool} ref={rootEl} tabIndex={0} onKeyDown={onKeyDown} onKeyUp={onKeyUp} onBlur={onBlur} onPointerDown={onPointerDown} onPointerUp={onPointerUp} onDragEnter={onDragOver} onDragOver={onDragOver} onDragLeave={onDragLeave} onDrop={onDrop}>
      <input ref={fileInput} type="file" accept={ACCEPT} hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) imp.open(f); rootEl.current?.focus() }} />
      <div data-pcv-hud ref={hudEl} className={styles.hud} />
      {loaded && <LassoOverlay api={api} root={rootEl} />}
      {compact && <button className={styles.cardsToggle} aria-expanded={cardsOpen} onMouseDown={(e) => e.preventDefault()} onClick={() => setCardsOpen((o) => !o)}>{cardsOpen ? 'Close' : 'Settings'}</button>}
      <div className={styles.side} hidden={compact && !cardsOpen}>
        <Panel api={api} file={file} />
        <LayersPanel editor={loaded?.editor ?? null} />
      </div>
      <Toolbar editor={loaded?.editor ?? null} api={api} />
      {showKeys && <KeysOverlay />}
      <ImportOverlay state={imp.state} dragging={dragging} onDismiss={imp.dismiss} />
      {message === null && status !== 'ready' && !error && !imp.state && !dragging && <LoadingOverlay />}
      {message !== null ? <div className={styles.message}>{message}</div>
        : loaded && <Scene buffers={loaded.buffers} manifest={loaded.manifest} handle={loaded.handle} editor={loaded.editor} api={api} hudEl={hudEl} dpr={dpr} accent={accent} />}
    </div>
  )
}
