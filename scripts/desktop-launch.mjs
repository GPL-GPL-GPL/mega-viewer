// Desktop launcher: recompile the latest source, then open the app.
//
// This is what the "Mega Viewer" desktop shortcut runs. Double-clicking it:
//   1. Runs `electron-vite build` (fast incremental compile of the current
//      source in src/ -> out/), so you always launch your newest code.
//   2. Spawns Electron detached and exits, so this console closes and the
//      app keeps running on its own.
//
// It reuses scripts/launch.mjs for the build step because that wrapper already
// deletes ELECTRON_RUN_AS_NODE (which otherwise makes Electron run as plain
// Node and never opens a window).

import { spawnSync, spawn } from 'node:child_process'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE

function pause(seconds) {
  // Keep the console open long enough to read an error before it closes.
  spawnSync(process.execPath, ['-e', `setTimeout(() => {}, ${seconds * 1000})`], {
    stdio: 'ignore'
  })
}

console.log('Rebuilding Mega Viewer from the latest code...\n')

const build = spawnSync(
  process.execPath,
  [join(root, 'scripts', 'launch.mjs'), 'electron-vite', 'build'],
  { cwd: root, env, stdio: 'inherit' }
)

if (build.status !== 0) {
  console.error('\n*** Build failed. The app was NOT relaunched. ***')
  console.error('Fix the errors above, then double-click again.')
  pause(12)
  process.exit(build.status ?? 1)
}

const electronExe = join(root, 'node_modules', 'electron', 'dist', 'electron.exe')
const electronBin = existsSync(electronExe)
  ? electronExe
  : join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'electron.cmd' : 'electron')

console.log('\nBuild complete. Launching Mega Viewer...')

// Detach so the app outlives this launcher and the console can close.
const child = spawn(electronBin, ['.'], {
  cwd: root,
  env,
  detached: true,
  stdio: 'ignore',
  windowsHide: false
})
child.unref()

process.exit(0)
