import { create } from 'zustand'
import type { FileTag, LaneSnapshot, PaneAssignment, TagMap, WindowDescriptor } from '@shared/types'

export type AuthPhase = 'unknown' | 'logged-out' | 'logging-in' | 'logged-in'

export interface AppState {
  auth: {
    phase: AuthPhase
    email: string | null
    error: string | null
  }
  // The ACTIVE lane's working set. All the window actions below operate on
  // these three fields directly, so they're oblivious to lanes. The full
  // set of lanes lives in `lanes`; the active slot there is kept in sync
  // lazily (on lane switch and on persist) rather than mirrored on every
  // keystroke.
  windows: WindowDescriptor[]
  // Monotonic counters so each new window gets a fresh id and a sensible z.
  nextId: number
  topZ: number
  // All canvas lanes. lanes[activeLane] is the stale backing store for the
  // live windows/nextId/topZ above; the switch/persist helpers reconcile it.
  lanes: LaneSnapshot[]
  activeLane: number
  // Presentation mode: hides the topbar, sidebar, and window title bars so
  // only the media (in its bezel-like window frame) is visible. Usually
  // paired with canvas fullscreen.
  presentation: boolean
  // The canvas width the current session's window coordinates are authored
  // in — the reference at which the arrangement renders at scale 1. Null
  // until calibrated (fresh or legacy session) to the first observed canvas
  // width. Persisted with the session so a layout always renders as authored
  // at its own reference width and scales uniformly at any other width.
  baseWidth: number | null
  // Persisted user tags — hydrated from main process on login.
  tags: TagMap
  // Folder nodeId -> distinct tags on descendant files, computed by main.
  // Lets the tree hide folders with nothing relevant under an active tag
  // filter. Refreshed on hydrate and after every tag change.
  folderTagSummary: Record<string, FileTag[]>

  // actions
  setAuth: (patch: Partial<AppState['auth']>) => void
  addWindow: (assignment?: PaneAssignment, position?: { x: number; y: number }) => string
  removeWindow: (id: string) => void
  updateWindow: (id: string, patch: Partial<WindowDescriptor>) => void
  assignWindow: (id: string, assignment: PaneAssignment) => void
  clearAssignment: (id: string) => void
  focusWindow: (id: string) => void
  replaceAll: (windows: WindowDescriptor[]) => void
  // Lane management.
  switchLane: (index: number) => void
  nextLane: () => void
  prevLane: () => void
  addLane: () => void
  removeLane: (index: number) => void
  // Reconcile the active working set into lanes[activeLane] and return the
  // full lane list — used when persisting the session.
  collectLanes: () => { lanes: LaneSnapshot[]; activeLane: number }
  // Restore a persisted multi-lane session (or a single-lane fallback).
  // baseWidth travels with the layout so it renders at scale 1 at its own
  // authoring width; undefined for legacy layouts (caller calibrates later).
  restoreSession: (
    lanes: LaneSnapshot[] | undefined,
    activeLane: number | undefined,
    baseWidth?: number
  ) => void
  // Set the authoring-reference width only if not already calibrated. Called
  // once with the first observed canvas width for fresh/legacy sessions.
  calibrateBaseWidth: (width: number) => void
  setPresentation: (value: boolean) => void
  hydrateTags: (tags: TagMap) => void
  setTag: (nodeId: string, tag: FileTag | null) => void
  refreshFolderTagSummary: () => void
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
  lanes: [{ windows: [], nextId: 1, topZ: 1 }],
  activeLane: 0,
  presentation: false,
  baseWidth: null,
  tags: {},
  folderTagSummary: {},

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

  switchLane: (index) => {
    const s = get()
    if (index === s.activeLane || index < 0 || index >= s.lanes.length) return
    // Snapshot the live working set back into its lane before swapping in
    // the target lane's saved data.
    const lanes = s.lanes.slice()
    lanes[s.activeLane] = { windows: s.windows, nextId: s.nextId, topZ: s.topZ }
    const target = lanes[index]
    set({
      lanes,
      activeLane: index,
      windows: target.windows,
      nextId: target.nextId,
      topZ: target.topZ
    })
  },

