import PQueue from 'p-queue'
import type { Readable } from 'node:stream'
import { createDecipheriv } from 'node:crypto'
import { Storage, File as MegaJsFile } from 'megajs'
import type {
  FileTag,
  FolderEntry,
  MediaKind,
  PaneAssignment,
  SearchEntry,
  SearchMode,
  TagMap
} from '@shared/types'
import { getLogger, logError } from './logger'
import { inspectFilename } from './mime'

// megajs parses node metadata in File.prototype.loadMetadata but drops the
// raw `fa` (file attributes) field, which is the only pointer to Mega's
// server-generated thumbnails/previews. Patch it once at module load to
// stash `fa` on the file object so downloadAttribute() can use it later.
{
  const proto = (MegaJsFile as unknown as { prototype: Record<string, unknown> }).prototype
  const original = proto['loadMetadata'] as (aes: unknown, opt: unknown) => void
  proto['loadMetadata'] = function (this: { fa?: string }, aes: unknown, opt: unknown): void {
    original.call(this, aes, opt)
    const fa = (opt as { fa?: unknown })?.fa
    if (typeof fa === 'string') this.fa = fa
  }
}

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
  // Mega's `ts` field — Unix epoch seconds when the node was created on
  // Mega's servers. We multiply by 1000 at the boundary so the renderer
  // gets a normal Date-friendly ms value.
  timestamp?: number
  directory?: boolean
  children?: MegaFileNode[]
  parent?: MegaFileNode
  // Decrypted node key. 32 bytes for files (AES key + meta-MAC merged),
  // 16 for folders. Needed to decrypt thumbnail/preview attributes.
  key?: Buffer | null
  // Raw file-attribute descriptor, e.g. "924:0*AbCdEf_gh/925:1*IjKlMn-op".
  // Present only when the uploading client generated thumbnails. Retained
  // by the loadMetadata patch above.
  fa?: string
  download: (opts: { start?: number; end?: number }) => Readable
  loadAttributes?: () => Promise<void>
}

// Mega file-attribute types: 0 = thumbnail (~120px JPEG), 1 = preview
// (~1000px JPEG). Matches the numbers embedded in the `fa` string.
export type AttrType = 0 | 1

// Pulls the attribute handle for the requested type out of a raw `fa`
// string. Entries are '/'-separated, each "<bundle>:<type>*<handle>".
function parseFaHandle(fa: string | undefined, type: AttrType): string | null {
  if (!fa) return null
  for (const part of fa.split('/')) {
    const m = /^(?:\d+:)?(\d+)\*([\w-]+)$/.exec(part.trim())
    if (m && Number(m[1]) === type) return m[2]
  }
  return null
}

// POSTs the raw 8-byte attribute handle to the storage endpoint returned by
// `ufa` and unframes the response: [handle(8)][length(4, LE)][ciphertext].
// Mega's storage nodes accept the POST either at the bare URL or with a
// trailing path segment depending on server generation, so we try both.
async function postForAttribute(baseUrl: string, handleBytes: Buffer): Promise<Buffer> {
  const attempts = [baseUrl, `${baseUrl}/0`]
  let lastError: Error | null = null
  for (const url of attempts) {
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(handleBytes)
      })
      if (!res.ok) {
        lastError = new Error(`attribute POST ${url} -> HTTP ${res.status}`)
        continue
      }
      const buf = Buffer.from(await res.arrayBuffer())
      if (buf.length >= 12 && buf.subarray(0, 8).equals(handleBytes)) {
        const len = buf.readUInt32LE(8)
        if (len > 0 && 12 + len <= buf.length && len % 16 === 0) {
          return buf.subarray(12, 12 + len)
        }
      }
      // Some responses come back unframed (bare ciphertext).
      if (buf.length > 0 && buf.length % 16 === 0) return buf
      lastError = new Error(
        `attribute POST ${url} -> unparseable ${buf.length}-byte response`
      )
    } catch (err) {
      lastError = err as Error
    }
  }
  throw lastError ?? new Error('attribute POST failed')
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
  // megajs API transport. request() returns a promise when no callback is
  // passed. Used directly for the `ufa` (get file attribute URL) command,
  // which megajs doesn't wrap.
  api: { request: (json: Record<string, unknown>) => Promise<Record<string, unknown>> }
}

