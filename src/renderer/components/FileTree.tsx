import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent
} from 'react'
import type { FolderEntry, PaneAssignment, SearchEntry } from '@shared/types'
import { useAppStore } from '../state/store'
import FilePreviewCard, { type PreviewAnchor } from './FilePreviewCard'
import styles from './FileTree.module.css'

// A simple collapsible folder tree. Folders lazy-load their children on
// first expand. Files are draggable onto windows via HTML5 DnD, and
// double-click spawns a new window with the file loaded.
//
// Hover preview: previewable file rows show an instant floating card on
// hover. To make skimming feel instant (user explicitly traded startup
// time for responsiveness), every folder runs a HiddenPreloaders pass as
// soon as its children load: it eagerly fetches stream URLs into the
// module-level cache AND mounts 0×0 <img>/<video preload="metadata">
// elements off-screen so the browser decodes image bytes / video moov
// atoms in the background. By the time the user's mouse arrives on a
// row, the hover card just points at already-warm bytes.
// The card lives in a body portal and is coordinated through HoverContext
// so only one is ever mounted at a time.

// Module-level URL cache — stream URLs are keyed by nodeId, derived from
// an HMAC over a per-launch secret, so they're stable for the lifetime of
// the main process. Populated eagerly by HiddenPreloaders and then read
// synchronously from onHoverStart for the instant path.
const urlCache = new Map<string, string>()

// Tiny debounce so the mouse passing *through* a row on its way somewhere
// else doesn't flash a preview. Was 350 ms to suppress fetches; now that
// URLs are pre-fetched we only need enough to filter sweep-through events.
const HOVER_DELAY_MS = 50

interface HoverHandlers {
  onHoverStart: (entry: FolderEntry, rect: DOMRect) => void
  onHoverEnd: () => void
}

const HoverContext = createContext<HoverHandlers | null>(null)

interface TreeNodeState {
  entry: FolderEntry | 'root'
  loaded: boolean
  loading: boolean
  error: string | null
  children: FolderEntry[]
  expanded: boolean
}

function kindGlyph(entry: FolderEntry): string {
  if (entry.kind === 'folder') return '📁'
  switch (entry.mediaKind) {
    case 'video':
      return '▶'
    case 'image':
      return '🖼'
    case 'audio':
      return '♪'
    default:
      return '◎'
  }
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

// Compact relative date for the row metadata column. Mega exposes upload
// time at second precision, which is plenty for "when was this added".
// We collapse anything older than a year into "MMM yyyy" so a 2018 file
// doesn't read as "2300 days ago".
function formatDate(ms: number | undefined): string {
  if (!ms) return ''
  const now = Date.now()
  const diff = now - ms
  if (diff < 0) return 'just now'
  const sec = Math.floor(diff / 1000)
  if (sec < 60) return 'just now'
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min}m ago`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr}h ago`
  const day = Math.floor(hr / 24)
  if (day < 30) return `${day}d ago`
  const month = Math.floor(day / 30)
  if (month < 12) return `${month}mo ago`
  const d = new Date(ms)
  return d.toLocaleString(undefined, { month: 'short', year: 'numeric' })
}

// Sort modes available in the dropdown. Each maps to a comparator that runs
// in-place on the children of every FolderNode at render time. Folders
// always lead files (a file mixed in with folders is jarring); within each
// kind, the chosen comparator decides order.
type SortMode = 'name' | 'sizeDesc' | 'sizeAsc' | 'dateDesc' | 'dateAsc'

const SortContext = createContext<SortMode>('name')

function compareEntries(a: FolderEntry, b: FolderEntry, mode: SortMode): number {
  if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1
  switch (mode) {
    case 'sizeDesc':
      return (b.size ?? 0) - (a.size ?? 0)
    case 'sizeAsc':
      return (a.size ?? 0) - (b.size ?? 0)
    case 'dateDesc':
      // Missing timestamps sink to the bottom — they'd otherwise pile up at
      // the top under "newest first" because 0 < everything.
      return (b.timestamp ?? 0) - (a.timestamp ?? 0)
    case 'dateAsc':
      return (a.timestamp ?? Number.MAX_SAFE_INTEGER) - (b.timestamp ?? Number.MAX_SAFE_INTEGER)
    case 'name':
    default:
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
  }
}

