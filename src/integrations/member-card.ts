/**
 * 会員カード（line-member-card）のサーバー同士で呼ぶポイントAPI。
 * 認証: HMAC-SHA256 署名
 *   X-LMC-Timestamp: UNIX秒（送るたびに付け直す。±300秒を超えると 401）
 *   X-LMC-Signature: v1=base64url(HMAC(secret, "v1\n{ts}\n{METHOD}\n{path}\n{sha256hex(body)}"))
 *   Idempotency-Key: POST で必須
 * 仕様の全文は README の「会員カードとのポイント連携」を参照。
 */
import type { AppEnv } from '../env'
import { base64url, hmacSha256, sha256Hex } from '../lib/crypto'

export interface EarnRequest {
  lineUserId: string
  storeId: string
  amountYen: number
  source: string
  externalRef: string
  displayName?: string
}

export interface EarnResult {
  operationId: string
  replayed: boolean
  memberCreated: boolean
  amountYen: number
  earnedPoints: number
  balanceAfter: number
}

export interface ReverseResult {
  operationId: string
  replayed: boolean
  reversedPoints: number
  balanceAfter: number
}

export interface MemberCardPort {
  earn(req: EarnRequest, idempotencyKey: string): Promise<EarnResult>
  reverse(originalIdempotencyKey: string, reason: string, idempotencyKey: string): Promise<ReverseResult>
}

export class MemberCardError extends Error {
  constructor(
    message: string,
    readonly status: number | null,
    readonly code: string | null,
    readonly retryable: boolean,
    readonly body?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'MemberCardError'
  }
}

export function memberCardConfigProblem(env: AppEnv): string | null {
  if (!env.MEMBER_CARD_API_URL) return 'MEMBER_CARD_API_URL が設定されていません（ポイント連携はしません）。'
  if (!env.MEMBER_CARD_STORE_ID) return 'MEMBER_CARD_STORE_ID が設定されていません。'
  if (!env.MEMBER_CARD_API_SECRET || env.MEMBER_CARD_API_SECRET.length < 32) return 'MEMBER_CARD_API_SECRET を32文字以上で設定してください。'
  let url: URL
  try {
    url = new URL(env.MEMBER_CARD_API_URL)
  } catch {
    return 'MEMBER_CARD_API_URL が正しいURLではありません。'
  }
  if (url.protocol !== 'https:' && url.hostname !== 'localhost' && url.hostname !== '127.0.0.1') {
    return 'MEMBER_CARD_API_URL は https にしてください。'
  }
  return null
}

/** 署名の値を作る（テストでも使う） */
export async function signRequest(secret: string, timestamp: number, method: string, path: string, body: string): Promise<string> {
  const payload = `v1\n${timestamp}\n${method}\n${path}\n${await sha256Hex(body)}`
  return `v1=${base64url(await hmacSha256(secret, payload))}`
}

function retryable(status: number, code: string | null): boolean {
  if (status === 409) return code === 'member_busy'
  return status === 408 || status === 429 || status >= 500
}

export function createMemberCardPort(env: AppEnv, fetchImpl: typeof fetch = fetch, clock: () => Date = () => new Date()): MemberCardPort | null {
  if (memberCardConfigProblem(env)) return null
  const base = env.MEMBER_CARD_API_URL!.replace(/\/$/, '')
  const secret = env.MEMBER_CARD_API_SECRET!

  async function post(path: string, body: unknown, key: string): Promise<Record<string, unknown>> {
    const raw = JSON.stringify(body)
    const ts = Math.floor(clock().getTime() / 1000)
    let res: Response
    try {
      res = await fetchImpl(`${base}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-LMC-Timestamp': String(ts),
          'X-LMC-Signature': await signRequest(secret, ts, 'POST', path, raw),
          'Idempotency-Key': key,
        },
        body: raw,
        signal: AbortSignal.timeout(10_000),
      })
    } catch (err) {
      throw new MemberCardError(`POST ${path}: ${String(err)}`, null, null, true)
    }
    const json = (await res.json().catch(() => ({}))) as Record<string, any>
    if (!res.ok) {
      const code = (json.error?.code as string | undefined) ?? null
      throw new MemberCardError(`POST ${path}: HTTP ${res.status} ${code ?? ''} ${json.error?.message ?? ''}`.trim(), res.status, code, retryable(res.status, code), json.error)
    }
    return json
  }

  return {
    async earn(req, key) {
      return (await post('/api/integrations/points/earn', req, key)) as unknown as EarnResult
    },
    async reverse(originalIdempotencyKey, reason, key) {
      return (await post('/api/integrations/points/reverse', { originalIdempotencyKey, reason }, key)) as unknown as ReverseResult
    },
  }
}
