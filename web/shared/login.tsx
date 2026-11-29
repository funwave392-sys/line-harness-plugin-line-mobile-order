import { useState } from 'preact/hooks'
import { api, ApiError } from './api'

export interface StaffUser {
  id: string
  loginId: string
  displayName: string
  role: 'owner' | 'staff'
}

export function LoginForm({ title, onLogin }: { title: string; onLogin: (s: StaffUser) => void }) {
  const [loginId, setLoginId] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const submit = async (e: Event) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      const r = await api<{ staff: StaffUser }>('/auth/login', { body: { loginId, password } })
      setPassword('')
      onLogin(r.staff)
    } catch (err) {
      setError(err instanceof ApiError ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div class="wrap">
      <h1>{title}</h1>
      <form class="card" onSubmit={submit}>
        <label for="loginId">ログインID</label>
        <input id="loginId" autocomplete="username" value={loginId} onInput={e => setLoginId((e.target as HTMLInputElement).value)} />
        <label for="password">パスワード</label>
        <input
          id="password"
          type="password"
          autocomplete="current-password"
          value={password}
          onInput={e => setPassword((e.target as HTMLInputElement).value)}
        />
        {error && <div class="error">{error}</div>}
        <p />
        <button class="primary block" type="submit" disabled={busy || !loginId || !password}>
          {busy ? 'ログイン中…' : 'ログイン'}
        </button>
      </form>
    </div>
  )
}

export async function currentStaff(): Promise<StaffUser | null> {
  try {
    return (await api<{ staff: StaffUser }>('/auth/me')).staff
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) return null
    throw e
  }
}

export async function doLogout() {
  await api('/auth/logout', { body: {} }).catch(() => {})
  location.reload()
}