function sortEntries(entries: FolderEntry[], mode: SortMode): FolderEntry[] {
  // Always copy: the array we receive may be the cached server-side listing
  // and mutating it would scramble its server-side order for other consumers.
  return [...entries].sort((a, b) => compareEntries(a, b, mode))
}

function FileRow({ entry, path }: { entry: FolderEntry; path?: string }): JSX.Element {
  const addWindow = useAppStore((s) => s.addWindow)
  // Flip to true when this file's nodeId is the current assignment of any
  // open window. The selector returns a boolean, so zustand only re-renders
  // this row when the flag actually toggles (not on every window move/resize).
  const inUse = useAppStore((s) =>
    s.windows.some((w) => w.assignment?.megaNodeId === entry.nodeId)
  )
  const hoverCtx = useContext(HoverContext)
  const rowRef = useRef<HTMLDivElement>(null)
  const draggable = entry.mediaKind !== 'other'
  const previewable = entry.mediaKind === 'image' || entry.mediaKind === 'video'
  const payload: PaneAssignment = {
    megaNodeId: entry.nodeId,
    name: entry.name,
    mediaKind: entry.mediaKind,
    mimeType: entry.mimeType
  }
  const onDragStart = (e: DragEvent<HTMLDivElement>): void => {
    e.dataTransfer.setData('application/x-mega-node', JSON.stringify(payload))
    e.dataTransfer.effectAllowed = 'copy'
    // Clear the preview immediately when a drag begins — otherwise the card
    // hovers awkwardly over the canvas for the duration of the drag.
    hoverCtx?.onHoverEnd()
  }
  const onDoubleClick = (): void => {
    if (!draggable) return
    addWindow(payload)
  }
  const onMouseEnter = (): void => {
    if (!previewable || !hoverCtx) return
    const el = rowRef.current
    if (!el) return
    hoverCtx.onHoverStart(entry, el.getBoundingClientRect())
  }
  const onMouseLeave = (): void => {
    if (!previewable || !hoverCtx) return
    hoverCtx.onHoverEnd()
  }
  const hasPath = path !== undefined
  return (
    <div
      ref={rowRef}
      className={`${styles.row} ${styles.file} ${hasPath ? styles.rowWithPath : ''} ${draggable ? '' : styles.rowDisabled} ${inUse ? styles.inUse : ''}`}
      draggable={draggable}
      onDragStart={draggable ? onDragStart : undefined}
      onDoubleClick={onDoubleClick}
      onMouseEnter={onMouseEnter}
      onMouseLeave={onMouseLeave}
      title={inUse ? 'Already open in a window' : undefined}
    >
      <span className={styles.glyph}>{kindGlyph(entry)}</span>
      {hasPath ? (
        <div className={styles.nameWithPath}>
          <span className={styles.name}>{entry.name}</span>
          <span className={styles.pathHint}>{path || 'Cloud Drive'}</span>
        </div>
      ) : (
        <span className={styles.name}>{entry.name}</span>
      )}
      <div className={styles.metaStack}>
        <span className={styles.metaSize}>{formatSize(entry.size)}</span>
        {entry.timestamp && <span className={styles.metaDate}>{formatDate(entry.timestamp)}</span>}
      </div>
    </div>
  )
}

