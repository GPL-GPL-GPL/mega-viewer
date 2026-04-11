import { Rnd } from 'react-rnd'
import type { DragEvent } from 'react'
import type { PaneAssignment } from '@shared/types'
import { useAppStore } from '../state/store'
import MediaPane from './MediaPane'
import styles from './WindowWorkspace.module.css'

// Free-floating windows. Each window is an <Rnd> that can be dragged by its
// title bar and resized from any edge/corner. Bodies accept HTML5 drops from
// the sidebar (handled inside MediaPane).
//
// The workspace is a bounded container — windows cannot be dragged outside it.

const MIN_SIZE = { width: 240, height: 180 }
const DRAG_HANDLE_CLASS = 'window-drag-handle'

export default function WindowWorkspace(): JSX.Element {
  const windows = useAppStore((s) => s.windows)
  const addWindow = useAppStore((s) => s.addWindow)
  const updateWindow = useAppStore((s) => s.updateWindow)
  const removeWindow = useAppStore((s) => s.removeWindow)
  const focusWindow = useAppStore((s) => s.focusWindow)
  const assignWindow = useAppStore((s) => s.assignWindow)
  const clearAssignment = useAppStore((s) => s.clearAssignment)

  // When a file is dropped onto an empty area of the workspace (not onto an
  // existing window), spawn a new window containing that file.
  const onWorkspaceDrop = (e: DragEvent<HTMLDivElement>): void => {
    if (e.defaultPrevented) return // a child window already handled it
    const raw = e.dataTransfer.getData('application/x-mega-node')
    if (!raw) return
    e.preventDefault()
    try {
      const payload = JSON.parse(raw) as PaneAssignment
      addWindow(payload)
    } catch (err) {
      window.api.log.error('workspace drop: bad payload', { err: String(err) })
    }
  }

  const onWorkspaceDragOver = (e: DragEvent<HTMLDivElement>): void => {
    if (e.dataTransfer.types.includes('application/x-mega-node')) {
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
    }
  }

  return (
    <div className={styles.wrap}>
      <div className={styles.toolbar}>
        <button className={styles.btn} onClick={() => addWindow()}>
          + new window
        </button>
        <span className={styles.hint}>
          drag the title bar to move · drag any edge to resize · drop files
          from the sidebar onto a window or the empty canvas
        </span>
      </div>
      <div
        className={styles.canvas}
        onDrop={onWorkspaceDrop}
        onDragOver={onWorkspaceDragOver}
      >
        {windows.length === 0 && (
          <div className={styles.empty}>
            <p>no windows yet</p>
            <button className={styles.btn} onClick={() => addWindow()}>
              create first window
            </button>
          </div>
        )}
        {windows.map((w) => (
          <Rnd
            key={w.id}
            size={{ width: w.width, height: w.height }}
            position={{ x: w.x, y: w.y }}
            minWidth={MIN_SIZE.width}
            minHeight={MIN_SIZE.height}
            bounds="parent"
            dragHandleClassName={DRAG_HANDLE_CLASS}
            style={{ zIndex: w.zIndex }}
            onDragStart={() => focusWindow(w.id)}
            onDragStop={(_e, d) => {
              updateWindow(w.id, { x: d.x, y: d.y })
            }}
            onResizeStart={() => focusWindow(w.id)}
            onResizeStop={(_e, _dir, ref, _delta, position) => {
              updateWindow(w.id, {
                width: ref.offsetWidth,
                height: ref.offsetHeight,
                x: position.x,
                y: position.y
              })
            }}
          >
            <div
              className={styles.window}
              onMouseDown={() => focusWindow(w.id)}
            >
              <div className={`${styles.titleBar} ${DRAG_HANDLE_CLASS}`}>
                <span className={styles.title}>
                  {w.assignment?.name ?? 'empty window'}
                </span>
                <div className={styles.titleButtons}>
                  {w.assignment && (
                    <button
                      className={styles.titleBtn}
                      onClick={(e) => {
                        e.stopPropagation()
                        clearAssignment(w.id)
                      }}
                      title="clear content"
                    >
                      ⟲
                    </button>
                  )}
                  <button
                    className={styles.titleBtn}
                    onClick={(e) => {
                      e.stopPropagation()
                      removeWindow(w.id)
                    }}
                    title="close window"
                  >
                    ✕
                  </button>
                </div>
              </div>
              <div className={styles.body}>
                <MediaPane
                  assignment={w.assignment}
                  onAssign={(a) => assignWindow(w.id, a)}
                />
              </div>
            </div>
          </Rnd>
        ))}
      </div>
    </div>
  )
}
