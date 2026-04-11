// Tiny launcher that spawns a child process with ELECTRON_RUN_AS_NODE
// DELETED (not just set to empty). Some dev environments set this variable
// globally, which forces Electron to behave as plain Node and breaks the
// main process entry. cross-env can only set values, not unset them, so we
// use this wrapper instead.
//
// Usage:
//   node scripts/launch.mjs <command> [args...]

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
if (args.length === 0) {
  console.error('launch.mjs: no command provided')
  process.exit(2)
}

const env = { ...process.env }
delete env.ELECTRON_RUN_AS_NODE

const [cmd, ...rest] = args

// Resolve local node_modules/.bin/<cmd> so we don't need shell:true (which
// would trigger DEP0190 when args are passed alongside it). On Windows the
// binary wrapper is a .cmd file; elsewhere it's a plain executable.
const binDir = join(process.cwd(), 'node_modules', '.bin')
const isWin = process.platform === 'win32'
const candidates = isWin
  ? [join(binDir, `${cmd}.cmd`), join(binDir, `${cmd}.exe`), join(binDir, cmd)]
  : [join(binDir, cmd)]
const resolved = candidates.find((p) => existsSync(p)) ?? cmd

// Windows needs shell:true to execute .cmd wrappers, but on Windows
// DEP0190 only fires when args contain shell metacharacters. Our args are
// simple tokens so this is safe. On POSIX we call the binary directly.
const child = spawn(resolved, rest, {
  env,
  stdio: 'inherit',
  shell: isWin && resolved.endsWith('.cmd')
})

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal)
  } else {
    process.exit(code ?? 1)
  }
})
