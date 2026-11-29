import { useCallback, useEffect, useState } from 'preact/hooks'
import { api, ApiError } from '../shared/api'

/** GET してデータを持つ。reload で読み直し。 */
export function useApi<T>(path: string | null) {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const reload = useCallback(async () => {
    if (!path) return
    setLoading(true)
    setError(null)
    try {
      setData(await api<T>(path))
    } catch (e) {
      setError(e instanceof ApiError ? e.message : String(e))
    } finally {
      setLoading(false)
    }
  }, [path])
  useEffect(() => {
    void reload()
  }, [reload])
  return { data, error, loading, reload, setData }
}

export function ErrorBox({ error }: { error: string | null }) {
  return error ? <div class="error">{error}</div> : null
}

export function errText(e: unknown): string {
  return e instanceof ApiError ? e.message : String(e)
}

export const HARNESS_STATUS: Record<string, string> = {
  pending: '送信待ち',
  processing: '処理中',
  sent: '送信済み',
  dry_run: '確認モードで記録',
  skipped: 'スキップ',
  failed: '失敗',
}


export function StatusBadge({ status }: { status: string }) {
  return <span class={`badge st-${status}`}>{HARNESS_STATUS[status] ?? status}</span>
}


export function Json({ value }: { value: unknown }) {
  return <pre class="json">{JSON.stringify(value, null, 2)}</pre>
}

/** 支払い方法（サーバーの PAYMENT_METHODS と同じ順） */
export const PAYMENT_METHODS = [
  ['cash', '現金'],
  ['card', 'クレジットカード'],
  ['qr', 'QRコード決済'],
  ['emoney', '電子マネー'],
  ['other', 'その他'],
] as const
export const PAYMENT_LABEL: Record<string, string> = Object.fromEntries(PAYMENT_METHODS)
