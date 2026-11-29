/**
 * 送信待ち（outbox）を送る。
 * - LINE通知: L Harness経由だけで送る。確認モード（DRY_RUN）では友だちの読み取りだけ行い、送る内容を result に記録する
 * - ポイント: 会員カードのサーバー同士のAPIへ送る（会員カード側で POINTS_API_ENABLED が必要）
 * - 失敗: 1, 2, 4, 8, 16分あけて自動で再送。6回目も失敗したら failed にして管理画面に出す
 * - 友だちにいない・ブロックされているお客さまへの通知: skipped（注文はふつうに進む）
 */
import { isDryRun, type AppEnv } from '../env'
import { HarnessCallError, harnessConfigProblem, type HarnessPort } from '../harness/client'
import { MemberCardError, memberCardConfigProblem, type MemberCardPort } from '../integrations/member-card'
import { addMinutesIso } from '../lib/time'

export const MAX_ATTEMPTS = 6
const STALE_PROCESSING_MINUTES = 10

interface OutboxRow {
  id: string
  kind: 'customer_message' | 'points_earn' | 'points_reverse'
  check_id: string | null
  line_user_id: string
  idempotency_key: string
  payload: string
  status: string
  attempts: number
}

export interface DispatchSummary {
  processed: number
  sent: number
  dryRun: number
  skipped: number
  retried: number
  failed: number
}

type Outcome =
  | { status: 'sent' | 'dry_run' | 'skipped'; result: unknown }
  | { status: 'error'; error: string; retryable: boolean; result?: unknown }

export async function processOutbox(
  env: AppEnv,
  ports: { harness: HarnessPort | null; memberCard: MemberCardPort | null },
  now: Date,
  opts: { limit?: number; checkId?: string } = {},
): Promise<DispatchSummary> {
  const db = env.DB
  const nowIso = now.toISOString()
  const stale = new Date(now.getTime() - STALE_PROCESSING_MINUTES * 60_000).toISOString()
  const where = opts.checkId ? 'AND check_id = ?' : ''
  const { results } = await db
    .prepare(
      `SELECT * FROM outbox WHERE ((status = 'pending' AND next_attempt_at <= ?) OR (status = 'processing' AND claimed_at < ?)) ${where}
       ORDER BY created_at, rowid LIMIT ?`,
    )
    .bind(nowIso, stale, ...(opts.checkId ? [opts.checkId] : []), opts.limit ?? 50)
    .all<OutboxRow>()
  const summary: DispatchSummary = { processed: 0, sent: 0, dryRun: 0, skipped: 0, retried: 0, failed: 0 }
  for (const row of results) {
    // 取り合いを防ぐ: 状態が読んだときのままなら processing にする
    const claim = await db
      .prepare("UPDATE outbox SET status = 'processing', claimed_at = ?, attempts = attempts + 1, updated_at = ? WHERE id = ? AND status = ? AND attempts = ?")
      .bind(nowIso, nowIso, row.id, row.status, row.attempts)
      .run()
    if (!claim.meta.changes) continue
    summary.processed++
    const attempts = row.attempts + 1
    let outcome: Outcome
    try {
      outcome = await handle(env, ports, row)
    } catch (err) {
      outcome = { status: 'error', error: String(err instanceof Error ? err.message : err), retryable: true }
    }
    if (outcome.status === 'error') {
      const giveUp = !outcome.retryable || attempts >= MAX_ATTEMPTS
      const next = addMinutesIso(now, 2 ** (attempts - 1))
      await db
        .prepare('UPDATE outbox SET status = ?, last_error = ?, result = ?, next_attempt_at = ?, updated_at = ? WHERE id = ?')
        .bind(giveUp ? 'failed' : 'pending', outcome.error.slice(0, 1000), outcome.result ? JSON.stringify(outcome.result) : null, next, nowIso, row.id)
        .run()
      if (giveUp) summary.failed++
      else summary.retried++
      console.error(JSON.stringify({ event: 'outbox_error', id: row.id, kind: row.kind, attempts, giveUp, error: outcome.error }))
    } else {
      await db
        .prepare('UPDATE outbox SET status = ?, result = ?, last_error = NULL, updated_at = ? WHERE id = ?')
        .bind(outcome.status, JSON.stringify(outcome.result), nowIso, row.id)
        .run()
      if (outcome.status === 'sent') summary.sent++
      else if (outcome.status === 'dry_run') summary.dryRun++
      else summary.skipped++
    }
  }
  return summary
}

