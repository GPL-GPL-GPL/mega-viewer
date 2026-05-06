import { app } from 'electron'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { FileTag, TagMap } from '@shared/types'
import { getLogger, logError } from './logger'

// TagStore persists a flat Map<nodeId, tag> to userData/tags.json. The
// file is tiny (one row per tagged file), so we read it once into memory
// and write the whole object on every change — no need for a database or
// append-log. If the write fails we keep the in-memory state so the user
// doesn't lose their tags within the session.

export class TagStore {
  private readonly path: string
  private map: TagMap = {}
  private loaded = false

  constructor() {
    this.path = join(app.getPath('userData'), 'tags.json')
  }

  private ensureLoaded(): void {
    if (this.loaded) return
    this.loaded = true
    if (!existsSync(this.path)) return
    try {
      const raw = readFileSync(this.path, 'utf-8')
      const parsed = JSON.parse(raw) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        // Defensive: validate each entry so a manually-edited file with a
        // bad value can't poison the map.
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof k === 'string' && (v === 'S+' || v === 'A+')) {
            this.map[k] = v
          }
        }
        getLogger().info({ count: Object.keys(this.map).length }, 'tag-store: loaded')
      }
    } catch (err) {
      logError('tag-store: load failed — starting empty', err)
    }
  }

  list(): TagMap {
    this.ensureLoaded()
    return { ...this.map }
  }

  set(nodeId: string, tag: FileTag | null): void {
    this.ensureLoaded()
    if (tag === null) {
      if (!(nodeId in this.map)) return
      delete this.map[nodeId]
    } else {
      if (this.map[nodeId] === tag) return
      this.map[nodeId] = tag
    }
    try {
      writeFileSync(this.path, JSON.stringify(this.map, null, 2))
    } catch (err) {
      logError('tag-store: write failed', err, { nodeId, tag })
    }
  }
}

let instance: TagStore | null = null
export function getTagStore(): TagStore {
  if (!instance) instance = new TagStore()
  return instance
}
