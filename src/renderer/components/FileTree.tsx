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
import type {
  FileTag,
  FolderEntry,
  MediaKindFilter,
  MediaUrls,
  PaneAssignment,
  SearchEntry,
  SearchMode,
  TagFilter,
  TagMap
} from '@shared/types'
import { useAppStore } from '../state/store'
import FilePreviewCard, { type PreviewAnchor } from './FilePreviewCard'
import styles from './FileTree.module.css'

// A simple collapsible folder tree. Folders lazy-load their children on
// first expand. Files are draggable onto windows via HTML5 DnD, and
// double-click spawns a new window with the file loaded.
//
// Hover preview: previewable file rows show an instant floating card on
// hover. Instead of eagerly preloading every file in a folder (which
// stalls hard on 200+ file folders thanks to the browser's 6-connection
// per-origin cap), we prefetch a sliding ±PREFETCH_WINDOW window around
// the hovered row — the files the user is most likely to hover next.
// Hidden <img>/<video preload="metadata"> elements decode the bytes
// off-screen so the visible hover card renders from warm cache.

// Module-level URL cache — media URLs (stream + thumb + preview) keyed by
// nodeId, derived from an HMAC over a per-launch secret, so they're stable
// for the lifetime of the main process. Populated by the neighbor
// prefetcher and read synchronously from onHoverStart for the instant path.
const urlCache = new Map<string, MediaUrls>()

// How many rows above AND below the hovered row to prefetch. Set to 5 so
// a cold hover warms 10 neighbors — small enough to stay under the 6-per-
// origin HTTP cap with room for the hovered row itself, large enough to
// cover the "user scans down a list" pattern.
const PREFETCH_WINDOW = 5

// Max hidden prefetch elements kept in the DOM at once. LRU-trimmed as
// new neighbors arrive so a user scrolling through 200 files doesn't
// accumulate 200 hidden <video> elements (each holding a decoder).
const MAX_HIDDEN_PREFETCH = 30

// Tracks nodeIds whose getStreamUrl fetch is already in flight OR done,
// so re-hovering neighbors doesn't fire redundant IPC.
const prefetchedSet = new Set<string>()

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
//
// durationDesc/Asc need per-file probes since Mega doesn't surface
// duration in folder metadata — see durationCache below. Probes only run
// when one of these sorts is active.
type SortMode =
  | 'name'
  | 'sizeDesc'
  | 'sizeAsc'
  | 'dateDesc'
  | 'dateAsc'
  | 'durationDesc'
  | 'durationAsc'

const SortContext = createContext<SortMode>('name')

// Video duration cache. Populated lazily by probeVideoDuration when the
// user picks a duration-based sort. Cache is keyed by nodeId and lives
// for the renderer's lifetime — durations don't change for the same Mega
// node, so re-probing on every folder reopen would be pure waste.
// Values: number = duration in seconds, null = probed and unusable
// (corrupt header, network error). A missing key means "not probed yet".
const durationCache = new Map<string, number | null>()

// Tracks active probes so we don't re-enqueue an in-flight nodeId.
const durationInFlight = new Set<string>()

// FIFO queue of nodeIds waiting to be probed, drained by pumpDurationProbes.
const durationQueue: string[] = []
let durationActive = 0

// 4 is a hand-tuned ceiling: low enough that hover-prefetch still has
// headroom under the browser's 6-per-origin HTTP cap, high enough that
// a folder of 50 videos populates in tens of seconds rather than minutes.
const DURATION_PROBE_CONCURRENCY = 4

// Listeners notified after a batch of probes completes. Wrapped in rAF
// so 100 probes finishing in quick succession trigger one React re-render
// instead of 100. FileTree subscribes here and bumps its version state.
const durationListeners = new Set<() => void>()
let durationNotifyScheduled = false
function notifyDurationListeners(): void {
  if (durationNotifyScheduled) return
  durationNotifyScheduled = true
  requestAnimationFrame(() => {
    durationNotifyScheduled = false
    for (const cb of durationListeners) cb()
  })
}
function subscribeDurationCache(cb: () => void): () => void {
  durationListeners.add(cb)
  return () => durationListeners.delete(cb)
}

