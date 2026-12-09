import { describe, it, expect, vi } from 'vitest'
import { createStore, initialState, patchLayers } from './store'

describe('createStore', () => {
  it('get returns initial state', () => {
    const s = createStore(initialState)
    expect(s.get().budget).toBe(1)
    expect(s.get().status).toBe('idle')
  })
  it('set merges a partial and notifies subscribers once', () => {
    const s = createStore(initialState)
    const fn = vi.fn()
    s.subscribe(fn)
    s.set({ budget: 0.5, pointSize: 4 })
    expect(s.get().budget).toBe(0.5)
    expect(s.get().pointSize).toBe(4)
    expect(s.get().colorMode).toBe('height')
    expect(fn).toHaveBeenCalledTimes(1)
  })
  it('unsubscribe stops notifications', () => {
    const s = createStore(initialState)
    const fn = vi.fn()
    const off = s.subscribe(fn)
    off()
    s.set({ budget: 0.2 })
    expect(fn).not.toHaveBeenCalled()
  })
  it('set with no change still returns a new object identity', () => {
    const s = createStore(initialState)
    const a = s.get()
    s.set({})
    expect(s.get()).not.toBe(a)
  })
  it('edl defaults: on, 1.5 px, strength 1; nested patch replaces the object', () => {
    const s = createStore(initialState)
    expect(s.get().edl).toEqual({ enabled: true, radiusPx: 1.5, strength: 1 })
    s.set({ edl: { ...s.get().edl, radiusPx: 3 } })
    expect(s.get().edl).toEqual({ enabled: true, radiusPx: 3, strength: 1 })
    expect(initialState.edl.radiusPx).toBe(1.5)   // initial object untouched
  })
  it('phase 4 defaults: flat shading, compute idle at 3× spacing, bench idle', () => {
    const s = createStore(initialState)
    expect(s.get().shading).toBe('flat')
    expect(s.get().compute).toEqual({ status: 'idle', radiusMul: 6, builtRadius: null, timings: [], elapsedMs: null })
    expect(s.get().bench).toEqual({ status: 'idle', progress: 0, n: 0, cpuMs: null, verify: null })
  })
  it('edit defaults', () => {
    expect(initialState.edit.tool).toBe('orbit')
    expect(initialState.edit.counts).toEqual({ selected: 0, hidden: 0, deleted: 0, split: 0 })
    expect(initialState.edit.busy).toBe(false)
  })
  it('starts with empty layers and patchLayers merges one key', () => {
    const s = createStore(initialState)
    expect(s.get().layers).toEqual({ classCounts: {}, classVisible: {}, segments: [], masked: false })
    patchLayers(s, { classCounts: { 2: 5 } })
    expect(s.get().layers.classCounts).toEqual({ 2: 5 })
    expect(s.get().layers.segments).toEqual([])
  })
})

describe('loadMs', () => {
  it('starts null and is a top-level key (merged by set)', () => {
    const s = createStore(initialState)
    expect(s.get().loadMs).toBeNull()
    s.set({ loadMs: 412.5 })
    expect(s.get().loadMs).toBe(412.5)
    expect(s.get().status).toBe('idle')
  })
})
