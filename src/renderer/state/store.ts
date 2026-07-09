import { create } from 'zustand'
import type { FileTag, PaneAssignment, TagMap, WindowDescriptor } from '@shared/types'

export type AuthPhase = 'unknown' | 'logged-out' | 'logging-in' | 'logged-in'

export interface AppState {
  auth: {
    phase: AuthPhase
    email: string | null
    error: string | null
  }
  windows: WindowDescriptor[]
  // Monotonic counters so each new window gets a fresh id and a sensible z.
  nextId: number
  topZ: number
  // Presentation mode: hides the topbar, sidebar, and window title bars so
  // only the media (in its bezel-like window frame) is visible. Usually
  // paired with canvas fullscreen.
  presentation: boolean
  // Persisted user tags — hydrated from main process on login.
  tags: TagMap

  // actions
  setAuth: (patch: Partial<AppState['auth']>) => void
  addWindow: (assignment?: PaneAssignment, position?: { x: number; y: number }) => string
  removeWindow: (id: string) => void
  updateWindow: (id: string, patch: Partial<WindowDescriptor>) => void
  assignWindow: (id: string, assignment: PaneAssignment) => void
  clearAssignment: (id: string) => void
  focusWindow: (id: string) => void
  replaceAll: (windows: WindowDescriptor[]) => void
  setPresentation: (value: boolean) => void
  hydrateTags: (tags: TagMap) => void
  setTag: (nodeId: string, tag: FileTag | null) => void
}

// Helper: cascade new windows so they don't all spawn on top of each other.
function cascadePosition(existingCount: number): { x: number; y: number } {
  const step = 28
  return {
    x: 40 + (existingCount % 8) * step,
    y: 40 + (existingCount % 8) * step
  }
}

const DEFAULT_SIZE = { width: 560, height: 360 }

export const useAppStore = create<AppState>((set, get) => ({
  auth: { phase: 'unknown', email: null, error: null },
  windows: [],
  nextId: 1,
  topZ: 1,
  presentation: false,
  tags: {},

  setAuth: (patch) => set((s) => ({ auth: { ...s.auth, ...patch } })),

  addWindow: (assignment, position) => {
    const { nextId, topZ, windows } = get()
    const id = `w${nextId}`
    // Explicit position wins (drop on the canvas); otherwise cascade so
    // multiple "+ new window" clicks don't pile on the same pixel.
    const { x, y } = position ?? cascadePosition(windows.length)
    const newWindow: WindowDescriptor = {
      id,
      x: Math.max(0, x),
      y: Math.max(0, y),
      width: DEFAULT_SIZE.width,
      height: DEFAULT_SIZE.height,
      zIndex: topZ + 1,
      assignment
    }
    set({
      windows: [...windows, newWindow],
      nextId: nextId + 1,
      topZ: topZ + 1
    })
    return id
  },

  removeWindow: (id) =>
    set((s) => ({ windows: s.windows.filter((w) => w.id !== id) })),

  updateWindow: (id, patch) =>
    set((s) => ({
      windows: s.windows.map((w) => (w.id === id ? { ...w, ...patch } : w))
    })),

  // Reassigning content invalidates any loop points the user authored
  // against the previous file — the seconds wouldn't map to anything
  // meaningful in the new clip.
  assignWindow: (id, assignment) =>
    set((s) => ({
      windows: s.windows.map((w) =>
        w.id === id ? { ...w, assignment, loopA: null, loopB: null } : w
      )
    })),

  clearAssignment: (id) =>
    set((s) => ({
      windows: s.windows.map((w) =>
        w.id === id ? { ...w, assignment: undefined, loopA: null, loopB: null } : w
      )
    })),

  focusWindow: (id) => {
    const { windows, topZ } = get()
    const target = windows.find((w) => w.id === id)
    if (!target) return
    // Already on top — nothing to do.
    if (target.zIndex === topZ) return
    set({
      topZ: topZ + 1,
      windows: windows.map((w) =>
        w.id === id ? { ...w, zIndex: topZ + 1 } : w
      )
    })
  },

  replaceAll: (windows) => {
    const maxZ = windows.reduce((acc, w) => Math.max(acc, w.zIndex), 0)
    const maxId = windows.reduce((acc, w) => {
      const n = parseInt(w.id.replace(/^w/, ''), 10)
      return isNaN(n) ? acc : Math.max(acc, n)
    }, 0)
    set({ windows, topZ: maxZ, nextId: maxId + 1 })
  },

  setPresentation: (value) => set({ presentation: value }),

  hydrateTags: (tags) => set({ tags }),

  // Optimistic: update local state first, fire off the persist IPC in the
  // background. On persist failure we log but don't roll back — losing a
  // tag write is less disruptive than silently reverting the UI.
  setTag: (nodeId, tag) => {
    set((s) => {
      const next = { ...s.tags }
      if (tag === null) delete next[nodeId]
      else next[nodeId] = tag
      return { tags: next }
    })
    window.api.tags.set(nodeId, tag).catch((err) => {
      window.api.log.error('tags:set failed', { err: String(err), nodeId, tag })
    })
  }
}))
