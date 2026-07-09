// Shared types used by main, preload, and renderer.

export type MediaKind = 'video' | 'image' | 'audio' | 'other'

export interface FolderEntry {
  nodeId: string
  name: string
  kind: 'folder' | 'file'
  mediaKind: MediaKind
  // For files: the file's own size in bytes. For folders: the recursive
  // total of every descendant file (computed once per login by the main
  // process). 0 for folders that are still empty or not yet indexed.
  size: number
  // Mega's `ts` field promoted to milliseconds since epoch. For files this
  // is when the file was uploaded; for folders this is when the folder was
  // created. Optional because megajs doesn't always populate it on weird
  // node types.
  timestamp?: number
  mimeType?: string
}

// Flat search result: everything a FolderEntry has, plus the parent folder
// path (e.g. "Photos/Vacations/2024") so the UI can show where the match
// came from. Root-level results have path = "".
export interface SearchEntry extends FolderEntry {
  path: string
}

// Search scope: match on file names only, or on folder names only. The UI
// exposes this as a toggle above the search box; default is 'files' to
// preserve prior behavior.
export type SearchMode = 'files' | 'folders'

// Media kind filter: sits above every other filter. When not 'all', hides
// files whose mediaKind differs both from the tree and from search results.
// Folders are never hidden by this filter — the user still navigates the
// tree by folder structure regardless of what's inside.
export type MediaKindFilter = 'all' | 'video' | 'image' | 'audio'

// Two-tier user-applied file ratings, persisted across sessions.
// S+ is the top tier; A+ is the second; untagged files carry no entry in
// the tag map. Keyed by Mega nodeId so tags survive folder moves and
// re-indexing of the same account.
export type FileTag = 'S+' | 'A+'
export type TagMap = Record<string, FileTag>

// File-listing tag filter. 'all' lets every file through. 'any' requires a
// tag of any tier — i.e. anything the user marked. 'A+'/'S+' restrict to
// that specific tier. Folders are never filtered by this.
export type TagFilter = 'all' | 'any' | 'A+' | 'S+'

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
//
// loopA/loopB: A/B loop points in seconds for video assignments. Owned
// by the window (not the file) so the same video on the canvas twice can
// loop differently. Persisted as part of the layout so saved canvases
// preserve the user's loop authoring.
export interface WindowDescriptor {
  id: string
  x: number
  y: number
  width: number
  height: number
  zIndex: number
  assignment?: PaneAssignment
  loopA?: number | null
  loopB?: number | null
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
    search: (query: string, mode?: SearchMode) => Promise<SearchEntry[]>
  }
  layouts: {
    list: () => Promise<string[]>
    load: (name: string) => Promise<Layout | null>
    save: (name: string, layout: Layout) => Promise<void>
    delete: (name: string) => Promise<void>
    loadLastSession: () => Promise<Layout | null>
    saveLastSession: (layout: Layout) => Promise<void>
  }
  tags: {
    list: () => Promise<TagMap>
    set: (nodeId: string, tag: FileTag | null) => Promise<void>
  }
  // Video duration probe cache, keyed by Mega nodeId, value in seconds.
  // Only successfully-probed durations are persisted; failures retry on
  // a future session.
  durations: {
    list: () => Promise<Record<string, number>>
    set: (nodeId: string, duration: number) => Promise<void>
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
