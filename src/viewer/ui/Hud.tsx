import { useEffect, useRef, type RefObject } from 'react'
import { useFrame, useThree } from '@react-three/fiber'
import type { WebGPURenderer } from 'three/webgpu'
import { useStore, useViewerStore } from '../state/store'
import type { ViewerApi } from '../render/Scene'
import { hudText } from './format'

export function Hud({ el, api }: { el: RefObject<HTMLDivElement | null>; api: ViewerApi }) {
  const gl = useThree((s) => s.gl) as unknown as WebGPURenderer
  const info = gl.info
  const store = useViewerStore()
  const show = useStore((s) => s.showHud)
  const ema = useRef(16)
  const last = useRef(performance.now())
  const draws = useRef(0)
  useEffect(() => {
    api.frame = () => {
      const canvas = gl.domElement
      return { ms: ema.current, fps: 1000 / ema.current, draws: draws.current, width: canvas.clientWidth, height: canvas.clientHeight, dpr: gl.getPixelRatio() }
    }
    api.canvas = () => gl.domElement
    return () => { api.frame = undefined; api.canvas = undefined }
  }, [api, gl])
  // info.autoReset is off (renderer factory); read the previous frame's counters, then clear them.
  useFrame(() => {
    const now = performance.now()
    ema.current = ema.current * 0.9 + (now - last.current) * 0.1
    last.current = now
    draws.current = info.render.drawCalls
    if (!el.current) return
    const { loaded, manifest, budget, edit } = store.get()
    el.current.textContent = show
      ? hudText({ ms: ema.current, draws: info.render.drawCalls, tris: info.render.triangles, loaded: loaded.points, total: manifest?.pointCount ?? 0, budget, lasso: edit.lasso, pickMs: edit.pickMs })
      : ''
    info.reset()
  })
  return null
}
