/**
 * 外への送信待ち（L Harness経由のLINE通知・会員カードへのポイント）。
 * 注文・会計の変更と同じ D1 batch に入れるので、「会計したのにポイントの送信待ちがない」状態にならない。
 * 同じ冪等キーは1回だけ積む（INSERT OR IGNORE）。実際の送信は jobs/dispatcher.ts。
 */
import { newId, sha256Hex } from '../lib/crypto'

export type OutboxKind = 'customer_message' | 'points_earn' | 'points_reverse'

export function enqueueStatement(
  db: D1Database,
  e: { kind: OutboxKind; checkId: string | null; lineUserId: string; idempotencyKey: string; payload: unknown; nowIso: string },
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT OR IGNORE INTO outbox (id, kind, check_id, line_user_id, idempotency_key, payload, status, attempts, next_attempt_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`,
    )
    .bind(newId(), e.kind, e.checkId, e.lineUserId, e.idempotencyKey, JSON.stringify(e.payload), e.nowIso, e.nowIso, e.nowIso)
}

/** LINE通知の冪等キー（同じ注文・同じできごとは1回だけ送る） */
export function messageKey(orderId: string, event: string): string {
  return `mo-msg-${orderId}-${event}`
}

/** 会員カードへの加算の冪等キー: mo-earn-{伝票ID}-{LINEユーザーIDのsha256先頭16桁} */
export async function pointsEarnKey(checkId: string, lineUserId: string): Promise<string> {
  return `mo-earn-${checkId}-${(await sha256Hex(lineUserId)).slice(0, 16)}`
}

export function pointsReverseKey(earnKey: string): string {
  return earnKey.replace(/^mo-earn-/, 'mo-rev-')
}

/** 通知の文面の {orderNo} などを置き換える。知らない名前はそのまま残す。 */
export function renderTemplate(text: string, vars: Record<string, string>): string {
  return text.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? vars[k] : m))
}

export const TEMPLATE_VARS: { name: string; label: string }[] = [
  { name: 'storeName', label: '店名' },
  { name: 'orderNo', label: '注文番号' },
  { name: 'checkNo', label: '伝票番号' },
  { name: 'table', label: 'テーブル' },
  { name: 'pickupTime', label: '受け取り時間' },
  { name: 'total', label: 'その注文の金額' },
]
