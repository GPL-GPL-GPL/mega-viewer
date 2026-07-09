import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import type { FolderEntry, MediaUrls } from '@shared/types'
import styles from './FilePreviewCard.module.css'

// Floating hover preview for file tree rows. Rendered through a body portal
// so it escapes the sidebar's overflow:hidden and renders above everything.
//
// Load strategy — cheapest pixels first, upgrading in place:
//   1. thumb   — Mega's server-side ~120px JPEG, a few KB, shows instantly
//   2. preview — Mega's server-side ~1000px JPEG, swapped in when decoded
//   3. stream  — full file, only when the node has no server attributes
//                (uploads from clients that never generated them). Images
//                load whole; videos fetch just the moov atom + a keyframe
//                via preload="metadata".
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
  urls: MediaUrls | null
  loading: boolean
  error: string | null
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

// Thumb shown immediately with the preview decoding invisibly on top;
// opacity flips once the browser has real pixels, so there's never a
// flash of empty stage between the two.
function UpgradingImage({ thumb, full, alt }: { thumb: string | null; full: string | null; alt: string }): JSX.Element {
  const [fullReady, setFullReady] = useState(false)

  // New file under the cursor — drop the previous file's decoded state.
  useEffect(() => {
    setFullReady(false)
  }, [full])

  if (!thumb && !full) return <div className={styles.message}>no preview</div>
  return (
    <div className={styles.upgradeStack}>
      {thumb && (
        <img className={styles.media} src={thumb} alt={alt} draggable={false} />
      )}
      {full && (
        <img
          className={`${styles.media} ${styles.upgradeTop} ${fullReady ? styles.upgradeVisible : ''}`}
          src={full}
          alt={alt}
          draggable={false}
          onLoad={() => setFullReady(true)}
        />
      )}
    </div>
  )
}

export default function FilePreviewCard({ anchor, urls, loading, error }: Props): JSX.Element {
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
    if (!urls || loading) return <div className={styles.message}>loading preview...</div>
    const hasAttrs = Boolean(urls.thumb || urls.preview)
    if (entry.mediaKind === 'image') {
      // With server attributes: thumb now, preview when decoded. Without:
      // the full stream is the only pixel source there is.
      return (
        <UpgradingImage
          thumb={urls.thumb}
          full={urls.preview ?? (urls.thumb ? null : urls.stream)}
          alt={entry.name}
        />
      )
    }
    if (entry.mediaKind === 'video') {
      // Server attributes make video hovers pure image work — no decoder,
      // no byte-range probing, just one or two small JPEGs.
      if (hasAttrs) {
        return <UpgradingImage thumb={urls.thumb} full={urls.preview} alt={entry.name} />
      }
      // Seek to 0.1s on loadedmetadata: preload=metadata alone fetches the
      // moov atom but never paints a frame, so the <video> shows as a black
      // rectangle. Seeking forces the browser to decode the keyframe at that
      // timestamp and display it as a still — essentially a self-generated
      // poster, no extra bytes beyond what's already fetched.
      return (
        <video
          className={styles.media}
          src={urls.stream}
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
