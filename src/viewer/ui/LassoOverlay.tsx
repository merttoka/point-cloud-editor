import { useEffect, useState, type RefObject } from 'react'
import type { ViewerApi } from '../render/Scene'
import { patchEdit, useStore, useViewerStore } from '../state/store'
import { decimatePoly, polyArea, simplifyPoly, MIN_LASSO_AREA, type Poly } from '../edit/lasso'
import { modeFromEvent } from './keys'
import styles from './LassoOverlay.module.css'

// The SVG only draws the stroke. The pointer is read on the viewer root, so everything the lasso does not use (wheel,
// right button, a second finger) still reaches OrbitControls on the canvas underneath.
export function LassoOverlay({ api, root }: { api: ViewerApi; root: RefObject<HTMLDivElement | null> }) {
  const store = useViewerStore()
  const tool = useStore((s) => s.edit.tool)
  const [poly, setPoly] = useState<Poly>([])
  useEffect(() => {
    const el = root.current
    if (tool !== 'lasso' || !el) return
    let stroke: Poly | null = null    // root CSS px = canvas CSS px (the canvas fills the root)
    let strokeId = -1
    let pressOnCanvas = false         // where the last press landed: capture retargets the dblclick itself to the root
    const fingers = new Set<number>()
    const onCanvas = (e: Event) => (e.target as HTMLElement).tagName === 'CANVAS'
    const local = (e: PointerEvent): [number, number] => { const r = el.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top] }
    const drop = () => {
      if (stroke) try { el.releasePointerCapture(strokeId) } catch { /* pointer already gone */ }
      stroke = null; setPoly([])
    }
    const down = (e: PointerEvent) => {
      if (e.pointerType === 'touch') { fingers.add(e.pointerId); if (fingers.size > 1) { drop(); return } }   // second finger: pinch / pan, not a lasso
      pressOnCanvas = onCanvas(e)
      if (e.button !== 0 || !pressOnCanvas) return
      stroke = [local(e)]; strokeId = e.pointerId
      try { el.setPointerCapture(e.pointerId) } catch { /* synthetic pointer: moves still bubble here */ }
      setPoly(stroke)
    }
    const move = (e: PointerEvent) => { if (stroke && e.pointerId === strokeId) { stroke = simplifyPoly([...stroke, local(e)], 2); setPoly(stroke) } }
    const up = (e: PointerEvent) => {
      fingers.delete(e.pointerId)
      if (!stroke || e.pointerId !== strokeId) return
      const done = decimatePoly(simplifyPoly([...stroke, local(e)], 2))
      drop()
      // A stroke with no area would replace the selection with nothing: ignore it.
      if (done.length >= 3 && polyArea(done) >= MIN_LASSO_AREA) void api.lasso?.(done, modeFromEvent(e))
    }
    const cancel = (e: PointerEvent) => { fingers.delete(e.pointerId); if (e.pointerId === strokeId) drop() }
    const dbl = () => { if (pressOnCanvas) patchEdit(store, { tool: 'orbit' }) }
    el.addEventListener('pointerdown', down); el.addEventListener('pointermove', move); el.addEventListener('pointerup', up)
    el.addEventListener('pointercancel', cancel); el.addEventListener('dblclick', dbl)
    return () => {   // also Esc mid-drag: the tool change drops the stroke
      el.removeEventListener('pointerdown', down); el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up)
      el.removeEventListener('pointercancel', cancel); el.removeEventListener('dblclick', dbl)
      drop()
    }
  }, [tool, root, api, store])
  if (tool !== 'lasso' || poly.length < 2) return null
  return <svg className={styles.overlay}><polygon className={styles.poly} points={poly.map((p) => p.join(',')).join(' ')} /></svg>
}
