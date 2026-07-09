import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Rnd } from 'react-rnd'
import type { DragEvent } from 'react'
import type { PaneAssignment } from '@shared/types'
import { useAppStore } from '../state/store'
import MediaPane from './MediaPane'
import styles from './WindowWorkspace.module.css'

// Free-floating windows on an infinitely scrollable canvas. Each window is
// an <Rnd> that can be dragged by its title bar and resized from any
// edge/corner; bodies accept HTML5 drops from the sidebar.
//
// Snapping: windows magnetically latch onto each other's edges and the
// canvas left/right edges within SNAP_THRESHOLD pixels. The top edge also
// snaps to zero. The *bottom* has no snap line — the canvas grows as
// windows move down, so there's no meaningful "bottom edge" to snap to.
//
// Infinite scroll: the canvas is overflow-y:auto. The inner content layer's
// height is computed from the furthest window (y + height) plus a bottom
// buffer, so there's always empty canvas below the last window to drop
// new content onto. Scroll down → reveal more space → drop → content
// height recomputes and the buffer moves further down.
//
// Presentation / fullscreen: the canvas goes fullscreen and keeps scrolling
// natively. It shares the same scale transform as the normal canvas, so the
// authored arrangement fills the fullscreen width (scaled up from the base
// width) with its proportions and relative layout intact, and the user
// scrolls through their mix vertically. All media stays playing regardless of
// whether it's currently on-screen.

const MIN_SIZE = { width: 240, height: 180 }
const DRAG_HANDLE_CLASS = 'window-drag-handle'
const SNAP_THRESHOLD = 8
// Empty space below the lowest window. Big enough that dropping "at the
// bottom" gives you room to arrange before the buffer shifts further down.
const BOTTOM_BUFFER = 600
// Caps for the auto-fit-on-drop size. Without these a 4K asset would
// span the whole canvas; with them, native size wins up to the cap.
const FIT_MAX_BODY_WIDTH = 900
const FIT_MAX_BODY_HEIGHT = 700
// How many random media items a single "random" click drops onto a lane.
const RANDOM_COUNT = 14

// Off-DOM probe to read an image's natural pixel dimensions. Resolves
// null on any failure so the caller can fall back to the default size
// rather than throwing.
function probeImageSize(url: string): Promise<{ w: number; h: number } | null> {
  return new Promise((resolve) => {
    const img = new Image()
    img.onload = (): void => resolve({ w: img.naturalWidth, h: img.naturalHeight })
    img.onerror = (): void => resolve(null)
    img.src = url
  })
}

// Same idea for video. preload='metadata' makes Chromium fetch just the
// container header (kilobytes, not the full stream) which is enough to
// read videoWidth/Height. Muting avoids autoplay-policy warnings even
// though we never call play().
function probeVideoSize(url: string): Promise<{ w: number; h: number } | null> {
  return new Promise((resolve) => {
    const v = document.createElement('video')
    v.preload = 'metadata'
    v.muted = true
    v.onloadedmetadata = (): void => {
      resolve({ w: v.videoWidth, h: v.videoHeight })
      v.src = ''
    }
    v.onerror = (): void => resolve(null)
    v.src = url
  })
}

// Pick a window size that matches the media's aspect ratio so MediaPane's
// object-fit:contain has nothing to letterbox. The filename header is an
// absolutely-positioned hover overlay (not a reserved strip), so the whole
// window box IS the media — no title-bar height to add. We cap by native
// size (never upscale beyond pixels) and by canvas/global maxes.
function sizeFromMedia(
  mw: number,
  mh: number,
  canvasWidth: number
): { width: number; height: number } {
  if (!mw || !mh) return { width: 560, height: 360 }
  const aspect = mw / mh
  const widthCeiling =
    canvasWidth > 0
      ? Math.min(FIT_MAX_BODY_WIDTH, Math.round(canvasWidth * 0.7))
      : FIT_MAX_BODY_WIDTH
  let bodyW = Math.min(mw, widthCeiling)
  let bodyH = bodyW / aspect
  if (bodyH > FIT_MAX_BODY_HEIGHT) {
    bodyH = FIT_MAX_BODY_HEIGHT
    bodyW = bodyH * aspect
  }
  if (bodyW < MIN_SIZE.width) {
    bodyW = MIN_SIZE.width
    bodyH = bodyW / aspect
  }
  if (bodyH < MIN_SIZE.height) {
    bodyH = MIN_SIZE.height
    bodyW = bodyH * aspect
  }
  return {
    width: Math.round(bodyW),
    height: Math.round(bodyH)
  }
}

