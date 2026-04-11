import { useCallback, useEffect, useMemo, useState, type DragEvent } from 'react'
import type { FolderEntry, PaneAssignment } from '@shared/types'
import { useAppStore } from '../state/store'
import styles from './FileTree.module.css'

// A simple collapsible folder tree. Folders lazy-load their children on
// first expand. Files are draggable onto windows via HTML5 DnD, and
// double-click spawns a new window with the file loaded.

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

function FileRow({ entry }: { entry: FolderEntry }): JSX.Element {
  const addWindow = useAppStore((s) => s.addWindow)
  const draggable = entry.mediaKind !== 'other'
  const payload: PaneAssignment = {
    megaNodeId: entry.nodeId,
    name: entry.name,
    mediaKind: entry.mediaKind,
    mimeType: entry.mimeType
  }
  const onDragStart = (e: DragEvent<HTMLDivElement>): void => {
    e.dataTransfer.setData('application/x-mega-node', JSON.stringify(payload))
    e.dataTransfer.effectAllowed = 'copy'
  }
  const onDoubleClick = (): void => {
    if (!draggable) return
    addWindow(payload)
  }
  return (
    <div
      className={`${styles.row} ${styles.file} ${draggable ? '' : styles.rowDisabled}`}
      draggable={draggable}
      onDragStart={draggable ? onDragStart : undefined}
      onDoubleClick={onDoubleClick}
      title={
        draggable
          ? `Double-click to open in a new window, or drag onto an existing window · ${formatSize(entry.size)}`
          : 'Unsupported file type'
      }
    >
      <span className={styles.glyph}>{kindGlyph(entry)}</span>
      <span className={styles.name}>{entry.name}</span>
      <span className={styles.meta}>{formatSize(entry.size)}</span>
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
        state.children.map((child) =>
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
    <FolderRow entry={entry} depth={depth} state={state} onToggle={toggle} />
  )
}

export default function FileTree(): JSX.Element {
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [root, setRoot] = useState<FolderEntry[]>([])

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

  const content = useMemo(() => {
    if (loading) return <div className={styles.status}>loading your drive...</div>
    if (error) return <div className={`${styles.status} ${styles.errorText}`}>{error}</div>
    if (root.length === 0) return <div className={styles.status}>your drive is empty</div>
    return root.map((entry) =>
      entry.kind === 'folder' ? (
        <FolderNode key={entry.nodeId} entry={entry} depth={0} />
      ) : (
        <div key={entry.nodeId} style={{ paddingLeft: 8 }}>
          <FileRow entry={entry} />
        </div>
      )
    )
  }, [loading, error, root])

  return (
    <div className={styles.container}>
      <div className={styles.header}>Cloud Drive</div>
      <div className={styles.scroll}>{content}</div>
    </div>
  )
}
