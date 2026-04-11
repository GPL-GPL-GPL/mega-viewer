import PQueue from 'p-queue'
import type { Readable } from 'node:stream'
import { Storage } from 'megajs'
import type { FolderEntry } from '@shared/types'
import { getLogger, logError } from './logger'
import { inspectFilename } from './mime'

// MegaClient wraps megajs so the rest of the app never touches the library
// directly. Every Mega call is throttled through a p-queue because rclone
// reports that Mega throttles/bans accounts that issue rapid bursts of API
// calls (reports of week-long blocks at ~90 rapid calls).

// megajs types are permissive here — the library is plain JS with TS hints.
// We use `any` at the boundary and narrow internally.

interface MegaFileNode {
  nodeId?: string
  name?: string
  size?: number
  directory?: boolean
  children?: MegaFileNode[]
  download: (opts: { start?: number; end?: number }) => Readable
  loadAttributes?: () => Promise<void>
}

interface MegaStorage {
  ready: Promise<void>
  root: MegaFileNode
  email?: string
  close?: () => Promise<void>
  toJSON: () => unknown
  // Fetches (or re-fetches) the file tree from Mega and populates
  // storage.root / storage.files. Called automatically by password login
  // when autoload is on, but must be called manually after fromJSON()
  // because fromJSON explicitly disables autoload/autologin.
  reload: (force?: boolean) => Promise<unknown>
}

export class MegaClient {
  private storage: MegaStorage | null = null
  private email: string | null = null
  // Flat lookup: every node seen during tree walks is indexed by nodeId.
  private nodeIndex = new Map<string, MegaFileNode>()
  // Folder listing cache: nodeId -> { entries, expiresAt }
  private listCache = new Map<string, { entries: FolderEntry[]; expiresAt: number }>()
  private readonly cacheTtlMs = 5 * 60 * 1000 // 5 minutes

  // Serialize API calls. Mega's rate limit is not documented; we enforce
  // 1 concurrency and a 750 ms minimum spacing between list operations.
  // Streams bypass this queue entirely since they reuse an already-open file.
  private queue = new PQueue({
    concurrency: 1,
    interval: 750,
    intervalCap: 1
  })

  isLoggedIn(): boolean {
    return this.storage !== null
  }

  getEmail(): string | null {
    return this.email
  }

  async login(email: string, password: string): Promise<void> {
    getLogger().info({ email }, 'mega: login start')
    const storage = new Storage({
      email,
      password,
      userAgent: 'mega-viewer/0.1'
    }) as unknown as MegaStorage
    await storage.ready
    this.storage = storage
    this.email = email
    this.indexTree(storage.root)
    getLogger().info({ email, nodes: this.nodeIndex.size }, 'mega: login ok')
  }

  async loginWithSession(sessionJson: string, email: string): Promise<void> {
    getLogger().info({ email }, 'mega: session restore start')
    const parsed = JSON.parse(sessionJson)
    // megajs exposes Storage.fromJSON on the class constructor.
    const StorageCtor = Storage as unknown as {
      fromJSON: (json: unknown) => MegaStorage
    }
    const storage = StorageCtor.fromJSON(parsed)
    // Storage.fromJSON only rehydrates credentials/keys — it explicitly
    // disables autoload/autologin, so storage.root is undefined until we
    // fetch the tree ourselves. reload() issues Mega's `a: 'f'` request
    // which populates storage.root, storage.files, and storage.mounts.
    await storage.reload(true)
    this.storage = storage
    this.email = email
    this.indexTree(storage.root)
    if (this.nodeIndex.size === 0) {
      throw new Error('session restore fetched 0 nodes — session likely expired')
    }
    getLogger().info({ email, nodes: this.nodeIndex.size }, 'mega: session restore ok')
  }

  exportSession(): string | null {
    if (!this.storage) return null
    try {
      return JSON.stringify(this.storage.toJSON())
    } catch (err) {
      logError('mega: failed to export session', err)
      return null
    }
  }

  async logout(): Promise<void> {
    try {
      if (this.storage?.close) await this.storage.close()
    } catch (err) {
      logError('mega: close failed', err)
    }
    this.storage = null
    this.email = null
    this.nodeIndex.clear()
    this.listCache.clear()
    getLogger().info('mega: logged out')
  }

  async listFolder(nodeId: string | 'root'): Promise<FolderEntry[]> {
    if (!this.storage) throw new Error('not logged in')

    const key = nodeId === 'root' ? this.storage.root.nodeId ?? 'root' : nodeId
    const cached = this.listCache.get(key)
    if (cached && cached.expiresAt > Date.now()) {
      return cached.entries
    }

    return this.queue.add(async () => {
      const target = nodeId === 'root' ? this.storage!.root : this.nodeIndex.get(nodeId)
      if (!target) throw new Error(`unknown node: ${nodeId}`)

      const children = target.children ?? []
      // Make sure the child index knows about these nodes for later lookups.
      for (const child of children) {
        if (child.nodeId) this.nodeIndex.set(child.nodeId, child)
      }

      const entries: FolderEntry[] = children.map((child) => {
        const name = child.name ?? '(unnamed)'
        const isDir = Boolean(child.directory)
        if (isDir) {
          return {
            nodeId: child.nodeId ?? '',
            name,
            kind: 'folder',
            mediaKind: 'other',
            size: 0
          }
        }
        const { mime, kind } = inspectFilename(name)
        return {
          nodeId: child.nodeId ?? '',
          name,
          kind: 'file',
          mediaKind: kind,
          size: child.size ?? 0,
          mimeType: mime
        }
      })

      // Sort: folders first, then files, both alphabetically (case-insensitive).
      entries.sort((a, b) => {
        if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1
        return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })
      })

      this.listCache.set(key, {
        entries,
        expiresAt: Date.now() + this.cacheTtlMs
      })
      getLogger().info({ nodeId: key, count: entries.length }, 'mega: listFolder ok')
      return entries
    }) as Promise<FolderEntry[]>
  }

  getFileNode(nodeId: string): MegaFileNode | null {
    return this.nodeIndex.get(nodeId) ?? null
  }

  getFileSize(nodeId: string): number {
    const node = this.nodeIndex.get(nodeId)
    return node?.size ?? 0
  }

  // Opens a decrypted range stream for a file. Bypasses the API queue because
  // this reuses an already-loaded node and talks to Mega's CDN rather than
  // the command API.
  openStream(nodeId: string, range: { start: number; end?: number }): Readable {
    const node = this.nodeIndex.get(nodeId)
    if (!node) throw new Error(`unknown node: ${nodeId}`)
    if (node.directory) throw new Error(`node is a folder: ${nodeId}`)
    return node.download({ start: range.start, end: range.end })
  }

  // Recursive walk to pre-index every visible node's id so we can open
  // files by id later without asking the user to walk the tree first.
  //
  // Defensive: megajs may give us a root that is null/undefined when a
  // session restore lands before the tree is hydrated, and any child slot
  // can be missing. We skip empties rather than crash.
  private indexTree(root: MegaFileNode | undefined | null): void {
    this.nodeIndex.clear()
    if (!root) {
      getLogger().warn('mega: indexTree called with empty root')
      return
    }
    const stack: (MegaFileNode | undefined | null)[] = [root]
    while (stack.length) {
      const n = stack.pop()
      if (!n) continue
      if (n.nodeId) this.nodeIndex.set(n.nodeId, n)
      if (n.children) for (const c of n.children) stack.push(c)
    }
  }
}

let instance: MegaClient | null = null
export function getMegaClient(): MegaClient {
  if (!instance) instance = new MegaClient()
  return instance
}
