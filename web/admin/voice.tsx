/**
 * 管理画面の「声で指示」。話した（打った）内容を、売り切れ・受付停止・営業時間などの操作にして見せる。
 * ［実行する］を押すまで何も変えない。返金・取り消しは扱わない（画面のボタンで行う）。
 */
import { useEffect, useRef, useState } from 'preact/hooks'
import { api, yen } from '../shared/api'
import { errText } from '../shared/ui'

interface Action {
  op: string
  args: Record<string, unknown>
  summary: string
  noChange?: boolean
}

interface Plan {
  heard: string
  actions: Action[]
  problems: string[]
  token: string | null
  overview: null | {
    businessDate: string
    todaySalesYen: number
    todayPaidChecks: number
    openChecks: { kind: string; n: number; yen: number }[]
    topItemsToday: { name: string; quantity: number }[]
    settings: { orderingPaused: boolean; hours: string; lastOrder: string }
  }
}

const SR: any = typeof window !== 'undefined' ? (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition : null
const EXAMPLES = '例：「唐揚げ定食売り切れ」「大盛りだけ売り切れ」「今日はもう受付終了」「受付再開」「今日どう？」'

export function VoiceCommand({ onChanged }: { onChanged: () => void }) {
  const [text, setText] = useState('')
  const [listening, setListening] = useState(false)
  const [micBroken, setMicBroken] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [plan, setPlan] = useState<Plan | null>(null)
  const [done, setDone] = useState<{ summary: string; ok: boolean; message?: string }[] | null>(null)
  const rec = useRef<any>(null)

  useEffect(() => () => rec.current?.abort?.(), [])

  const ask = async (words: string) => {
    if (!words.trim()) return
    setBusy(true)
    setError(null)
    setDone(null)
    try {
      setPlan(await api<Plan>('/admin/voice/plan', { body: { text: words.trim() } }))
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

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
        .slice(0, 300)
      setText(said)
      void ask(said) // 話し終わったら、そのまま確かめる（実行は［実行する］を押したときだけ）
    }
    r.onerror = (e: any) => {
      if (e?.error === 'no-speech' || e?.error === 'aborted') {
        setError('聞き取れませんでした。もう一度マイクを押して話してください。')
        return
      }
      setMicBroken(true)
      setError(
        e?.error === 'not-allowed'
          ? 'マイクの使用が許可されていません。ブラウザの設定で許可するか、文字で入力してください。'
          : 'この画面ではマイクが使えませんでした。文字で入力してください。',
      )
    }
    r.onend = () => setListening(false)
    rec.current = r
    try {
      r.start()
      setListening(true)
    } catch {
      setMicBroken(true)
      setError('この画面ではマイクが使えませんでした。文字で入力してください。')
    }
  }

  const runIt = async () => {
    if (!plan?.token) return
    setBusy(true)
    setError(null)
    try {
      const actions = plan.actions.filter(a => !a.noChange).map(a => ({ op: a.op, args: a.args, summary: a.summary }))
      const r = await api<{
        results: { summary: string; ok: boolean; message?: string }[]
      }>('/admin/voice/run', { body: { actions, token: plan.token } })
      setDone(r.results)
      setPlan(null)
      setText('')
      onChanged()
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
    }
  }

  const reset = () => {
    setPlan(null)
    setDone(null)
    setError(null)
    setText('')
  }

  const runnable = plan?.actions.filter(a => !a.noChange) ?? []

  return (
    <div class="card voice-cmd">
      <div class="row">
        <strong>声で指示</strong>
        <span class="muted grow">売り切れ・受付の停止と再開・営業時間・今日の様子</span>
      </div>
      <div class="row" style={{ marginTop: 8 }}>
        {SR && !micBroken && (
          <button
            class={listening ? 'primary mic listening' : 'primary mic'}
            onClick={listen}
            disabled={busy}
            aria-label={listening ? '聞き取りを止める' : 'マイクで話す'}
          >
            {listening ? '■ 止める' : '🎤 話す'}
          </button>
        )}
        <input
          class="grow"
          value={text}
          maxLength={300}
          placeholder={listening ? '聞いています…' : '話すか、ここに入力'}
          onInput={e => setText((e.target as HTMLInputElement).value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && !e.isComposing) void ask(text)
          }}
        />
        <button onClick={() => ask(text)} disabled={busy || !text.trim()}>
          {busy && !plan ? '確かめています…' : '確かめる'}
        </button>
      </div>
      {!plan && !done && !error && (
        <p class="muted" style={{ marginBottom: 0 }}>
          {EXAMPLES}
        </p>
      )}
      {error && <div class="error">{error}</div>}

      {plan && (
        <div class="voice-plan">
          <p class="muted">聞き取った内容：「{plan.heard}」</p>
          {plan.overview && (
            <div class="grid" style={{ marginBottom: 10 }}>
              <div class="stat">
                <div class="label">今日の売上（{plan.overview.businessDate}・会計済み）</div>
                <div class="value">{yen(plan.overview.todaySalesYen)}</div>
                <div class="muted">{plan.overview.todayPaidChecks}件</div>
              </div>
              <div class="stat">
                <div class="label">会計前の伝票</div>
                <div class="value">{plan.overview.openChecks.reduce((s, x) => s + x.n, 0)}件</div>
                <div class="muted">{yen(plan.overview.openChecks.reduce((s, x) => s + (x.yen ?? 0), 0))}</div>
              </div>
              <div class="stat">
                <div class="label">LINEの注文受付</div>
                <div class="value">{plan.overview.settings.orderingPaused ? '停止中' : '受付中'}</div>
                <div class="muted">
                  営業 {plan.overview.settings.hours}・LO {plan.overview.settings.lastOrder}
                </div>
              </div>
              {plan.overview.topItemsToday.length > 0 && (
                <div class="stat">
                  <div class="label">今日よく出ている商品</div>
                  <div class="muted" style={{ marginTop: 4 }}>
                    {plan.overview.topItemsToday
                      .slice(0, 3)
                      .map(i => `${i.name}（${i.quantity}）`)
                      .join('、')}
                  </div>
                </div>
              )}
            </div>
          )}
          {plan.actions.length > 0 && (
            <ul class="voice-actions">
              {plan.actions.map(a => (
                <li key={a.summary} class={a.noChange ? 'muted' : ''}>
                  {a.summary}
                  {a.noChange && '（すでにこの状態です）'}
                </li>
              ))}
            </ul>
          )}
          {plan.problems.map(p => (
            <div class="notice" key={p}>
              {p}
            </div>
          ))}
          {plan.actions.length === 0 && !plan.overview && plan.problems.length === 0 && <div class="notice">できる操作が見つかりませんでした。{EXAMPLES}</div>}
          <div class="row" style={{ marginTop: 10 }}>
            {runnable.length > 0 && (
              <button class="primary" onClick={runIt} disabled={busy}>
                {busy ? '実行しています…' : `実行する（${runnable.length}件）`}
              </button>
            )}
            <button onClick={reset} disabled={busy}>
              {runnable.length > 0 ? 'やめる' : '閉じる'}
            </button>
          </div>
        </div>
      )}

      {done && (
        <div>
          {done.map(r => (
            <div class={r.ok ? 'success' : 'error'} key={r.summary}>
              {r.ok
                ? `✓ ${r.summary.replace(/します$/, 'しました').replace(/ます(（.*）)?$/, 'ました$1')}`
                : `${r.summary}：${r.message ?? 'できませんでした'}`}
            </div>
          ))}
          <button class="small" onClick={reset}>
            閉じる
          </button>
        </div>
      )}
    </div>
  )
}
