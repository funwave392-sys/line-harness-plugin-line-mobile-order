import { render } from 'preact'
import { useCallback, useEffect, useMemo, useRef, useState } from 'preact/hooks'
import { api, ApiError, newKey, yen } from '../shared/api'
import { currentStaff, doLogout, LoginForm, type StaffUser } from '../shared/login'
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
import { PAYMENT_LABEL, PAYMENT_METHODS } from '../shared/ui'
import '../shared/style.css'

interface CheckV {
  id: string
  paymentMethod?: string | null
  kind: 'dine_in' | 'takeout'
  tableId: string | null
  tableLabel: string | null
  status: string
  checkNo: number
  customerName: string | null
  pickupAt: string | null
  subtotalYen: number
  discountYen: number
  totalYen: number
  openedAt: string
}

interface Board {
  now: string
  orderingPaused: boolean
  checks: CheckV[]
  orders: OrderView[]
}

interface Ctx {
  staff: StaffUser
  store: { storeName: string; serviceMode: string | null }
  pointsAvailable: boolean
  tables: { id: string; label: string; seats: number }[]
}

const errMsg = (e: unknown) => (e instanceof ApiError ? e.message : String(e))

// ---- 新しい注文の音（画面を開いている間だけ。LINEの通数は使わない） ----

let audio: AudioContext | null = null
function enableSound() {
  audio ??= new AudioContext()
  void audio.resume()
}
function chime() {
  if (!audio || audio.state !== 'running') return
  const t0 = audio.currentTime
  for (const [i, f] of [880, 1320, 880].entries()) {
    const o = audio.createOscillator()
    const g = audio.createGain()
    o.frequency.value = f
    g.gain.setValueAtTime(0.0001, t0 + i * 0.22)
    g.gain.exponentialRampToValueAtTime(0.4, t0 + i * 0.22 + 0.02)
    g.gain.exponentialRampToValueAtTime(0.0001, t0 + i * 0.22 + 0.2)
    o.connect(g).connect(audio.destination)
    o.start(t0 + i * 0.22)
    o.stop(t0 + i * 0.22 + 0.21)
  }
}

function useBoard() {
  const [board, setBoard] = useState<Board | null>(null)
  const [error, setError] = useState<string | null>(null)
  const seen = useRef<Set<string> | null>(null)
  const [fresh, setFresh] = useState<Set<string>>(new Set())
  const load = useCallback(async () => {
    try {
      const b = await api<Board>('/staff/board')
      const ids = new Set(b.orders.filter(o => o.status === 'new').map(o => o.id))
      if (seen.current) {
        const added = [...ids].filter(id => !seen.current!.has(id))
        if (added.length) {
          chime()
          setFresh(f => new Set([...f, ...added]))
        }
      }
      seen.current = new Set([...(seen.current ?? []), ...ids])
      setBoard(b)
      setError(null)
    } catch (e) {
      setError(errMsg(e))
    }
  }, [])
  useEffect(() => {
    void load()
    const t = setInterval(load, 5000)
    return () => clearInterval(t)
  }, [load])
  return { board, error, reload: load, fresh, clearFresh: (id: string) => setFresh(f => new Set([...f].filter(x => x !== id))) }
}

function where(c: CheckV | undefined): string {
  if (!c) return ''
  return c.kind === 'dine_in' ? (c.tableLabel ?? '-') : `持帰 ${c.customerName ?? ''}`.trim()
}

// ---- キッチン ----

const NEXT: Record<string, { to: string; label: string }> = {
  new: { to: 'accepted', label: '受付' },
  accepted: { to: 'cooking', label: '調理開始' },
  cooking: { to: 'ready', label: 'できあがり' },
}