// HiddenPreloaders: for every previewable entry in `entries`, fetches the
// stream URL into the module-level cache and mounts a 0×0 <img>/<video>
// off-screen. The browser fetches and decodes in the background, so by
// the time the user actually hovers a row the HTTP cache is already warm
// and the preview card renders from memory instead of from a fresh
// range-request through the stream proxy.
//
// The component is rendered unconditionally (not gated on `expanded`) so
// preloading survives collapse/expand and persists as long as the owning
// FolderNode stays mounted.
function HiddenPreloaders({ entries }: { entries: FolderEntry[] }): JSX.Element {
  type Item = { nodeId: string; url: string; kind: 'image' | 'video' }
  const [items, setItems] = useState<Item[]>([])

  useEffect(() => {
    const previewables = entries.filter(
      (e) => e.kind === 'file' && (e.mediaKind === 'image' || e.mediaKind === 'video')
    )

    // Seed synchronously from whatever is already in the module cache, so
    // a remounted FolderNode (e.g. parent collapsed and re-expanded) gets
    // its hidden elements back immediately without waiting on IPC.
    const seeded: Item[] = []
    for (const entry of previewables) {
      const cached = urlCache.get(entry.nodeId)
      if (cached) {
        seeded.push({ nodeId: entry.nodeId, url: cached, kind: entry.mediaKind as 'image' | 'video' })
      }
    }
    setItems(seeded)

    const toFetch = previewables.filter((e) => !urlCache.has(e.nodeId))
    if (toFetch.length === 0) return

    let cancelled = false
    const accumulated = [...seeded]
    ;(async () => {
      for (const entry of toFetch) {
        if (cancelled) return
        try {
          const url = await window.api.mega.getStreamUrl(entry.nodeId)
          if (cancelled) return
          urlCache.set(entry.nodeId, url)
          accumulated.push({
            nodeId: entry.nodeId,
            url,
            kind: entry.mediaKind as 'image' | 'video'
          })
          setItems([...accumulated])
        } catch {
          // A single preload failure is non-fatal — skip and continue.
          // The hover path will retry on demand if the user lands on this row.
        }
      }
    })()

    return () => {
      cancelled = true
    }
  }, [entries])

  return (
    <div
      aria-hidden="true"
      style={{
        position: 'absolute',
        width: 0,
        height: 0,
        overflow: 'hidden',
        pointerEvents: 'none'
      }}
    >
      {items.map((it) =>
        it.kind === 'image' ? (
          <img key={it.nodeId} src={it.url} alt="" />
        ) : (
          <video key={it.nodeId} src={it.url} muted preload="metadata" playsInline />
        )
      )}
    </div>
  )
}

function FolderRow({
  entry,
  depth,
  state,
  onToggle
}: {
  entry: FolderEntry
  depth: number
  state: TreeNodeState | undefined
  onToggle: (nodeId: string) => void
}): JSX.Element {
  const expanded = state?.expanded ?? false
  const sortMode = useContext(SortContext)
  // Sort each folder's children at render time using the live sort mode.
  // The list itself is the cached server response, so this is cheap and
  // re-runs only when sortMode or state.children change.
  const sortedChildren = useMemo(
    () => (state?.loaded ? sortEntries(state.children, sortMode) : []),
    [state?.loaded, state?.children, sortMode]
  )
  return (
    <>
      <div
        className={`${styles.row} ${styles.folder}`}
        style={{ paddingLeft: 8 + depth * 14 }}
        onClick={() => onToggle(entry.nodeId)}
      >
        <span className={styles.chev}>{expanded ? '▾' : '▸'}</span>
        <span className={styles.glyph}>{kindGlyph(entry)}</span>
        <span className={styles.name}>{entry.name}</span>
        <div className={styles.metaStack}>
          {entry.size > 0 && <span className={styles.metaSize}>{formatSize(entry.size)}</span>}
          {entry.timestamp && <span className={styles.metaDate}>{formatDate(entry.timestamp)}</span>}
        </div>
      </div>
      {expanded && state?.loading && (
        <div className={styles.status} style={{ paddingLeft: 24 + depth * 14 }}>
          loading...
        </div>
      )}
      {expanded && state?.error && (
        <div className={`${styles.status} ${styles.errorText}`} style={{ paddingLeft: 24 + depth * 14 }}>
          {state.error}
        </div>
      )}
      {expanded && state?.loaded && state.children.length === 0 && (
        <div className={styles.status} style={{ paddingLeft: 24 + depth * 14 }}>
          (empty)
        </div>
      )}
      {expanded &&
        state?.loaded &&
        sortedChildren.map((child) =>
          child.kind === 'folder' ? (
            <FolderNode key={child.nodeId} entry={child} depth={depth + 1} />
          ) : (
            <div key={child.nodeId} style={{ paddingLeft: 24 + depth * 14 }}>
              <FileRow entry={child} />
            </div>
          )
        )}
    </>
  )
}

