import { useState, type FormEvent } from 'react'
import { useAppStore } from '../state/store'
import styles from './LoginScreen.module.css'

export default function LoginScreen(): JSX.Element {
  const setAuth = useAppStore((s) => s.setAuth)
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function onSubmit(e: FormEvent): Promise<void> {
    e.preventDefault()
    if (submitting) return
    setSubmitting(true)
    setError(null)
    setAuth({ phase: 'logging-in' })
    try {
      const result = await window.api.auth.login(email.trim(), password)
      if (result.ok) {
        setAuth({ phase: 'logged-in', email: email.trim(), error: null })
      } else {
        setError(result.error ?? 'login failed')
        setAuth({ phase: 'logged-out', error: result.error ?? null })
      }
    } catch (err) {
      setError(String(err))
      setAuth({ phase: 'logged-out', error: String(err) })
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <div className={styles.screen}>
      <form className={styles.card} onSubmit={onSubmit}>
        <h1 className={styles.title}>Mega Viewer</h1>
        <p className={styles.subtitle}>Sign in to your mega.nz account</p>

        <label className={styles.label}>
          <span>Email</span>
          <input
            type="email"
            autoComplete="username"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            disabled={submitting}
          />
        </label>

        <label className={styles.label}>
          <span>Password</span>
          <input
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            disabled={submitting}
          />
        </label>

        {error && <div className={styles.error}>{error}</div>}

        <button type="submit" className={styles.submit} disabled={submitting}>
          {submitting ? 'Signing in...' : 'Sign in'}
        </button>

        <p className={styles.note}>
          Credentials are stored locally, encrypted by your operating system.
        </p>
      </form>
    </div>
  )
}
