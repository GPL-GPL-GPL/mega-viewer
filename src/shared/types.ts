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
  // Folders only: every mediaKind present anywhere below this folder,
  // computed once per login by the main process. Drives filter-aware
  // folder visibility (a folder with no audio inside hides under the
  // audio filter).
  containsKinds?: MediaKind[]
}

// Everything the renderer needs to display a file: the full-quality stream
// plus Mega's server-generated thumbnail (~120px) and preview (~1000px)
// JPEGs when they exist. thumb/preview are null for files uploaded by
// clients that never generated attributes (rclone, scripts) — callers fall
// back to `stream`.
export interface MediaUrls {
  stream: string
  thumb: string | null
  preview: string | null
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

// One canvas "lane": an independent set of windows plus the monotonic
// counters that would otherwise live at the top of the store. The user
// cycles between lanes with the arrow keys; each is its own arrangement.
export interface LaneSnapshot {
  windows: WindowDescriptor[]
  nextId: number
  topZ: number
}

export interface Layout {
  name: string
  windows: WindowDescriptor[]
  savedAt: number
  // Multi-lane sessions. Optional so old single-lane last-session files and
  // named presets (which only carry `windows`) still load — callers fall
  // back to wrapping `windows` in a single lane when this is absent.
  lanes?: LaneSnapshot[]
  activeLane?: number
  // The canvas width (in CSS px) this layout's window coordinates were
  // authored against — the reference at which the arrangement renders at
  // scale 1. The workspace renders at `currentCanvasWidth / baseWidth` so
  // the layout scales uniformly with the window instead of overlapping when
  // opened narrower. Absent on legacy layouts saved before scaling existed;
  // those get calibrated to the current width on first load.
  baseWidth?: number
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
    getMediaUrls: (nodeId: string) => Promise<MediaUrls>
    search: (query: string, mode?: SearchMode) => Promise<SearchEntry[]>
    // Random sample of media files drawn from the entire logged-in account.
    // `taggedOnly` restricts the pool to files the user has tagged (S+/A+).
    // Returns ready-to-drop pane assignments (images + videos only).
    randomMedia: (count: number, taggedOnly?: boolean) => Promise<PaneAssignment[]>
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
    // Folder nodeId -> distinct tags on files anywhere below it. Folders
    // with no tagged descendants are absent. Used to hide folders that
    // can't satisfy an active tag filter.
    folderSummary: () => Promise<Record<string, FileTag[]>>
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
