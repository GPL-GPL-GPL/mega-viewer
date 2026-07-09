import { useCallback, useEffect } from 'react'
import { useAppStore } from '../state/store'
import FileTree from './FileTree'
import WindowWorkspace from './WindowWorkspace'
import PresetsBar from './PresetsBar'
import styles from './Workspace.module.css'
import type { Layout } from '@shared/types'

export default function Workspace(): JSX.Element {
  const email = useAppStore((s) => s.auth.email)
  const windows = useAppStore((s) => s.windows)
  const lanes = useAppStore((s) => s.lanes)
  const activeLane = useAppStore((s) => s.activeLane)
  const baseWidth = useAppStore((s) => s.baseWidth)
  const presentation = useAppStore((s) => s.presentation)
  const setAuth = useAppStore((s) => s.setAuth)
  const collectLanes = useAppStore((s) => s.collectLanes)
  const restoreSession = useAppStore((s) => s.restoreSession)
  const hydrateTags = useAppStore((s) => s.hydrateTags)

  // Pull the persisted tag map into the store once per session. Cheap —
  // just a read of a small JSON file in the main process.
  useEffect(() => {
    let cancelled = false
    window.api.tags
      .list()
      .then((tags) => {
        if (!cancelled) hydrateTags(tags)
      })
      .catch((err) => {
        window.api.log.error('tags:list failed', { err: String(err) })
      })
    return () => {
      cancelled = true
    }
  }, [hydrateTags])

  // Auto-save the workspace as the "last session" whenever any lane changes.
  // Debounced via a 500 ms idle timer. We reconcile the live working set
  // into its lane (collectLanes) and persist every lane, plus `windows` for
  // backward compatibility with any reader that only understands the old
  // single-lane shape.
  useEffect(() => {
    const timer = setTimeout(() => {
      const { lanes: allLanes, activeLane: active } = collectLanes()
      const payload: Layout = {
        name: '__last__',
        windows: allLanes[active]?.windows ?? [],
        lanes: allLanes,
        activeLane: active,
        savedAt: Date.now(),
        ...(baseWidth != null ? { baseWidth } : {})
      }
      window.api.layouts.saveLastSession(payload).catch((err) => {
        window.api.log.error('saveLastSession failed', { err: String(err) })
      })
    }, 500)
    return () => clearTimeout(timer)
  }, [windows, lanes, activeLane, baseWidth, collectLanes])

  const onLogout = useCallback(async () => {
    await window.api.auth.logout()
    setAuth({ phase: 'logged-out', email: null, error: null })
    // Back to a single empty lane so the next account starts clean.
    restoreSession([{ windows: [], nextId: 1, topZ: 1 }], 0)
  }, [setAuth, restoreSession])

  return (
    <div className={`${styles.shell} ${presentation ? styles.shellPresent : ''}`}>
      {!presentation && (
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
      )}
      <main className={styles.main}>
        {!presentation && (
          <aside className={styles.sidebar}>
            <FileTree />
          </aside>
        )}
        <section className={styles.center}>
          <WindowWorkspace />
        </section>
      </main>
    </div>
  )
}