function Kitchen({ b, reload, fresh, clearFresh }: { b: Board; reload: () => void; fresh: Set<string>; clearFresh: (id: string) => void }) {
  const [error, setError] = useState<string | null>(null)
  const [showReady, setShowReady] = useState(true)
  const checks = useMemo(() => new Map(b.checks.map(c => [c.id, c])), [b.checks])
  const active = b.orders.filter(o => ['new', 'accepted', 'cooking'].includes(o.status))
  const ready = b.orders.filter(o => o.status === 'ready')
  const act = async (path: string, body: unknown) => {
    setError(null)
    try {
      await api(path, { body })
      reload()
    } catch (e) {
      setError(errMsg(e))
    }
  }
  const ticket = (o: OrderView) => {
    const c = checks.get(o.checkId)
    const next = NEXT[o.status]
    return (
      <div class={`ticket ${fresh.has(o.id) ? 'is-new' : ''}`} key={o.id} onClick={() => clearFresh(o.id)}>
        <div class="head">
          <span class="where">{where(c)}</span>
          <OrderStatusBadge status={o.status} takeout={c?.kind === 'takeout'} />
        </div>
        <div class="muted">
          注文{o.orderNo} ・ {timeHm(o.createdAt)}
          {c?.kind === 'takeout' && ` ・ 受取 ${timeHm(c.pickupAt)}`}
          {o.source === 'staff' && ` ・ ${o.staffName ?? 'スタッフ'}入力`}
        </div>
        {o.items
          .filter(i => !i.cancelled)
          .map(i => (
            <div class={`item ${i.kitchenDone ? 'done' : ''}`} key={i.id}>
              <span class="q">×{i.quantity}</span>
              <span class="grow">
                {i.name}
                {i.options.length > 0 && <div class="opts muted">{i.options.map(op => op.choice).join('・')}</div>}
              </span>
              <button class="small" onClick={() => act(`/staff/order-items/${i.id}/done`, { done: !i.kitchenDone })}>
                {i.kitchenDone ? '戻す' : 'できた'}
              </button>
            </div>
          ))}
        {o.note && <div class="notice">備考: {o.note}</div>}
        <p />
        <div class="row">
          {next && (
            <button class="primary grow" onClick={() => act(`/staff/orders/${o.id}/status`, { status: next.to })}>
              {next.label}
            </button>
          )}
          {o.status === 'ready' && (
            <button class="primary grow" onClick={() => act(`/staff/orders/${o.id}/status`, { status: 'served' })}>
              {c?.kind === 'takeout' ? '受け渡し済み' : '提供済み'}
            </button>
          )}
          {o.status === 'new' && (
            <button class="small" onClick={() => act(`/staff/orders/${o.id}/status`, { status: 'ready' })}>
              すぐ出す
            </button>
          )}
        </div>
      </div>
    )
  }
  return (
    <div>
      {error && <div class="error">{error}</div>}
      <h2>調理待ち・調理中（{active.length}）</h2>
      {active.length === 0 ? <p class="muted">いまはありません。</p> : <div class="board">{active.map(ticket)}</div>}
      <h2 class="row">
        <span>できあがり（{ready.length}）</span>
        <button class="small" onClick={() => setShowReady(s => !s)}>
          {showReady ? 'たたむ' : '開く'}
        </button>
      </h2>
      {showReady && <div class="board">{ready.map(ticket)}</div>}
    </div>
  )
}

// ---- ホール（テーブル・会計） ----

