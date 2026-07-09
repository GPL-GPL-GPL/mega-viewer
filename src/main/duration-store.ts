import { app } from 'electron'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getLogger, logError } from './logger'

// DurationStore persists a flat Map<nodeId, durationSeconds> to
// userData/durations.json. Mirrors tag-store but with two differences:
//
//   1. Only successful probes are persisted. A failed probe (corrupt
//      header, network blip) does NOT write a sentinel — that would
//      lock the file out of being re-tried in a future session.
//
//   2. Writes are debounced. A duration sort can fire dozens of probes
//      per second; writing the full JSON on every one would be wasteful
//      relative to writing it once 300 ms after the last change.

export type DurationMap = Record<string, number>

export class DurationStore {
  private readonly path: string
  private map: DurationMap = {}
  private loaded = false
  private writeTimer: NodeJS.Timeout | null = null

  constructor() {
    this.path = join(app.getPath('userData'), 'durations.json')
  }

  private ensureLoaded(): void {
    if (this.loaded) return
    this.loaded = true
    if (!existsSync(this.path)) return
    try {
      const raw = readFileSync(this.path, 'utf-8')
      const parsed = JSON.parse(raw) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof k === 'string' && typeof v === 'number' && isFinite(v) && v > 0) {
            this.map[k] = v
          }
        }
        getLogger().info({ count: Object.keys(this.map).length }, 'duration-store: loaded')
      }
    } catch (err) {
      logError('duration-store: load failed — starting empty', err)
    }
  }

  list(): DurationMap {
    this.ensureLoaded()
    return { ...this.map }
  }

  set(nodeId: string, duration: number): void {
    this.ensureLoaded()
    if (!isFinite(duration) || duration <= 0) return
    if (this.map[nodeId] === duration) return
    this.map[nodeId] = duration
    this.scheduleWrite()
  }

  private scheduleWrite(): void {
    if (this.writeTimer) return
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null
      try {
        // Stringify without indentation — this file isn't meant for human
        // editing and a 10k-video drive would otherwise burn space on whitespace.
        writeFileSync(this.path, JSON.stringify(this.map))
      } catch (err) {
        logError('duration-store: write failed', err)
      }
    }, 300)
  }
}

let instance: DurationStore | null = null
export function getDurationStore(): DurationStore {
  if (!instance) instance = new DurationStore()
  return instance
}
