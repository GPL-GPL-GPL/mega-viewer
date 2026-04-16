import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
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
//
// Snapping: windows magnetically latch onto each other's edges and the canvas
// edges within SNAP_THRESHOLD pixels during drag and on resize release, so
// the user can build tiled "tetris" layouts without pixel-hunting. The snap
// considers both aligning edges (left-to-left, etc.) and abutting edges
// (right-of-A to left-of-B) so windows can share borders cleanly. Hold-
// to-disable isn't implemented because with an 8px threshold there's always
// enough headroom to land between snap lines when precision is needed.
//
// Presentation mode: hides the title bars and enters canvas fullscreen. The
// carefully-placed layout is preserved by capturing the canvas dimensions at
// the moment presentation is entered, then applying a uniform CSS transform
// scale to a fixed-size wrapper containing all windows. This means windows
// never "know" the canvas grew — they still operate on their original pixel
// coordinates inside the inner wrapper — and a 4-window grid that fills a
// 1200×700 canvas cleanly fills a 1920×1080 fullscreen proportionally.

const MIN_SIZE = { width: 240, height: 180 }
const DRAG_HANDLE_CLASS = 'window-drag-handle'
const SNAP_THRESHOLD = 8

interface Rect {
  x: number
  y: number
  width: number
  height: number
}

// Walk a list of candidate lines and return the signed delta that would
// move `value` onto the nearest line, provided it's within `threshold`.
// Returns 0 if no line is close enough. Signed so the caller can just add
// it to the current coordinate.
function findSnapDelta(value: number, lines: number[], threshold: number): number {
  let best = 0
  let bestDist = threshold + 1
  for (const line of lines) {
    const d = line - value
    const ad = Math.abs(d)
    if (ad < bestDist) {
      best = d
      bestDist = ad
    }
  }
  return bestDist <= threshold ? best : 0
}

// Compute a snapped drag position. Both the left and right edges of the
// moving window compete for the vertical snap lines (canvas edges + every
// other window's left/right edges); whichever is closer wins. Same for
// top/bottom vs horizontal lines. This gives you both "align with" and
// "butt up against" behavior out of one pass.
function computeDragSnap(
  w: { width: number; height: number },
  x: number,
  y: number,
  others: Rect[],
  bounds: { width: number; height: number }
): { x: number; y: number } {
  const vLines = [0, bounds.width]
  const hLines = [0, bounds.height]
  for (const o of others) {
    vLines.push(o.x, o.x + o.width)
    hLines.push(o.y, o.y + o.height)
  }

  // Try snapping the left edge; if that fails, try the right edge.
  let dx = findSnapDelta(x, vLines, SNAP_THRESHOLD)
  if (dx === 0) dx = findSnapDelta(x + w.width, vLines, SNAP_THRESHOLD)

  let dy = findSnapDelta(y, hLines, SNAP_THRESHOLD)
  if (dy === 0) dy = findSnapDelta(y + w.height, hLines, SNAP_THRESHOLD)

  return { x: x + dx, y: y + dy }
}

// Resize snap: only the edge(s) the user is actually grabbing move. The
// direction string tells us which corners/edges were grabbed — a
// 'bottomRight' resize can snap right/bottom but not left/top, etc. When a
// snap would violate MIN_SIZE we revert that axis to the pre-snap value.
function computeResizeSnap(
  direction: string,
  r: Rect,
  others: Rect[],
  bounds: { width: number; height: number }
): Rect {
  const vLines = [0, bounds.width]
  const hLines = [0, bounds.height]
  for (const o of others) {
    vLines.push(o.x, o.x + o.width)
    hLines.push(o.y, o.y + o.height)
  }

  const d = direction.toLowerCase()
  const hasLeft = d.includes('left')
  const hasRight = d.includes('right')
  const hasTop = d.includes('top')
  const hasBottom = d.includes('bottom')

  let { x, y, width, height } = r

  if (hasRight) {
    const delta = findSnapDelta(x + width, vLines, SNAP_THRESHOLD)
    const next = width + delta
    if (next >= MIN_SIZE.width) width = next
  } else if (hasLeft) {
    const delta = findSnapDelta(x, vLines, SNAP_THRESHOLD)
    const nextX = x + delta
    const nextW = width - delta
    if (nextW >= MIN_SIZE.width) {
      x = nextX
      width = nextW
    }
  }

  if (hasBottom) {
    const delta = findSnapDelta(y + height, hLines, SNAP_THRESHOLD)
    const next = height + delta
    if (next >= MIN_SIZE.height) height = next
  } else if (hasTop) {
    const delta = findSnapDelta(y, hLines, SNAP_THRESHOLD)
    const nextY = y + delta
    const nextH = height - delta
    if (nextH >= MIN_SIZE.height) {
      y = nextY
      height = nextH
    }
  }

  return { x, y, width, height }
}

