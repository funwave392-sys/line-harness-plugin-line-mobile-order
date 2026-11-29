export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly body?: Record<string, unknown>,
  ) {
    super(message)
  }
}

export interface ApiOptions {
  method?: string
  body?: unknown
  token?: string
  headers?: Record<string, string>
}

export async function api<T = any>(path: string, opts: ApiOptions = {}): Promise<T> {
  const headers: Record<string, string> = { Accept: 'application/json', ...opts.headers }
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json'
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`
  let res: Response
  try {
    res = await fetch(`/api${path}`, {
      method: opts.method ?? (opts.body === undefined ? 'GET' : 'POST'),
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      credentials: 'same-origin',
    })
  } catch {
    throw new ApiError(0, 'network_error', '通信できませんでした。電波の状態を確認してもう一度お試しください。')
  }
  const data = (await res.json().catch(() => ({}))) as Record<string, any>
  if (!res.ok) {
    throw new ApiError(res.status, data.error?.code ?? 'error', data.error?.message ?? `エラーが発生しました（${res.status}）`, data.error)
  }
  return data as T
}

export const yen = (n: number | null | undefined) => (n == null ? '-' : `${Number(n).toLocaleString('ja-JP')}円`)
export const pt = (n: number | null | undefined) => (n == null ? '-' : `${Number(n).toLocaleString('ja-JP')}pt`)

export function dateTime(iso: string | null | undefined): string {
  if (!iso) return '-'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return String(iso)
  return d.toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}



export function newKey(): string {
  return crypto.randomUUID()
}
