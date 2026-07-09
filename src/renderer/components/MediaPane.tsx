import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type PointerEvent as ReactPointerEvent
} from 'react'
import type { PaneAssignment } from '@shared/types'
import VideoControls from './VideoControls'
import styles from './MediaPane.module.css'

interface Props {
  assignment?: PaneAssignment
  onAssign: (assignment: PaneAssignment) => void
  // Loop points live in the window descriptor (in the store) so they
  // survive layout save/load and reflect through this pane on hydrate.
  loopA: number | null
  loopB: number | null
  onLoopChange: (patch: { loopA?: number | null; loopB?: number | null }) => void
}

// A single window body. Resolves a stream URL from the main process and
// renders <video>, <img>, or <audio> depending on MIME kind. Also accepts
// HTML5 drops from the sidebar to (re)assign content.

// Image zoom limits. 1 = exactly fits the window (object-fit contain);
// scrolling below this would just shrink the image inside its letterbox,
// which isn't useful, so we clamp. 20× is enough to read any pixel detail.
const ZOOM_MIN = 1
const ZOOM_MAX = 20
// Exponential wheel response — delta * ZOOM_STEP is the e^x factor, so
// each notch scales by ~1.18× and a fast flick covers a wide range.
const ZOOM_STEP = 0.0015

interface Transform {
  scale: number
  tx: number
  ty: number
}

const IDENTITY: Transform = { scale: 1, tx: 0, ty: 0 }

// Wraps an <img> with wheel-to-zoom, drag-to-pan, double-click-to-reset.
// Zoom is anchored on the cursor (the image point under the cursor before
// the wheel event stays under it after), which makes "hunt for detail"
// feel natural — scroll toward what you want to see and it comes to you.
//
// Pan is only active when scale > 1; at scale 1 the image fits perfectly
// and there's nothing to pan to, so we return a zoom-in cursor instead of
// a grab cursor to advertise that the drag gesture isn't useful.
//
// Wheel handling has to be a native listener, not React's onWheel, because
// React attaches wheel listeners as passive since v17 and preventDefault()
// is silently ignored on passive listeners. Without preventDefault the
// browser would try to scroll the parent container on every wheel tick.
function ZoomableImage({
  src,
  alt,
  onError
}: {
  src: string
  alt: string
  onError: () => void
}): JSX.Element {
  const wrapRef = useRef<HTMLDivElement>(null)
  const [transform, setTransform] = useState<Transform>(IDENTITY)
  // Mirror transform into a ref so the native wheel listener below can read
  // the latest values without being re-subscribed on every state change.
  const transformRef = useRef(transform)
  transformRef.current = transform

  // Active-pan bookkeeping. Kept in a ref so pointer moves don't trigger
  // re-renders of the listener registration.
  const panRef = useRef<{
    startX: number
    startY: number
    baseTx: number
    baseTy: number
    pointerId: number
  } | null>(null)

  // Reset zoom when the underlying image changes (new file assigned).
  useEffect(() => {
    setTransform(IDENTITY)
  }, [src])

  // Native wheel listener — see comment above on why this can't be onWheel.
  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault()
      const rect = el.getBoundingClientRect()
      const cx = e.clientX - rect.left
      const cy = e.clientY - rect.top
      const factor = Math.exp(-e.deltaY * ZOOM_STEP)
      const current = transformRef.current
      const next = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, current.scale * factor))
      if (next === current.scale) return
      // At exactly 1× there's no translate to preserve — the image fits
      // the viewport flush, so force the identity transform.
      if (next === 1) {
        setTransform(IDENTITY)
        return
      }
      // Zoom-to-cursor math: keep the image point under the cursor fixed.
      //   cursor == imgPoint * scale + translate
      //   imgPoint == (cursor - translate) / scale
      //   newTranslate = cursor - imgPoint * newScale
      const ratio = next / current.scale
      setTransform({
        scale: next,
        tx: cx - (cx - current.tx) * ratio,
        ty: cy - (cy - current.ty) * ratio
      })
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [])

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    // Only left button, and only when there's actually something to pan to.
    if (e.button !== 0) return
    if (transformRef.current.scale <= 1) return
    e.currentTarget.setPointerCapture(e.pointerId)
    panRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      baseTx: transformRef.current.tx,
      baseTy: transformRef.current.ty,
      pointerId: e.pointerId
    }
  }

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const p = panRef.current
    if (!p) return
    setTransform((t) => ({
      ...t,
      tx: p.baseTx + (e.clientX - p.startX),
      ty: p.baseTy + (e.clientY - p.startY)
    }))
  }

  const endPan = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const p = panRef.current
    if (!p) return
    try {
      e.currentTarget.releasePointerCapture(p.pointerId)
    } catch {
      /* already released */
    }
    panRef.current = null
  }

  const onDoubleClick = (): void => {
    setTransform(IDENTITY)
  }

  const zoomed = transform.scale > 1
  const cursor = zoomed ? (panRef.current ? 'grabbing' : 'grab') : 'zoom-in'

  return (
    <div
      ref={wrapRef}
      className={styles.zoomWrap}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endPan}
      onPointerCancel={endPan}
      onDoubleClick={onDoubleClick}
      style={{ cursor }}
    >
      <img
        className={styles.zoomImg}
        src={src}
        alt={alt}
        draggable={false}
        onError={onError}
        style={{
          transform: `translate(${transform.tx}px, ${transform.ty}px) scale(${transform.scale})`
        }}
      />
      {zoomed && (
        <div className={styles.zoomBadge}>{Math.round(transform.scale * 100)}%</div>
      )}
    </div>
  )
}