async function handle(env: AppEnv, ports: { harness: HarnessPort | null; memberCard: MemberCardPort | null }, row: OutboxRow): Promise<Outcome> {
  const payload = JSON.parse(row.payload) as Record<string, any>
  if (row.kind === 'customer_message') return sendMessage(env, ports.harness, row, payload)
  if (row.kind === 'points_earn') return earnPoints(env, ports.memberCard, row, payload)
  return reversePoints(env, ports.memberCard, row, payload)
}

async function sendMessage(env: AppEnv, port: HarnessPort | null, row: OutboxRow, payload: Record<string, any>): Promise<Outcome> {
  const dryRun = isDryRun(env)
  const message = { text: payload.text as string, idempotencyKey: row.idempotency_key }
  if (!port) {
    const problem = harnessConfigProblem(env) ?? 'L Harnessに接続できません。'
    if (dryRun) return { status: 'dry_run', result: { dryRun, friend: 'unverified', message, note: problem } }
    return { status: 'error', error: problem, retryable: false }
  }
  try {
    const friend = await port.findFriendByLineUserId(row.line_user_id)
    if (!friend) return { status: 'skipped', result: { dryRun, note: 'L Harnessの友だちにいないため送りませんでした。' } }
    if (!friend.isFollowing) return { status: 'skipped', result: { dryRun, friend: friend.id, note: 'ブロックされているため送りませんでした。' } }
    if (dryRun) return { status: 'dry_run', result: { dryRun, friend: friend.id, message } }
    await port.sendText(friend.id, message.text, message.idempotencyKey)
    return { status: 'sent', result: { friend: friend.id, message } }
  } catch (err) {
    if (err instanceof HarnessCallError) return { status: 'error', error: err.message, retryable: err.retryable }
    throw err
  }
}

async function displayName(env: AppEnv, lineUserId: string): Promise<string | undefined> {
  const r = await env.DB.prepare('SELECT display_name FROM customers WHERE line_user_id = ?').bind(lineUserId).first<{ display_name: string | null }>()
  return r?.display_name ?? undefined
}

async function earnPoints(env: AppEnv, port: MemberCardPort | null, row: OutboxRow, payload: Record<string, any>): Promise<Outcome> {
  if (!port) return { status: 'error', error: memberCardConfigProblem(env) ?? '会員カードに接続できません。', retryable: false }
  try {
    const r = await port.earn(
      {
        lineUserId: row.line_user_id,
        storeId: env.MEMBER_CARD_STORE_ID!,
        amountYen: payload.amountYen,
        source: 'mobile_order',
        externalRef: payload.externalRef,
        displayName: await displayName(env, row.line_user_id),
      },
      row.idempotency_key,
    )
    return { status: 'sent', result: { earnedPoints: r.earnedPoints, balanceAfter: r.balanceAfter, memberCreated: r.memberCreated, replayed: r.replayed } }
  } catch (err) {
    if (err instanceof MemberCardError) return { status: 'error', error: err.message, retryable: err.retryable }
    throw err
  }
}

async function reversePoints(env: AppEnv, port: MemberCardPort | null, row: OutboxRow, payload: Record<string, any>): Promise<Outcome> {
  if (!port) return { status: 'error', error: memberCardConfigProblem(env) ?? '会員カードに接続できません。', retryable: false }
  try {
    const r = await port.reverse(payload.originalIdempotencyKey, payload.reason || '返金', row.idempotency_key)
    return { status: 'sent', result: { reversedPoints: r.reversedPoints, balanceAfter: r.balanceAfter, replayed: r.replayed } }
  } catch (err) {
    if (err instanceof MemberCardError) {
      if (err.code === 'operation_not_found') return { status: 'skipped', result: { note: '会員カードにポイントの記録がなかったため、取り消すものはありませんでした。' } }
      if (err.code === 'insufficient_balance') {
        return {
          status: 'error',
          error: 'お客さまがすでにポイントを使っているため、自動で取り消せませんでした。会員カードの管理画面で手動調整してください。',
          retryable: false,
          result: err.body,
        }
      }
      return { status: 'error', error: err.message, retryable: err.retryable }
    }
    throw err
  }
}
