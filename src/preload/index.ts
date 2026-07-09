import { contextBridge, ipcRenderer } from 'electron'
import type {
  Api,
  AuthStatus,
  FileTag,
  FolderEntry,
  Layout,
  LoginResult,
  MediaUrls,
  PaneAssignment,
  SearchEntry,
  SearchMode,
  TagMap
} from '@shared/types'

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
    getMediaUrls: (nodeId: string): Promise<MediaUrls> =>
      ipcRenderer.invoke('mega:getMediaUrls', nodeId),
    search: (query: string, mode?: SearchMode): Promise<SearchEntry[]> =>
      ipcRenderer.invoke('mega:search', query, mode),
    randomMedia: (count: number, taggedOnly?: boolean): Promise<PaneAssignment[]> =>
      ipcRenderer.invoke('mega:randomMedia', count, taggedOnly)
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
  tags: {
    list: (): Promise<TagMap> => ipcRenderer.invoke('tags:list'),
    set: (nodeId: string, tag: FileTag | null): Promise<void> =>
      ipcRenderer.invoke('tags:set', nodeId, tag),
    folderSummary: (): Promise<Record<string, FileTag[]>> =>
      ipcRenderer.invoke('tags:folderSummary')
  },
  durations: {
    list: (): Promise<Record<string, number>> => ipcRenderer.invoke('durations:list'),
    set: (nodeId: string, duration: number): Promise<void> =>
      ipcRenderer.invoke('durations:set', nodeId, duration)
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