// Probe one video by spinning up an off-DOM <video preload=metadata>.
// Chromium fetches just the container header (a few KB) which is enough
// to populate the .duration property. The element is detached the moment
// we have the value; the GC reclaims the decoder shortly after.
//
// Successful probes get persisted to disk via the main-process duration
// store so subsequent sessions skip the network round-trip entirely.
// Failures stay in memory only — re-trying next session may succeed.
async function probeVideoDuration(nodeId: string): Promise<void> {
  try {
    let urls = urlCache.get(nodeId)
    if (!urls) {
      urls = await window.api.mega.getMediaUrls(nodeId)
      urlCache.set(nodeId, urls)
    }
    const url = urls.stream
    const duration = await new Promise<number | null>((resolve) => {
      const v = document.createElement('video')
      v.preload = 'metadata'
      v.muted = true
      v.onloadedmetadata = (): void => {
        resolve(isFinite(v.duration) && v.duration > 0 ? v.duration : null)
        v.src = ''
      }
      v.onerror = (): void => resolve(null)
      v.src = url
    })
    durationCache.set(nodeId, duration)
    if (duration != null) {
      window.api.durations.set(nodeId, duration).catch((err) => {
        window.api.log.error('durations:set failed', { err: String(err), nodeId })
      })
    }
  } catch {
    durationCache.set(nodeId, null)
  }
}

function pumpDurationProbes(): void {
  while (durationActive < DURATION_PROBE_CONCURRENCY && durationQueue.length > 0) {
    const id = durationQueue.shift()!
    if (durationCache.has(id) || durationInFlight.has(id)) continue
    durationActive++
    durationInFlight.add(id)
    void probeVideoDuration(id).finally(() => {
      durationActive--
      durationInFlight.delete(id)
      notifyDurationListeners()
      pumpDurationProbes()
    })
  }
}

// Public entry point: callers hand over any list of entries; we filter
// to unprobed videos and enqueue them. Idempotent — safe to call from
// effects that re-fire on every sort/version bump.
function enqueueDurationProbes(entries: FolderEntry[]): void {
  for (const e of entries) {
    if (e.kind !== 'file' || e.mediaKind !== 'video') continue
    if (durationCache.has(e.nodeId)) continue
    if (durationInFlight.has(e.nodeId)) continue
    if (durationQueue.includes(e.nodeId)) continue
    durationQueue.push(e.nodeId)
  }
  pumpDurationProbes()
}

// version bumps after every notified batch — sort-using memos depend on
// it so the visible order reflows as probes resolve.
const DurationVersionContext = createContext<number>(0)

// Compact duration formatter. Drops the hour segment when not needed so
// short clips read "0:42" rather than "0:00:42".
function formatDuration(s: number | null | undefined): string {
  if (s == null || !isFinite(s) || s < 0) return ''
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = Math.floor(s % 60)
  if (h > 0) {
    return `${h}:${m.toString().padStart(2, '0')}:${sec.toString().padStart(2, '0')}`
  }
  return `${m}:${sec.toString().padStart(2, '0')}`
}

// Comparator helper for duration sorts. Non-video files and unprobed
// videos return null so they sink to the bottom regardless of direction.
function durationFor(e: FolderEntry): number | null {
  if (e.kind !== 'file' || e.mediaKind !== 'video') return null
  const v = durationCache.get(e.nodeId)
  return v ?? null
}

// Top-level restrictions applied to every file list this component renders —
// root tree, each FolderNode's children, and flat search results. Files must
// satisfy BOTH filters (intersection, not union). Folders stay visible only
// when something below them could match: their descendant media kinds
// (containsKinds, from main) and descendant tags (folderTagSummary, from the
// store) are checked against the active filters, so "Tagged" with zero tags
// shows an empty list instead of every folder in the drive.
interface FilterCtx {
  mediaFilter: MediaKindFilter
  tagFilter: TagFilter
  tags: TagMap
  folderTagSummary: Record<string, FileTag[]>
}

const FilterContext = createContext<FilterCtx>({
  mediaFilter: 'all',
  tagFilter: 'all',
  tags: {},
  folderTagSummary: {}
})

function matchesTagFilter(nodeId: string, tagFilter: TagFilter, tags: TagMap): boolean {
  if (tagFilter === 'all') return true
  const t = tags[nodeId]
  if (tagFilter === 'any') return t !== undefined
  return t === tagFilter
}

