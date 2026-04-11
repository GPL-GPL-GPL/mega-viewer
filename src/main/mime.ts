import type { MediaKind } from '@shared/types'

// Minimal extension -> MIME + kind map covering the v1 supported set:
// MP4/WebM video, JPG/PNG/GIF/WEBP images, MP3/M4A/WAV audio.
// Anything else is reported as 'other' so the UI can gate accordingly.

const TABLE: Record<string, { mime: string; kind: MediaKind }> = {
  mp4: { mime: 'video/mp4', kind: 'video' },
  m4v: { mime: 'video/mp4', kind: 'video' },
  webm: { mime: 'video/webm', kind: 'video' },
  ogv: { mime: 'video/ogg', kind: 'video' },
  mov: { mime: 'video/quicktime', kind: 'video' },

  jpg: { mime: 'image/jpeg', kind: 'image' },
  jpeg: { mime: 'image/jpeg', kind: 'image' },
  png: { mime: 'image/png', kind: 'image' },
  gif: { mime: 'image/gif', kind: 'image' },
  webp: { mime: 'image/webp', kind: 'image' },
  bmp: { mime: 'image/bmp', kind: 'image' },
  avif: { mime: 'image/avif', kind: 'image' },

  mp3: { mime: 'audio/mpeg', kind: 'audio' },
  m4a: { mime: 'audio/mp4', kind: 'audio' },
  wav: { mime: 'audio/wav', kind: 'audio' },
  flac: { mime: 'audio/flac', kind: 'audio' },
  ogg: { mime: 'audio/ogg', kind: 'audio' },
  opus: { mime: 'audio/ogg', kind: 'audio' }
}

export function inspectFilename(name: string): { mime: string; kind: MediaKind } {
  const dot = name.lastIndexOf('.')
  if (dot === -1) return { mime: 'application/octet-stream', kind: 'other' }
  const ext = name.slice(dot + 1).toLowerCase()
  return TABLE[ext] ?? { mime: 'application/octet-stream', kind: 'other' }
}