interface Rect {
  x: number
  y: number
  width: number
  height: number
}

// Walk a list of candidate lines and return the signed delta that would
// move `value` onto the nearest line, provided it's within `threshold`.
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

function computeDragSnap(
  w: { width: number; height: number },
  x: number,
  y: number,
  others: Rect[],
  canvasWidth: number
): { x: number; y: number } {
  // Vertical lines: canvas left/right + every other window's left/right.
  // Horizontal lines: canvas top (0) + every other window's top/bottom.
  // We intentionally omit the canvas bottom — there isn't one.
  const vLines = [0, canvasWidth]
  const hLines = [0]
  for (const o of others) {
    vLines.push(o.x, o.x + o.width)
    hLines.push(o.y, o.y + o.height)
  }

  let dx = findSnapDelta(x, vLines, SNAP_THRESHOLD)
  if (dx === 0) dx = findSnapDelta(x + w.width, vLines, SNAP_THRESHOLD)

  let dy = findSnapDelta(y, hLines, SNAP_THRESHOLD)
  if (dy === 0) dy = findSnapDelta(y + w.height, hLines, SNAP_THRESHOLD)

  return { x: x + dx, y: y + dy }
}

function computeResizeSnap(
  direction: string,
  r: Rect,
  others: Rect[],
  canvasWidth: number
): Rect {
  const vLines = [0, canvasWidth]
  const hLines = [0]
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
  const replaceAll = useAppStore((s) => s.replaceAll)
  const presentation = useAppStore((s) => s.presentation)
  const setPresentation = useAppStore((s) => s.setPresentation)
  const lanes = useAppStore((s) => s.lanes)
  const activeLane = useAppStore((s) => s.activeLane)
  const switchLane = useAppStore((s) => s.switchLane)
  const nextLane = useAppStore((s) => s.nextLane)
  const prevLane = useAppStore((s) => s.prevLane)
  const addLane = useAppStore((s) => s.addLane)
  const removeLane = useAppStore((s) => s.removeLane)
  const baseWidthStore = useAppStore((s) => s.baseWidth)
  const calibrateBaseWidth = useAppStore((s) => s.calibrateBaseWidth)

  const canvasRef = useRef<HTMLDivElement>(null)
  const scalerRef = useRef<HTMLDivElement>(null)
  const [activeDrag, setActiveDrag] = useState<{ id: string; x: number; y: number } | null>(null)
  const [viewportHeight, setViewportHeight] = useState(0)
  const [canvasWidth, setCanvasWidth] = useState(0)
  const [anyPlaying, setAnyPlaying] = useState(false)
  // Mirror windows into a ref for the same reason — we read inside the
  // ResizeObserver but don't want it in the dependency array (which would
  // re-register the observer on every window state change).
  const windowsRef = useRef(windows)
  windowsRef.current = windows

  // Layout space vs viewport space. Window coordinates are authored in a
  // fixed "base" width (the canvas width the arrangement was first built at,
  // persisted with the session). The content layer is then CSS-scaled by
  // `scale = canvasWidth / base` so the whole arrangement grows and shrinks
  // uniformly with the window — anchors and relative positions preserved,
  // nothing overlapping — WITHOUT ever mutating the stored coordinates. At
  // the base width scale is 1 (renders exactly as authored); wider scales up,
  // narrower scales down. Before calibration (fresh/legacy session) base
  // falls back to the current width, i.e. scale 1.
  const base =
    baseWidthStore && baseWidthStore > 0
      ? baseWidthStore
      : canvasWidth > 0
        ? canvasWidth
        : 1200
  const scale = canvasWidth > 0 ? canvasWidth / base : 1
  // Refs so drop/resize callbacks read the latest values without being in
  // their dependency arrays.
  const baseRef = useRef(base)
  baseRef.current = base
  const scaleRef = useRef(scale)
  scaleRef.current = scale

  // Reconcile anyPlaying by polling the DOM. Video elements don't bubble
  // 'play'/'pause' by default so a capture-phase listener would need to
  // attach at the canvas level and re-attach on every DOM mutation — not
  // worth it for a toolbar button whose state updates at user timescales.
  // 500 ms poll is well below the latency at which a toggle feels stale.
  useEffect(() => {
    const el = canvasRef.current
    if (!el) return
    const update = (): void => {
      const videos = el.querySelectorAll('video')
      let playing = false
      for (const v of videos) {
        if (!v.paused && !v.ended) {
          playing = true
          break
        }
      }
      setAnyPlaying(playing)
    }
    update()
    const handle = window.setInterval(update, 500)
    return () => window.clearInterval(handle)
  }, [])

  const toggleAllVideos = useCallback((): void => {
    const el = canvasRef.current
    if (!el) return
    const videos = el.querySelectorAll('video')
    // Single pass to determine the target action, then a second pass to
    // apply it. "Pause all" wins if anything is playing so the button
    // behaves as an unambiguous global stop.
    let shouldPause = false
    for (const v of videos) {
      if (!v.paused && !v.ended) {
        shouldPause = true
        break
      }
    }
    for (const v of videos) {
      if (shouldPause) v.pause()
      else void v.play().catch(() => {})
    }
    setAnyPlaying(!shouldPause && videos.length > 0)
  }, [])

  // Track the canvas viewport size and drive the render-time scale. We never
  // rescale the stored windows on resize — an earlier version multiplied
  // every window's x/y/width/height by newWidth/prevWidth, and a later one
  // clamped off-canvas windows back inward; both wrote viewport-derived
  // values back into the persisted coordinates, so the multi-step tiny→full
  // settling at launch permanently collapsed authored layouts (media piled up
  // overlapping on the left). Instead the coordinates are immutable and the
  // whole content layer is CSS-scaled by `scale` (see above). The first
  // observed width also calibrates the session's base width when it has none
  // (fresh or legacy session), pinning "scale 1" to the launch size.
  useEffect(() => {
    const el = canvasRef.current
    if (!el) return
    const update = (): void => {
      setViewportHeight(el.clientHeight)
      setCanvasWidth(el.clientWidth)
      calibrateBaseWidth(el.clientWidth)
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [calibrateBaseWidth])

  // Content height in *virtual* (base-space) units: furthest window bottom +
  // buffer, floored so there's always at least one screen of empty canvas
  // once scaled back to physical pixels (viewportHeight / scale). The scaled
  // scroll area below is this value multiplied by `scale`.
  const contentHeight = useMemo(() => {
    const furthest = windows.reduce((m, w) => Math.max(m, w.y + w.height), 0)
    const minVirtual = scale > 0 ? viewportHeight / scale : viewportHeight
    return Math.max(minVirtual, furthest + BOTTOM_BUFFER)
  }, [windows, viewportHeight, scale])

  // ESC out of browser fullscreen should also exit our presentation mode so
  // the sidebar/topbar come back.
  useEffect(() => {
    const onFsChange = (): void => {
      if (!document.fullscreenElement && presentation) {
        setPresentation(false)
      }
    }
    document.addEventListener('fullscreenchange', onFsChange)
    return () => document.removeEventListener('fullscreenchange', onFsChange)
  }, [presentation, setPresentation])

  // ←/→ cycle between canvas lanes. Ignored while typing in a field or when
  // a media element is focused (so arrow keys can still scrub a selected
  // video), and when a modifier is held (leave OS/browser shortcuts alone).
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return
      const t = e.target as HTMLElement | null
      const tag = t?.tagName
      if (
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        tag === 'VIDEO' ||
        tag === 'AUDIO' ||
        t?.isContentEditable
      ) {
        return
      }
      e.preventDefault()
      if (e.key === 'ArrowLeft') prevLane()
      else nextLane()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [prevLane, nextLane])

  const enterPresentation = useCallback(async () => {
    const el = canvasRef.current
    if (!el) return
    setPresentation(true)
    try {
      await el.requestFullscreen()
    } catch (err) {
      window.api.log.error('requestFullscreen failed', { err: String(err) })
    }
  }, [setPresentation])

  const resetCanvas = useCallback((): void => {
    // Confirm only when there's something to lose. replaceAll([]) also
    // resets the nextId/topZ counters back to a fresh-canvas state.
    if (windowsRef.current.length > 0) {
      const ok = window.confirm('Reset canvas? This will close all windows.')
      if (!ok) return
    }
    replaceAll([])
    canvasRef.current?.scrollTo({ top: 0 })
  }, [replaceAll])

  // Delete the current lane. Confirm only when it holds windows, so an
  // empty scratch lane deletes instantly. The store guarantees at least one
  // lane always survives (deleting the last one just empties it).
  const deleteActiveLane = useCallback((): void => {
    const s = useAppStore.getState()
    if (s.windows.length > 0) {
      const ok = window.confirm(
        `Delete lane ${s.activeLane + 1}? Its ${s.windows.length} window${
          s.windows.length === 1 ? '' : 's'
        } will be closed.`
      )
      if (!ok) return
    }
    removeLane(s.activeLane)
    canvasRef.current?.scrollTo({ top: 0 })
  }, [removeLane])

  const exitPresentation = useCallback(async () => {
    setPresentation(false)
    if (document.fullscreenElement) {
      try {
        await document.exitFullscreen()
      } catch {
        /* noop */
      }
    }
  }, [setPresentation])

  // Resize a freshly-created window to match its media's aspect ratio so
  // MediaPane has no letterbox to draw. Runs after addWindow so the user
  // sees the default-sized window for a beat, then it snaps to fit when
  // the metadata fetch returns. Reanchors so the same canvas point stays
  // near the title bar — without this, growing a window from 560 wide to
  // ~900 wide would shift it visibly to the right of where it dropped.
  const fitWindowToMedia = useCallback(
    async (id: string, payload: PaneAssignment, anchorX: number, anchorY: number) => {
      if (payload.mediaKind !== 'image' && payload.mediaKind !== 'video') return
      try {
        const url = await window.api.mega.getStreamUrl(payload.megaNodeId)
        const dims =
          payload.mediaKind === 'image' ? await probeImageSize(url) : await probeVideoSize(url)
        if (!dims || !dims.w || !dims.h) return
        const size = sizeFromMedia(dims.w, dims.h, baseRef.current)
        updateWindow(id, {
          width: size.width,
          height: size.height,
          x: Math.max(0, Math.round(anchorX - size.width / 2)),
          y: Math.max(0, Math.round(anchorY - 40))
        })
      } catch (err) {
        window.api.log.error('fit-to-media failed', { err: String(err) })
      }
    },
    [updateWindow]
  )

  // Random feature: pull a fresh random sample of media from the whole
  // account and scatter it across a NEW lane, leaving the current canvas
  // untouched. `taggedOnly` restricts the pool to the user's tagged files.
  // Items are laid out in a tidy grid of default-sized cards, then each one
  // re-fits to its media's aspect ratio as the metadata probe returns.
  const fillRandomLane = useCallback(
    async (taggedOnly: boolean) => {
      let picks: PaneAssignment[]
      try {
        picks = await window.api.mega.randomMedia(RANDOM_COUNT, taggedOnly)
      } catch (err) {
        window.api.log.error('randomMedia failed', { err: String(err) })
        return
      }
      if (picks.length === 0) {
        window.alert(
          taggedOnly
            ? 'No tagged images or videos found to shuffle.'
            : 'No images or videos found to shuffle.'
        )
        return
      }
      // Fresh lane for the random set.
      addLane()
      const cw = baseRef.current || 1200
      const cardW = 320
      const cardH = 240
      const gap = 24
      const cols = Math.max(1, Math.floor((cw - gap) / (cardW + gap)))
      picks.forEach((p, i) => {
        const col = i % cols
        const row = Math.floor(i / cols)
        const x = gap + col * (cardW + gap)
        const y = gap + row * (cardH + gap)
        const id = addWindow(p, { x, y })
        // fitWindowToMedia centers on the anchor and subtracts 40 from y, so
        // offset the anchor to keep the card roughly in its grid cell.
        void fitWindowToMedia(id, p, x + cardW / 2, y + 40)
      })
      canvasRef.current?.scrollTo({ top: 0 })
    },
    [addLane, addWindow, fitWindowToMedia]
  )

  // Drop onto empty canvas creates a new window at the cursor. clientY is
  // viewport-relative, so we add scrollTop to land in canvas space — the
  // whole point of an infinite canvas is that drops below the fold place
  // windows below the fold.
  const onWorkspaceDrop = (e: DragEvent<HTMLDivElement>): void => {
    if (e.defaultPrevented) return
    const raw = e.dataTransfer.getData('application/x-mega-node')
    if (!raw) return
    e.preventDefault()
    const canvas = canvasRef.current
    const rect = canvas?.getBoundingClientRect()
    const scrollTop = canvas?.scrollTop ?? 0
    // The content layer is CSS-scaled by `scale`, so viewport pixels must be
    // divided by scale to land in the window coordinate (base) space. Offset
    // by roughly half the default window so the drop point lands on the
    // window's center rather than its top-left — matches the "grab" ghost the
    // browser shows during drag.
    const s = scaleRef.current || 1
    const x = rect ? (e.clientX - rect.left) / s - 280 : undefined
    const y = rect ? (e.clientY - rect.top + scrollTop) / s - 40 : undefined
    try {
      const payload = JSON.parse(raw) as PaneAssignment
      const id = addWindow(payload, x != null && y != null ? { x, y } : undefined)
      if (rect) {
        const anchorX = (e.clientX - rect.left) / s
        const anchorY = (e.clientY - rect.top + scrollTop) / s
        void fitWindowToMedia(id, payload, anchorX, anchorY)
      }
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

  const canvasClass = `${styles.canvas} ${presentation ? styles.canvasPresent : ''}`
  const windowClass = `${styles.window} ${presentation ? styles.windowPresent : ''}`

  return (
    <div className={styles.wrap}>
      {!presentation && (
        <div className={styles.toolbar}>
          <button className={styles.btn} onClick={() => addWindow()}>
            + new window
          </button>
          <button
            className={styles.btn}
            onClick={toggleAllVideos}
            title={anyPlaying ? 'Pause every video on the canvas' : 'Play every video on the canvas'}
          >
            {anyPlaying ? '⏸ pause all' : '▶ play all'}
          </button>
          <button
            className={styles.btn}
            onClick={() => void fillRandomLane(false)}
            title="Shuffle random images & videos from your account onto a fresh lane"
          >
            🎲 random
          </button>
          <button
            className={styles.btn}
            onClick={() => void fillRandomLane(true)}
            title="Shuffle your tagged favorites (S+/A+) onto a fresh lane"
          >
            🎲 tagged
          </button>
          <button className={styles.btn} onClick={() => void enterPresentation()}>
            present · fullscreen
          </button>

          <div className={styles.lanes}>
            <button
              className={styles.laneArrow}
              onClick={prevLane}
              title="previous lane (←)"
              disabled={lanes.length < 2}
            >
              ‹
            </button>
            <div className={styles.laneDots}>
              {lanes.map((_, i) => (
                <button
                  key={i}
                  className={`${styles.laneDot} ${i === activeLane ? styles.laneDotActive : ''}`}
                  onClick={() => switchLane(i)}
                  title={`lane ${i + 1}`}
                  aria-label={`switch to lane ${i + 1}`}
                />
              ))}
            </div>
            <button
              className={styles.laneArrow}
              onClick={nextLane}
              title="next lane (→)"
              disabled={lanes.length < 2}
            >
              ›
            </button>
            <span className={styles.laneLabel}>
              lane {activeLane + 1}/{lanes.length}
            </span>
            <button className={styles.laneAdd} onClick={addLane} title="new empty lane">
              + lane
            </button>
            <button
              className={styles.laneDelete}
              onClick={deleteActiveLane}
              title="delete this lane"
              aria-label="delete this lane"
            >
              🗑
            </button>
          </div>

          <span className={styles.hint}>
            drag to move · ←/→ switch lanes · drop files anywhere
          </span>
          <button
            className={`${styles.btn} ${styles.btnDanger}`}
            onClick={resetCanvas}
            title="Close all windows on this lane and start fresh"
          >
            reset canvas
          </button>
        </div>
      )}
      <div
        ref={canvasRef}
        className={canvasClass}
        onDrop={onWorkspaceDrop}
        onDragOver={onWorkspaceDragOver}
      >
        {presentation && (
          <button
            className={styles.exitPill}
            onClick={() => void exitPresentation()}
            title="exit presentation mode (Esc)"
          >
            exit
          </button>
        )}

        <div className={styles.sizer} style={{ height: contentHeight * scale }}>
        <div
          ref={scalerRef}
          className={styles.content}
          style={{
            width: base,
            height: contentHeight,
            transform: `scale(${scale})`,
            transformOrigin: 'top left'
          }}
        >
          {windows.length === 0 && !presentation && (
            <div className={styles.empty} style={{ height: viewportHeight || '100%' }}>
              <p>no windows yet</p>
              <button className={styles.btn} onClick={() => addWindow()}>
                create first window
              </button>
            </div>
          )}

          {windows.map((w) => {
            const pos =
              activeDrag?.id === w.id
                ? { x: activeDrag.x, y: activeDrag.y }
                : { x: w.x, y: w.y }
            return (
              <Rnd
                key={w.id}
                size={{ width: w.width, height: w.height }}
                position={pos}
                scale={scale}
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
                  const others: Rect[] = windows
                    .filter((o) => o.id !== w.id)
                    .map((o) => ({ x: o.x, y: o.y, width: o.width, height: o.height }))
                  const snapped = computeDragSnap(
                    { width: w.width, height: w.height },
                    d.x,
                    d.y,
                    others,
                    el.clientWidth
                  )
                  setActiveDrag({ id: w.id, x: snapped.x, y: snapped.y })
                }}
                onDragStop={(_e, d) => {
                  const el = scalerRef.current
                  let finalX = d.x
                  let finalY = d.y
                  if (el) {
                    const others: Rect[] = windows
                      .filter((o) => o.id !== w.id)
                      .map((o) => ({ x: o.x, y: o.y, width: o.width, height: o.height }))
                    const snapped = computeDragSnap(
                      { width: w.width, height: w.height },
                      d.x,
                      d.y,
                      others,
                      el.clientWidth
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
                    const others: Rect[] = windows
                      .filter((o) => o.id !== w.id)
                      .map((o) => ({ x: o.x, y: o.y, width: o.width, height: o.height }))
                    finalRect = computeResizeSnap(dir, rect, others, el.clientWidth)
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
                    <div className={`${styles.header} ${DRAG_HANDLE_CLASS}`}>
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
                      loopA={w.loopA ?? null}
                      loopB={w.loopB ?? null}
                      onLoopChange={(patch) => updateWindow(w.id, patch)}
                    />
                  </div>
                </div>
              </Rnd>
            )
          })}
        </div>
        </div>
      </div>
    </div>
  )
}
