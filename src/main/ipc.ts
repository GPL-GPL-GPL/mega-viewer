import { ipcMain } from 'electron'
import type { AuthStatus, FileTag, FolderEntry, Layout, LoginResult, MediaUrls, SearchMode, TagMap } from '@shared/types'
import { getAuthManager } from './auth-manager'
import { getMegaClient } from './mega-client'
import { getStreamProxy } from './stream-proxy'
import { getLayoutStore } from './layout-store'
import { getTagStore } from './tag-store'
import { getDurationStore } from './duration-store'
import { getLogger, logError } from './logger'

// Central registration of every IPC channel the preload bridge exposes.
// All handlers wrap errors so the renderer never sees a raw rejection with
// a stack trace — instead errors are returned as structured results or
// re-thrown as clean Error messages.

export function registerIpc(): void {
  const log = getLogger()

  // ---------- auth ----------

  ipcMain.handle('auth:login', async (_e, email: string, password: string): Promise<LoginResult> => {
    try {
      const mega = getMegaClient()
      await mega.login(email, password)
      const session = mega.exportSession()
      if (session) {
        await getAuthManager().saveSession(email, session)
      }
      return { ok: true }
    } catch (err) {
      logError('ipc auth:login failed', err, { email })
      return { ok: false, error: (err as Error).message ?? 'login failed' }
    }
  })

  ipcMain.handle('auth:logout', async (): Promise<void> => {
    await getMegaClient().logout()
    await getAuthManager().clearSession()
  })

  ipcMain.handle('auth:status', async (): Promise<AuthStatus> => {
    const mega = getMegaClient()
    return { loggedIn: mega.isLoggedIn(), email: mega.getEmail() ?? undefined }
  })

  // ---------- mega ----------

  ipcMain.handle('mega:listFolder', async (_e, nodeId: string | 'root'): Promise<FolderEntry[]> => {
    try {
      return await getMegaClient().listFolder(nodeId)
    } catch (err) {
      logError('ipc mega:listFolder failed', err, { nodeId })
      throw new Error((err as Error).message ?? 'listFolder failed')
    }
  })

  ipcMain.handle('mega:getStreamUrl', async (_e, nodeId: string): Promise<string> => {
    try {
      return getStreamProxy().issueUrl(nodeId)
    } catch (err) {
      logError('ipc mega:getStreamUrl failed', err, { nodeId })
      throw new Error((err as Error).message ?? 'getStreamUrl failed')
    }
  })

  ipcMain.handle('mega:getMediaUrls', async (_e, nodeId: string): Promise<MediaUrls> => {
    try {
      const proxy = getStreamProxy()
      const mega = getMegaClient()
      return {
        stream: proxy.issueUrl(nodeId),
        thumb: mega.hasAttribute(nodeId, 0) ? proxy.issueAttrUrl(nodeId, 0) : null,
        preview: mega.hasAttribute(nodeId, 1) ? proxy.issueAttrUrl(nodeId, 1) : null
      }
    } catch (err) {
      logError('ipc mega:getMediaUrls failed', err, { nodeId })
      throw new Error((err as Error).message ?? 'getMediaUrls failed')
    }
  })

  // Synchronous-ish substring search over the pre-built index. No API
  // traffic, no awaits that can fail — the handler is safe to call on
  // every keystroke.
  ipcMain.handle('mega:search', (_e, query: string, mode?: SearchMode) => {
    return getMegaClient().search(query, mode)
  })

  // Random media sample over the in-memory index — no API traffic. When
  // taggedOnly is set we pass the persisted tag map so the pool is limited
  // to the user's tagged files.
  ipcMain.handle('mega:randomMedia', (_e, count: number, taggedOnly?: boolean) => {
    const tags = taggedOnly ? getTagStore().list() : null
    return getMegaClient().randomMedia(count, tags)
  })

  // ---------- layouts ----------

  ipcMain.handle('layouts:list', async (): Promise<string[]> => {
    return getLayoutStore().list()
  })

  ipcMain.handle('layouts:load', async (_e, name: string): Promise<Layout | null> => {
    return getLayoutStore().load(name)
  })

  ipcMain.handle('layouts:save', async (_e, name: string, layout: Layout): Promise<void> => {
    getLayoutStore().save(name, layout)
  })

  ipcMain.handle('layouts:delete', async (_e, name: string): Promise<void> => {
    getLayoutStore().delete(name)
  })

  ipcMain.handle('layouts:loadLastSession', async (): Promise<Layout | null> => {
    return getLayoutStore().loadLastSession()
  })

  ipcMain.handle('layouts:saveLastSession', async (_e, layout: Layout): Promise<void> => {
    getLayoutStore().saveLastSession(layout)
  })

  // ---------- tags ----------

  ipcMain.handle('tags:list', async (): Promise<TagMap> => {
    return getTagStore().list()
  })

  ipcMain.handle('tags:set', async (_e, nodeId: string, tag: FileTag | null): Promise<void> => {
    getTagStore().set(nodeId, tag)
  })

  ipcMain.handle('tags:folderSummary', async (): Promise<Record<string, FileTag[]>> => {
    return getMegaClient().folderTagSummary(getTagStore().list())
  })

  // ---------- durations ----------

  ipcMain.handle('durations:list', async (): Promise<Record<string, number>> => {
    return getDurationStore().list()
  })

  ipcMain.handle('durations:set', async (_e, nodeId: string, duration: number): Promise<void> => {
    getDurationStore().set(nodeId, duration)
  })

  // ---------- log ----------

  ipcMain.on('log:error', (_e, msg: string, meta?: Record<string, unknown>) => {
    log.error({ ...(meta ?? {}), source: 'renderer' }, msg)
  })
  ipcMain.on('log:info', (_e, msg: string, meta?: Record<string, unknown>) => {
    log.info({ ...(meta ?? {}), source: 'renderer' }, msg)
  })

  log.info('ipc: handlers registered')
}
