import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http'
import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto'
import { pipeline } from 'node:stream'
import { URL } from 'node:url'
import { getLogger, logError } from './logger'
import { getMegaClient } from './mega-client'

// StreamProxy runs a tiny HTTP server on 127.0.0.1:<ephemeral> that the
// renderer's <video>/<audio>/<img> elements consume. Every URL is:
//
//     http://127.0.0.1:<port>/stream/<opaqueId>?token=<hmac>
//
// The opaque id maps to a real Mega nodeId via an in-process map. The token
// is an HMAC over (opaqueId + issuedAt), signed with a per-launch secret
// that lives only in process memory. This defends against other local
// processes guessing URLs to exfiltrate decrypted media.
//
// The server honors HTTP Range headers so HTML5 video can seek.

interface StreamEntry {
  megaNodeId: string
  issuedAt: number
}

// HTML5 video elements routinely abort range requests to probe file length
// and to seek. Node surfaces that as one of a small set of stream errors,
// and megajs throws a raw "Cannot call write after a stream was destroyed"
// when its internal decrypt pipeline loses its downstream mid-chunk. None
// of these are bugs — they just mean the client went away.
const BENIGN_ERROR_CODES = new Set([
  'ERR_STREAM_PREMATURE_CLOSE',
  'ERR_STREAM_DESTROYED',
  'ERR_STREAM_WRITE_AFTER_END',
  'ECONNRESET',
  'EPIPE'
])

function isBenignDisconnect(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const code = (err as NodeJS.ErrnoException).code
  if (code && BENIGN_ERROR_CODES.has(code)) return true
  const msg = (err as Error).message ?? ''
  return msg.includes('write after a stream was destroyed')
}

export class StreamProxy {
  private server: Server | null = null
  private port = 0
  private readonly secret: Buffer
  // opaqueId -> StreamEntry
  private readonly table = new Map<string, StreamEntry>()
  // Reverse: megaNodeId -> opaqueId (so we don't mint duplicates per file).
  private readonly reverse = new Map<string, string>()

  constructor() {
    this.secret = randomBytes(32)
  }

  async start(): Promise<number> {
    if (this.server) return this.port
    return new Promise((resolve, reject) => {
      const server = createServer((req, res) => this.handle(req, res))
      server.on('error', (err) => {
        logError('stream-proxy: server error', err)
        reject(err)
      })
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address()
        if (addr && typeof addr === 'object') {
          this.port = addr.port
          this.server = server
          getLogger().info({ port: this.port }, 'stream-proxy: listening')
          resolve(this.port)
        } else {
          reject(new Error('stream-proxy: failed to bind'))
        }
      })
    })
  }

  async stop(): Promise<void> {
    if (!this.server) return
    await new Promise<void>((resolve) => this.server!.close(() => resolve()))
    this.server = null
    this.port = 0
    this.table.clear()
    this.reverse.clear()
    getLogger().info('stream-proxy: stopped')
  }

  // Mints or reuses a URL for the given Mega node.
  issueUrl(megaNodeId: string): string {
    if (!this.server) throw new Error('stream-proxy not running')
    let opaqueId = this.reverse.get(megaNodeId)
    if (!opaqueId) {
      opaqueId = randomBytes(16).toString('hex')
      this.table.set(opaqueId, { megaNodeId, issuedAt: Date.now() })
      this.reverse.set(megaNodeId, opaqueId)
    }
    const token = this.signToken(opaqueId)
    return `http://127.0.0.1:${this.port}/stream/${opaqueId}?token=${token}`
  }

  private signToken(opaqueId: string): string {
    return createHmac('sha256', this.secret).update(opaqueId).digest('hex')
  }

  private verifyToken(opaqueId: string, token: string): boolean {
    const expected = this.signToken(opaqueId)
    if (expected.length !== token.length) return false
    try {
      return timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(token, 'hex'))
    } catch {
      return false
    }
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    try {
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${this.port}`)
      const match = url.pathname.match(/^\/stream\/([a-f0-9]{32})$/)
      if (!match) {
        res.writeHead(404).end('not found')
        return
      }
      const opaqueId = match[1]
      const token = url.searchParams.get('token') ?? ''
      if (!this.verifyToken(opaqueId, token)) {
        res.writeHead(403).end('forbidden')
        return
      }
      const entry = this.table.get(opaqueId)
      if (!entry) {
        res.writeHead(404).end('unknown stream')
        return
      }

      const mega = getMegaClient()
      const total = mega.getFileSize(entry.megaNodeId)
      if (total <= 0) {
        res.writeHead(404).end('zero size or unknown file')
        return
      }

      const rangeHeader = req.headers.range
      let start = 0
      let end = total - 1
      let status = 200

      if (rangeHeader) {
        const rangeMatch = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader)
        if (!rangeMatch) {
          res.writeHead(416, { 'Content-Range': `bytes */${total}` }).end()
          return
        }
        const [, startStr, endStr] = rangeMatch
        if (startStr === '' && endStr === '') {
          res.writeHead(416, { 'Content-Range': `bytes */${total}` }).end()
          return
        }
        if (startStr === '') {
          // suffix range: last N bytes
          const n = parseInt(endStr, 10)
          start = Math.max(0, total - n)
          end = total - 1
        } else {
          start = parseInt(startStr, 10)
          end = endStr === '' ? total - 1 : parseInt(endStr, 10)
        }
        if (isNaN(start) || isNaN(end) || start > end || end >= total) {
          res.writeHead(416, { 'Content-Range': `bytes */${total}` }).end()
          return
        }
        status = 206
      }

      const headers: Record<string, string> = {
        'Accept-Ranges': 'bytes',
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(end - start + 1),
        'Cache-Control': 'no-store'
      }
      if (status === 206) {
        headers['Content-Range'] = `bytes ${start}-${end}/${total}`
      }

      res.writeHead(status, headers)
      if (req.method === 'HEAD') {
        res.end()
        return
      }

      const stream = mega.openStream(entry.megaNodeId, { start, end })

      // pipeline() handles destroying both sides in either direction: if the
      // client (<video> element) aborts its range request mid-flight, pipeline
      // destroys the mega stream; if the mega stream errors, pipeline destroys
      // the response. Without this, megajs's internal decrypt pipeline keeps
      // pushing buffered chunks into a dead response and throws.
      pipeline(stream, res, (err) => {
        if (!err) return
        if (isBenignDisconnect(err)) {
          // HTML5 video probes and seeks by opening and aborting lots of range
          // requests. Logging each one at error level is just noise.
          getLogger().debug(
            { opaqueId, code: (err as NodeJS.ErrnoException).code, msg: err.message },
            'stream-proxy: client disconnected mid-stream'
          )
          return
        }
        logError('stream-proxy: pipeline error', err, { opaqueId })
      })
    } catch (err) {
      logError('stream-proxy: handler crashed', err)
      if (!res.writableEnded) {
        try {
          res.writeHead(500).end('server error')
        } catch {
          /* noop */
        }
      }
    }
  }
}

let instance: StreamProxy | null = null
export function getStreamProxy(): StreamProxy {
  if (!instance) instance = new StreamProxy()
  return instance
}
