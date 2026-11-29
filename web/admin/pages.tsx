/** 管理画面: 設定・テーブル・スタッフ・売上・お客さま・送信・操作ログ */
import { useEffect, useState } from 'preact/hooks'
import QRCode from 'qrcode'
import { api, dateTime, yen } from '../shared/api'
import { OrderStatusBadge, timeHm } from '../shared/menu'
import { ErrorBox, errText, Json, PAYMENT_LABEL, PAYMENT_METHODS, StatusBadge, useApi } from '../shared/ui'

export interface Config {
  serviceMode: 'dine_in' | 'takeout' | 'both' | null
  storeName: string
  orderingPaused: boolean
  openTime: string
  closeTime: string
  lastOrderTime: string | null
  closedWeekdays: number[]
  takeout: { slotMinutes: number; leadMinutes: number; maxOrdersPerSlot: number }
  maxItemsPerOrder: number
  pointsEnabled: boolean
  voiceOrderEnabled: boolean
  notify: Record<'dineInAccepted' | 'takeoutAccepted' | 'takeoutReady', { enabled: boolean; text: string }>
}

const WEEK = ['日', '月', '火', '水', '木', '金', '土']
const MODES: [Config['serviceMode'], string, string][] = [
  ['dine_in', '店内のみ', 'テーブルのQRから注文。スタッフのハンディ注文も使えます。'],
  ['takeout', 'テイクアウトのみ', '受け取り時間を選んで事前に注文。電話注文も入力できます。'],
  ['both', '両方', '店内とテイクアウトの両方を受け付けます。'],
]

const today = () => new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10)

function ModePicker({ value, onChange }: { value: Config['serviceMode']; onChange: (m: Config['serviceMode']) => void }) {
  return (
    <div>
      {MODES.map(([m, label, desc]) => (
        <label class="choice" key={m}>
          <input type="radio" name="mode" checked={value === m} onChange={() => onChange(m)} />
          <span>
            <strong>{label}</strong>
            <div class="muted">{desc}</div>
          </span>
        </label>
      ))}
    </div>
  )
}

/** 最初の設定（営業の形を決めるまでは、お客さまは注文できない） */
export function SetupWizard({ onDone }: { onDone: () => void }) {
  const [mode, setMode] = useState<Config['serviceMode']>(null)
  const [name, setName] = useState('')
  const [open, setOpen] = useState('11:00')
  const [close, setClose] = useState('21:00')
  const [error, setError] = useState<string | null>(null)
  return (
    <div class="wrap">
      <h1>最初の設定</h1>
      <div class="card">
        <label>店名</label>
        <input value={name} maxLength={60} onInput={e => setName((e.target as HTMLInputElement).value)} />
        <label>営業の形（あとから変えられます）</label>
        <ModePicker value={mode} onChange={setMode} />
        <label>営業時間</label>
        <div class="row">
          <input type="time" style={{ width: 140 }} value={open} onInput={e => setOpen((e.target as HTMLInputElement).value)} />〜
          <input type="time" style={{ width: 140 }} value={close} onInput={e => setClose((e.target as HTMLInputElement).value)} />
        </div>
        <ErrorBox error={error} />
        <p />
        <button
          class="primary block"
          disabled={!mode || !name.trim()}
          onClick={async () => {
            try {
              await api('/admin/config', { method: 'PUT', body: { serviceMode: mode, storeName: name, openTime: open, closeTime: close, lastOrderTime: null } })
              onDone()
            } catch (e) {
              setError(errText(e))
            }
          }}
        >
          はじめる
        </button>
        <p class="muted">次に「メニュー」で商品を、「テーブル・QR」でテーブルを登録してください。</p>
      </div>
    </div>
  )
}

