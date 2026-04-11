import { create } from 'zustand'
import type { MosaicNode } from 'react-mosaic-component'
import type { PaneAssignment } from '@shared/types'

// App-wide store. Intentionally flat so selectors stay cheap.

export type AuthPhase = 'unknown' | 'logged-out' | 'logging-in' | 'logged-in'

export interface AppState {
  auth: {
    phase: AuthPhase
    email: string | null
    error: string | null
  }
  // Mosaic layout tree. Null means "empty grid".
  mosaic: MosaicNode<string> | null
  // Per-pane file assignment. Key is the mosaic leaf id (we use strings).
  panes: Record<string, PaneAssignment>

  // actions
  setAuth: (patch: Partial<AppState['auth']>) => void
  setMosaic: (node: MosaicNode<string> | null) => void
  assignPane: (paneId: string, assignment: PaneAssignment) => void
  clearPane: (paneId: string) => void
  replaceAll: (mosaic: MosaicNode<string> | null, panes: Record<string, PaneAssignment>) => void
}

const DEFAULT_MOSAIC: MosaicNode<string> = 'pane-1'

export const useAppStore = create<AppState>((set) => ({
  auth: { phase: 'unknown', email: null, error: null },
  mosaic: DEFAULT_MOSAIC,
  panes: {},
  setAuth: (patch) => set((s) => ({ auth: { ...s.auth, ...patch } })),
  setMosaic: (node) => set({ mosaic: node }),
  assignPane: (paneId, assignment) =>
    set((s) => ({ panes: { ...s.panes, [paneId]: assignment } })),
  clearPane: (paneId) =>
    set((s) => {
      const next = { ...s.panes }
      delete next[paneId]
      return { panes: next }
    }),
  replaceAll: (mosaic, panes) => set({ mosaic, panes })
}))
