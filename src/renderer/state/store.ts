import { create } from 'zustand'
import type { PaneAssignment, WindowDescriptor } from '@shared/types'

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

  // actions
  setAuth: (patch: Partial<AppState['auth']>) => void
  addWindow: (assignment?: PaneAssignment) => string
  removeWindow: (id: string) => void
  updateWindow: (id: string, patch: Partial<WindowDescriptor>) => void
  assignWindow: (id: string, assignment: PaneAssignment) => void
  clearAssignment: (id: string) => void
  focusWindow: (id: string) => void
  replaceAll: (windows: WindowDescriptor[]) => void
  setPresentation: (value: boolean) => void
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

  setAuth: (patch) => set((s) => ({ auth: { ...s.auth, ...patch } })),

  addWindow: (assignment) => {
    const { nextId, topZ, windows } = get()
    const id = `w${nextId}`
    const { x, y } = cascadePosition(windows.length)
    const newWindow: WindowDescriptor = {
      id,
      x,
      y,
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

  assignWindow: (id, assignment) =>
    set((s) => ({
      windows: s.windows.map((w) => (w.id === id ? { ...w, assignment } : w))
    })),

  clearAssignment: (id) =>
    set((s) => ({
      windows: s.windows.map((w) =>
        w.id === id ? { ...w, assignment: undefined } : w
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

  setPresentation: (value) => set({ presentation: value })
}))
