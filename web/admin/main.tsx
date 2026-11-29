import { render } from 'preact'
import { useEffect, useState } from 'preact/hooks'
import { api } from '../shared/api'
import { currentStaff, doLogout, LoginForm, type StaffUser } from '../shared/login'
import '../shared/style.css'
import { errText } from '../shared/ui'
import { MenuPage } from './menu'
import { VoiceCommand } from './voice'
import { AuditPage, ClaudePage, CustomersPage, SalesPage, SettingsPage, SetupWizard, StaffPage, StatusPage, TablesPage, type Config } from './pages'

type Tab = 'sales' | 'menu' | 'tables' | 'settings' | 'staff' | 'customers' | 'status' | 'claude' | 'audit' | 'password'

const TABS: [Tab, string][] = [
  ['sales', '売上・伝票'],
  ['menu', 'メニュー'],
  ['tables', 'テーブル・QR'],
  ['settings', 'お店の設定・通知'],
  ['staff', 'スタッフ'],
  ['customers', 'お客さま'],
  ['status', '連携の状態'],
  ['claude', 'Claude 連携'],
  ['audit', '操作ログ'],
  ['password', 'パスワード'],
]

function PasswordPage() {
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  return (
    <div class="card" style={{ maxWidth: 480 }}>
      <h2 style={{ marginTop: 0 }}>パスワード変更</h2>
      <label>現在のパスワード</label>
      <input type="password" autocomplete="current-password" value={current} onInput={e => setCurrent((e.target as HTMLInputElement).value)} />
      <label>新しいパスワード（10文字以上）</label>
      <input type="password" autocomplete="new-password" value={next} onInput={e => setNext((e.target as HTMLInputElement).value)} />
      {msg && <div class={msg.ok ? 'success' : 'error'}>{msg.text}</div>}
      <p />
      <button
        class="primary"
        disabled={!current || !next}
        onClick={async () => {
          try {
            await api('/auth/password', { body: { currentPassword: current, newPassword: next } })
            setMsg({ ok: true, text: '変更しました。もう一度ログインしてください。' })
            setTimeout(() => location.reload(), 1500)
          } catch (e) {
            setMsg({ ok: false, text: errText(e) })
          }
        }}
      >
        変更する
      </button>
    </div>
  )
}

function Main({ staff }: { staff: StaffUser }) {
  const [config, setConfig] = useState<Config | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [voiceReady, setVoiceReady] = useState(false)
  // 声で指示で設定やメニューが変わったら、開いている画面を読み直す
  const [reloadKey, setReloadKey] = useState(0)
  const [tab, setTab] = useState<Tab>(() => {
    try {
      return (localStorage.getItem('adminTab') as Tab) || 'sales'
    } catch {
      return 'sales'
    }
  })
  const loadConfig = () =>
    api<{ config: Config; voiceCommandReady?: boolean }>('/admin/config')
      .then(r => {
        setConfig(r.config)
        setVoiceReady(r.voiceCommandReady === true)
      })
      .catch(e => setError(errText(e)))
  useEffect(() => {
    void loadConfig()
  }, [])
  const pick = (t: Tab) => {
    setTab(t)
    try {
      localStorage.setItem('adminTab', t)
    } catch {
      // 保存できなくても続ける
    }
  }
  if (error) return <div class="wrap"><div class="error">{error}</div></div>
  if (!config) return <div class="wrap"><p class="muted center">読み込み中…</p></div>
  if (!config.serviceMode) return <SetupWizard onDone={loadConfig} />
  return (
    <div>
      <div class="topbar">
        <div class="wrap-wide">
          <span class="title">{config.storeName} 管理画面</span>
          <a class="btn small" href="/staff/">
            スタッフ画面
          </a>
          <span class="muted">{staff.displayName}</span>
          <button class="small" onClick={doLogout}>
            ログアウト
          </button>
        </div>
      </div>
      <div class="wrap-wide">
        {voiceReady && <VoiceCommand onChanged={() => setReloadKey(k => k + 1)} />}
        <div class="tabs">
          {TABS.map(([k, label]) => (
            <button key={k} class={tab === k ? 'active' : ''} onClick={() => pick(k)}>
              {label}
            </button>
          ))}
        </div>
        <div key={reloadKey}>
          {tab === 'sales' && <SalesPage />}
        {tab === 'menu' && <MenuPage />}
        {tab === 'tables' && <TablesPage />}
        {tab === 'settings' && <SettingsPage />}
        {tab === 'staff' && <StaffPage me={staff.id} />}
        {tab === 'customers' && <CustomersPage />}
        {tab === 'status' && <StatusPage />}
        {tab === 'claude' && <ClaudePage />}
        {tab === 'audit' && <AuditPage />}
        {tab === 'password' && <PasswordPage />}
        </div>
      </div>
    </div>
  )
}

function App() {
  const [staff, setStaff] = useState<StaffUser | null | undefined>(undefined)
  useEffect(() => {
    currentStaff().then(setStaff)
  }, [])
  if (staff === undefined) return <div class="wrap"><p class="muted center">読み込み中…</p></div>
  if (!staff) return <LoginForm title="Zerdy 管理画面" onLogin={setStaff} />
  if (staff.role !== 'owner') {
    return (
      <div class="wrap">
        <div class="notice">管理画面はオーナーだけが使えます。</div>
        <a class="btn primary" href="/staff/">
          スタッフ画面へ
        </a>{' '}
        <button onClick={doLogout}>ログアウト</button>
      </div>
    )
  }
  return <Main staff={staff} />
}

render(<App />, document.getElementById('app')!)