function CheckDetail({ checkId, ctx, onClose }: { checkId: string; ctx: Ctx; onClose: () => void }) {
  const [data, setData] = useState<{ check: CheckV; orders: OrderView[]; customers: { ref: number; displayName: string }[] } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [discount, setDiscount] = useState('0')
  const [recipient, setRecipient] = useState('all')
  const [method, setMethod] = useState<string | null>(null)
  const [moveTo, setMoveTo] = useState('')
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState<string | null>(null)
  const load = useCallback(async () => {
    try {
      setData(await api(`/staff/checks/${checkId}`))
    } catch (e) {
      setError(errMsg(e))
    }
  }, [checkId])
  useEffect(() => {
    void load()
  }, [load])
  const run = async (fn: () => Promise<unknown>, msg?: string) => {
    setBusy(true)
    setError(null)
    try {
      await fn()
      if (msg) setDone(msg)
      await load()
    } catch (e) {
      setError(errMsg(e))
      await load()
    } finally {
      setBusy(false)
    }
  }
  const askReason = (label: string) => {
    const r = prompt(`${label}の理由を入力してください`)
    return r && r.trim() ? r.trim() : null
  }
  if (!data) return null
  const c = data.check
  const d = Math.max(0, Math.floor(Number(discount) || 0))
  const free = ctx.tables.filter(t => t.id !== c.tableId)
  return (
    <div class="modal-back" onClick={e => e.target === e.currentTarget && onClose()}>
      <div class="modal">
        <div class="row">
          <h2 class="grow" style={{ margin: 0 }}>
            {where(c)} <span class="muted">伝票 {c.checkNo}</span>
          </h2>
          <button class="small" onClick={onClose}>
            閉じる
          </button>
        </div>
        {c.kind === 'takeout' && <p class="muted">受け取り {timeHm(c.pickupAt)}</p>}
        {done && <div class="success">{done}</div>}
        {error && <div class="error">{error}</div>}
        {data.orders.map(o => (
          <div key={o.id} style={{ marginTop: 10 }}>
            <div class="row">
              <strong>注文{o.orderNo}</strong>
              <span class="muted">
                {timeHm(o.createdAt)} {o.source === 'staff' ? `${o.staffName ?? ''}入力` : 'LINE'}
              </span>
              <span class="grow" />
              <OrderStatusBadge status={o.status} takeout={c.kind === 'takeout'} />
              {c.status === 'open' && o.status !== 'cancelled' && (
                <button
                  class="small danger"
                  disabled={busy}
                  onClick={() => {
                    const r = askReason('注文の取り消し')
                    if (r) void run(() => api(`/staff/orders/${o.id}/cancel`, { body: { reason: r } }))
                  }}
                >
                  取消
                </button>
              )}
            </div>
            {o.items.map(i => (
              <div class={`line ${i.cancelled ? 'cancelled' : ''}`} key={i.id}>
                <div class="grow">
                  {i.name} × {i.quantity}
                  {i.options.length > 0 && <div class="opts">{i.options.map(op => op.choice).join('・')}</div>}
                </div>
                <div>{yen(i.lineTotalYen)}</div>
                {c.status === 'open' && !i.cancelled && o.status !== 'cancelled' && (
                  <button
                    class="small"
                    disabled={busy}
                    onClick={() => {
                      const r = askReason('品目の取り消し')
                      if (r) void run(() => api(`/staff/order-items/${i.id}/cancel`, { body: { reason: r } }))
                    }}
                  >
                    取消
                  </button>
                )}
              </div>
            ))}
          </div>
        ))}
        <div class="total-row">
          <span>小計</span>
          <span>{yen(c.subtotalYen)}</span>
        </div>
        {c.status === 'open' ? (
          <div class="card" style={{ marginTop: 10 }}>
            <h3 style={{ marginTop: 0 }}>お会計（レジで支払いを受けてから押してください）</h3>
            <label>値引き（円）</label>
            <input type="number" inputMode="numeric" min={0} value={discount} onInput={e => setDiscount((e.target as HTMLInputElement).value)} />
            {ctx.pointsAvailable && (
              <>
                <label>会員カードのポイント</label>
                <select value={recipient} onChange={e => setRecipient((e.target as HTMLSelectElement).value)}>
                  <option value="all">注文した人それぞれに、その人の分</option>
                  {data.customers.map(cu => (
                    <option key={cu.ref} value={String(cu.ref)}>
                      全額を {cu.displayName} さんに
                    </option>
                  ))}
                  <option value="none">付けない</option>
                </select>
                {data.customers.length === 0 && (
                  <p class="muted">LINEで注文した人がいないため、ポイントは付きません。お客さまにテーブルのQRを読んでもらうと付けられます。</p>
                )}
              </>
            )}
            <div class="total-row">
              <span>お支払い</span>
              <span>{yen(Math.max(c.subtotalYen - d, 0))}</span>
            </div>
            <label>支払い方法</label>
            <div class="paygrid">
              {PAYMENT_METHODS.map(([v, label]) => (
                <button key={v} type="button" class={method === v ? 'active' : ''} aria-pressed={method === v} onClick={() => setMethod(v)}>
                  {label}
                </button>
              ))}
            </div>
            <button
              class="primary block"
              disabled={busy || d > c.subtotalYen || !method}
              onClick={() =>
                run(
                  () =>
                    api(`/staff/checks/${c.id}/pay`, {
                      body: {
                        expectedSubtotalYen: c.subtotalYen,
                        discountYen: d,
                        pointsRecipient: recipient === 'all' || recipient === 'none' ? recipient : Number(recipient),
                        paymentMethod: method,
                      },
                    }),
                  'お会計を記録しました。',
                )
              }
            >
              {method ? `${PAYMENT_LABEL[method]}で会計済みにする` : '支払い方法を選んでください'}
            </button>
            {c.kind === 'dine_in' && (
              <div class="row" style={{ marginTop: 12 }}>
                <select class="grow" value={moveTo} onChange={e => setMoveTo((e.target as HTMLSelectElement).value)}>
                  <option value="">席を移動する…</option>
                  {free.map(t => (
                    <option key={t.id} value={t.id}>
                      {t.label}
                    </option>
                  ))}
                </select>
                <button disabled={!moveTo || busy} onClick={() => run(() => api(`/staff/checks/${c.id}/move`, { body: { tableId: moveTo } }), '席を移動しました。')}>
                  移動
                </button>
              </div>
            )}
            <p />
            <button
              class="danger block"
              disabled={busy}
              onClick={() => {
                const r = askReason('伝票の取り消し')
                if (r) void run(() => api(`/staff/checks/${c.id}/cancel`, { body: { reason: r } }), '伝票を取り消しました。')
              }}
            >
              伝票を取り消す
            </button>
          </div>
        ) : (
          <div class="notice">
            この伝票は{c.status === 'paid' ? '会計済み' : '閉じています'}です（合計 {yen(c.totalYen)}
            {c.paymentMethod ? `・${PAYMENT_LABEL[c.paymentMethod]}` : ''}）。
          </div>
        )}
      </div>
    </div>
  )
}

