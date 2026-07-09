import { app, BrowserWindow, shell } from 'electron'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getLogger, logError } from './logger'
import { registerIpc } from './ipc'
import { getStreamProxy } from './stream-proxy'
import { getMegaClient } from './mega-client'
import { getAuthManager } from './auth-manager'

const log = () => getLogger()

// Persisted OS-window geometry. Reopening at the size the user left (rather
// than a fixed 1400x900) keeps the canvas scale near 1 across launches, which
// is the everyday case the workspace's scale-to-fit is protecting against.
interface WindowState {
  width: number
  height: number
  x?: number
  y?: number
  maximized?: boolean
}

const DEFAULT_WINDOW: WindowState = { width: 1400, height: 900 }

function windowStatePath(): string {
  return join(app.getPath('userData'), 'window-state.json')
}

function loadWindowState(): WindowState {
  try {
    const path = windowStatePath()
    if (!existsSync(path)) return DEFAULT_WINDOW
    const parsed = JSON.parse(readFileSync(path, 'utf-8')) as Partial<WindowState>
    // Guard against corrupt/absurd values; fall back per-field.
    const width = typeof parsed.width === 'number' && parsed.width >= 960 ? parsed.width : 1400
    const height = typeof parsed.height === 'number' && parsed.height >= 600 ? parsed.height : 900
    return {
      width,
      height,
      x: typeof parsed.x === 'number' ? parsed.x : undefined,
      y: typeof parsed.y === 'number' ? parsed.y : undefined,
      maximized: !!parsed.maximized
    }
  } catch (err) {
    logError('window-state: load failed', err)
    return DEFAULT_WINDOW
  }
}

function saveWindowState(win: BrowserWindow): void {
  try {
    // getNormalBounds() reports the un-maximized rect, so un-maximizing after
    // a restore lands on a sensible size rather than the full screen.
    const bounds = win.getNormalBounds()
    const state: WindowState = {
      width: bounds.width,
      height: bounds.height,
      x: bounds.x,
      y: bounds.y,
      maximized: win.isMaximized()
    }
    writeFileSync(windowStatePath(), JSON.stringify(state, null, 2))
  } catch (err) {
    logError('window-state: save failed', err)
  }
}

function createWindow(): BrowserWindow {
  const state = loadWindowState()
  const win = new BrowserWindow({
    width: state.width,
    height: state.height,
    x: state.x,
    y: state.y,
    minWidth: 960,
    minHeight: 600,
    show: false,
    backgroundColor: '#0d0f14',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false
    }
  })

  if (state.maximized) win.maximize()

  win.on('ready-to-show', () => win.show())
  // Persist geometry on the events that change it. resize/move fire rapidly
  // during a drag, so debounce those; close covers the clean-quit path and
  // writes immediately (and clears any pending debounce).
  let saveTimer: NodeJS.Timeout | null = null
  const saveDebounced = (): void => {
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = setTimeout(() => saveWindowState(win), 400)
  }
  win.on('resize', saveDebounced)
  win.on('move', saveDebounced)
  win.on('close', () => {
    if (saveTimer) clearTimeout(saveTimer)
    saveWindowState(win)
  })

  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })

  if (process.env['ELECTRON_RENDERER_URL']) {
    win.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'))
  }

  return win
}

app.whenReady().then(async () => {
  try {
    log().info('app ready, initializing subsystems')

    // Start the local streaming proxy before anything else so its port is
    // known by the time the renderer asks for stream URLs.
    await getStreamProxy().start()

    registerIpc()

    // Attempt silent session restore from safeStorage. If it works, renderer
    // will see loggedIn=true on first status() call.
    try {
      const auth = getAuthManager()
      const stored = await auth.loadStoredSession()
      if (stored) {
        await getMegaClient().loginWithSession(stored.session, stored.email)
        log().info({ email: stored.email }, 'restored session from safeStorage')
      }
    } catch (err) {
      logError('session restore failed (non-fatal)', err)
    }

    createWindow()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  } catch (err) {
    logError('fatal error during app startup', err)
    app.quit()
  }
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', async () => {
  try {
    await getStreamProxy().stop()
  } catch (err) {
    logError('error stopping stream proxy', err)
  }
})

process.on('uncaughtException', (err) => {
  logError('uncaughtException', err)
})
process.on('unhandledRejection', (reason) => {
  logError('unhandledRejection', reason)
})
