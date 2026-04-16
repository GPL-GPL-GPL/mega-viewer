import { ipcMain } from 'electron'
import type { AuthStatus, FolderEntry, Layout, LoginResult } from '@shared/types'
import { getAuthManager } from './auth-manager'
import { getMegaClient } from './mega-client'
import { getStreamProxy } from './stream-proxy'
import { getLayoutStore } from './layout-store'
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

  // Synchronous-ish substring search over the pre-built index. No API
  // traffic, no awaits that can fail — the handler is safe to call on
  // every keystroke.
  ipcMain.handle('mega:search', (_e, query: string) => {
    return getMegaClient().search(query)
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

  // ---------- log ----------

  ipcMain.on('log:error', (_e, msg: string, meta?: Record<string, unknown>) => {
    log.error({ ...(meta ?? {}), source: 'renderer' }, msg)
  })
  ipcMain.on('log:info', (_e, msg: string, meta?: Record<string, unknown>) => {
    log.info({ ...(meta ?? {}), source: 'renderer' }, msg)
  })

  log.info('ipc: handlers registered')
}