export class MegaClient {
  private storage: MegaStorage | null = null
  private email: string | null = null
  // Flat lookup: every node seen during tree walks is indexed by nodeId.
  private nodeIndex = new Map<string, MegaFileNode>()
  // Flat, pre-materialized search corpus: one entry per non-root node with
  // its parent path pre-computed. Built once at login alongside nodeIndex.
  // Search is a linear substring scan over this array — O(n) but n is the
  // total node count for the account (tens of thousands at most), and each
  // comparison is a single String#includes, so it runs in ms-scale even for
  // large drives. Avoids touching megajs internals at query time.
  private searchIndex: SearchEntry[] = []
  // Folder listing cache: nodeId -> { entries, expiresAt }
  private listCache = new Map<string, { entries: FolderEntry[]; expiresAt: number }>()
  private readonly cacheTtlMs = 5 * 60 * 1000 // 5 minutes
  // Recursive folder size cache: nodeId -> total bytes of every descendant
  // file. Populated lazily on first read of a given folder; cleared on
  // logout. Recursion is fine here — Mega's tree depth is bounded by user
  // patience and even pathological drives stay well under stack limits.
  private folderSizeCache = new Map<string, number>()

  // Recursive descendant media-kind cache: folder nodeId -> set of every
  // mediaKind found anywhere below it. Lets the renderer hide folders that
  // can't contain anything matching an active media filter.
  private folderKindsCache = new Map<string, Set<MediaKind>>()

  // Serialize API calls. Mega's rate limit is not documented; we enforce
  // 1 concurrency and a 750 ms minimum spacing between list operations.
  // Streams bypass this queue entirely since they reuse an already-open file.
  private queue = new PQueue({
    concurrency: 1,
    interval: 750,
    intervalCap: 1
  })