export default function WindowWorkspace(): JSX.Element {
  const windows = useAppStore((s) => s.windows)
  const addWindow = useAppStore((s) => s.addWindow)
  const updateWindow = useAppStore((s) => s.updateWindow)
  const removeWindow = useAppStore((s) => s.removeWindow)
  const focusWindow = useAppStore((s) => s.focusWindow)
  const assignWindow = useAppStore((s) => s.assignWindow)
  const clearAssignment = useAppStore((s) => s.clearAssignment)
  const presentation = useAppStore((s) => s.presentation)
  const setPresentation = useAppStore((s) => s.setPresentation)

  const canvasRef = useRef<HTMLDivElement>(null)
  // The inner wrapper that actually holds the windows. We need a direct ref
  // so the snap code can read the true bounds (clientWidth/clientHeight in
  // window coordinates, before any presentation-mode transform is applied).
  const scalerRef = useRef<HTMLDivElement>(null)
  // Live-updating snapped position for the window currently being dragged.
  // Feeds back into Rnd's controlled `position` prop so the window visibly
  // latches under the cursor instead of only snapping on release.
  const [activeDrag, setActiveDrag] = useState<{ id: string; x: number; y: number } | null>(null)
  // Dimensions captured at the moment presentation mode is entered. Used as
  // the inner wrapper size so the transform-scale trick below preserves
  // relative window positions.
  const [baseSize, setBaseSize] = useState<{ w: number; h: number } | null>(null)
  // Current canvas dimensions, tracked so we can recompute the scale when
  // the container resizes (e.g. entering/leaving fullscreen).
  const [canvasSize, setCanvasSize] = useState<{ w: number; h: number } | null>(null)

  // Observe the canvas so we always know its current size while in
  // presentation mode. This lets the scale transform react live to the
  // fullscreen transition without us having to guess the target size.
  useLayoutEffect(() => {
    if (!presentation) return
    const el = canvasRef.current
    if (!el) return
    setCanvasSize({ w: el.clientWidth, h: el.clientHeight })
    const ro = new ResizeObserver(() => {
      setCanvasSize({ w: el.clientWidth, h: el.clientHeight })
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [presentation])

  // When the user hits ESC (or the browser otherwise leaves fullscreen),
  // exit presentation mode as well so the chrome comes back.
  useEffect(() => {
    const onFsChange = (): void => {
      if (!document.fullscreenElement && presentation) {
        setPresentation(false)
        setBaseSize(null)
      }
    }
    document.addEventListener('fullscreenchange', onFsChange)
    return () => document.removeEventListener('fullscreenchange', onFsChange)
  }, [presentation, setPresentation])

  const enterPresentation = useCallback(async () => {
    const el = canvasRef.current
    if (!el) return
    setBaseSize({ w: el.clientWidth, h: el.clientHeight })
    setPresentation(true)
    // requestFullscreen must be called inside a user gesture, which we are.
    try {
      await el.requestFullscreen()
    } catch (err) {
      window.api.log.error('requestFullscreen failed', { err: String(err) })
      // Presentation mode still works without fullscreen (chrome still hidden),
      // so we leave the flag on.
    }
  }, [setPresentation])

  const exitPresentation = useCallback(async () => {
    setPresentation(false)
    setBaseSize(null)
    if (document.fullscreenElement) {
      try {
        await document.exitFullscreen()
      } catch {
        /* noop */
      }
    }
  }, [setPresentation])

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

  // Compute the scale + letterboxing offsets for the fixed-size inner
  // wrapper. Uniform scale preserves aspect ratios of individual windows.
  const scaleStyle = ((): React.CSSProperties => {
    if (!presentation || !baseSize || !canvasSize) return {}
    const scale = Math.min(canvasSize.w / baseSize.w, canvasSize.h / baseSize.h)
    const scaledW = baseSize.w * scale
    const scaledH = baseSize.h * scale
    return {
      width: baseSize.w,
      height: baseSize.h,
      transform: `translate(${(canvasSize.w - scaledW) / 2}px, ${(canvasSize.h - scaledH) / 2}px) scale(${scale})`,
      transformOrigin: 'top left'
    }
  })()

  const canvasClass = `${styles.canvas} ${presentation ? styles.canvasPresent : ''}`
  const windowClass = `${styles.window} ${presentation ? styles.windowPresent : ''}`

  return (
    <div className={styles.wrap}>
      {!presentation && (
        <div className={styles.toolbar}>
          <button className={styles.btn} onClick={() => addWindow()}>
            + new window
          </button>
          <button className={styles.btn} onClick={() => void enterPresentation()}>
            present · fullscreen
          </button>
          <span className={styles.hint}>
            drag the title bar to move · drag any edge to resize · drop files
            from the sidebar onto a window or the empty canvas
          </span>
        </div>
      )}
      <div
        ref={canvasRef}
        className={canvasClass}
        onDrop={onWorkspaceDrop}
        onDragOver={onWorkspaceDragOver}
      >
        {windows.length === 0 && !presentation && (
          <div className={styles.empty}>
            <p>no windows yet</p>
            <button className={styles.btn} onClick={() => addWindow()}>
              create first window
            </button>
          </div>
        )}

        {presentation && (
          <button
            className={styles.exitPill}
            onClick={() => void exitPresentation()}
            title="exit presentation mode (Esc)"
          >
            exit
          </button>
        )}

        <div
          ref={scalerRef}
          className={presentation ? styles.scaler : styles.scalerFlat}
          style={scaleStyle}
        >
          {windows.map((w) => {
            // While this window is actively being dragged, Rnd reads its
            // position from activeDrag so the snap we computed in onDrag
            // is what the user sees. Every other window reads from the
            // committed store position.
            const pos =
              activeDrag?.id === w.id
                ? { x: activeDrag.x, y: activeDrag.y }
                : { x: w.x, y: w.y }
            return (
            <Rnd
              key={w.id}
              size={{ width: w.width, height: w.height }}
              position={pos}
              minWidth={MIN_SIZE.width}
              minHeight={MIN_SIZE.height}
              bounds="parent"
              disableDragging={presentation}
              enableResizing={!presentation}
              dragHandleClassName={DRAG_HANDLE_CLASS}
              style={{ zIndex: w.zIndex }}
              onDragStart={() => focusWindow(w.id)}
              onDrag={(_e, d) => {
                const el = scalerRef.current
                if (!el) return
                const bounds = { width: el.clientWidth, height: el.clientHeight }
                const others: Rect[] = windows
                  .filter((o) => o.id !== w.id)
                  .map((o) => ({ x: o.x, y: o.y, width: o.width, height: o.height }))
                const snapped = computeDragSnap(
                  { width: w.width, height: w.height },
                  d.x,
                  d.y,
                  others,
                  bounds
                )
                setActiveDrag({ id: w.id, x: snapped.x, y: snapped.y })
              }}
              onDragStop={(_e, d) => {
                const el = scalerRef.current
                let finalX = d.x
                let finalY = d.y
                if (el) {
                  const bounds = { width: el.clientWidth, height: el.clientHeight }
                  const others: Rect[] = windows
                    .filter((o) => o.id !== w.id)
                    .map((o) => ({ x: o.x, y: o.y, width: o.width, height: o.height }))
                  const snapped = computeDragSnap(
                    { width: w.width, height: w.height },
                    d.x,
                    d.y,
                    others,
                    bounds
                  )
                  finalX = snapped.x
                  finalY = snapped.y
                }
                updateWindow(w.id, { x: finalX, y: finalY })
                setActiveDrag(null)
              }}
              onResizeStart={() => focusWindow(w.id)}
              onResizeStop={(_e, dir, ref, _delta, position) => {
                const el = scalerRef.current
                const rect: Rect = {
                  x: position.x,
                  y: position.y,
                  width: ref.offsetWidth,
                  height: ref.offsetHeight
                }
                let finalRect = rect
                if (el) {
                  const bounds = { width: el.clientWidth, height: el.clientHeight }
                  const others: Rect[] = windows
                    .filter((o) => o.id !== w.id)
                    .map((o) => ({ x: o.x, y: o.y, width: o.width, height: o.height }))
                  finalRect = computeResizeSnap(dir, rect, others, bounds)
                }
                updateWindow(w.id, {
                  x: finalRect.x,
                  y: finalRect.y,
                  width: finalRect.width,
                  height: finalRect.height
                })
              }}
            >
              <div className={windowClass} onMouseDown={() => focusWindow(w.id)}>
                {!presentation && (
                  <div className={`${styles.titleBar} ${DRAG_HANDLE_CLASS}`}>
                    <span className={styles.title}>{w.assignment?.name ?? 'empty window'}</span>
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
                )}
                <div className={styles.body}>
                  <MediaPane
                    assignment={w.assignment}
                    onAssign={(a) => assignWindow(w.id, a)}
                  />
                </div>
              </div>
            </Rnd>
            )
          })}
        </div>
      </div>
    </div>
  )
}
