import { useEffect } from 'react'
import { useAppStore } from './state/store'
import LoginScreen from './components/LoginScreen'
import Workspace from './components/Workspace'

export default function App(): JSX.Element {
  const phase = useAppStore((s) => s.auth.phase)
  const setAuth = useAppStore((s) => s.setAuth)
  const replaceAll = useAppStore((s) => s.replaceAll)
  const restoreSession = useAppStore((s) => s.restoreSession)

  // On mount: check if main process already restored a session for us.
  useEffect(() => {
    let cancelled = false
    window.api.auth
      .status()
      .then(async (status) => {
        if (cancelled) return
        if (status.loggedIn) {
          setAuth({ phase: 'logged-in', email: status.email ?? null, error: null })
          // Try to restore the last workspace session.
          try {
            const last = await window.api.layouts.loadLastSession()
            if (last?.lanes && last.lanes.length > 0) {
              restoreSession(last.lanes, last.activeLane, last.baseWidth)
            } else if (last) {
              // Legacy single-lane session: wrap its windows in one lane.
              replaceAll(last.windows ?? [])
            }
          } catch (err) {
            window.api.log.error('failed to load last session', { err: String(err) })
          }
        } else {
          setAuth({ phase: 'logged-out', email: null, error: null })
        }
      })
      .catch((err) => {
        window.api.log.error('auth status check failed', { err: String(err) })
        setAuth({ phase: 'logged-out', email: null, error: null })
      })
    return () => {
      cancelled = true
    }
  }, [setAuth, replaceAll, restoreSession])

  if (phase === 'unknown') {
    return (
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          height: '100%',
          color: 'var(--color-text-muted)'
        }}
      >
        loading...
      </div>
    )
  }

  if (phase === 'logged-in') return <Workspace />
  return <LoginScreen />
}