function folderMatchesFilters(e: FolderEntry, ctx: FilterCtx): boolean {
  const { mediaFilter, tagFilter, folderTagSummary } = ctx
  if (mediaFilter !== 'all') {
    // Older cached entries may lack containsKinds; keep those visible
    // rather than wrongly hiding a folder we know nothing about.
    if (e.containsKinds && !e.containsKinds.includes(mediaFilter)) return false
  }
  if (tagFilter !== 'all') {
    const below = folderTagSummary[e.nodeId] ?? []
    if (tagFilter === 'any' ? below.length === 0 : !below.includes(tagFilter)) return false
  }
  return true
}

function applyFilters<T extends FolderEntry>(entries: T[], ctx: FilterCtx): T[] {
  const { mediaFilter, tagFilter, tags } = ctx
  if (mediaFilter === 'all' && tagFilter === 'all') return entries
  return entries.filter((e) => {
    if (e.kind === 'folder') return folderMatchesFilters(e, ctx)
    if (mediaFilter !== 'all' && e.mediaKind !== mediaFilter) return false
    if (!matchesTagFilter(e.nodeId, tagFilter, tags)) return false
    return true
  })
}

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
    case 'durationDesc':
    case 'durationAsc': {
      // Two-bucket sort: knowns sorted by duration, unknowns (non-videos
      // and unprobed videos) sink to the bottom and tiebreak by name so
      // the "still loading" group reads coherently while probes resolve.
      const da = durationFor(a)
      const db = durationFor(b)
      if (da == null && db == null) {
        return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
      }
      if (da == null) return 1
      if (db == null) return -1
      return mode === 'durationDesc' ? db - da : da - db
    }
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

// Cycle order for the tag button click: untagged → A+ → S+ → untagged.
// S+ being the top tier means a single click from unrated surfaces the
// lower tier first (A+), matching the "I like this, but is it a keeper?"
// progression of rewatching a clip.
const TAG_CYCLE: Array<FileTag | null> = [null, 'A+', 'S+']

function nextTag(current: FileTag | undefined): FileTag | null {
  const idx = TAG_CYCLE.indexOf(current ?? null)
  return TAG_CYCLE[(idx + 1) % TAG_CYCLE.length]
}

function TagButton({ nodeId }: { nodeId: string }): JSX.Element {
  // Subscribe narrowly to just this file's tag so other files' tag changes
  // don't re-render this row.
  const tag = useAppStore((s) => s.tags[nodeId])
  const setTag = useAppStore((s) => s.setTag)
  const onClick = (e: React.MouseEvent): void => {
    // Stop propagation so this click doesn't also trigger the row's
    // dblclick-to-open or drag-start semantics.
    e.stopPropagation()
    e.preventDefault()
    setTag(nodeId, nextTag(tag))
  }
  // Right-click clears the tag immediately — faster than cycling back
  // through the full loop when the user wants to untag.
  const onContextMenu = (e: React.MouseEvent): void => {
    e.preventDefault()
    e.stopPropagation()
    if (tag) setTag(nodeId, null)
  }
  const label = tag ?? '·'
  const title = tag
    ? `${tag} — click to cycle, right-click to clear`
    : 'Click to tag (A+ → S+)'
  const className = [
    styles.tagBtn,
    tag === 'S+' && styles.tagBtnS,
    tag === 'A+' && styles.tagBtnA,
    !tag && styles.tagBtnEmpty
  ]
    .filter(Boolean)
    .join(' ')
  return (
    <button
      type="button"
      className={className}
      onClick={onClick}
      onContextMenu={onContextMenu}
      onDoubleClick={(e) => e.stopPropagation()}
      onMouseDown={(e) => e.stopPropagation()}
      draggable={false}
      title={title}
      aria-label={title}
    >
      {label}
    </button>
  )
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
      <TagButton nodeId={entry.nodeId} />
      <div className={styles.metaStack}>
        <span className={styles.metaSize}>
          {formatSize(entry.size)}
          {entry.mediaKind === 'video' && <VideoDurationLabel nodeId={entry.nodeId} />}
        </span>
        {entry.timestamp && <span className={styles.metaDate}>{formatDate(entry.timestamp)}</span>}
      </div>
    </div>
  )
}

