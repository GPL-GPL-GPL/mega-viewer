import { contextBridge, ipcRenderer } from 'electron'
import type { Api, AuthStatus, FolderEntry, Layout, LoginResult, SearchEntry } from '@shared/types'

// The only surface the renderer is allowed to touch from main. No node
// integration, no direct ipcRenderer access — just this object.

const api: Api = {
  auth: {
    login: (email: string, password: string): Promise<LoginResult> =>
      ipcRenderer.invoke('auth:login', email, password),
    logout: (): Promise<void> => ipcRenderer.invoke('auth:logout'),
    status: (): Promise<AuthStatus> => ipcRenderer.invoke('auth:status')
  },
  mega: {
    listFolder: (nodeId: string | 'root'): Promise<FolderEntry[]> =>
      ipcRenderer.invoke('mega:listFolder', nodeId),
    getStreamUrl: (nodeId: string): Promise<string> =>
      ipcRenderer.invoke('mega:getStreamUrl', nodeId),
    search: (query: string): Promise<SearchEntry[]> =>
      ipcRenderer.invoke('mega:search', query)
  },
  layouts: {
    list: (): Promise<string[]> => ipcRenderer.invoke('layouts:list'),
    load: (name: string): Promise<Layout | null> => ipcRenderer.invoke('layouts:load', name),
    save: (name: string, layout: Layout): Promise<void> =>
      ipcRenderer.invoke('layouts:save', name, layout),
    delete: (name: string): Promise<void> => ipcRenderer.invoke('layouts:delete', name),
    loadLastSession: (): Promise<Layout | null> =>
      ipcRenderer.invoke('layouts:loadLastSession'),
    saveLastSession: (layout: Layout): Promise<void> =>
      ipcRenderer.invoke('layouts:saveLastSession', layout)
  },
  log: {
    error: (msg: string, meta?: Record<string, unknown>): void => {
      ipcRenderer.send('log:error', msg, meta)
    },
    info: (msg: string, meta?: Record<string, unknown>): void => {
      ipcRenderer.send('log:info', msg, meta)
    }
  }
}

contextBridge.exposeInMainWorld('api', api)
