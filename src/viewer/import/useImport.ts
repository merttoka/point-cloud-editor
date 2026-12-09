import { useCallback, useEffect, useRef, useState } from 'react'
import type { ImportOut } from './import.worker'
import type { LocalDataset } from './types'

export type ImportState =
  | { phase: 'reading'; name: string; progress: number }
  | { phase: 'error'; name: string; message: string }
  | null

/**
 * One import at a time, each in its own worker: opening another file (or unmounting) terminates the one in flight.
 * `dataset` is the file that is open, until `close`. Both setters live here, not in the viewer's render scope: a closure made
 * there (a `close` handed to the panel, say) would keep that render's `loaded`, the previous dataset, alive with it.
 */
export function useImport() {
  const [state, setState] = useState<ImportState>(null)
  const [dataset, setDataset] = useState<LocalDataset | null>(null)
  const worker = useRef<Worker | null>(null)
  const stop = useCallback(() => { worker.current?.terminate(); worker.current = null }, [])
  const open = useCallback((file: File) => {
    stop()
    const w = new Worker(new URL('./import.worker.ts', import.meta.url), { type: 'module' })
    worker.current = w
    const name = file.name
    setState({ phase: 'reading', name, progress: 0 })
    const fail = (message: string) => { stop(); setState({ phase: 'error', name, message }) }
    w.onmessage = (e: MessageEvent<ImportOut>) => {
      const m = e.data
      if (m.type === 'progress') setState({ phase: 'reading', name, progress: m.frac })
      else if (m.type === 'error') fail(m.message)
      else { stop(); setState(null); setDataset(m.dataset) }
    }
    w.onerror = (e) => fail(e.message || 'The file could not be read (it may be too large for this browser).')
    w.postMessage({ file })
  }, [stop])
  const dismiss = useCallback(() => setState((s) => (s?.phase === 'error' ? null : s)), [])
  const close = useCallback(() => setDataset(null), [])
  useEffect(() => stop, [stop])
  return { state, dataset, open, dismiss, close }
}
