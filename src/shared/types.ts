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

// Assignment = what file a window is currently showing.
export interface PaneAssignment {
  megaNodeId: string
  name: string
  mediaKind: MediaKind
  mimeType?: string
}

// A draggable/resizable window. Free-positioned inside the workspace.
export interface WindowDescriptor {
  id: string
  x: number
  y: number
  width: number
  height: number
  zIndex: number
  assignment?: PaneAssignment
}

export interface Layout {
  name: string
  windows: WindowDescriptor[]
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