function Hall({ b, ctx, reload }: { b: Board; ctx: Ctx; reload: () => void }) {
  const [open, setOpen] = useState<string | null>(null)
  // テーブルの表示は会計前の伝票だけ（会計済みで料理がまだのものはキッチンに残る）
  const byTable = new Map(b.checks.filter(c => c.kind === 'dine_in' && c.status === 'open').map(c => [c.tableId, c]))
  const takeouts = b.checks.filter(c => c.kind === 'takeout').sort((a, z) => (a.pickupAt ?? '').localeCompare(z.pickupAt ?? ''))
  const ordersOf = (id: string) => b.orders.filter(o => o.checkId === id && o.status !== 'cancelled')
  const attention = (id: string) => ordersOf(id).some(o => o.status === 'new' || o.status === 'ready')
  return (
    <div>
      {ctx.store.serviceMode !== 'takeout' && (
        <>
          <h2>テーブル</h2>
          <div class="tables">
            {ctx.tables.map(t => {
              const c = byTable.get(t.id)
              return (
                <button
                  key={t.id}
                  class={`table-tile ${c ? 'busy' : ''} ${c && attention(c.id) ? 'attention' : ''}`}
                  onClick={() => c && setOpen(c.id)}
                  disabled={!c}
                >
                  <span class="label">{t.label}</span>
                  {c ? (
                    <>
                      <span>{yen(c.totalYen)}</span>
                      <span class="muted">{timeHm(c.openedAt)}から</span>
                    </>
                  ) : (
                    <span class="muted">空席</span>
                  )}
                </button>
              )
            })}
          </div>
        </>
      )}
      {ctx.store.serviceMode !== 'dine_in' && (
        <>
          <h2>テイクアウト</h2>
          {takeouts.length === 0 && <p class="muted">いまはありません。</p>}
          {takeouts.map(c => (
            <div class="card row" key={c.id} onClick={() => setOpen(c.id)} style={{ cursor: 'pointer' }}>
              <strong>{timeHm(c.pickupAt)}</strong>
              <span class="grow">
                {c.customerName ?? 'お名前なし'} ・ 伝票{c.checkNo}
              </span>
              <span>{yen(c.totalYen)}</span>
              {c.status === 'paid' ? <span class="tag gray">会計済み</span> : <span class="tag">未会計</span>}
              {ordersOf(c.id).every(o => o.status === 'ready' || o.status === 'served') && <span class="st st-ready">できあがり</span>}
            </div>
          ))}
        </>
      )}
      {open && (
        <CheckDetail
          checkId={open}
          ctx={ctx}
          onClose={() => {
            setOpen(null)
            reload()
          }}
        />
      )}
    </div>
  )
}

// ---- ハンディ注文 ----

