import { useCallback, useEffect } from 'react'
import { useAppStore } from '../state/store'
import FileTree from './FileTree'
import MosaicWorkspace from './MosaicWorkspace'
import PresetsBar from './PresetsBar'
import styles from './Workspace.module.css'
import type { Layout } from '@shared/types'

export default function Workspace(): JSX.Element {
  const email = useAppStore((s) => s.auth.email)
  const mosaic = useAppStore((s) => s.mosaic)
  const panes = useAppStore((s) => s.panes)
  const setAuth = useAppStore((s) => s.setAuth)
  const replaceAll = useAppStore((s) => s.replaceAll)

  // Auto-save the workspace as the "last session" whenever layout or pane
  // assignments change. Debounced via a 500 ms idle timer.
  useEffect(() => {
    const timer = setTimeout(() => {
      const payload: Layout = {
        name: '__last__',
        mosaic,
        panes,
        savedAt: Date.now()
      }
      window.api.layouts.saveLastSession(payload).catch((err) => {
        window.api.log.error('saveLastSession failed', { err: String(err) })
      })
    }, 500)
    return () => clearTimeout(timer)
  }, [mosaic, panes])

  const onLogout = useCallback(async () => {
    await window.api.auth.logout()
    setAuth({ phase: 'logged-out', email: null, error: null })
    replaceAll('pane-1', {})
  }, [setAuth, replaceAll])

  return (
    <div className={styles.shell}>
      <header className={styles.topbar}>
        <div className={styles.brand}>Mega Viewer</div>
        <PresetsBar />
        <div className={styles.spacer} />
        <div className={styles.account}>
          <span className={styles.email}>{email}</span>
          <button className={styles.logout} onClick={onLogout}>
            sign out
          </button>
        </div>
      </header>
      <main className={styles.main}>
        <aside className={styles.sidebar}>
          <FileTree />
        </aside>
        <section className={styles.center}>
          <MosaicWorkspace />
        </section>
      </main>
    </div>
  )
}
