import { app, safeStorage } from 'electron'
import { existsSync, readFileSync, writeFileSync, unlinkSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { getLogger, logError } from './logger'

// Persists a Mega session token to disk, encrypted by the OS via safeStorage.
// On Windows this uses DPAPI; on macOS, Keychain; on Linux, libsecret.

interface StoredSession {
  email: string
  // Base64-encoded Mega session string ("export your session" from megajs).
  session: string
}

export class AuthManager {
  private readonly filePath: string

  constructor() {
    this.filePath = join(app.getPath('userData'), 'auth.bin')
  }

  async loadStoredSession(): Promise<StoredSession | null> {
    try {
      if (!existsSync(this.filePath)) return null
      if (!safeStorage.isEncryptionAvailable()) {
        getLogger().warn('safeStorage unavailable; cannot read stored session')
        return null
      }
      const blob = readFileSync(this.filePath)
      const plain = safeStorage.decryptString(blob)
      const parsed = JSON.parse(plain) as StoredSession
      if (!parsed.email || !parsed.session) return null
      return parsed
    } catch (err) {
      logError('failed to load stored session', err)
      return null
    }
  }

  async saveSession(email: string, session: string): Promise<void> {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error('OS-level encryption (safeStorage) is not available on this machine')
    }
    const dir = dirname(this.filePath)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    const blob = safeStorage.encryptString(JSON.stringify({ email, session }))
    writeFileSync(this.filePath, blob)
    getLogger().info({ email }, 'session stored')
  }

  async clearSession(): Promise<void> {
    try {
      if (existsSync(this.filePath)) unlinkSync(this.filePath)
      getLogger().info('stored session cleared')
    } catch (err) {
      logError('failed to clear stored session', err)
    }
  }
}

let instance: AuthManager | null = null
export function getAuthManager(): AuthManager {
  if (!instance) instance = new AuthManager()
  return instance
}
