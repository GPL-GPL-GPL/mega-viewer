import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject
} from 'react'
import styles from './VideoControls.module.css'

interface Props {
  videoRef: RefObject<HTMLVideoElement>
  loopA: number | null
  loopB: number | null
  onQuickSetA: () => void
  onQuickSetB: () => void
  onClearLoop: () => void
  onSetLoopA: (t: number) => void
  onSetLoopB: (t: number) => void
  onFullscreen: () => void
}

function formatTime(s: number): string {
  if (!isFinite(s) || s < 0) s = 0
  const m = Math.floor(s / 60)
  const sec = Math.floor(s % 60)
  const tenths = Math.floor((s - Math.floor(s)) * 10)
  return `${m}:${sec.toString().padStart(2, '0')}.${tenths}`
}

type Drag = 'A' | 'B' | 'scrub' | null
const MIN_LOOP = 0.1

export default function VideoControls({
  videoRef,
  loopA,
  loopB,
  onQuickSetA,
  onQuickSetB,
  onClearLoop,
  onSetLoopA,
  onSetLoopB,
  onFullscreen
}: Props): JSX.Element {
  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [playing, setPlaying] = useState(false)
  const trackRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<Drag>(null)

  // Mirror video state into React so the custom UI can render against it.
  // timeupdate fires ~4×/sec in Chromium — good enough for the cursor; a
  // rAF loop would only matter for sub-frame visual smoothness.
  useEffect(() => {
    const v = videoRef.current
    if (!v) return
    const onTime = (): void => setCurrentTime(v.currentTime)
    const onMeta = (): void => setDuration(isFinite(v.duration) ? v.duration : 0)
    const onPlay = (): void => setPlaying(true)
    const onPause = (): void => setPlaying(false)
    v.addEventListener('timeupdate', onTime)
    v.addEventListener('loadedmetadata', onMeta)
    v.addEventListener('durationchange', onMeta)
    v.addEventListener('play', onPlay)
    v.addEventListener('pause', onPause)
    setCurrentTime(v.currentTime)
    setDuration(isFinite(v.duration) ? v.duration : 0)
    setPlaying(!v.paused)
    return () => {
      v.removeEventListener('timeupdate', onTime)
      v.removeEventListener('loadedmetadata', onMeta)
      v.removeEventListener('durationchange', onMeta)
      v.removeEventListener('play', onPlay)
      v.removeEventListener('pause', onPause)
    }
  }, [videoRef])

  const pctOf = (t: number): number => (duration > 0 ? (t / duration) * 100 : 0)

  const timeFromPointerX = (clientX: number): number => {
    const el = trackRef.current
    if (!el || duration <= 0) return 0
    const rect = el.getBoundingClientRect()
    const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width))
    return frac * duration
  }

  const togglePlay = useCallback((): void => {
    const v = videoRef.current
    if (!v) return
    if (v.paused) void v.play().catch(() => {})
    else v.pause()
  }, [videoRef])

  const beginHandleDrag =
    (which: 'A' | 'B') =>
    (e: ReactPointerEvent<HTMLDivElement>): void => {
      // Stop propagation so the track's scrub handler doesn't also seek.
      e.stopPropagation()
      e.currentTarget.setPointerCapture(e.pointerId)
      dragRef.current = which
    }

  const onTrackPointerDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    e.currentTarget.setPointerCapture(e.pointerId)
    const t = timeFromPointerX(e.clientX)
    const v = videoRef.current
    if (v) v.currentTime = t
    dragRef.current = 'scrub'
  }

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const d = dragRef.current
    if (!d) return
    const t = timeFromPointerX(e.clientX)
    if (d === 'A') {
      // A can't cross B; leave at least MIN_LOOP between them so the loop
      // isn't zero-length (which would cause a seek storm).
      const maxA = loopB != null ? loopB - MIN_LOOP : duration
      onSetLoopA(Math.max(0, Math.min(maxA, t)))
    } else if (d === 'B') {
      const minB = loopA != null ? loopA + MIN_LOOP : 0
      onSetLoopB(Math.max(minB, Math.min(duration, t)))
    } else if (d === 'scrub') {
      const v = videoRef.current
      if (v) v.currentTime = t
    }
  }

  const endDrag = (e: ReactPointerEvent<HTMLDivElement>): void => {
    if (!dragRef.current) return
    try {
      e.currentTarget.releasePointerCapture(e.pointerId)
    } catch {
      /* already released */
    }
    dragRef.current = null
  }

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (e.key === ' ' || e.code === 'Space') {
      e.preventDefault()
      togglePlay()
    }
  }

  const cursorPct = pctOf(currentTime)
  const aPct = loopA != null ? pctOf(loopA) : null
  const bPct = loopB != null ? pctOf(loopB) : null
  const loopPresent = aPct != null && bPct != null
  const loopLeft = loopPresent ? Math.min(aPct!, bPct!) : 0
  const loopWidth = loopPresent ? Math.abs(bPct! - aPct!) : 0

  return (
    <div className={styles.controls} onKeyDown={onKeyDown} tabIndex={0}>
      <button
        className={styles.iconBtn}
        onClick={togglePlay}
        title={playing ? 'Pause' : 'Play'}
      >
        {playing ? '⏸' : '▶'}
      </button>
      <div
        ref={trackRef}
        className={styles.track}
        onPointerDown={onTrackPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        <div className={styles.progress} style={{ width: `${cursorPct}%` }} />
        {loopPresent && (
          <div
            className={styles.loopRange}
            style={{ left: `${loopLeft}%`, width: `${loopWidth}%` }}
          />
        )}
        {aPct != null && (
          <div
            className={`${styles.handle} ${styles.handleA}`}
            style={{ left: `${aPct}%` }}
            onPointerDown={beginHandleDrag('A')}
            onPointerMove={onPointerMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            title={`A: ${formatTime(loopA!)}`}
          />
        )}
        {bPct != null && (
          <div
            className={`${styles.handle} ${styles.handleB}`}
            style={{ left: `${bPct}%` }}
            onPointerDown={beginHandleDrag('B')}
            onPointerMove={onPointerMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
            title={`B: ${formatTime(loopB!)}`}
          />
        )}
        <div className={styles.cursor} style={{ left: `${cursorPct}%` }} />
      </div>
      <span className={styles.time}>
        {formatTime(currentTime)} / {formatTime(duration)}
      </span>
      <div className={styles.buttons}>
        <button
          className={styles.iconBtn}
          onClick={onQuickSetA}
          title="Set loop start (A) at current time"
        >
          A
        </button>
        <button
          className={styles.iconBtn}
          onClick={onQuickSetB}
          title="Set loop end (B) at current time"
        >
          B
        </button>
        {(loopA != null || loopB != null) && (
          <button
            className={styles.iconBtn}
            onClick={onClearLoop}
            title="Clear loop"
          >
            ×
          </button>
        )}
        <button
          className={styles.iconBtn}
          onClick={onFullscreen}
          title="Fullscreen"
        >
          ⛶
        </button>
      </div>
    </div>
  )
}