// Self-contained folder node with its own state so each branch loads independently.
function FolderNode({ entry, depth }: { entry: FolderEntry; depth: number }): JSX.Element {
  const [state, setState] = useState<TreeNodeState>({
    entry,
    loaded: false,
    loading: false,
    error: null,
    children: [],
    expanded: false
  })

  const toggle = useCallback(async (): Promise<void> => {
    setState((s) => ({ ...s, expanded: !s.expanded }))
    if (!state.loaded && !state.loading) {
      setState((s) => ({ ...s, loading: true, error: null }))
      try {
        const children = await window.api.mega.listFolder(entry.nodeId)
        setState((s) => ({ ...s, loaded: true, loading: false, children }))
      } catch (err) {
        setState((s) => ({ ...s, loading: false, error: String(err) }))
      }
    }
  }, [state.loaded, state.loading, entry.nodeId])

  return (
    <>
      <FolderRow entry={entry} depth={depth} state={state} onToggle={toggle} />
      <HiddenPreloaders entries={state.children} />
    </>
  )
}

interface HoverState {
  anchor: PreviewAnchor
  streamUrl: string | null
  loading: boolean
  error: string | null
}

export default function FileTree(): JSX.Element {
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [root, setRoot] = useState<FolderEntry[]>([])
  const [hover, setHover] = useState<HoverState | null>(null)
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<SearchEntry[]>([])
  const [sortMode, setSortMode] = useState<SortMode>('name')

  // Track the currently-pending hover so an in-flight URL fetch can decide
  // whether its result is still relevant when it resolves.
  const pendingTimerRef = useRef<number | null>(null)
  const activeNodeIdRef = useRef<string | null>(null)

  useEffect(() => {
    let cancelled = false
    window.api.mega
      .listFolder('root')
      .then((entries) => {
        if (cancelled) return
        setRoot(entries)
        setLoading(false)
      })
      .catch((err) => {
        if (cancelled) return
        setError(String(err))
        setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  // Clear any pending hover timer on unmount so it can't fire into a dead
  // component tree.
  useEffect(() => {
    return () => {
      if (pendingTimerRef.current) window.clearTimeout(pendingTimerRef.current)
    }
  }, [])

  // Search runs against the main-process pre-built index, so this is a
  // local IPC round-trip into an in-memory String#includes scan — cheap
  // enough to fire per keystroke without debouncing. An inflight-token
  // guards against out-of-order results if two queries race.
  useEffect(() => {
    const trimmed = query.trim()
    if (!trimmed) {
      setResults([])
      return
    }
    let cancelled = false
    window.api.mega
      .search(trimmed)
      .then((entries) => {
        if (cancelled) return
        setResults(entries)
      })
      .catch((err) => {
        if (cancelled) return
        // Non-fatal: log and clear results so the UI shows "no results"
        // rather than hanging on stale content.
        window.api.log.error('mega:search failed', { error: String(err) })
        setResults([])
      })
    return () => {
      cancelled = true
    }
  }, [query])

  const onHoverStart = useCallback((entry: FolderEntry, rect: DOMRect): void => {
    if (pendingTimerRef.current) window.clearTimeout(pendingTimerRef.current)
    activeNodeIdRef.current = entry.nodeId

    const anchor: PreviewAnchor = {
      entry,
      rowRight: rect.right,
      rowTop: rect.top
    }

    // Instant path: URL already cached from a previous hover.
    const cached = urlCache.get(entry.nodeId)
    if (cached) {
      setHover({ anchor, streamUrl: cached, loading: false, error: null })
      return
    }

    pendingTimerRef.current = window.setTimeout(async () => {
      pendingTimerRef.current = null
      setHover({ anchor, streamUrl: null, loading: true, error: null })
      try {
        const url = await window.api.mega.getStreamUrl(entry.nodeId)
        // Stale: user moved off this row before the URL came back.
        if (activeNodeIdRef.current !== entry.nodeId) return
        urlCache.set(entry.nodeId, url)
        setHover({ anchor, streamUrl: url, loading: false, error: null })
      } catch (err) {
        if (activeNodeIdRef.current !== entry.nodeId) return
        setHover({ anchor, streamUrl: null, loading: false, error: String(err) })
      }
    }, HOVER_DELAY_MS)
  }, [])

  const onHoverEnd = useCallback((): void => {
    if (pendingTimerRef.current) {
      window.clearTimeout(pendingTimerRef.current)
      pendingTimerRef.current = null
    }
    activeNodeIdRef.current = null
    setHover(null)
  }, [])

  const hoverHandlers = useMemo<HoverHandlers>(
    () => ({ onHoverStart, onHoverEnd }),
    [onHoverStart, onHoverEnd]
  )

  const sortedRoot = useMemo(() => sortEntries(root, sortMode), [root, sortMode])

  const content = useMemo(() => {
    if (loading) return <div className={styles.status}>loading your drive...</div>
    if (error) return <div className={`${styles.status} ${styles.errorText}`}>{error}</div>
    if (sortedRoot.length === 0) return <div className={styles.status}>your drive is empty</div>
    return sortedRoot.map((entry) =>
      entry.kind === 'folder' ? (
        <FolderNode key={entry.nodeId} entry={entry} depth={0} />
      ) : (
        <div key={entry.nodeId} style={{ paddingLeft: 8 }}>
          <FileRow entry={entry} />
        </div>
      )
    )
  }, [loading, error, sortedRoot])

  const searchActive = query.trim().length > 0

  // Search results are sorted with the same comparator. Folders are filtered
  // out by the main process, so the kind-grouping branch is a no-op here —
  // we still call sortEntries for consistency with the tree path.
  const sortedResults = useMemo(
    () => sortEntries(results, sortMode) as SearchEntry[],
    [results, sortMode]
  )

  const searchContent = useMemo(() => {
    if (!searchActive) return null
    if (sortedResults.length === 0) {
      return <div className={styles.status}>no matches for &quot;{query}&quot;</div>
    }
    return (
      <>
        <div className={styles.resultCount}>
          {sortedResults.length} match{sortedResults.length === 1 ? '' : 'es'}
        </div>
        {sortedResults.map((entry) => (
          <div key={entry.nodeId} style={{ paddingLeft: 8 }}>
            <FileRow entry={entry} path={entry.path} />
          </div>
        ))}
      </>
    )
  }, [searchActive, sortedResults, query])

  return (
    <HoverContext.Provider value={hoverHandlers}>
     <SortContext.Provider value={sortMode}>
      <div className={styles.container}>
        <div className={styles.header}>Cloud Drive</div>
        <div className={styles.searchBar}>
          <input
            type="text"
            className={styles.searchInput}
            placeholder="Search files..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            spellCheck={false}
            autoComplete="off"
          />
          {query && (
            <button
              type="button"
              className={styles.searchClear}
              onClick={() => setQuery('')}
              title="Clear search"
              aria-label="Clear search"
            >
              ×
            </button>
          )}
        </div>
        <div className={styles.sortBar}>
          <span className={styles.sortLabel}>Sort</span>
          <select
            className={styles.sortSelect}
            value={sortMode}
            onChange={(e) => setSortMode(e.target.value as SortMode)}
            aria-label="Sort entries"
          >
            <option value="name">Name (A-Z)</option>
            <option value="dateDesc">Date added (newest)</option>
            <option value="dateAsc">Date added (oldest)</option>
            <option value="sizeDesc">Size (largest)</option>
            <option value="sizeAsc">Size (smallest)</option>
          </select>
        </div>
        <div className={styles.scroll}>
          {/* Keep both views mounted and toggle with display so the tree's
              expand state and per-folder preload caches survive searches. */}
          <div style={{ display: searchActive ? 'none' : 'block' }}>
            {content}
            <HiddenPreloaders entries={root} />
          </div>
          <div style={{ display: searchActive ? 'block' : 'none' }}>
            {searchContent}
            <HiddenPreloaders entries={results} />
          </div>
        </div>
      </div>
      {hover && (
        <FilePreviewCard
          anchor={hover.anchor}
          streamUrl={hover.streamUrl}
          loading={hover.loading}
          error={hover.error}
        />
      )}
     </SortContext.Provider>
    </HoverContext.Provider>
  )
}
