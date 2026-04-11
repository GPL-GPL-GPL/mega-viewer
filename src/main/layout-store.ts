import { app } from 'electron'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import type { Layout } from '@shared/types'
import { getLogger, logError } from './logger'

// LayoutStore persists named layout presets as JSON under userData/layouts/.
// A special "last-session.json" file is written on close and restored on
// launch so the workspace feels continuous.

function sanitizeName(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._ -]/g, '_').slice(0, 64) || 'untitled'
}

export class LayoutStore {
  private readonly dir: string
  private readonly lastSessionPath: string

  constructor() {
    this.dir = join(app.getPath('userData'), 'layouts')
    this.lastSessionPath = join(app.getPath('userData'), 'last-session.json')
    if (!existsSync(this.dir)) mkdirSync(this.dir, { recursive: true })
  }

  list(): string[] {
    try {
      return readdirSync(this.dir)
        .filter((f) => f.endsWith('.json'))
        .map((f) => f.replace(/\.json$/, ''))
        .sort((a, b) => a.localeCompare(b))
    } catch (err) {
      logError('layout-store: list failed', err)
      return []
    }
  }

  load(name: string): Layout | null {
    try {
      const path = join(this.dir, `${sanitizeName(name)}.json`)
      if (!existsSync(path)) return null
      return JSON.parse(readFileSync(path, 'utf-8')) as Layout
    } catch (err) {
      logError('layout-store: load failed', err, { name })
      return null
    }
  }

  save(name: string, layout: Layout): void {
    try {
      const safe = sanitizeName(name)
      const payload: Layout = { ...layout, name: safe, savedAt: Date.now() }
      writeFileSync(join(this.dir, `${safe}.json`), JSON.stringify(payload, null, 2))
      getLogger().info({ name: safe }, 'layout-store: saved')
    } catch (err) {
      logError('layout-store: save failed', err, { name })
      throw err
    }
  }

  delete(name: string): void {
    try {
      const path = join(this.dir, `${sanitizeName(name)}.json`)
      if (existsSync(path)) unlinkSync(path)
      getLogger().info({ name }, 'layout-store: deleted')
    } catch (err) {
      logError('layout-store: delete failed', err, { name })
    }
  }

  loadLastSession(): Layout | null {
    try {
      if (!existsSync(this.lastSessionPath)) return null
      return JSON.parse(readFileSync(this.lastSessionPath, 'utf-8')) as Layout
    } catch (err) {
      logError('layout-store: loadLastSession failed', err)
      return null
    }
  }

  saveLastSession(layout: Layout): void {
    try {
      writeFileSync(this.lastSessionPath, JSON.stringify(layout, null, 2))
    } catch (err) {
      logError('layout-store: saveLastSession failed', err)
    }
  }
}

let instance: LayoutStore | null = null
export function getLayoutStore(): LayoutStore {
  if (!instance) instance = new LayoutStore()
  return instance
}
