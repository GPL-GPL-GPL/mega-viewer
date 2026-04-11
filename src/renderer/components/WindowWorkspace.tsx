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
// Presentation mode: hides the title bars and enters canvas fullscreen. The
// carefully-placed layout is preserved by capturing the canvas dimensions at
// the moment presentation is entered, then applying a uniform CSS transform
// scale to a fixed-size wrapper containing all windows. This means windows
// never "know" the canvas grew — they still operate on their original pixel
// coordinates inside the inner wrapper — and a 4-window grid that fills a
// 1200×700 canvas cleanly fills a 1920×1080 fullscreen proportionally.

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
  const presentation = useAppStore((s) => s.presentation)
  const setPresentation = useAppStore((s) => s.setPresentation)

  const canvasRef = useRef<HTMLDivElement>(null)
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

        <div className={presentation ? styles.scaler : styles.scalerFlat} style={scaleStyle}>
          {windows.map((w) => (
            <Rnd
              key={w.id}
              size={{ width: w.width, height: w.height }}
              position={{ x: w.x, y: w.y }}
              minWidth={MIN_SIZE.width}
              minHeight={MIN_SIZE.height}
              bounds="parent"
              disableDragging={presentation}
              enableResizing={!presentation}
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
          ))}
        </div>
      </div>
    </div>
  )
}
