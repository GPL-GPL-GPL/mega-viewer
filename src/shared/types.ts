// Shared types used by main, preload, and renderer.

export type MediaKind = 'video' | 'image' | 'audio' | 'other'

export interface FolderEntry {
  nodeId: string
  name: string
  kind: 'folder' | 'file'
  mediaKind: MediaKind
  size: number
  mimeType?: string
}

export interface AuthStatus {
  loggedIn: boolean
  email?: string
}

export interface LoginResult {
  ok: boolean
  error?: string
}

// Mosaic layout tree is stored as-is (opaque). Pane assignments live alongside it.
export interface PaneAssignment {
  megaNodeId: string
  name: string
  mediaKind: MediaKind
  mimeType?: string
}

export interface Layout {
  name: string
  mosaic: unknown // react-mosaic MosaicNode — opaque JSON
  panes: Record<string, PaneAssignment>
  savedAt: number
}

// IPC surface exposed to the renderer via contextBridge.
export interface Api {
  auth: {
    login: (email: string, password: string) => Promise<LoginResult>
    logout: () => Promise<void>
    status: () => Promise<AuthStatus>
  }
  mega: {
    listFolder: (nodeId: string | 'root') => Promise<FolderEntry[]>
    getStreamUrl: (nodeId: string) => Promise<string>
  }
  layouts: {
    list: () => Promise<string[]>
    load: (name: string) => Promise<Layout | null>
    save: (name: string, layout: Layout) => Promise<void>
    delete: (name: string) => Promise<void>
    loadLastSession: () => Promise<Layout | null>
    saveLastSession: (layout: Layout) => Promise<void>
  }
  log: {
    error: (msg: string, meta?: Record<string, unknown>) => void
    info: (msg: string, meta?: Record<string, unknown>) => void
  }
}

declare global {
  interface Window {
    api: Api
  }
}
