import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import type { FolderEntry } from '@shared/types'
import styles from './FilePreviewCard.module.css'

// Floating hover preview for file tree rows. Rendered through a body portal
// so it escapes the sidebar's overflow:hidden and renders above everything.
//
// The card loads the media via the existing stream proxy:
//   - images: <img src={streamUrl}>  — browser decodes in place and caches
//   - videos: <video preload="metadata" muted> — browser pulls only the moov
//             atom + first keyframe, so even a 4GB movie shows a poster in
//             a few hundred KB rather than a full download
//   - audio:  just metadata, no actual playback
//
// Positioning: anchored to the right edge of the row at `anchor.top`, clamped
// to the viewport so the card never runs off-screen vertically.

const CARD_WIDTH = 320
const CARD_HEIGHT = 280
const ANCHOR_GAP = 12
const VIEWPORT_MARGIN = 8

export interface PreviewAnchor {
  entry: FolderEntry
  rowRight: number
  rowTop: number
}

interface Props {
  anchor: PreviewAnchor
  streamUrl: string | null
  loading: boolean
  error: string | null
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

export default function FilePreviewCard({ anchor, streamUrl, loading, error }: Props): JSX.Element {
  const [position, setPosition] = useState<{ left: number; top: number }>(() => ({
    left: anchor.rowRight + ANCHOR_GAP,
    top: anchor.rowTop
  }))

  // Clamp vertically inside the viewport. Horizontal flip (to the left of the
  // row) kicks in if we'd otherwise run off the right edge — unlikely since
  // the sidebar is on the left, but handled for small windows.
  useEffect(() => {
    const vpW = window.innerWidth
    const vpH = window.innerHeight
    let left = anchor.rowRight + ANCHOR_GAP
    if (left + CARD_WIDTH + VIEWPORT_MARGIN > vpW) {
      left = Math.max(VIEWPORT_MARGIN, anchor.rowRight - CARD_WIDTH - ANCHOR_GAP)
    }
    let top = anchor.rowTop
    if (top + CARD_HEIGHT + VIEWPORT_MARGIN > vpH) {
      top = Math.max(VIEWPORT_MARGIN, vpH - CARD_HEIGHT - VIEWPORT_MARGIN)
    }
    setPosition({ left, top })
  }, [anchor])

  const { entry } = anchor

  const body = ((): JSX.Element => {
    if (error) return <div className={styles.message}>preview unavailable: {error}</div>
    if (!streamUrl || loading) return <div className={styles.message}>loading preview...</div>
    if (entry.mediaKind === 'image') {
      return (
        <img
          className={styles.media}
          src={streamUrl}
          alt={entry.name}
          draggable={false}
        />
      )
    }
    if (entry.mediaKind === 'video') {
      // Seek to 0.1s on loadedmetadata: preload=metadata alone fetches the
      // moov atom but never paints a frame, so the <video> shows as a black
      // rectangle. Seeking forces the browser to decode the keyframe at that
      // timestamp and display it as a still — essentially a self-generated
      // poster, no extra bytes beyond what's already fetched.
      return (
        <video
          className={styles.media}
          src={streamUrl}
          muted
          preload="metadata"
          playsInline
          onLoadedMetadata={(e) => {
            try {
              e.currentTarget.currentTime = 0.1
            } catch {
              // Some codecs reject tiny seeks before buffering — non-fatal.
            }
          }}
        />
      )
    }
    if (entry.mediaKind === 'audio') {
      return <div className={styles.message}>♪ audio file</div>
    }
    return <div className={styles.message}>no preview</div>
  })()

  return createPortal(
    <div
      className={styles.card}
      style={{
        left: position.left,
        top: position.top,
        width: CARD_WIDTH,
        height: CARD_HEIGHT
      }}
    >
      <div className={styles.stage}>{body}</div>
      <div className={styles.footer}>
        <div className={styles.name} title={entry.name}>
          {entry.name}
        </div>
        <div className={styles.meta}>
          {entry.mediaKind} · {formatSize(entry.size)}
        </div>
      </div>
    </div>,
    document.body
  )
}