  // Separate, softer queue for thumbnail/preview attribute fetches. These
  // are tiny CDN downloads (plus one lightweight `ufa` command each), and
  // they'd starve behind the 750 ms listing queue during a hover sweep.
  // Every result is disk-cached by the stream proxy, so each attribute is
  // fetched at most once per install.
  private attrQueue = new PQueue({
    concurrency: 2,
    interval: 250,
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
    getLogger().info(
      { email, nodes: this.nodeIndex.size, searchable: this.searchIndex.length },
      'mega: login ok'
    )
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
    getLogger().info(
      { email, nodes: this.nodeIndex.size, searchable: this.searchIndex.length },
      'mega: session restore ok'
    )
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
    this.searchIndex = []
    this.listCache.clear()
    this.folderSizeCache.clear()
    this.folderKindsCache.clear()
    getLogger().info('mega: logged out')
  }

  // In-memory substring search over the pre-built index. Runs synchronously
  // in the main process — no Mega API traffic — so the renderer can call
  // this on every keystroke without rate-limit or latency worries.
  //
  // Matches are case-insensitive substring on the entry name (not the path),
  // which matches user expectation: "find me a thing named X". The `mode`
  // parameter scopes the match to files or folders; the two corpora are
  // disjoint in the UI so mixing them would just be noise.
  search(query: string, mode: SearchMode = 'files', limit = 500): SearchEntry[] {
    if (!this.storage) return []
    const q = query.trim().toLowerCase()
    if (!q) return []
    const wantKind = mode === 'folders' ? 'folder' : 'file'
    const results: SearchEntry[] = []
    for (const entry of this.searchIndex) {
      if (entry.kind !== wantKind) continue
      if (entry.name.toLowerCase().includes(q)) {
        results.push(entry)
        if (results.length >= limit) break
      }
    }
    return results
  }

  // Random sample of visual media (image/video) from the whole account,
  // drawn from the pre-built searchIndex so it costs no Mega API traffic.
  // When `taggedTargets` is supplied, only files whose nodeId is a key in
  // that map are eligible — "random from my favorites". Uses a partial
  // Fisher-Yates shuffle so we don't copy/sort the entire (possibly huge)
  // corpus just to pull a dozen items.
  randomMedia(count: number, taggedTargets?: TagMap | null): PaneAssignment[] {
    if (!this.storage) return []
    const pool = this.searchIndex.filter(
      (e) =>
        e.kind === 'file' &&
        (e.mediaKind === 'image' || e.mediaKind === 'video') &&
        (!taggedTargets || taggedTargets[e.nodeId] !== undefined)
    )
    const n = Math.min(count, pool.length)
    // Partial shuffle: swap the first n slots with random later slots.
    const idx = pool.map((_, i) => i)
    for (let i = 0; i < n; i++) {
      const j = i + Math.floor(Math.random() * (idx.length - i))
      ;[idx[i], idx[j]] = [idx[j], idx[i]]
    }
    return idx.slice(0, n).map((i) => {
      const e = pool[i]
      return {
        megaNodeId: e.nodeId,
        name: e.name,
        mediaKind: e.mediaKind,
        mimeType: e.mimeType
      }
    })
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
        const timestampMs =
          typeof child.timestamp === 'number' ? child.timestamp * 1000 : undefined
        if (isDir) {
          return {
            nodeId: child.nodeId ?? '',
            name,
            kind: 'folder',
            mediaKind: 'other',
            size: this.computeFolderSize(child),
            timestamp: timestampMs,
            containsKinds: [...this.computeFolderKinds(child)]
          }
        }
        const { mime, kind } = inspectFilename(name)
        return {
          nodeId: child.nodeId ?? '',
          name,
          kind: 'file',
          mediaKind: kind,
          size: child.size ?? 0,
          timestamp: timestampMs,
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

  // Recursive descendant byte total. Cached on first read so a folder
  // listing of N children is O(N) the first time and O(1) afterward, even
  // if the same folder shows up later in a search result. We trust megajs
  // to have the full child tree in memory after indexTree, so this never
  // hits the network.
  private computeFolderSize(node: MegaFileNode): number {
    if (!node.directory) return node.size ?? 0
    if (node.nodeId) {
      const cached = this.folderSizeCache.get(node.nodeId)
      if (cached !== undefined) return cached
    }
    let total = 0
    for (const child of node.children ?? []) {
      if (!child) continue
      total += this.computeFolderSize(child)
    }
    if (node.nodeId) this.folderSizeCache.set(node.nodeId, total)
    return total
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

  // True when Mega has a server-side attribute (thumbnail/preview) for the
  // node. Absent for files uploaded by clients that never generated them.
  hasAttribute(nodeId: string, type: AttrType): boolean {
    const node = this.nodeIndex.get(nodeId)
    return parseFaHandle(node?.fa, type) !== null
  }

  // Downloads and decrypts a thumbnail (type 0) or preview (type 1) JPEG.
  //
  // Protocol (not wrapped by megajs): ask the command API for an attribute
  // endpoint via {a:'ufa', fah, ssl:1, r:1}, POST the raw 8-byte attribute
  // handle to the returned URL, and get back framed records of
  // [handle(8)][length(4, LE)][ciphertext]. The payload is AES-128-CBC with
  // a zero IV under the file's key — for files the stored 32-byte key is
  // (key || meta-mac) XOR-merged, so the AES key is bytes 0-15 ^ 16-31.
  async downloadAttribute(nodeId: string, type: AttrType): Promise<Buffer> {
    const node = this.nodeIndex.get(nodeId)
    if (!node) throw new Error(`unknown node: ${nodeId}`)
    const handle = parseFaHandle(node.fa, type)
    if (!handle) throw new Error(`node has no type-${type} attribute: ${nodeId}`)
    const key = node.key
    if (!key || key.length < 32) throw new Error(`node key unavailable: ${nodeId}`)
    if (!this.storage) throw new Error('not logged in')

    return this.attrQueue.add(async () => {
      const resp = await this.storage!.api.request({ a: 'ufa', fah: handle, ssl: 1, r: 1 })
      const base = typeof resp['p'] === 'string' ? (resp['p'] as string) : null
      if (!base) throw new Error('ufa returned no endpoint URL')

      const handleBytes = Buffer.from(handle.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
      const payload = await postForAttribute(base, handleBytes)

      const aesKey = Buffer.alloc(16)
      for (let i = 0; i < 16; i++) aesKey[i] = key[i] ^ key[i + 16]
      const decipher = createDecipheriv('aes-128-cbc', aesKey, Buffer.alloc(16))
      decipher.setAutoPadding(false)
      return Buffer.concat([decipher.update(payload), decipher.final()])
    }) as Promise<Buffer>
  }

  // Set of media kinds present anywhere under a folder, for filter-aware
  // folder visibility. Returns [] for unknown nodes.
  getFolderKinds(nodeId: string): MediaKind[] {
    const node = this.nodeIndex.get(nodeId)
    if (!node) return []
    return [...this.computeFolderKinds(node)]
  }

  private computeFolderKinds(node: MegaFileNode): Set<MediaKind> {
    if (!node.directory) {
      return new Set([inspectFilename(node.name ?? '').kind])
    }
    if (node.nodeId) {
      const cached = this.folderKindsCache.get(node.nodeId)
      if (cached) return cached
    }
    const kinds = new Set<MediaKind>()
    for (const child of node.children ?? []) {
      if (!child) continue
      for (const k of this.computeFolderKinds(child)) kinds.add(k)
    }
    if (node.nodeId) this.folderKindsCache.set(node.nodeId, kinds)
    return kinds
  }

  // For each folder that (transitively) contains a tagged file, the set of
  // tags found below it. Walks up the parent chain from every tagged node —
  // O(tags × depth), trivially cheap. Renderer uses this to decide which
  // folders remain visible under an active tag filter.
  folderTagSummary(tags: TagMap): Record<string, FileTag[]> {
    const acc = new Map<string, Set<FileTag>>()
    for (const [nodeId, tag] of Object.entries(tags)) {
      let ancestor = this.nodeIndex.get(nodeId)?.parent
      while (ancestor) {
        if (ancestor.nodeId) {
          let set = acc.get(ancestor.nodeId)
          if (!set) {
            set = new Set()
            acc.set(ancestor.nodeId, set)
          }
          set.add(tag)
        }
        ancestor = ancestor.parent
      }
    }
    const out: Record<string, FileTag[]> = {}
    for (const [folderId, set] of acc) out[folderId] = [...set]
    return out
  }

  // Recursive walk to pre-index every visible node's id so we can open
  // files by id later without asking the user to walk the tree first. Also
  // builds `searchIndex`, a flat array of every non-root node with its
  // parent path pre-computed, so search() is a linear scan with no tree
  // traversal at query time.
  //
  // Defensive: megajs may give us a root that is null/undefined when a
  // session restore lands before the tree is hydrated, and any child slot
  // can be missing. We skip empties rather than crash.
  private indexTree(root: MegaFileNode | undefined | null): void {
    this.nodeIndex.clear()
    this.searchIndex = []
    this.folderSizeCache.clear()
    this.folderKindsCache.clear()
    if (!root) {
      getLogger().warn('mega: indexTree called with empty root')
      return
    }

    // Root goes into nodeIndex (so listFolder('root') lookups can fall back
    // to it) but is intentionally excluded from searchIndex — users don't
    // want "Cloud Drive" showing up as a match for every query.
    if (root.nodeId) this.nodeIndex.set(root.nodeId, root)

    // DFS with an explicit stack. Each frame carries the node *and* the
    // breadcrumb string for its parent, which is "" for root's direct
    // children and otherwise a slash-joined ancestry excluding root.
    const stack: Array<{ node: MegaFileNode; parentPath: string }> = []
    for (const c of root.children ?? []) {
      if (c) stack.push({ node: c, parentPath: '' })
    }
    while (stack.length) {
      const { node, parentPath } = stack.pop()!
      if (node.nodeId) this.nodeIndex.set(node.nodeId, node)

      if (node.name && node.nodeId) {
        const isDir = Boolean(node.directory)
        const timestampMs =
          typeof node.timestamp === 'number' ? node.timestamp * 1000 : undefined
        if (isDir) {
          this.searchIndex.push({
            nodeId: node.nodeId,
            name: node.name,
            path: parentPath,
            kind: 'folder',
            mediaKind: 'other',
            size: this.computeFolderSize(node),
            timestamp: timestampMs,
            containsKinds: [...this.computeFolderKinds(node)]
          })
        } else {
          const { mime, kind } = inspectFilename(node.name)
          this.searchIndex.push({
            nodeId: node.nodeId,
            name: node.name,
            path: parentPath,
            kind: 'file',
            mediaKind: kind,
            size: node.size ?? 0,
            timestamp: timestampMs,
            mimeType: mime
          })
        }
      }

      if (node.children) {
        const childParent = parentPath
          ? `${parentPath}/${node.name ?? ''}`
          : node.name ?? ''
        for (const c of node.children) {
          if (c) stack.push({ node: c, parentPath: childParent })
        }
      }
    }
  }
}

let instance: MegaClient | null = null
export function getMegaClient(): MegaClient {
  if (!instance) instance = new MegaClient()
  return instance
}
