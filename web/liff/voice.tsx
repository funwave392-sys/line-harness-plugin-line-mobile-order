/**
 * 「話して注文」。話した（打った）内容を AI がメニューに置き換え、候補を見せる。
 * ここではカートに入れるだけ。注文の確定は、いつものカート画面でお客さまが押す。
 */
import { useEffect, useRef, useState } from 'preact/hooks'
import { api, yen } from '../shared/api'
import { choiceNames, ItemDialog, unitPrice, type Category, type Item } from '../shared/menu'

interface Suggestion {
  heard: string
  lines: { menuItemId: string; quantity: number; choiceIds: string[]; needsOptions: boolean }[]
  unavailable: { name: string; reason: string }[]
  unmatched: string[]
  allergyMentions: string[]
}

interface Line {
  key: number
  item: Item
  quantity: number
  choiceIds: string[]
  needsOptions: boolean
}

// iPhone の LINE の中の画面では、ブラウザの音声認識が動かない（押してもエラーになる）ので、最初から出さない。
// その場合は、キーボードの音声入力（🎤）で話してもらう。
const UA = typeof navigator !== 'undefined' ? navigator.userAgent : ''
const IOS_LINE = /iPhone|iPad|iPod/.test(UA) && /\bLine\//i.test(UA)
const SR: any =
  typeof window !== 'undefined' && !IOS_LINE ? (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition : null
const KEYBOARD_HINT = '入力欄を押して、キーボードの🎤（音声入力）を押すと話せます。'

export function VoiceOrder({
  kind,
  at,
  categories,
  token,
  onAdd,
  onClose,
}: {
  kind: 'dine_in' | 'takeout'
  at: string | null
  categories: Category[]
  token: string
  onAdd: (lines: { item: Item; choiceIds: string[]; quantity: number }[], allergyMentions: string[]) => void
  onClose: () => void
}) {
  const [text, setText] = useState('')
  const [listening, setListening] = useState(false)
  const [micBroken, setMicBroken] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<Suggestion | null>(null)
  const [lines, setLines] = useState<Line[]>([])
  const [allergyOk, setAllergyOk] = useState(false)
  const [picking, setPicking] = useState<Line | null>(null)
  const rec = useRef<any>(null)

  useEffect(() => () => rec.current?.abort?.(), [])

  const listen = () => {
    if (!SR || micBroken) return
    if (listening) {
      rec.current?.stop()
      return
    }
    setError(null)
    const r = new SR()
    r.lang = 'ja-JP'
    r.interimResults = false
    r.continuous = false
    r.onresult = (e: any) => {
      const said = Array.from(e.results as ArrayLike<any>)
        .map((x: any) => x[0]?.transcript ?? '')
        .join('')
      setText(t => (t ? `${t} ${said}` : said).slice(0, 300))
    }
    r.onerror = (e: any) => {
      if (e?.error === 'no-speech' || e?.error === 'aborted') {
        setError('聞き取れませんでした。もう一度「マイクで話す」を押して話してください。')
        return
      }
      // 使えない環境では、ボタンを消してキーボードの音声入力に切り替えてもらう
      setMicBroken(true)
      setError('この画面ではマイクのボタンが使えませんでした。' + KEYBOARD_HINT)
    }
    r.onend = () => setListening(false)
    rec.current = r
    try {
      r.start()
      setListening(true)
    } catch {
      setMicBroken(true)
      setError('この画面ではマイクのボタンが使えませんでした。' + KEYBOARD_HINT)
    }
  }

  const parse = async () => {
    setBusy(true)
    setError(null)
    try {
      const r = await api<Suggestion>('/voice/parse', { body: { text, kind, at }, token })
      const items = new Map(categories.flatMap(c => c.items).map(i => [i.id, i]))
      setLines(
        r.lines.flatMap((l, n) => {
          const item = items.get(l.menuItemId)
          return item ? [{ key: n, item, quantity: l.quantity, choiceIds: l.choiceIds, needsOptions: l.needsOptions }] : []
        }),
      )
      setAllergyOk(false)
      setResult(r)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const change = (key: number, patch: Partial<Line> | null) =>
    setLines(ls => (patch === null ? ls.filter(l => l.key !== key) : ls.map(l => (l.key === key ? { ...l, ...patch } : l))))

  const ready = lines.filter(l => !l.needsOptions)
  const hasAllergy = (result?.allergyMentions.length ?? 0) > 0
  const canAdd = ready.length > 0 && lines.every(l => !l.needsOptions) && (!hasAllergy || allergyOk)

  return (
    <div class="modal-back" onClick={e => e.target === e.currentTarget && onClose()}>
      <div class="modal" role="dialog" aria-label="話して注文">
        <h2 style={{ marginTop: 0 }}>話して注文</h2>
        {!result && (
          <div>
            <p class="muted">
              ご注文を話すか、文字で入力してください。{SR && !micBroken ? 'マイクのボタンを押して話せます。' : KEYBOARD_HINT}
            </p>
            <textarea
              rows={3}
              maxLength={300}
              value={text}
              onInput={e => setText((e.target as HTMLTextAreaElement).value)}
              placeholder="例：唐揚げ定食ふたつ、ひとつはご飯大盛りで。あと生ビール"
              style={{ width: '100%' }}
            />
            {SR && !micBroken && (
              <button class="block" onClick={listen} style={{ marginTop: 8 }}>
                {listening ? '■ 聞き取りを止める' : '🎤 マイクで話す'}
              </button>
            )}
            {error && <div class="error">{error}</div>}
            <p />
            <button class="primary block" disabled={busy || text.trim().length === 0} onClick={parse}>
              {busy ? 'メニューから探しています…' : 'メニューから探す'}
            </button>
            <p />
            <button class="block" onClick={onClose}>
              閉じる
            </button>
          </div>
        )}
        {result && (
          <div>
            <div class="card" style={{ margin: '0 0 10px' }}>
              <div class="muted">聞き取った内容</div>
              <div>「{result.heard}」</div>
            </div>
            {hasAllergy && (
              <div class="notice">
                <strong>アレルギー・食材についてのご要望がありました</strong>（「{result.allergyMentions.join('」「')}」）
                <div style={{ marginTop: 6 }}>
                  AIの聞き取りでは、食材を抜く・変えるといった対応はしていません。下の各商品の<strong>アレルギー表示</strong>をご確認のうえ、
                  ご要望は<strong>注文の前にスタッフに直接お伝えください</strong>。
                </div>
                <label class="choice" style={{ marginTop: 8 }}>
                  <input type="checkbox" checked={allergyOk} onChange={e => setAllergyOk((e.target as HTMLInputElement).checked)} />
                  アレルギー表示を確認しました
                </label>
              </div>
            )}
            {lines.length === 0 && <p class="muted">メニューの中から見つかりませんでした。言い直すか、メニューから選んでください。</p>}
            {lines.map(l => (
              <div class="line" key={l.key}>
                <div class="grow">
                  <div>{l.item.name}</div>
                  {l.choiceIds.length > 0 && <div class="opts">{choiceNames(l)}</div>}
                  <div class={l.item.allergens.length ? 'small-text' : 'muted small-text'}>
                    アレルギー: {l.item.allergens.length ? l.item.allergens.join('・') : '表示なし'}
                  </div>
                  {l.needsOptions ? (
                    <button class="small primary" style={{ marginTop: 4 }} onClick={() => setPicking(l)}>
                      オプションを選ぶ
                    </button>
                  ) : (
                    <div class="muted">{yen(unitPrice(l))}</div>
                  )}
                </div>
                <div class="qty">
                  <button class="small" onClick={() => change(l.key, l.quantity <= 1 ? null : { quantity: l.quantity - 1 })} aria-label="減らす">
                    −
                  </button>
                  <span class="n">{l.quantity}</span>
                  <button class="small" onClick={() => change(l.key, { quantity: Math.min(20, l.quantity + 1) })} aria-label="増やす">
                    ＋
                  </button>
                </div>
              </div>
            ))}
            {result.unavailable.length > 0 && (
              <p class="muted">いま注文できない商品: {result.unavailable.map(u => `${u.name}（${u.reason}）`).join('、')}</p>
            )}
            {result.unmatched.length > 0 && <p class="muted">メニューから見つからなかった言葉: {result.unmatched.join('、')}</p>}
            <p class="muted small-text">AIが聞き取った候補です。内容と数量をご確認ください。カートに入れたあと、最後に「この内容で注文する」を押すまで注文はされません。</p>
            <button
              class="primary block"
              disabled={!canAdd}
              onClick={() =>
                onAdd(
                  ready.map(l => ({ item: l.item, choiceIds: l.choiceIds, quantity: l.quantity })),
                  result.allergyMentions,
                )
              }
            >
              {lines.some(l => l.needsOptions)
                ? 'オプションを選んでください'
                : hasAllergy && !allergyOk
                  ? 'アレルギー表示を確認してください'
                  : `カートに入れる（${yen(ready.reduce((s, l) => s + unitPrice(l) * l.quantity, 0))}）`}
            </button>
            <p />
            <button
              class="block"
              onClick={() => {
                setResult(null)
                setLines([])
              }}
            >
              言い直す
            </button>
          </div>
        )}
      </div>
      {picking && (
        <ItemDialog
          item={picking.item}
          initialQuantity={picking.quantity}
          onClose={() => setPicking(null)}
          onAdd={(ids, q) => {
            change(picking.key, { choiceIds: ids, quantity: q, needsOptions: false })
            setPicking(null)
          }}
        />
      )}
    </div>
  )
}
