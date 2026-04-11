import { app, BrowserWindow, shell } from 'electron'
import { join } from 'node:path'
import { getLogger, logError } from './logger'
import { registerIpc } from './ipc'
import { getStreamProxy } from './stream-proxy'
import { getMegaClient } from './mega-client'
import { getAuthManager } from './auth-manager'

const log = () => getLogger()

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1400,
    height: 900,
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

  win.on('ready-to-show', () => win.show())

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
