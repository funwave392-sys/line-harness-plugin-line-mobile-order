import liff from '@line/liff'
import { render } from 'preact'
import { useCallback, useEffect, useState } from 'preact/hooks'
import { api, ApiError, newKey, yen } from '../shared/api'
import {
  addToCart,
  CartList,
  cartCount,
  cartTotal,
  ItemDialog,
  MenuView,
  OrderStatusBadge,
  timeHm,
  toRequestLines,
  type CartLine,
  type Category,
  type Item,
  type OrderView,
} from '../shared/menu'
import '../shared/style.css'
import { VoiceOrder } from './voice'

interface Availability {
  ok: boolean
  reason?: string
}

interface LiffConfig {
  liffId: string | null
  devLogin: boolean
  store: { serviceMode: 'dine_in' | 'takeout' | 'both' | null; storeName: string; openTime: string; closeTime: string; lastOrderTime: string | null }
  dineIn: Availability
  takeout: Availability
  points: boolean
  voiceOrder: boolean
}

interface Session {
  token: string
  displayName: string | null
}

// ---- ログイン ----

const PARAM_KEY = 'mo-params'

/** LINEログインでいったん画面を離れても、テーブルQRなどの指定を覚えておく */
function readParams(): URLSearchParams {
  const p = new URLSearchParams(location.search)
  if (p.has('t') || p.has('mode')) {
    try {
      sessionStorage.setItem(PARAM_KEY, p.toString())
    } catch {
      // 保存できなくても続ける
    }
    return p
  }
  try {
    return new URLSearchParams(sessionStorage.getItem(PARAM_KEY) ?? '')
  } catch {
    return p
  }
}

async function liffIdToken(liffId: string): Promise<string> {
  await liff.init({ liffId })
  if (!liff.isLoggedIn()) {
    liff.login({ redirectUri: location.href })
    return new Promise(() => {}) // ログイン画面へ移動
  }
  const token = liff.getIDToken()
  if (!token) throw new Error('LINEのログイン情報を取得できませんでした。LINEアプリから開き直してください。')
  return token
}

function DevLogin({ onToken }: { onToken: (t: string) => void }) {
  const saved = (() => {
    try {
      return localStorage.getItem('devLineUserId')
    } catch {
      return null
    }
  })()
  const [userId, setUserId] = useState(
    saved ?? `U${Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('')}`,
  )
  const [name, setName] = useState('テスト太郎')
  return (
    <div class="wrap">
      <div class="notice">ローカル確認用の開発ログインです（localhost でだけ表示されます）。</div>
      <div class="card">
        <label>LINEユーザーID（U + 英数字32桁）</label>
        <input value={userId} onInput={e => setUserId((e.target as HTMLInputElement).value)} />
        <label>表示名</label>
        <input value={name} onInput={e => setName((e.target as HTMLInputElement).value)} />
        <p />
        <button
          class="primary block"
          onClick={() => {
            try {
              localStorage.setItem('devLineUserId', userId)
            } catch {
              // 保存できなくても続ける
            }
            onToken(`dev:${userId}:${name}`)
          }}
        >
          この内容でログイン
        </button>
      </div>
    </div>
  )
}

// ---- 共通 ----

function useMenu(kind: 'dine_in' | 'takeout', at: string | null) {
  const [categories, setCategories] = useState<Category[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const reload = useCallback(async () => {
    try {
      setCategories((await api<{ categories: Category[] }>(`/menu?kind=${kind}${at ? `&at=${encodeURIComponent(at)}` : ''}`)).categories)
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e))
    }
  }, [kind, at])
  useEffect(() => {
    void reload()
  }, [reload])
  return { categories, error, reload }
}

function errMsg(e: unknown) {
  return e instanceof ApiError ? e.message : String(e)
}