export default function MediaPane({
  assignment,
  onAssign,
  loopA,
  loopB,
  onLoopChange
}: Props): JSX.Element {
  const [url, setUrl] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [dragOver, setDragOver] = useState(false)
  const videoRef = useRef<HTMLVideoElement>(null)
  const paneRef = useRef<HTMLDivElement>(null)

  // Loop enforcement: when currentTime crosses the upper bound, seek back to
  // the lower. timeupdate fires ~4×/sec in Chromium, which gives up to a
  // ~250 ms overshoot — acceptable for an A/B looper and cheaper than a
  // rAF poll. Normalize with min/max so the user can tap B before A.
  //
  // Resume after the loop-back seek: with an A/B loop active the native
  // `loop` attribute is off, so a B point at/near the end of the clip lets
  // the element reach 'ended' and pause — a bare currentTime seek would
  // leave it sitting paused at A forever. 'ended' is handled explicitly for
  // the same reason: it can fire without a final timeupdate crossing hi.
  useEffect(() => {
    const el = videoRef.current
    if (!el || loopA == null || loopB == null) return
    const lo = Math.min(loopA, loopB)
    const hi = Math.max(loopA, loopB)
    const loopBack = (resume: boolean): void => {
      el.currentTime = lo
      if (resume && el.paused) void el.play().catch(() => {})
    }
    const onTimeUpdate = (): void => {
      // Scrubbing past B while deliberately paused snaps back without
      // force-playing; a playing or just-ended video resumes.
      if (el.currentTime >= hi) loopBack(!el.paused || el.ended)
    }
    const onEnded = (): void => loopBack(true)
    el.addEventListener('timeupdate', onTimeUpdate)
    el.addEventListener('ended', onEnded)
    return () => {
      el.removeEventListener('timeupdate', onTimeUpdate)
      el.removeEventListener('ended', onEnded)
    }
  }, [loopA, loopB, url])

  const setA = (): void => {
    const el = videoRef.current
    if (el) onLoopChange({ loopA: el.currentTime })
  }
  const setB = (): void => {
    const el = videoRef.current
    if (el) onLoopChange({ loopB: el.currentTime })
  }
  const clearLoop = (): void => {
    onLoopChange({ loopA: null, loopB: null })
  }
  const setLoopA = (t: number): void => onLoopChange({ loopA: t })
  const setLoopB = (t: number): void => onLoopChange({ loopB: t })
  const loopActive = loopA !== null && loopB !== null

  // Resolve the stream URL whenever the assignment changes.
  useEffect(() => {
    let cancelled = false
    setError(null)
    setUrl(null)
    if (!assignment) return
    window.api.mega
      .getStreamUrl(assignment.megaNodeId)
      .then((resolvedUrl) => {
        if (!cancelled) setUrl(resolvedUrl)
      })
      .catch((err) => {
        if (!cancelled) setError(String(err))
      })
    return () => {
      cancelled = true
    }
  }, [assignment])

  const onDrop = useCallback(
    (e: DragEvent<HTMLDivElement>) => {
      e.preventDefault()
      e.stopPropagation()
      setDragOver(false)
      const raw = e.dataTransfer.getData('application/x-mega-node')
      if (!raw) return
      try {
        const payload = JSON.parse(raw) as PaneAssignment
        onAssign(payload)
      } catch (err) {
        window.api.log.error('pane drop: bad payload', { err: String(err) })
      }
    },
    [onAssign]
  )

  const onDragOver = (e: DragEvent<HTMLDivElement>): void => {
    if (e.dataTransfer.types.includes('application/x-mega-node')) {
      e.preventDefault()
      e.stopPropagation()
      e.dataTransfer.dropEffect = 'copy'
      if (!dragOver) setDragOver(true)
    }
  }

  const onDragLeave = (): void => setDragOver(false)

  // Fullscreen the pane, not the video — so our custom VideoControls bar
  // remains visible (the native video element's fullscreen hides overlays).
  const onFullscreen = (): void => {
    const el = paneRef.current
    if (el?.requestFullscreen) void el.requestFullscreen()
  }

  return (
    <div
      ref={paneRef}
      className={`${styles.pane} ${dragOver ? styles.dragOver : ''}`}
      onDrop={onDrop}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
    >
      {!assignment && (
        <div className={styles.empty}>
          <div className={styles.emptyHint}>drop a file here</div>
        </div>
      )}

      {assignment && error && (
        <div className={styles.error}>
          <div>{error}</div>
        </div>
      )}

      {assignment && !error && url && assignment.mediaKind === 'video' && (
        <video
          ref={videoRef}
          className={styles.media}
          src={url}
          loop={!loopActive}
          playsInline
          preload="metadata"
          onClick={() => {
            const v = videoRef.current
            if (!v) return
            if (v.paused) void v.play().catch(() => {})
            else v.pause()
          }}
          onError={() => setError('video element failed to load')}
        >
          <track kind="captions" />
        </video>
      )}

      {assignment && !error && url && assignment.mediaKind === 'image' && (
        <ZoomableImage
          src={url}
          alt={assignment.name}
          onError={() => setError('image failed to load')}
        />
      )}

      {assignment && !error && url && assignment.mediaKind === 'audio' && (
        <div className={styles.audioWrap}>
          <div className={styles.audioTitle}>{assignment.name}</div>
          <audio
            className={styles.audio}
            src={url}
            controls
            preload="metadata"
            onError={() => setError('audio failed to load')}
          />
        </div>
      )}

      {assignment && !error && url && assignment.mediaKind === 'other' && (
        <div className={styles.error}>
          <div>unsupported file type</div>
        </div>
      )}

      {assignment && !error && !url && <div className={styles.loading}>preparing stream...</div>}

      {assignment && !error && url && assignment.mediaKind === 'video' && (
        <VideoControls
          videoRef={videoRef}
          loopA={loopA}
          loopB={loopB}
          onQuickSetA={setA}
          onQuickSetB={setB}
          onClearLoop={clearLoop}
          onSetLoopA={setLoopA}
          onSetLoopB={setLoopB}
          onFullscreen={onFullscreen}
        />
      )}
    </div>
  )
}