// Sits inside the size row for video files; shows nothing until a probe
// resolves a duration, then "· 12:34" appears in-line. Isolated as its
// own component so only video rows subscribe to the duration version
// context — non-video rows don't re-render when probes complete.
function VideoDurationLabel({ nodeId }: { nodeId: string }): JSX.Element | null {
  useContext(DurationVersionContext)
  const d = durationCache.get(nodeId)
  if (d == null) return null
  return <span className={styles.metaDuration}> · {formatDuration(d)}</span>
}

// Search-only row for a folder match. Folders can't be dragged into a window
// and have no preview — this is purely informational, showing name, path,
// and recursive size so the user can judge "is this the right folder". No
// click action yet: to navigate to it the user clears the search and walks
// the tree (folders don't have a cheap "reveal in tree" primitive today).
function FolderResultRow({ entry, path }: { entry: FolderEntry; path: string }): JSX.Element {
  return (
    <div
      className={`${styles.row} ${styles.folder} ${styles.rowWithPath}`}
      title={path ? `${path}/${entry.name}` : entry.name}
    >
      <span className={styles.glyph}>{kindGlyph(entry)}</span>
      <div className={styles.nameWithPath}>
        <span className={styles.name}>{entry.name}</span>
        <span className={styles.pathHint}>{path || 'Cloud Drive'}</span>
      </div>
      <div className={styles.metaStack}>
        {entry.size > 0 && <span className={styles.metaSize}>{formatSize(entry.size)}</span>}
        {entry.timestamp && <span className={styles.metaDate}>{formatDate(entry.timestamp)}</span>}
      </div>
    </div>
  )
}

// Hidden element used to warm the browser decoder for a single neighbor.
// Kept in an LRU list (most-recent-first) capped at MAX_HIDDEN_PREFETCH
// so sweeping through a long folder doesn't leak decoder memory.
interface PrefetchItem {
  nodeId: string
  url: string
  kind: 'image' | 'video'
}

// NeighborPrefetchHidden: mounts 0×0 <img>/<video> elements for the
// current prefetch set so the browser actually decodes the bytes
// (including a first frame, via seek-to-0.1 for videos) instead of
// just holding them in the HTTP cache unrendered.
function NeighborPrefetchHidden({ items }: { items: PrefetchItem[] }): JSX.Element {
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
          <video
            key={it.nodeId}
            src={it.url}
            muted
            preload="metadata"
            playsInline
            onLoadedMetadata={(e) => {
              try {
                e.currentTarget.currentTime = 0.1
              } catch {
                // Non-fatal — some codecs reject pre-buffer seeks.
              }
            }}
          />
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
  const filterCtx = useContext(FilterContext)
  // Subscribe to the duration version so the memo reflows when probes
  // resolve. Read but otherwise unused under non-duration sorts; the
  // overhead is one context read per render.
  const durationVersion = useContext(DurationVersionContext)
  // Sort each folder's children at render time using the live sort mode,
  // then apply media + tag filters on top. The list itself is the cached
  // server response, so this is cheap and re-runs only when an input
  // actually changes.
  const sortedChildren = useMemo(
    () =>
      state?.loaded ? applyFilters(sortEntries(state.children, sortMode), filterCtx) : [],
    // durationVersion participates so sorted order updates as durations
    // arrive; under non-duration sorts the comparator ignores it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [state?.loaded, state?.children, sortMode, filterCtx, durationVersion]
  )

  // Lazy duration probes: only when the user is sorting by duration and
  // this folder's children are loaded. Idempotent via the cache + queue
  // dedupe inside enqueueDurationProbes.
  useEffect(() => {
    if (sortMode !== 'durationDesc' && sortMode !== 'durationAsc') return
    if (!state?.loaded) return
    enqueueDurationProbes(state.children)
  }, [sortMode, state?.loaded, state?.children])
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
  const registry = useContext(ExpandedFolderContext)

  // Publish this folder's live state into the registry so FileTree can walk
  // the visible tree top-down when it needs flat order for neighbor prefetch.
  // Clean up on unmount so a collapsed branch doesn't linger.
  useEffect(() => {
    if (!registry) return
    registry.set(entry.nodeId, {
      children: state.children,
      loaded: state.loaded,
      expanded: state.expanded
    })
    return () => {
      registry.delete(entry.nodeId)
    }
  }, [registry, entry.nodeId, state.children, state.loaded, state.expanded])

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

  return <FolderRow entry={entry} depth={depth} state={state} onToggle={toggle} />
}