export function SettingsPage() {
  const { data, error, reload } = useApi<{ config: Config; templateVars: { name: string; label: string }[]; voiceReady: boolean }>('/admin/config')
  const [v, setV] = useState<Config | null>(null)
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const [voiceBusy, setVoiceBusy] = useState(false)
  const [voiceMsg, setVoiceMsg] = useState<{ ok: boolean; text: string } | null>(null)
  useEffect(() => {
    if (data) setV(structuredClone(data.config))
  }, [data])
  if (!v || !data) return <ErrorBox error={error} />
  const set = <K extends keyof Config>(k: K, val: Config[K]) => setV({ ...v, [k]: val })
  const save = async () => {
    setMsg(null)
    try {
      await api('/admin/config', { method: 'PUT', body: v })
      setMsg({ ok: true, text: '保存しました。' })
      void reload()
    } catch (e) {
      setMsg({ ok: false, text: errText(e) })
    }
  }
  const toggleVoice = async (on: boolean) => {
    setVoiceBusy(true)
    setVoiceMsg(null)
    try {
      await api('/admin/config', { method: 'PUT', body: { voiceOrderEnabled: on } })
      setV({ ...v, voiceOrderEnabled: on })
      setVoiceMsg({ ok: true, text: on ? '「話して注文」を有効にしました。' : '「話して注文」を無効にしました。' })
    } catch (e) {
      setVoiceMsg({ ok: false, text: errText(e) })
    } finally {
      setVoiceBusy(false)
    }
  }
  const NOTIFY: [keyof Config['notify'], string][] = [
    ['dineInAccepted', '店内：受付したとき'],
    ['takeoutAccepted', 'テイクアウト：受付したとき'],
    ['takeoutReady', 'テイクアウト：できあがったとき'],
  ]
  return (
    <div style={{ maxWidth: 720 }}>
      <div class="card">
        <h2 style={{ marginTop: 0 }}>お店</h2>
        <label>店名</label>
        <input value={v.storeName} maxLength={60} onInput={e => set('storeName', (e.target as HTMLInputElement).value)} />
        <label>営業の形</label>
        <ModePicker value={v.serviceMode} onChange={m => set('serviceMode', m)} />
        <label>営業時間（閉店が開店より前なら翌日の時刻）</label>
        <div class="row">
          <input type="time" style={{ width: 140 }} value={v.openTime} onInput={e => set('openTime', (e.target as HTMLInputElement).value)} />〜
          <input type="time" style={{ width: 140 }} value={v.closeTime} onInput={e => set('closeTime', (e.target as HTMLInputElement).value)} />
        </div>
        <label>店内のラストオーダー（空なら閉店まで）</label>
        <input type="time" style={{ width: 140 }} value={v.lastOrderTime ?? ''} onInput={e => set('lastOrderTime', (e.target as HTMLInputElement).value || null)} />
        <label>定休日</label>
        <div class="row">
          {WEEK.map((w, i) => (
            <label class="choice" key={i}>
              <input
                type="checkbox"
                checked={v.closedWeekdays.includes(i)}
                onChange={e => set('closedWeekdays', (e.target as HTMLInputElement).checked ? [...v.closedWeekdays, i] : v.closedWeekdays.filter(d => d !== i))}
              />
              {w}
            </label>
          ))}
        </div>
        <label>1回の注文で頼める数の上限</label>
        <input type="number" min={1} max={200} value={v.maxItemsPerOrder} onInput={e => set('maxItemsPerOrder', Number((e.target as HTMLInputElement).value))} />
      </div>
      {v.serviceMode !== 'dine_in' && (
        <div class="card">
          <h2 style={{ marginTop: 0 }}>テイクアウト</h2>
          <label>受け取り時間の刻み（分）</label>
          <input type="number" min={5} max={60} value={v.takeout.slotMinutes} onInput={e => set('takeout', { ...v.takeout, slotMinutes: Number((e.target as HTMLInputElement).value) })} />
          <label>注文から受け取りまでの最短（分）</label>
          <input type="number" min={0} max={240} value={v.takeout.leadMinutes} onInput={e => set('takeout', { ...v.takeout, leadMinutes: Number((e.target as HTMLInputElement).value) })} />
          <label>1つの時間に受ける注文の上限（0 = 上限なし。電話注文は数えますが止めません）</label>
          <input
            type="number"
            min={0}
            max={500}
            value={v.takeout.maxOrdersPerSlot}
            onInput={e => set('takeout', { ...v.takeout, maxOrdersPerSlot: Number((e.target as HTMLInputElement).value) })}
          />
        </div>
      )}
      <div class="card">
        <h2 style={{ marginTop: 0 }}>会員カードのポイント</h2>
        <label class="choice">
          <input type="checkbox" checked={v.pointsEnabled} onChange={e => set('pointsEnabled', (e.target as HTMLInputElement).checked)} />
          会計したら、LINEで注文したお客さまの会員カードにポイントを付ける
        </label>
        <p class="muted">会員カード側の設定と、このプラグインの接続設定（README 参照）も必要です。状態は「連携の状態」で確認できます。</p>
      </div>
      <div class="card">
        <h2 style={{ marginTop: 0 }}>話して注文（試験機能）</h2>
        <div class="row" style={{ alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <div>
            いまの状態：
            {v.voiceOrderEnabled && data.voiceReady ? (
              <strong class="voice-on">オン（お客さまの画面に出ています）</strong>
            ) : (
              <strong>オフ（お客さまの画面に出ていません）</strong>
            )}
          </div>
          <button
            class={v.voiceOrderEnabled ? '' : 'primary'}
            disabled={voiceBusy || (!v.voiceOrderEnabled && !data.voiceReady)}
            onClick={() => toggleVoice(!v.voiceOrderEnabled)}
          >
            {voiceBusy ? '切り替え中…' : v.voiceOrderEnabled ? '無効にする' : '有効にする'}
          </button>
        </div>
        {voiceMsg && <div class={voiceMsg.ok ? 'success' : 'error'}>{voiceMsg.text}</div>}
        <p class="muted">ボタンを押すとすぐに切り替わります（下の「保存」は不要です）。</p>
        <p class="muted">
          お客さまが話した（打った）内容を、AIがメニューの商品に置き換えてカートの候補にします。注文の確定は、お客さまがカートを見て自分で押したときだけです。
          <strong>1回使うごとに、AI（Claude API）の利用料が少しかかります。</strong>
          アレルギーや「〜抜き」の話が出たときは、AIは判断せず、画面で「スタッフに直接お伝えください」と注意を出します。
        </p>
        {!data.voiceReady && <p class="error">Claude API のキー（ANTHROPIC_API_KEY）がまだ設定されていません。設定するまで、お客さまの画面には出ません。</p>}
      </div>
      <div class="card">
        <h2 style={{ marginTop: 0 }}>お客さまへのLINE通知</h2>
        <p class="muted">
          L Harness 経由で送ります。<strong>1通ごとにLINEの送信数（通数）を使います。</strong>
          新しい注文のお知らせはスタッフ画面の音と表示だけなので、通数は使いません。
        </p>
        <p class="muted">文面に使える置き換え: {data.templateVars.map(t => `{${t.name}}=${t.label}`).join('、')}</p>
        {NOTIFY.map(([k, label]) => (
          <div key={k} style={{ marginTop: 12 }}>
            <label class="choice">
              <input type="checkbox" checked={v.notify[k].enabled} onChange={e => set('notify', { ...v.notify, [k]: { ...v.notify[k], enabled: (e.target as HTMLInputElement).checked } })} />
              <strong>{label}</strong>
            </label>
            <textarea value={v.notify[k].text} maxLength={1000} onInput={e => set('notify', { ...v.notify, [k]: { ...v.notify[k], text: (e.target as HTMLTextAreaElement).value } })} />
          </div>
        ))}
      </div>
      {msg && <div class={msg.ok ? 'success' : 'error'}>{msg.text}</div>}
      <button class="primary" onClick={save}>
        保存
      </button>
    </div>
  )
}

export function TablesPage() {
  const { data, error, reload } = useApi<{ tables: { id: string; label: string; seats: number; isActive: boolean; sortOrder: number }[] }>('/admin/tables')
  const [label, setLabel] = useState('')
  const [seats, setSeats] = useState(4)
  const [msg, setMsg] = useState<string | null>(null)
  const [sheet, setSheet] = useState<{ label: string; url: string; img: string }[] | null>(null)
  const [takeoutQr, setTakeoutQr] = useState<{ url: string; img: string } | null>(null)
  const [liffOk, setLiffOk] = useState(true)
  const makeSheet = async () => {
    const r = await api<{ tables: { label: string; url: string }[]; takeoutUrl: string; liffConfigured: boolean }>('/admin/tables/qr')
    setLiffOk(r.liffConfigured)
    setSheet(await Promise.all(r.tables.map(async t => ({ ...t, img: await QRCode.toDataURL(t.url, { margin: 1, width: 360 }) }))))
    setTakeoutQr({ url: r.takeoutUrl, img: await QRCode.toDataURL(r.takeoutUrl, { margin: 1, width: 360 }) })
  }
  if (!data) return <ErrorBox error={error} />
  return (
    <div>
      <div class="card no-print">
        <h3 style={{ marginTop: 0 }}>テーブルを追加</h3>
        <div class="row">
          <input style={{ width: 160 }} placeholder="番号（例: A1）" value={label} maxLength={20} onInput={e => setLabel((e.target as HTMLInputElement).value)} />
          <input type="number" style={{ width: 100 }} min={1} value={seats} onInput={e => setSeats(Number((e.target as HTMLInputElement).value))} />
          <span>席</span>
          <button
            class="primary"
            disabled={!label.trim()}
            onClick={async () => {
              try {
                await api('/admin/tables', { body: { label, seats, sortOrder: data.tables.length + 1 } })
                setLabel('')
                void reload()
              } catch (e) {
                setMsg(errText(e))
              }
            }}
          >
            追加
          </button>
        </div>
        <ErrorBox error={msg} />
      </div>
      <div class="table-wrap card no-print">
        <table>
          <thead>
            <tr>
              <th>番号</th>
              <th>席数</th>
              <th>状態</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data.tables.map(t => (
              <tr key={t.id}>
                <td>{t.label}</td>
                <td>{t.seats}</td>
                <td>{t.isActive ? '使用中' : '停止'}</td>
                <td class="row">
                  <button
                    class="small"
                    onClick={async () => {
                      const l = prompt('テーブル番号', t.label)
                      if (!l) return
                      await api(`/admin/tables/${t.id}`, { method: 'PUT', body: { ...t, label: l } }).catch(e => setMsg(errText(e)))
                      void reload()
                    }}
                  >
                    名前
                  </button>
                  <button
                    class="small"
                    onClick={async () => {
                      await api(`/admin/tables/${t.id}`, { method: 'PUT', body: { ...t, isActive: !t.isActive } }).catch(e => setMsg(errText(e)))
                      void reload()
                    }}
                  >
                    {t.isActive ? '止める' : '使う'}
                  </button>
                  <button
                    class="small danger"
                    onClick={async () => {
                      if (!confirm(`${t.label} のQRを作り直します。印刷済みのQRは使えなくなります。よろしいですか？`)) return
                      await api(`/admin/tables/${t.id}/rotate-qr`, { body: {} }).catch(e => setMsg(errText(e)))
                      setSheet(null)
                    }}
                  >
                    QRを作り直す
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div class="row no-print">
        <button class="primary" onClick={() => makeSheet().catch(e => setMsg(errText(e)))}>
          QRコードを表示
        </button>
        {sheet && <button onClick={() => window.print()}>印刷する</button>}
      </div>
      {!liffOk && <div class="notice no-print">LIFF_ID が未設定のため、QRはこの画面のURLを指しています（ローカル確認用）。本番では LIFF_ID を設定してから印刷してください。</div>}
      {sheet && (
        <>
          <h2>テーブルのQR</h2>
          <div class="qr-sheet">
            {sheet.map(s => (
              <div class="qr-card" key={s.url}>
                <div class="label">{s.label}</div>
                <img src={s.img} alt={`${s.label}のQRコード`} />
                <div class="muted">LINEで読み取って注文</div>
              </div>
            ))}
          </div>
        </>
      )}
      {takeoutQr && (
        <>
          <h2>テイクアウトの入口</h2>
          <div class="qr-sheet">
            <div class="qr-card">
              <div class="label">テイクアウト</div>
              <img src={takeoutQr.img} alt="テイクアウトのQRコード" />
              <div class="muted" style={{ wordBreak: 'break-all' }}>{takeoutQr.url}</div>
            </div>
          </div>
          <p class="muted no-print">このURLを L Harness のリッチメニューのボタンに設定すると、LINEからテイクアウトを注文できます。</p>
        </>
      )}
    </div>
  )
}

export function StaffPage({ me }: { me: string }) {
  const { data, error, reload } = useApi<{ staff: { id: string; loginId: string; displayName: string; role: string; isActive: boolean }[] }>('/admin/staff')
  const [f, setF] = useState({ loginId: '', displayName: '', password: '', role: 'staff' })
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null)
  const act = async (fn: () => Promise<unknown>, ok: string) => {
    setMsg(null)
    try {
      await fn()
      setMsg({ ok: true, text: ok })
      void reload()
    } catch (e) {
      setMsg({ ok: false, text: errText(e) })
    }
  }
  if (!data) return <ErrorBox error={error} />
  return (
    <div style={{ maxWidth: 820 }}>
      {msg && <div class={msg.ok ? 'success' : 'error'}>{msg.text}</div>}
      <div class="table-wrap card">
        <table>
          <thead>
            <tr>
              <th>ログインID</th>
              <th>表示名</th>
              <th>権限</th>
              <th>状態</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {data.staff.map(s => (
              <tr key={s.id}>
                <td>{s.loginId}</td>
                <td>{s.displayName}</td>
                <td>{s.role === 'owner' ? 'オーナー' : 'スタッフ'}</td>
                <td>{s.isActive ? '有効' : '停止'}</td>
                <td class="row">
                  <button
                    class="small"
                    onClick={() => {
                      const p = prompt('新しいパスワード（10文字以上）')
                      if (p) void act(() => api(`/admin/staff/${s.id}`, { method: 'PUT', body: { password: p } }), 'パスワードを変更しました。')
                    }}
                  >
                    パスワード
                  </button>
                  {s.id !== me && (
                    <>
                      <button class="small" onClick={() => act(() => api(`/admin/staff/${s.id}`, { method: 'PUT', body: { isActive: !s.isActive } }), '変更しました。')}>
                        {s.isActive ? '停止' : '有効にする'}
                      </button>
                      <button
                        class="small"
                        onClick={() => act(() => api(`/admin/staff/${s.id}`, { method: 'PUT', body: { role: s.role === 'owner' ? 'staff' : 'owner' } }), '変更しました。')}
                      >
                        {s.role === 'owner' ? 'スタッフにする' : 'オーナーにする'}
                      </button>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div class="card">
        <h3 style={{ marginTop: 0 }}>スタッフを追加</h3>
        <label>ログインID（英数字・. _ @ -）</label>
        <input value={f.loginId} onInput={e => setF({ ...f, loginId: (e.target as HTMLInputElement).value })} />
        <label>表示名</label>
        <input value={f.displayName} onInput={e => setF({ ...f, displayName: (e.target as HTMLInputElement).value })} />
        <label>最初のパスワード（10文字以上）</label>
        <input type="password" autocomplete="new-password" value={f.password} onInput={e => setF({ ...f, password: (e.target as HTMLInputElement).value })} />
        <label>権限</label>
        <select value={f.role} onChange={e => setF({ ...f, role: (e.target as HTMLSelectElement).value })}>
          <option value="staff">スタッフ（スタッフ画面だけ）</option>
          <option value="owner">オーナー（管理画面も）</option>
        </select>
        <p />
        <button
          class="primary"
          onClick={() =>
            act(async () => {
              await api('/admin/staff', { body: f })
              setF({ loginId: '', displayName: '', password: '', role: 'staff' })
            }, '追加しました。')
          }
        >
          追加
        </button>
      </div>
    </div>
  )
}

const CHECK_STATUS: Record<string, string> = { open: '会計前', paid: '会計済み', cancelled: '取り消し', refunded: '返金' }
const OUTBOX_KIND: Record<string, string> = { customer_message: 'LINE通知', points_earn: 'ポイント加算', points_reverse: 'ポイント取消' }

function CheckModal({ id, onClose }: { id: string; onClose: () => void }) {
  const { data, error, reload } = useApi<any>(`/admin/checks/${id}`)
  const [msg, setMsg] = useState<string | null>(null)
  if (!data) return null
  const c = data.check
  return (
    <div class="modal-back" onClick={e => e.target === e.currentTarget && onClose()}>
      <div class="modal">
        <div class="row">
          <h2 class="grow" style={{ margin: 0 }}>
            伝票 {c.checkNo}（{c.kind === 'dine_in' ? c.tableLabel : `持帰 ${c.customerName ?? ''}`}）
          </h2>
          <button class="small" onClick={onClose}>
            閉じる
          </button>
        </div>
        <ErrorBox error={error ?? msg} />
        <p class="muted">
          {CHECK_STATUS[c.status]} ・ 開始 {dateTime(c.openedAt)} {c.paidAt && `・ 会計 ${dateTime(c.paidAt)}`}
        </p>
        {c.status === 'paid' && (
          <div class="row">
            <label style={{ margin: 0 }}>支払い方法</label>
            <select
              style={{ maxWidth: 220 }}
              value={c.paymentMethod ?? ''}
              onChange={async e => {
                const v = (e.target as HTMLSelectElement).value
                if (!v) return
                try {
                  await api(`/admin/checks/${id}/payment-method`, { body: { paymentMethod: v } })
                  setMsg(null)
                  void reload()
                } catch (err) {
                  setMsg(errText(err))
                }
              }}
            >
              {!c.paymentMethod && <option value="">未記録</option>}
              {PAYMENT_METHODS.map(([v, label]) => (
                <option key={v} value={v}>
                  {label}
                </option>
              ))}
            </select>
            <span class="muted">選び間違いはここで直せます（操作ログに残ります）</span>
          </div>
        )}
        {data.orders.map((o: any) => (
          <div key={o.id}>
            <div class="row">
              <strong>注文{o.orderNo}</strong>
              <span class="muted">{o.source === 'staff' ? `${o.staffName ?? ''}入力` : `LINE ${o.customerName ?? ''}`}</span>
              <span class="grow" />
              <OrderStatusBadge status={o.status} />
            </div>
            {o.items.map((i: any) => (
              <div class={`line ${i.cancelled ? 'cancelled' : ''}`} key={i.id}>
                <span class="grow">
                  {i.name} × {i.quantity}
                  {i.options.length > 0 && <div class="opts">{i.options.map((x: any) => x.choice).join('・')}</div>}
                </span>
                <span>{yen(i.lineTotalYen)}</span>
              </div>
            ))}
          </div>
        ))}
        <div class="total-row">
          <span>合計（値引き {yen(c.discountYen)}）</span>
          <span>{yen(c.totalYen)}</span>
        </div>
        {data.outbox.length > 0 && (
          <>
            <h3>送信</h3>
            {data.outbox.map((o: any, i: number) => (
              <div class="line" key={i}>
                <span class="grow">
                  {OUTBOX_KIND[o.kind]} {o.payload.amountYen ? yen(o.payload.amountYen) : ''}
                  {o.lastError && <div class="opts">{o.lastError}</div>}
                </span>
                <StatusBadge status={o.status} />
              </div>
            ))}
          </>
        )}
        {c.status === 'paid' && (
          <button
            class="danger block"
            style={{ marginTop: 12 }}
            onClick={async () => {
              const r = prompt('返金の理由（会計を取り消し、付けたポイントも取り消します）')
              if (!r) return
              try {
                await api(`/admin/checks/${id}/refund`, { body: { reason: r } })
                void reload()
              } catch (e) {
                setMsg(errText(e))
              }
            }}
          >
            返金（会計の取り消し）
          </button>
        )}
      </div>
    </div>
  )
}

const LEDGER_METHODS: [string, string][] = [...PAYMENT_METHODS.map(([v, l]) => [v, l] as [string, string]), ['unrecorded', '未記録']]
const CSV_BUTTONS: [string, string][] = [
  ['summary', '日計（Excel用）'],
  ['freee', 'freee会計用'],
  ['mf', 'マネーフォワード用'],
]

/** 日計（税率別・支払い方法別）と、会計ソフトに取り込む CSV の書き出し */
function LedgerSection({ from, to }: { from: string; to: string }) {
  const { data, error } = useApi<{ days: any[] }>(`/admin/accounting/daily?from=${from}&to=${to}`)
  const [msg, setMsg] = useState<string | null>(null)
  const download = async (format: string) => {
    setMsg(null)
    try {
      const res = await fetch(`/api/admin/accounting/daily.csv?from=${from}&to=${to}&format=${format}`, { credentials: 'same-origin' })
      if (!res.ok) {
        const j = (await res.json().catch(() => ({}))) as any
        throw new Error(j.error?.message ?? `書き出しに失敗しました（${res.status}）`)
      }
      const blob = await res.blob()
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = `zerdy-nikkei-${format}-${from}_${to}.csv`
      a.click()
      setTimeout(() => URL.revokeObjectURL(a.href), 10_000)
    } catch (e) {
      setMsg(errText(e))
    }
  }
  const days = data?.days ?? []
  const sum = (f: (d: any) => number) => days.reduce((s, d) => s + f(d), 0)
  const cols: [string, (d: any) => number][] = [
    ['件数', d => d.checks],
    ['売上（税込）', d => d.totalYen],
    ['10%対象', d => d.rates['10'].netYen],
    ['うち税', d => d.rates['10'].taxYen],
    ['8%対象', d => d.rates['8'].netYen],
    ['うち税', d => d.rates['8'].taxYen],
    ['値引き', d => d.discountYen],
    ...LEDGER_METHODS.map(([m, l]) => [l, (d: any) => d.methods[m].amountYen] as [string, (d: any) => number]),
    ['返金', d => d.refunded.amountYen],
  ]
  const unrecorded = sum(d => d.methods.unrecorded.checks)
  return (
    <>
      <h2>日計・会計ソフトへの書き出し</h2>
      <p class="muted">
        上の期間の、営業日ごとの売上です（税込。値引きは税率ごとに割合で分けています）。CSV は freee会計の「振替伝票 → インポート → 他社会計ソフトインポート」、マネーフォワード
        クラウド会計の「仕訳帳 → インポート」で取り込めます。レジ（Airレジ・Square など）が会計ソフトとつながっているお店は、売上が二重になるので取り込まないでください。
      </p>
      <ErrorBox error={error ?? msg} />
      {unrecorded > 0 && <div class="notice">支払い方法が記録されていない会計が {unrecorded} 件あります（この機能より前の会計）。伝票を開くと直せます。</div>}
      <div class="row" style={{ margin: '8px 0' }}>
        {CSV_BUTTONS.map(([f, l]) => (
          <button key={f} disabled={days.length === 0} onClick={() => void download(f)}>
            {l} CSV
          </button>
        ))}
      </div>
      <div class="card table-wrap">
        <table>
          <thead>
            <tr>
              <th>営業日</th>
              {cols.map(([l], i) => (
                <th key={i} class="num">
                  {l}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {days.map(d => (
              <tr key={d.date}>
                <td>{d.date}</td>
                {cols.map(([, f], i) => (
                  <td key={i} class="num">
                    {i === 0 ? f(d) : yen(f(d))}
                  </td>
                ))}
              </tr>
            ))}
            {days.length === 0 ? (
              <tr>
                <td colSpan={cols.length + 1} class="muted">
                  この期間の会計はありません。
                </td>
              </tr>
            ) : (
              <tr>
                <th>合計</th>
                {cols.map(([, f], i) => (
                  <th key={i} class="num">
                    {i === 0 ? sum(f) : yen(sum(f))}
                  </th>
                ))}
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </>
  )
}

export function SalesPage() {
  const [date, setDate] = useState(today())
  const [from, setFrom] = useState(today().slice(0, 8) + '01')
  const [to, setTo] = useState(today())
  const checks = useApi<{ checks: any[] }>(`/admin/checks?date=${date}`)
  const sales = useApi<{ daily: any[]; items: any[] }>(`/admin/sales?from=${from}&to=${to}`)
  const [open, setOpen] = useState<string | null>(null)
  const paid = (checks.data?.checks ?? []).filter(c => c.status === 'paid')
  return (
    <div>
      <h2>売上</h2>
      <div class="row">
        <input type="date" style={{ width: 170 }} value={from} onInput={e => setFrom((e.target as HTMLInputElement).value)} />〜
        <input type="date" style={{ width: 170 }} value={to} onInput={e => setTo((e.target as HTMLInputElement).value)} />
      </div>
      <ErrorBox error={sales.error} />
      {sales.data && (
        <div class="row" style={{ alignItems: 'flex-start', marginTop: 10 }}>
          <div class="card table-wrap grow">
            <table>
              <thead>
                <tr>
                  <th>日付</th>
                  <th>形</th>
                  <th class="num">件数</th>
                  <th class="num">売上</th>
                  <th class="num">値引き</th>
                </tr>
              </thead>
              <tbody>
                {sales.data.daily.map((d, i) => (
                  <tr key={i}>
                    <td>{d.date}</td>
                    <td>{d.kind === 'dine_in' ? '店内' : '持帰'}</td>
                    <td class="num">{d.checks}</td>
                    <td class="num">{yen(d.totalYen)}</td>
                    <td class="num">{yen(d.discountYen)}</td>
                  </tr>
                ))}
                <tr>
                  <th colSpan={3}>合計</th>
                  <th class="num">{yen(sales.data.daily.reduce((s, d) => s + d.totalYen, 0))}</th>
                  <th />
                </tr>
              </tbody>
            </table>
          </div>
          <div class="card table-wrap grow">
            <table>
              <thead>
                <tr>
                  <th>よく出た商品</th>
                  <th class="num">数</th>
                  <th class="num">金額</th>
                </tr>
              </thead>
              <tbody>
                {sales.data.items.map((it, i) => (
                  <tr key={i}>
                    <td>{it.name}</td>
                    <td class="num">{it.quantity}</td>
                    <td class="num">{yen(it.amountYen)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      <LedgerSection from={from} to={to} />
      <h2>伝票</h2>
      <div class="row">
        <input type="date" style={{ width: 170 }} value={date} onInput={e => setDate((e.target as HTMLInputElement).value)} />
        <span class="muted">
          会計済み {paid.length}件 ・ {yen(paid.reduce((s, c) => s + c.totalYen, 0))}
        </span>
      </div>
      <div class="card table-wrap" style={{ marginTop: 10 }}>
        <table>
          <thead>
            <tr>
              <th>No.</th>
              <th>場所</th>
              <th>開始</th>
              <th>状態</th>
              <th>支払い</th>
              <th class="num">合計</th>
            </tr>
          </thead>
          <tbody>
            {(checks.data?.checks ?? []).map(c => (
              <tr key={c.id} class="clickable" onClick={() => setOpen(c.id)}>
                <td>{c.checkNo}</td>
                <td>{c.kind === 'dine_in' ? c.tableLabel : `持帰 ${c.customerName ?? ''} ${timeHm(c.pickupAt)}`}</td>
                <td>{timeHm(c.openedAt)}</td>
                <td>{CHECK_STATUS[c.status]}</td>
                <td>{c.paymentMethod ? PAYMENT_LABEL[c.paymentMethod] : c.status === 'paid' ? '未記録' : ''}</td>
                <td class="num">{yen(c.totalYen)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {open && (
        <CheckModal
          id={open}
          onClose={() => {
            setOpen(null)
            void checks.reload()
            void sales.reload()
          }}
        />
      )}
    </div>
  )
}

export function CustomersPage() {
  const [q, setQ] = useState('')
  const { data, error } = useApi<{ customers: any[] }>(`/admin/customers${q ? `?q=${encodeURIComponent(q)}` : ''}`)
  return (
    <div>
      <p class="muted">LINEで注文したお客さまの一覧です（オーナーだけが見られます）。ポイントや会員の情報は、会員カードの管理画面で見てください。</p>
      <input placeholder="表示名で検索" value={q} onChange={e => setQ((e.target as HTMLInputElement).value)} style={{ maxWidth: 320 }} />
      <ErrorBox error={error} />
      <div class="card table-wrap" style={{ marginTop: 10 }}>
        <table>
          <thead>
            <tr>
              <th>表示名</th>
              <th class="num">注文回数</th>
              <th>はじめて</th>
              <th>最近</th>
            </tr>
          </thead>
          <tbody>
            {(data?.customers ?? []).map(c => (
              <tr key={c.lineUserId}>
                <td>{c.displayName ?? '（名前なし）'}</td>
                <td class="num">{c.orderCount}</td>
                <td>{dateTime(c.firstOrderAt)}</td>
                <td>{dateTime(c.lastOrderAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

export function StatusPage() {
  const status = useApi<any>('/admin/status')
  const [filter, setFilter] = useState('failed')
  const list = useApi<{ items: any[] }>(`/admin/outbox${filter ? `?status=${filter}` : ''}`)
  const [msg, setMsg] = useState<string | null>(null)
  const s = status.data
  return (
    <div>
      <ErrorBox error={status.error ?? msg} />
      {s && (
        <div class="grid">
          <div class="stat">
            <div class="label">L Harness（LINE通知）</div>
            <div>{s.harness.problem ? <span class="error">{s.harness.problem}</span> : '接続設定あり'}</div>
            <div class="muted">{s.dryRun ? '確認モード（送らずに内容だけ記録）' : '本番モード（実際に送る）'}</div>
          </div>
          <div class="stat">
            <div class="label">会員カード（ポイント）</div>
            <div>{s.memberCard.problem ? <span class="notice">{s.memberCard.problem}</span> : `接続設定あり（店舗 ${s.memberCard.storeId}）`}</div>
          </div>
          <div class="stat">
            <div class="label">LIFF</div>
            <div>{s.liffId ? s.liffId : <span class="notice">LIFF_ID が未設定です</span>}</div>
          </div>
        </div>
      )}
      <h2>送信の記録</h2>
      <div class="seg">
        {[
          ['failed', '失敗'],
          ['pending', '送信待ち'],
          ['', 'すべて'],
        ].map(([k, l]) => (
          <button key={k} class={filter === k ? 'active' : ''} onClick={() => setFilter(k)}>
            {l}
          </button>
        ))}
      </div>
      <div class="card table-wrap" style={{ marginTop: 10 }}>
        <table>
          <thead>
            <tr>
              <th>日時</th>
              <th>種類</th>
              <th>伝票</th>
              <th>状態</th>
              <th>内容</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {(list.data?.items ?? []).map(r => (
              <tr key={r.id}>
                <td>{dateTime(r.createdAt)}</td>
                <td>{OUTBOX_KIND[r.kind]}</td>
                <td>
                  {r.businessDate} No.{r.checkNo}
                </td>
                <td>
                  <StatusBadge status={r.status} />
                  <div class="muted">{r.attempts}回</div>
                </td>
                <td class="wrap-cell">
                  {r.lastError && <div class="error">{r.lastError}</div>}
                  <Json value={r.result ?? r.payload} />
                </td>
                <td>
                  {r.status === 'failed' && (
                    <button
                      class="small"
                      onClick={async () => {
                        try {
                          await api(`/admin/outbox/${r.id}/retry`, { body: {} })
                          void list.reload()
                        } catch (e) {
                          setMsg(errText(e))
                        }
                      }}
                    >
                      もう一度送る
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

export function AuditPage() {
  const { data, error } = useApi<{ items: any[] }>('/admin/audit')
  return (
    <div class="card table-wrap">
      <ErrorBox error={error} />
      <table>
        <thead>
          <tr>
            <th>日時</th>
            <th>操作した人</th>
            <th>操作</th>
            <th>内容</th>
          </tr>
        </thead>
        <tbody>
          {(data?.items ?? []).map((a, i) => (
            <tr key={i}>
              <td>{dateTime(a.createdAt)}</td>
              <td>{a.loginId ?? '-'}</td>
              <td>{a.action}</td>
              <td class="wrap-cell">{a.detail && <Json value={JSON.parse(a.detail)} />}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export function ClaudePage() {
  const { data, error, reload } = useApi<{ mcpUrl: string; connections: { id: string; clientName: string; loginId: string; createdAt: string; lastUsedAt: string | null }[] }>('/admin/claude')
  const [msg, setMsg] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  if (!data) return <ErrorBox error={error} />
  return (
    <div style={{ maxWidth: 760 }}>
      <div class="card">
        <h2 style={{ marginTop: 0 }}>Claude に話しかけて、お店を操作する</h2>
        <p class="muted">
          Claude（claude.ai・スマホのClaudeアプリ）とつなぐと、「唐揚げ定食を売り切れにして」「今日の売上は？」「受付を止めて」のように、話しかけるだけでメニュー・売り切れ・営業時間・受付停止・LINE通知を変えられます。返金や取り消しは、Claude があなたに確認してから行います。
        </p>
        <label>コネクタに入れるURL</label>
        <div class="row">
          <input class="grow" readOnly value={data.mcpUrl} onFocus={e => (e.target as HTMLInputElement).select()} />
          <button
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(data.mcpUrl)
                setCopied(true)
                setTimeout(() => setCopied(false), 2000)
              } catch {
                setMsg('コピーできませんでした。URLを長押しして選んでください。')
              }
            }}
          >
            {copied ? 'コピーしました' : 'コピー'}
          </button>
        </div>
        <h3>つなぎ方</h3>
        <ol>
          <li>claude.ai を開き、「設定」→「コネクタ」→「カスタムコネクタを追加」を押します。</li>
          <li>名前に「Zerdy」、URLに上のURLを入れて追加します。</li>
          <li>「連携/接続」を押すと Zerdy の画面が開くので、オーナーのログインIDとパスワードを入れて「許可する」を押します。</li>
          <li>スマホのClaudeアプリでも同じアカウントなら使えます。音声入力（マイク）で話しかけてください。</li>
        </ol>
        <p class="muted">Claude の操作は「操作ログ」に「（Claude）」付きで残ります。お客さまへのLINE通知は、これまでどおり L Harness 経由です。</p>
      </div>
      <ErrorBox error={msg} />
      <h2>つないでいる Claude</h2>
      {data.connections.length === 0 && <p class="muted">まだありません。</p>}
      {data.connections.map(c => (
        <div class="card row" key={c.id}>
          <div class="grow">
            <strong>{c.clientName}</strong>
            <div class="muted">
              許可した人 {c.loginId} ・ {dateTime(c.createdAt)} ・ 最後に使った日時 {c.lastUsedAt ? dateTime(c.lastUsedAt) : 'まだ使っていません'}
            </div>
          </div>
          <button
            class="danger"
            onClick={async () => {
              try {
                await api(`/admin/claude/${c.id}/revoke`, { body: {} })
                void reload()
              } catch (e) {
                setMsg(errText(e))
              }
            }}
          >
            止める
          </button>
        </div>
      ))}
    </div>
  )
}
