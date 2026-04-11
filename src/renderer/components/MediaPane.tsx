import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react'
import type { PaneAssignment } from '@shared/types'
import styles from './MediaPane.module.css'

interface Props {
  assignment?: PaneAssignment
  onAssign: (assignment: PaneAssignment) => void
}

// A single window body. Resolves a stream URL from the main process and
// renders <video>, <img>, or <audio> depending on MIME kind. Also accepts
// HTML5 drops from the sidebar to (re)assign content.

export default function MediaPane({ assignment, onAssign }: Props): JSX.Element {
  const [url, setUrl] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [dragOver, setDragOver] = useState(false)
  const videoRef = useRef<HTMLVideoElement>(null)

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

  const onFullscreen = (): void => {
    const el = videoRef.current
    if (el?.requestFullscreen) void el.requestFullscreen()
  }

  return (
    <div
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
          controls
          loop
          playsInline
          preload="metadata"
          onError={() => setError('video element failed to load')}
        >
          <track kind="captions" />
        </video>
      )}

      {assignment && !error && url && assignment.mediaKind === 'image' && (
        <img
          className={styles.media}
          src={url}
          alt={assignment.name}
          draggable={false}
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

      {assignment && assignment.mediaKind === 'video' && (
        <div className={styles.controls}>
          <button className={styles.iconBtn} onClick={onFullscreen} title="fullscreen">
            ⛶
          </button>
        </div>
      )}
    </div>
  )
}