// Context that exposes each FolderNode's currently-loaded children up to
// FileTree, so the top-level flat-order walk can see every expanded branch
// without re-querying. Each FolderNode publishes its children+expanded
// flag; FileTree reads via a ref for cheap access from the hover handler.
interface ExpandedFolderInfo {
  children: FolderEntry[]
  loaded: boolean
  expanded: boolean
}

type ExpandedFolderRegistry = Map<string, ExpandedFolderInfo>

const ExpandedFolderContext = createContext<ExpandedFolderRegistry | null>(null)

interface HoverState {
  anchor: PreviewAnchor
  urls: MediaUrls | null
  loading: boolean
  error: string | null
}

export default function FileTree(): JSX.Element {
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [root, setRoot] = useState<FolderEntry[]>([])
  const [hover, setHover] = useState<HoverState | null>(null)
  const [query, setQuery] = useState('')
  const [searchMode, setSearchMode] = useState<SearchMode>('files')
  const [mediaFilter, setMediaFilter] = useState<MediaKindFilter>('all')
  const [tagFilter, setTagFilter] = useState<TagFilter>('all')
  const [results, setResults] = useState<SearchEntry[]>([])
  const [sortMode, setSortMode] = useState<SortMode>('name')
  // Bumped by the module-level probe pipeline (via subscribe below) so
  // every sort memo re-runs as durations arrive. Stored in state — not a
  // ref — because re-renders are exactly what we need.
  const [durationVersion, setDurationVersion] = useState(0)
  // Live view of the tag map from the global store so the filter re-applies
  // the moment the user tags or untags a file.
  const tags = useAppStore((s) => s.tags)
  // Which folders contain tagged descendants — drives folder visibility
  // under an active tag filter.
  const folderTagSummary = useAppStore((s) => s.folderTagSummary)

  // Bridge module-level probe completions into React state.
  useEffect(() => {
    return subscribeDurationCache(() => setDurationVersion((v) => v + 1))
  }, [])

  // Hydrate the in-memory duration cache from disk once per renderer
  // lifetime. Subsequent sessions skip the network probe for any file
  // whose duration is already on disk. Failures are non-fatal — we just
  // start cold and re-probe on demand.
  useEffect(() => {
    let cancelled = false
    window.api.durations
      .list()
      .then((map) => {
        if (cancelled) return
        for (const [nodeId, duration] of Object.entries(map)) {
          if (!durationCache.has(nodeId)) durationCache.set(nodeId, duration)
        }
        setDurationVersion((v) => v + 1)
      })
      .catch((err) => {
        window.api.log.error('durations:list failed', { err: String(err) })
      })
    return () => {
      cancelled = true
    }
  }, [])

  // Track the currently-pending hover so an in-flight URL fetch can decide
  // whether its result is still relevant when it resolves.
  const pendingTimerRef = useRef<number | null>(null)
  const activeNodeIdRef = useRef<string | null>(null)

  // Shared registry populated by every FolderNode. Walked at hover time
  // to build the flat visible order so we can pick the right ±5 neighbors.
  // Held in a ref (not state) because we never want this map to trigger a
  // re-render — it's consumed only imperatively from onHoverStart.
  const folderRegistryRef = useRef<ExpandedFolderRegistry>(new Map())

  // LRU of prefetched neighbors currently mounted as hidden <img>/<video>
  // so the browser keeps their decoded bytes warm. State (not ref) because
  // it drives the NeighborPrefetchHidden render tree.
  const [prefetchItems, setPrefetchItems] = useState<PrefetchItem[]>([])

  // Snapshots of sort + filter used by the flat-order walk. Reading them
  // from refs means the walk doesn't need to be a React hook itself.
  const sortModeRef = useRef<SortMode>('name')
  const filterCtxRef = useRef<FilterCtx>({
    mediaFilter: 'all',
    tagFilter: 'all',
    tags: {},
    folderTagSummary: {}
  })
  const rootEntriesRef = useRef<FolderEntry[]>([])
  const resultsRef = useRef<SearchEntry[]>([])
  const searchActiveRef = useRef(false)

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
      .search(trimmed, searchMode)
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
  }, [query, searchMode])

  // Walk the currently-visible file list in top-down render order,
  // returning only previewable (image/video) entries. Expensive walks are
  // rare — only runs on hover — so we accept the cost of iterating the
  // tree each time in exchange for always-correct ordering regardless of
  // which folders the user has since expanded or collapsed.
  const buildVisibleFiles = useCallback((): FolderEntry[] => {
    const out: FolderEntry[] = []
    const pushIfPreviewable = (entry: FolderEntry): void => {
      if (entry.kind !== 'file') return
      if (entry.mediaKind !== 'image' && entry.mediaKind !== 'video') return
      out.push(entry)
    }
    if (searchActiveRef.current) {
      const sorted = applyFilters(
        sortEntries(resultsRef.current, sortModeRef.current),
        filterCtxRef.current
      )
      for (const e of sorted) pushIfPreviewable(e)
      return out
    }
    const walk = (entries: FolderEntry[]): void => {
      const sorted = applyFilters(sortEntries(entries, sortModeRef.current), filterCtxRef.current)
      for (const e of sorted) {
        if (e.kind === 'file') {
          pushIfPreviewable(e)
          continue
        }
        const info = folderRegistryRef.current.get(e.nodeId)
        if (info?.expanded && info.loaded) walk(info.children)
      }
    }
    walk(rootEntriesRef.current)
    return out
  }, [])

  // Kick off stream-URL fetches for neighbors that aren't already cached
  // or in flight. Fires in parallel (no await-in-loop) so the browser's
  // 6-connection cap is the limit, not serialization. As URLs resolve
  // we prepend the new hidden <img>/<video> entries to the LRU list.
  const prefetchNeighbors = useCallback(
    (hoveredId: string) => {
      const visible = buildVisibleFiles()
      const idx = visible.findIndex((e) => e.nodeId === hoveredId)
      if (idx === -1) return
      const start = Math.max(0, idx - PREFETCH_WINDOW)
      const end = Math.min(visible.length, idx + PREFETCH_WINDOW + 1)
      for (let i = start; i < end; i++) {
        if (i === idx) continue
        const entry = visible[i]
        if (prefetchedSet.has(entry.nodeId)) continue
        prefetchedSet.add(entry.nodeId)
        const apply = (urls: MediaUrls): void => {
          urlCache.set(entry.nodeId, urls)
          // Warm the cheapest bytes the hover card will actually use: the
          // thumbnail (and preview) when the node has server attributes —
          // a few KB each — falling back to the old full-stream warmup only
          // when it doesn't.
          const warmUrl = urls.thumb ?? urls.preview ?? urls.stream
          const kind: 'image' | 'video' =
            entry.mediaKind === 'video' && warmUrl === urls.stream ? 'video' : 'image'
          setPrefetchItems((prev) => {
            if (prev.some((p) => p.nodeId === entry.nodeId)) return prev
            const next = [{ nodeId: entry.nodeId, url: warmUrl, kind }, ...prev]
            return next.length > MAX_HIDDEN_PREFETCH ? next.slice(0, MAX_HIDDEN_PREFETCH) : next
          })
        }
        const cached = urlCache.get(entry.nodeId)
        if (cached) {
          apply(cached)
          continue
        }
        window.api.mega
          .getMediaUrls(entry.nodeId)
          .then(apply)
          .catch(() => {
            // Failure is non-fatal; drop it from the "already tried" set so
            // a direct hover can retry on demand.
            prefetchedSet.delete(entry.nodeId)
          })
      }
    },
    [buildVisibleFiles]
  )

  const onHoverStart = useCallback(
    (entry: FolderEntry, rect: DOMRect): void => {
      if (pendingTimerRef.current) window.clearTimeout(pendingTimerRef.current)
      activeNodeIdRef.current = entry.nodeId

      const anchor: PreviewAnchor = {
        entry,
        rowRight: rect.right,
        rowTop: rect.top
      }

      // Prefetch neighbors regardless of cache status for the hovered item
      // — this is what keeps the NEXT hover instant.
      prefetchNeighbors(entry.nodeId)

      // Instant path: URLs already cached from a previous hover or prefetch.
      const cached = urlCache.get(entry.nodeId)
      if (cached) {
        setHover({ anchor, urls: cached, loading: false, error: null })
        return
      }

      pendingTimerRef.current = window.setTimeout(async () => {
        pendingTimerRef.current = null
        setHover({ anchor, urls: null, loading: true, error: null })
        try {
          const urls = await window.api.mega.getMediaUrls(entry.nodeId)
          // Stale: user moved off this row before the URL came back.
          if (activeNodeIdRef.current !== entry.nodeId) return
          urlCache.set(entry.nodeId, urls)
          setHover({ anchor, urls, loading: false, error: null })
        } catch (err) {
          if (activeNodeIdRef.current !== entry.nodeId) return
          setHover({ anchor, urls: null, loading: false, error: String(err) })
        }
      }, HOVER_DELAY_MS)
    },
    [prefetchNeighbors]
  )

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

  const filterCtx = useMemo<FilterCtx>(
    () => ({ mediaFilter, tagFilter, tags, folderTagSummary }),
    [mediaFilter, tagFilter, tags, folderTagSummary]
  )

  const sortedRoot = useMemo(
    () => applyFilters(sortEntries(root, sortMode), filterCtx),
    // durationVersion: re-sort as probes resolve under duration modes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [root, sortMode, filterCtx, durationVersion]
  )

  // Kick off duration probes for the root listing when the user picks a
  // duration sort. Subfolders are handled by FolderRow's own effect.
  useEffect(() => {
    if (sortMode !== 'durationDesc' && sortMode !== 'durationAsc') return
    enqueueDurationProbes(root)
  }, [sortMode, root])

  // Keep the hover-handler's ref snapshots in sync with the live state so
  // buildVisibleFiles walks the same view the user is looking at.
  sortModeRef.current = sortMode
  filterCtxRef.current = filterCtx
  rootEntriesRef.current = root
  resultsRef.current = results

  const content = useMemo(() => {
    if (loading) return <div className={styles.status}>loading your drive...</div>
    if (error) return <div className={`${styles.status} ${styles.errorText}`}>{error}</div>
    if (sortedRoot.length === 0) {
      // Distinguish "drive is empty" from "filters hid everything" — and
      // for tag filters with zero tags saved, say how to create one.
      if (root.length > 0) {
        if (tagFilter !== 'all' && Object.keys(tags).length === 0) {
          return (
            <div className={styles.status}>
              nothing tagged yet — click the · button on a file to tag it
            </div>
          )
        }
        return <div className={styles.status}>no files match the current filters</div>
      }
      return <div className={styles.status}>your drive is empty</div>
    }
    return sortedRoot.map((entry) =>
      entry.kind === 'folder' ? (
        <FolderNode key={entry.nodeId} entry={entry} depth={0} />
      ) : (
        <div key={entry.nodeId} style={{ paddingLeft: 8 }}>
          <FileRow entry={entry} />
        </div>
      )
    )
  }, [loading, error, sortedRoot, root.length, tagFilter, tags])

  const searchActive = query.trim().length > 0
  searchActiveRef.current = searchActive

  // Search results sort with the same comparator, then pass through both
  // filters. Filters never hide folders, so folder-search results come
  // through intact regardless of selected media kind or tag — this matches
  // the user flow of "find a folder whose contents are S+ videos".
  const sortedResults = useMemo(
    () => applyFilters(sortEntries(results, sortMode), filterCtx) as SearchEntry[],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [results, sortMode, filterCtx, durationVersion]
  )

  // Probe search-result videos under duration sorts too — search ignores
  // folder structure so the FolderRow effect doesn't cover them.
  useEffect(() => {
    if (sortMode !== 'durationDesc' && sortMode !== 'durationAsc') return
    enqueueDurationProbes(results)
  }, [sortMode, results])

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
            {entry.kind === 'folder' ? (
              <FolderResultRow entry={entry} path={entry.path} />
            ) : (
              <FileRow entry={entry} path={entry.path} />
            )}
          </div>
        ))}
      </>
    )
  }, [searchActive, sortedResults, query])

  return (
    <HoverContext.Provider value={hoverHandlers}>
     <SortContext.Provider value={sortMode}>
      <DurationVersionContext.Provider value={durationVersion}>
      <FilterContext.Provider value={filterCtx}>
      <ExpandedFolderContext.Provider value={folderRegistryRef.current}>
      <div className={styles.container}>
        <div className={styles.mediaFilterBar} role="tablist" aria-label="Media kind filter">
          {(
            [
              { value: 'all', label: 'All', glyph: '◉' },
              { value: 'video', label: 'Video', glyph: '▶' },
              { value: 'image', label: 'Image', glyph: '🖼' },
              { value: 'audio', label: 'Audio', glyph: '♪' }
            ] as Array<{ value: MediaKindFilter; label: string; glyph: string }>
          ).map((opt) => (
            <button
              key={opt.value}
              type="button"
              role="tab"
              aria-selected={mediaFilter === opt.value}
              className={`${styles.mediaFilterPill} ${mediaFilter === opt.value ? styles.mediaFilterPillActive : ''}`}
              onClick={() => setMediaFilter(opt.value)}
              title={opt.value === 'all' ? 'Show all files' : `Show only ${opt.label.toLowerCase()} files`}
            >
              <span className={styles.mediaFilterGlyph}>{opt.glyph}</span>
              {opt.label}
            </button>
          ))}
        </div>
        <div className={styles.tagFilterBar} role="tablist" aria-label="Tag filter">
          {(
            [
              { value: 'all', label: 'All', cls: styles.tagFilterPillAll },
              { value: 'any', label: 'Tagged', cls: styles.tagFilterPillAny },
              { value: 'A+', label: 'A+', cls: styles.tagFilterPillA },
              { value: 'S+', label: 'S+', cls: styles.tagFilterPillS }
            ] as Array<{ value: TagFilter; label: string; cls: string }>
          ).map((opt) => (
            <button
              key={opt.value}
              type="button"
              role="tab"
              aria-selected={tagFilter === opt.value}
              className={`${styles.tagFilterPill} ${opt.cls} ${tagFilter === opt.value ? styles.tagFilterPillActive : ''}`}
              onClick={() => setTagFilter(opt.value)}
              title={
                opt.value === 'all'
                  ? 'Show all files regardless of tag'
                  : opt.value === 'any'
                    ? 'Show only files that have any tag'
                    : `Show only ${opt.value}-tagged files`
              }
            >
              {opt.label}
            </button>
          ))}
        </div>
        <div className={styles.searchBar}>
          <div className={styles.searchModeTabs} role="tablist" aria-label="Search scope">
            <button
              type="button"
              role="tab"
              aria-selected={searchMode === 'files'}
              className={`${styles.searchModeTab} ${searchMode === 'files' ? styles.searchModeTabActive : ''}`}
              onClick={() => setSearchMode('files')}
            >
              Files
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={searchMode === 'folders'}
              className={`${styles.searchModeTab} ${searchMode === 'folders' ? styles.searchModeTabActive : ''}`}
              onClick={() => setSearchMode('folders')}
            >
              Folders
            </button>
          </div>
          <input
            type="text"
            className={styles.searchInput}
            placeholder={searchMode === 'folders' ? 'Search folders...' : 'Search files...'}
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
            <option value="durationDesc">Video length (longest)</option>
            <option value="durationAsc">Video length (shortest)</option>
          </select>
        </div>
        <div className={styles.scroll}>
          {/* Keep both views mounted and toggle with display so the tree's
              expand state survives searches. */}
          <div style={{ display: searchActive ? 'none' : 'block' }}>{content}</div>
          <div style={{ display: searchActive ? 'block' : 'none' }}>{searchContent}</div>
        </div>
      </div>
      <NeighborPrefetchHidden items={prefetchItems} />
      {hover && (
        <FilePreviewCard
          anchor={hover.anchor}
          urls={hover.urls}
          loading={hover.loading}
          error={hover.error}
        />
      )}
      </ExpandedFolderContext.Provider>
      </FilterContext.Provider>
      </DurationVersionContext.Provider>
     </SortContext.Provider>
    </HoverContext.Provider>
  )
}