function TakeOrder({ ctx, onDone }: { ctx: Ctx; onDone: () => void }) {
  const mode = ctx.store.serviceMode
  const [kind, setKind] = useState<'dine_in' | 'takeout'>(mode === 'takeout' ? 'takeout' : 'dine_in')
  const [tableId, setTableId] = useState('')
  const [slots, setSlots] = useState<{ at: string; label: string; remaining: number | null }[]>([])
  const [pickupAt, setPickupAt] = useState('')
  const [name, setName] = useState('')
  const [phone, setPhone] = useState('')
  const [note, setNote] = useState('')
  const [categories, setCategories] = useState<Category[] | null>(null)
  const [cart, setCart] = useState<CartLine[]>([])
  const [picking, setPicking] = useState<Item | null>(null)
  const [key, setKey] = useState(newKey())
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    setCategories(null)
    setCart([])
    api<{ categories: Category[] }>(`/staff/menu?kind=${kind}`).then(r => setCategories(r.categories)).catch(e => setError(errMsg(e)))
    if (kind === 'takeout') {
      api<{ slots: typeof slots }>('/staff/takeout/slots').then(r => {
        setSlots(r.slots)
        setPickupAt(r.slots[0]?.at ?? '')
      })
    }
  }, [kind])

  const send = async () => {
    setBusy(true)
    setError(null)
    try {
      const r = await api<{ orderNo: number }>('/staff/orders', {
        body: { kind, tableId, pickupAt, customerName: name || undefined, customerPhone: phone || undefined, note, lines: toRequestLines(cart) },
        headers: { 'Idempotency-Key': key },
      })
      setDone(`注文${r.orderNo}を送りました。`)
      setCart([])
      setNote('')
      setName('')
      setPhone('')
      setKey(newKey())
      onDone()
    } catch (e) {
      setError(errMsg(e))
    } finally {
      setBusy(false)
    }
  }
  const ready = cart.length > 0 && (kind === 'dine_in' ? !!tableId : !!pickupAt && !!name.trim())
  return (
    <div class="pad-bottom">
      {mode === 'both' && (
        <div class="seg">
          <button class={kind === 'dine_in' ? 'active' : ''} onClick={() => setKind('dine_in')}>
            店内
          </button>
          <button class={kind === 'takeout' ? 'active' : ''} onClick={() => setKind('takeout')}>
            テイクアウト・電話
          </button>
        </div>
      )}
      <div class="card" style={{ marginTop: 10 }}>
        {kind === 'dine_in' ? (
          <>
            <label>テーブル番号</label>
            <div class="tables">
              {ctx.tables.map(t => (
                <button key={t.id} class={`table-tile ${tableId === t.id ? 'busy attention' : ''}`} style={{ minHeight: 56 }} onClick={() => setTableId(t.id)}>
                  <span class="label">{t.label}</span>
                </button>
              ))}
            </div>
          </>
        ) : (
          <>
            <label>受け取り時間</label>
            <select value={pickupAt} onChange={e => setPickupAt((e.target as HTMLSelectElement).value)}>
              {slots.map(s => (
                <option key={s.at} value={s.at}>
                  {s.label}
                  {s.remaining === 0 ? '（上限に達しています）' : s.remaining !== null ? `（残り${s.remaining}）` : ''}
                </option>
              ))}
            </select>
            <label>お名前</label>
            <input value={name} maxLength={40} onInput={e => setName((e.target as HTMLInputElement).value)} />
            <label>電話番号（任意）</label>
            <input value={phone} inputMode="tel" maxLength={20} onInput={e => setPhone((e.target as HTMLInputElement).value)} />
          </>
        )}
      </div>
      {done && <div class="success">{done}</div>}
      {error && <div class="error">{error}</div>}
      {categories ? <MenuView categories={categories} onPick={setPicking} compact /> : <p class="muted">読み込み中…</p>}
      {cart.length > 0 && (
        <div class="card" style={{ marginTop: 12 }}>
          <h3 style={{ marginTop: 0 }}>注文内容</h3>
          <CartList cart={cart} setCart={setCart} />
          <label>備考（任意）</label>
          <input value={note} maxLength={200} onInput={e => setNote((e.target as HTMLInputElement).value)} />
        </div>
      )}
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
      {cart.length > 0 && (
        <div class="bottom-bar">
          <div class="inner">
            <div class="grow">
              <strong>{cartCount(cart)}点</strong> {yen(cartTotal(cart))}
            </div>
            <button class="primary" disabled={!ready || busy} onClick={send}>
              {kind === 'dine_in' ? (tableId ? `${ctx.tables.find(t => t.id === tableId)?.label} に送る` : 'テーブルを選んでください') : '注文を送る'}
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

// ---- 売り切れ・受付停止 ----

function SoldOut({ b, reload }: { b: Board; reload: () => void }) {
  const [menu, setMenu] = useState<{ id: string; name: string; items: { id: string; name: string; soldOut: boolean; optionGroups: any[] }[] }[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const load = useCallback(() => api('/staff/menu').then(r => setMenu(r.categories)).catch(e => setError(errMsg(e))), [])
  useEffect(() => {
    void load()
  }, [load])
  const toggle = async (body: unknown) => {
    try {
      await api('/staff/sold-out', { body })
      await load()
    } catch (e) {
      setError(errMsg(e))
    }
  }
  return (
    <div>
      <div class="card row">
        <div class="grow">
          <strong>注文の受付</strong>
          <div class="muted">止めると、お客さまはLINEから注文できなくなります（スタッフの入力はできます）。</div>
        </div>
        <button
          class={b.orderingPaused ? 'primary' : 'danger'}
          onClick={async () => {
            await api('/staff/pause', { body: { paused: !b.orderingPaused } })
            reload()
          }}
        >
          {b.orderingPaused ? '受付を再開する' : '受付を止める'}
        </button>
      </div>
      {error && <div class="error">{error}</div>}
      {menu?.map(cat => (
        <div key={cat.id}>
          <h2>{cat.name}</h2>
          {cat.items.map(i => (
            <div class="card" key={i.id} style={{ padding: 10 }}>
              <div class="row">
                <span class="grow">{i.name}</span>
                <button class={i.soldOut ? 'danger' : ''} onClick={() => toggle({ menuItemId: i.id, soldOut: !i.soldOut })}>
                  {i.soldOut ? '売り切れ中' : '販売中'}
                </button>
              </div>
              {i.optionGroups.flatMap((g: any) => g.choices).length > 0 && (
                <div class="row" style={{ marginTop: 6 }}>
                  {i.optionGroups.flatMap((g: any) =>
                    g.choices.map((ch: any) => (
                      <button key={ch.id} class={`small ${ch.soldOut ? 'danger' : ''}`} onClick={() => toggle({ choiceId: ch.id, soldOut: !ch.soldOut })}>
                        {g.name}:{ch.name}
                        {ch.soldOut ? '（売切）' : ''}
                      </button>
                    )),
                  )}
                </div>
              )}
            </div>
          ))}
        </div>
      ))}
    </div>
  )
}

// ---- 画面全体 ----

type Tab = 'kitchen' | 'hall' | 'order' | 'soldout'

function Main({ staff }: { staff: StaffUser }) {
  const [ctx, setCtx] = useState<Ctx | null>(null)
  const [tab, setTab] = useState<Tab>(() => {
    try {
      return (localStorage.getItem('staffTab') as Tab) || 'kitchen'
    } catch {
      return 'kitchen'
    }
  })
  const [soundOn, setSoundOn] = useState(false)
  const { board, error, reload, fresh, clearFresh } = useBoard()
  useEffect(() => {
    api<Ctx>('/staff/context').then(setCtx)
  }, [])
  const pick = (t: Tab) => {
    setTab(t)
    try {
      localStorage.setItem('staffTab', t)
    } catch {
      // 保存できなくても続ける
    }
  }
  const newCount = board?.orders.filter(o => o.status === 'new').length ?? 0
  return (
    <div>
      <div class="topbar">
        <div class="wrap-wide">
          <span class="title">{ctx?.store.storeName ?? 'スタッフ画面'}</span>
          {!soundOn && (
            <button
              class="small primary"
              onClick={() => {
                enableSound()
                chime()
                setSoundOn(true)
              }}
            >
              🔔 音をオンにする
            </button>
          )}
          <span class="muted">{staff.displayName}</span>
          <button class="small" onClick={doLogout}>
            ログアウト
          </button>
        </div>
      </div>
      <div class="wrap-wide">
        <div class="tabs">
          {(
            [
              ['kitchen', `キッチン${newCount ? `（新規${newCount}）` : ''}`],
              ['hall', 'ホール・会計'],
              ['order', '注文を取る'],
              ['soldout', '売り切れ・受付'],
            ] as [Tab, string][]
          ).map(([k, label]) => (
            <button key={k} class={tab === k ? 'active' : ''} onClick={() => pick(k)}>
              {label}
            </button>
          ))}
        </div>
        {board?.orderingPaused && <div class="notice">いま、LINEからの注文の受付を止めています。</div>}
        {error && <div class="error">{error}（自動で読み直します）</div>}
        {!soundOn && newCount > 0 && <div class="notice">新しい注文があります。音で知らせるには「音をオンにする」を押してください。</div>}
        {board && ctx && tab === 'kitchen' && <Kitchen b={board} reload={reload} fresh={fresh} clearFresh={clearFresh} />}
        {board && ctx && tab === 'hall' && <Hall b={board} ctx={ctx} reload={reload} />}
        {ctx && tab === 'order' && <TakeOrder ctx={ctx} onDone={reload} />}
        {board && tab === 'soldout' && <SoldOut b={board} reload={reload} />}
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
  if (!staff) return <LoginForm title="Zerdy スタッフ画面" onLogin={setStaff} />
  return <Main staff={staff} />
}

render(<App />, document.getElementById('app')!)