function OrderList({ orders, takeout }: { orders: OrderView[]; takeout?: boolean }) {
  return (
    <div>
      {orders.map(o => (
        <div class="card" key={o.id}>
          <div class="row">
            <strong>注文 {o.orderNo}</strong>
            <span class="muted">{timeHm(o.createdAt)}</span>
            {o.mine === false && <span class="tag gray">同じテーブルの方</span>}
            {o.source === 'staff' && <span class="tag gray">スタッフが入力</span>}
            <span class="grow" />
            <OrderStatusBadge status={o.status} takeout={takeout} />
          </div>
          {o.items.map(i => (
            <div class={`line ${i.cancelled ? 'cancelled' : ''}`} key={i.id}>
              <div class="grow">
                {i.name} × {i.quantity}
                {i.options.length > 0 && <div class="opts">{i.options.map(op => op.choice).join('・')}</div>}
              </div>
              <div>{yen(i.lineTotalYen)}</div>
            </div>
          ))}
          {o.note && <div class="muted">備考: {o.note}</div>}
        </div>
      ))}
    </div>
  )
}

// ---- 店内 ----

function DineIn({ session, tableToken, config }: { session: Session; tableToken: string; config: LiffConfig }) {
  const [table, setTable] = useState<{ token: string; label: string } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [tab, setTab] = useState<'menu' | 'history'>('menu')
  const [cart, setCart] = useState<CartLine[]>([])
  const [picking, setPicking] = useState<Item | null>(null)
  const [cartOpen, setCartOpen] = useState(false)
  const [voiceOpen, setVoiceOpen] = useState(false)
  const [note, setNote] = useState('')
  const [orderKey, setOrderKey] = useState(newKey())
  const [sending, setSending] = useState(false)
  const [done, setDone] = useState<string | null>(null)
  const [check, setCheck] = useState<{ check: any; orders: OrderView[] } | null>(null)
  const menu = useMenu('dine_in', null)

  useEffect(() => {
    api<{ tableSession: string; table: { label: string } }>('/table/join', { body: { tableToken }, token: session.token })
      .then(r => setTable({ token: r.tableSession, label: r.table.label }))
      .catch(e => setError(errMsg(e)))
  }, [tableToken, session.token])

  const loadCheck = useCallback(async () => {
    if (!table) return
    try {
      setCheck(await api('/table/check', { token: session.token, headers: { 'X-Table-Session': table.token } }))
    } catch (e) {
      setError(errMsg(e))
    }
  }, [table, session.token])

  useEffect(() => {
    void loadCheck()
    const t = setInterval(loadCheck, 20_000)
    return () => clearInterval(t)
  }, [loadCheck])

  const send = async () => {
    if (!table) return
    setSending(true)
    setError(null)
    try {
      const r = await api<{ orderNo: number }>('/table/orders', {
        body: { lines: toRequestLines(cart), note },
        token: session.token,
        headers: { 'X-Table-Session': table.token, 'Idempotency-Key': orderKey },
      })
      setCart([])
      setNote('')
      setCartOpen(false)
      setOrderKey(newKey())
      setDone(`ご注文を受け付けました（注文番号 ${r.orderNo}）。`)
      setTab('history')
      void loadCheck()
    } catch (e) {
      setError(errMsg(e))
      if (e instanceof ApiError && (e.code === 'sold_out' || e.code === 'item_unavailable')) void menu.reload()
    } finally {
      setSending(false)
    }
  }

  if (!table) {
    return (
      <div class="wrap">
        {error ? <div class="error">{error}</div> : <p class="muted center">テーブルを確認しています…</p>}
      </div>
    )
  }
  const closed = check && check.check.status !== 'open'
  return (
    <div class="pad-bottom">
      <div class="topbar">
        <div class="wrap">
          <span class="title">{config.store.storeName}</span>
          <span class="badge">テーブル {table.label}</span>
        </div>
      </div>
      <div class="wrap" style={{ maxWidth: 720 }}>
        <div class="tabs">
          <button class={tab === 'menu' ? 'active' : ''} onClick={() => setTab('menu')}>
            メニュー
          </button>
          <button class={tab === 'history' ? 'active' : ''} onClick={() => setTab('history')}>
            注文履歴・お会計
          </button>
        </div>
        {done && <div class="success">{done}</div>}
        {error && <div class="error">{error}</div>}
        {closed && <div class="notice">お会計が済みました。ありがとうございました。</div>}
        {tab === 'menu' && !closed && config.voiceOrder && menu.categories && <VoiceButton onClick={() => setVoiceOpen(true)} />}
        {tab === 'menu' && !closed && (menu.categories ? <MenuView categories={menu.categories} onPick={setPicking} /> : <p class="muted">読み込み中…</p>)}
        {tab === 'history' && check && (
          <div>
            {check.orders.length === 0 ? <p class="muted">まだ注文はありません。</p> : <OrderList orders={check.orders} />}
            <div class="card">
              <div class="total-row">
                <span>このテーブルの合計</span>
                <span>{yen(check.check.totalYen)}</span>
              </div>
              <p class="muted">
                お会計はお帰りの際にレジでお願いします。{config.points && 'お支払い後、LINEの会員カードにポイントが付きます。'}
              </p>
            </div>
          </div>
        )}
      </div>
      {picking && (
        <ItemDialog
          item={picking}
          onClose={() => setPicking(null)}
          onAdd={(ids, q) => {
            setCart(c => addToCart(c, picking, ids, q))
            setPicking(null)
            setDone(null)
          }}
        />
      )}
      {voiceOpen && menu.categories && (
        <VoiceOrder
          kind="dine_in"
          at={null}
          categories={menu.categories}
          token={session.token}
          onClose={() => setVoiceOpen(false)}
          onAdd={(lines, allergy) => {
            setCart(c => lines.reduce((acc, l) => addToCart(acc, l.item, l.choiceIds, l.quantity), c))
            // アレルギーの話はご要望欄にも残す（キッチンの画面に出る）。スタッフへの声かけもお願いしている
            if (allergy.length) setNote(n => n || allergy.join('、').slice(0, 200))
            setVoiceOpen(false)
            setDone(null)
            setCartOpen(true)
          }}
        />
      )}
      {cartOpen && (
        <div class="modal-back" onClick={e => e.target === e.currentTarget && setCartOpen(false)}>
          <div class="modal">
            <h2 style={{ marginTop: 0 }}>ご注文の確認（テーブル {table.label}）</h2>
            <CartList cart={cart} setCart={setCart} />
            <label>ご要望（任意）</label>
            <input value={note} maxLength={200} onInput={e => setNote((e.target as HTMLInputElement).value)} placeholder="例：取り皿を2枚" />
            {error && <div class="error">{error}</div>}
            <p />
            <button class="primary block" disabled={sending || cart.length === 0} onClick={send}>
              {sending ? '送信中…' : 'この内容で注文する'}
            </button>
            <p />
            <button class="block" onClick={() => setCartOpen(false)}>
              メニューに戻る
            </button>
          </div>
        </div>
      )}
      {cart.length > 0 && !cartOpen && (
        <div class="bottom-bar">
          <div class="inner">
            <div class="grow">
              <strong>{cartCount(cart)}点</strong> {yen(cartTotal(cart))}
            </div>
            <button class="primary" onClick={() => setCartOpen(true)}>
              注文内容を確認
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

function VoiceButton({ onClick }: { onClick: () => void }) {
  return (
    <button class="block voice-btn" onClick={onClick}>
      🎤 話して注文する
      <span class="muted small-text">「唐揚げ定食ふたつ」のように話すと、カートの候補を作ります</span>
    </button>
  )
}

// ---- テイクアウト ----

interface Slot {
  at: string
  label: string
  remaining: number | null
}

function MyOrders({ session }: { session: Session }) {
  const [data, setData] = useState<{ checks: any[] } | null>(null)
  const load = useCallback(() => {
    api<{ checks: any[] }>('/me/orders', { token: session.token }).then(setData).catch(() => {})
  }, [session.token])
  useEffect(() => {
    load()
    const t = setInterval(load, 20_000)
    return () => clearInterval(t)
  }, [load])
  const list = (data?.checks ?? []).filter(c => c.kind === 'takeout')
  if (list.length === 0) return null
  return (
    <div>
      <h2>ご注文の状況</h2>
      {list.slice(0, 3).map(c => (
        <div key={c.id}>
          <p class="muted">
            受け取り {timeHm(c.pickupAt)} ・ 合計 {yen(c.totalYen)}
            {c.status === 'cancelled' && '（取り消し）'}
          </p>
          <OrderList orders={c.orders} takeout />
        </div>
      ))}
    </div>
  )
}

function Takeout({ session, config }: { session: Session; config: LiffConfig }) {
  const [slots, setSlots] = useState<Slot[] | null>(null)
  const [slotsReason, setSlotsReason] = useState<string | null>(null)
  const [slot, setSlot] = useState<string | null>(null)
  const [cart, setCart] = useState<CartLine[]>([])
  const [picking, setPicking] = useState<Item | null>(null)
  const [cartOpen, setCartOpen] = useState(false)
  const [voiceOpen, setVoiceOpen] = useState(false)
  const [name, setName] = useState(session.displayName ?? '')
  const [note, setNote] = useState('')
  const [orderKey, setOrderKey] = useState(newKey())
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)
  const menu = useMenu('takeout', slot)

  const loadSlots = useCallback(async () => {
    const r = await api<{ available: boolean; reason?: string; slots: Slot[] }>('/takeout/slots')
    setSlots(r.slots)
    setSlotsReason(r.available ? null : r.reason ?? null)
    setSlot(s => (s && r.slots.some(x => x.at === s) ? s : (r.slots.find(x => x.remaining !== 0)?.at ?? null)))
  }, [])
  useEffect(() => {
    void loadSlots().catch(e => setError(errMsg(e)))
  }, [loadSlots])

  const send = async () => {
    if (!slot) return
    setSending(true)
    setError(null)
    try {
      const r = await api<{ orderNo: number; pickupAt: string }>('/takeout/orders', {
        body: { lines: toRequestLines(cart), note, pickupAt: slot, customerName: name },
        token: session.token,
        headers: { 'Idempotency-Key': orderKey },
      })
      setCart([])
      setNote('')
      setCartOpen(false)
      setOrderKey(newKey())
      setDone(`ご注文を受け付けました。注文番号 ${r.orderNo}、受け取りは ${timeHm(r.pickupAt)} です。お支払いはお店でお願いします。`)
      void loadSlots()
    } catch (e) {
      setError(errMsg(e))
      if (e instanceof ApiError && (e.code === 'pickup_full' || e.code === 'pickup_unavailable')) void loadSlots()
      if (e instanceof ApiError && (e.code === 'sold_out' || e.code === 'item_unavailable')) void menu.reload()
    } finally {
      setSending(false)
    }
  }

  return (
    <div class="pad-bottom">
      <div class="topbar">
        <div class="wrap">
          <span class="title">{config.store.storeName}</span>
          <span class="badge">テイクアウト</span>
        </div>
      </div>
      <div class="wrap" style={{ maxWidth: 720 }}>
        {done && <div class="success">{done}</div>}
        <MyOrders session={session} />
        {slotsReason ? (
          <div class="notice">{slotsReason}</div>
        ) : (
          <>
            <div class="card">
              <label for="slot">受け取り時間</label>
              <select id="slot" value={slot ?? ''} onChange={e => setSlot((e.target as HTMLSelectElement).value)}>
                {(slots ?? []).map(s => (
                  <option key={s.at} value={s.at} disabled={s.remaining === 0}>
                    {s.label}
                    {s.remaining === 0 ? '（満席）' : ''}
                  </option>
                ))}
              </select>
            </div>
            {error && !cartOpen && <div class="error">{error}</div>}
            {config.voiceOrder && menu.categories && slot && <VoiceButton onClick={() => setVoiceOpen(true)} />}
            {menu.categories ? <MenuView categories={menu.categories} onPick={setPicking} /> : <p class="muted">読み込み中…</p>}
          </>
        )}
      </div>
      {picking && (
        <ItemDialog
          item={picking}
          onClose={() => setPicking(null)}
          onAdd={(ids, q) => {
            setCart(c => addToCart(c, picking, ids, q))
            setPicking(null)
            setDone(null)
          }}
        />
      )}
      {voiceOpen && menu.categories && (
        <VoiceOrder
          kind="takeout"
          at={slot}
          categories={menu.categories}
          token={session.token}
          onClose={() => setVoiceOpen(false)}
          onAdd={(lines, allergy) => {
            setCart(c => lines.reduce((acc, l) => addToCart(acc, l.item, l.choiceIds, l.quantity), c))
            // アレルギーの話はご要望欄にも残す（キッチンの画面に出る）。スタッフへの声かけもお願いしている
            if (allergy.length) setNote(n => n || allergy.join('、').slice(0, 200))
            setVoiceOpen(false)
            setDone(null)
            setCartOpen(true)
          }}
        />
      )}
      {cartOpen && (
        <div class="modal-back" onClick={e => e.target === e.currentTarget && setCartOpen(false)}>
          <div class="modal">
            <h2 style={{ marginTop: 0 }}>ご注文の確認</h2>
            <CartList cart={cart} setCart={setCart} />
            <label>受け取り時間</label>
            <select value={slot ?? ''} onChange={e => setSlot((e.target as HTMLSelectElement).value)}>
              {(slots ?? []).map(s => (
                <option key={s.at} value={s.at} disabled={s.remaining === 0}>
                  {s.label}
                  {s.remaining === 0 ? '（満席）' : ''}
                </option>
              ))}
            </select>
            <label>お名前（受け取りのときに確認します）</label>
            <input value={name} maxLength={40} onInput={e => setName((e.target as HTMLInputElement).value)} />
            <label>ご要望（任意）</label>
            <input value={note} maxLength={200} onInput={e => setNote((e.target as HTMLInputElement).value)} placeholder="例：お箸は不要です" />
            <p class="muted">お支払いは、受け取りのときにお店でお願いします。</p>
            {error && <div class="error">{error}</div>}
            <button class="primary block" disabled={sending || cart.length === 0 || !slot || !name.trim()} onClick={send}>
              {sending ? '送信中…' : `この内容で注文する（${yen(cartTotal(cart))}）`}
            </button>
            <p />
            <button class="block" onClick={() => setCartOpen(false)}>
              メニューに戻る
            </button>
          </div>
        </div>
      )}
      {cart.length > 0 && !cartOpen && (
        <div class="bottom-bar">
          <div class="inner">
            <div class="grow">
              <strong>{cartCount(cart)}点</strong> {yen(cartTotal(cart))}
            </div>
            <button class="primary" onClick={() => setCartOpen(true)}>
              注文内容を確認
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

// ---- 入口 ----

function Home({ config, onTable, onTakeout, devLogin }: { config: LiffConfig; onTable: (t: string) => void; onTakeout: () => void; devLogin: boolean }) {
  const [error, setError] = useState<string | null>(null)
  const [manual, setManual] = useState('')
  const mode = config.store.serviceMode
  const scan = async () => {
    setError(null)
    try {
      const r = await liff.scanCodeV2()
      const value = r.value ?? ''
      const token = value.includes('t=') ? new URL(value).searchParams.get('t') : value
      if (!token) throw new Error('テーブルのQRコードを読み取ってください。')
      onTable(token)
    } catch (e) {
      setError(errMsg(e))
    }
  }
  return (
    <div class="wrap">
      <h1>{config.store.storeName}</h1>
      {!mode && <div class="notice">ただいま準備中です。</div>}
      {(mode === 'dine_in' || mode === 'both') && (
        <div class="card">
          <h2 style={{ marginTop: 0 }}>店内でご注文</h2>
          {config.dineIn.ok ? (
            <>
              <p class="muted">テーブルに置いてあるQRコードを読み取ってください。</p>
              {!devLogin && (
                <button class="primary block" onClick={scan}>
                  QRコードを読み取る
                </button>
              )}
              {devLogin && (
                <>
                  <label>（開発用）テーブルのQRのURLかトークン</label>
                  <input value={manual} onInput={e => setManual((e.target as HTMLInputElement).value)} />
                  <p />
                  <button
                    class="primary block"
                    onClick={() => onTable(manual.includes('t=') ? new URL(manual).searchParams.get('t') ?? '' : manual.trim())}
                  >
                    席に着く
                  </button>
                </>
              )}
            </>
          ) : (
            <p class="muted">{config.dineIn.reason}</p>
          )}
        </div>
      )}
      {(mode === 'takeout' || mode === 'both') && (
        <div class="card">
          <h2 style={{ marginTop: 0 }}>テイクアウト</h2>
          <p class="muted">受け取り時間を選んで、事前にご注文いただけます。</p>
          <button class="primary block" onClick={onTakeout}>
            テイクアウトを注文する・状況を見る
          </button>
        </div>
      )}
      {error && <div class="error">{error}</div>}
      <p class="muted center">
        営業時間 {config.store.openTime}〜{config.store.closeTime}
      </p>
    </div>
  )
}

function App() {
  const [config, setConfig] = useState<LiffConfig | null>(null)
  const [session, setSession] = useState<Session | null>(null)
  const [needDev, setNeedDev] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [view, setView] = useState<{ type: 'home' } | { type: 'table'; token: string } | { type: 'takeout' }>({ type: 'home' })

  const startSession = useCallback(async (idToken: string) => {
    const r = await api<{ sessionToken: string; displayName: string | null }>('/liff/session', { body: { idToken } })
    setSession({ token: r.sessionToken, displayName: r.displayName })
  }, [])

  useEffect(() => {
    ;(async () => {
      const c = await api<LiffConfig>('/liff/config')
      setConfig(c)
      const wantDev = c.devLogin && (!c.liffId || new URLSearchParams(location.search).has('dev'))
      if (wantDev) {
        setNeedDev(true)
      } else {
        if (!c.liffId) throw new Error('LIFF_ID が設定されていません。')
        await startSession(await liffIdToken(c.liffId))
      }
      const p = readParams()
      const t = p.get('t')
      if (t) setView({ type: 'table', token: t })
      else if (p.get('mode') === 'takeout') setView({ type: 'takeout' })
    })().catch(e => setError(errMsg(e)))
  }, [startSession])

  // セッションは1時間。切れたら開き直す
  useEffect(() => {
    const t = setTimeout(() => location.reload(), 55 * 60_000)
    return () => clearTimeout(t)
  }, [session])

  if (error) return <div class="wrap"><div class="error">{error}</div></div>
  if (!config) return <div class="wrap"><p class="muted center">読み込み中…</p></div>
  if (needDev && !session) return <DevLogin onToken={t => startSession(t).catch(e => setError(errMsg(e)))} />
  if (!session) return <div class="wrap"><p class="muted center">LINEでログインしています…</p></div>
  if (view.type === 'table') return <DineIn session={session} tableToken={view.token} config={config} />
  if (view.type === 'takeout') return <Takeout session={session} config={config} />
  return (
    <Home
      config={config}
      devLogin={needDev}
      onTable={token => setView({ type: 'table', token })}
      onTakeout={() => setView({ type: 'takeout' })}
    />
  )
}

render(<App />, document.getElementById('app')!)