  // Wrap around at both ends so the arrow keys cycle endlessly.
  nextLane: () => {
    const { activeLane, lanes } = get()
    get().switchLane((activeLane + 1) % lanes.length)
  },
  prevLane: () => {
    const { activeLane, lanes } = get()
    get().switchLane((activeLane - 1 + lanes.length) % lanes.length)
  },

  addLane: () => {
    const s = get()
    const lanes = s.lanes.slice()
    lanes[s.activeLane] = { windows: s.windows, nextId: s.nextId, topZ: s.topZ }
    lanes.push({ windows: [], nextId: 1, topZ: 1 })
    set({
      lanes,
      activeLane: lanes.length - 1,
      windows: [],
      nextId: 1,
      topZ: 1
    })
  },

  removeLane: (index) => {
    const s = get()
    if (index < 0 || index >= s.lanes.length) return
    // Never leave the workspace with zero lanes — deleting the only lane
    // just empties it back to a fresh single canvas.
    if (s.lanes.length <= 1) {
      set({
        lanes: [{ windows: [], nextId: 1, topZ: 1 }],
        activeLane: 0,
        windows: [],
        nextId: 1,
        topZ: 1
      })
      return
    }
    // Reconcile the live working set so untouched lanes keep their data,
    // then drop the target and recompute which lane becomes active.
    const lanes = s.lanes.slice()
    lanes[s.activeLane] = { windows: s.windows, nextId: s.nextId, topZ: s.topZ }
    lanes.splice(index, 1)
    let newActive = s.activeLane
    if (index < s.activeLane) newActive = s.activeLane - 1
    else if (index === s.activeLane) newActive = Math.min(s.activeLane, lanes.length - 1)
    const active = lanes[newActive]
    set({
      lanes,
      activeLane: newActive,
      windows: active.windows,
      nextId: active.nextId,
      topZ: active.topZ
    })
  },

  collectLanes: () => {
    const s = get()
    const lanes = s.lanes.slice()
    lanes[s.activeLane] = { windows: s.windows, nextId: s.nextId, topZ: s.topZ }
    return { lanes, activeLane: s.activeLane }
  },

  restoreSession: (lanes, activeLane, baseWidth) => {
    // Fall back to the single lane already in state when there's nothing to
    // restore (fresh install, or a legacy last-session with no lanes).
    if (!lanes || lanes.length === 0) return
    const idx = Math.min(Math.max(0, activeLane ?? 0), lanes.length - 1)
    const active = lanes[idx]
    set({
      lanes,
      activeLane: idx,
      windows: active.windows ?? [],
      nextId: active.nextId ?? 1,
      topZ: active.topZ ?? 1,
      // Adopt the layout's authoring width when it carries one; otherwise
      // leave calibration to the workspace (a legacy layout with no baseWidth
      // renders as-authored at whatever width it first opens at).
      ...(baseWidth != null ? { baseWidth } : {})
    })
  },

  calibrateBaseWidth: (width) =>
    set((s) => (s.baseWidth == null && width > 0 ? { baseWidth: width } : {})),

  setPresentation: (value) => set({ presentation: value }),

  hydrateTags: (tags) => {
    set({ tags })
    get().refreshFolderTagSummary()
  },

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
    window.api.tags
      .set(nodeId, tag)
      .then(() => get().refreshFolderTagSummary())
      .catch((err) => {
        window.api.log.error('tags:set failed', { err: String(err), nodeId, tag })
      })
  },

  refreshFolderTagSummary: () => {
    window.api.tags
      .folderSummary()
      .then((summary) => set({ folderTagSummary: summary }))
      .catch((err) => {
        window.api.log.error('tags:folderSummary failed', { err: String(err) })
      })
  }
}))
