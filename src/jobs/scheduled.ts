import type { AppEnv } from '../env'
import type { Deps } from '../context'
import { processOutbox } from './dispatcher'

/**
 * 5分ごと（cron 1つ）: 送信待ちの再送。日本時間4:00〜4:04 の回だけ、古いログイン試行・セッションなどを消す。
 * cron が使えないとき（無料プランの上限など）は、スタッフ画面の読み直しのついでに再送する（routes/staff.ts）。
 */
export async function runScheduled(cron: string, env: AppEnv, deps: Pick<Deps, 'harness' | 'memberCard'>, now: Date): Promise<void> {
  if (now.getUTCHours() === 19 && now.getUTCMinutes() < 5) {
    const before = new Date(now.getTime() - 7 * 86_400_000).toISOString()
    await env.DB.batch([
      env.DB.prepare('DELETE FROM login_attempts WHERE window_started_at < ? AND (locked_until IS NULL OR locked_until < ?)').bind(before, now.toISOString()),
      env.DB.prepare('DELETE FROM staff_sessions WHERE expires_at < ?').bind(now.toISOString()),
      env.DB.prepare('DELETE FROM usage_counters WHERE window_started_at < ?').bind(before),
      env.DB.prepare('DELETE FROM check_locks WHERE check_id IN (SELECT id FROM checks WHERE status != ? AND updated_at < ?)').bind('open', before),
    ])
  }
  const summary = await processOutbox(env, { harness: deps.harness(env), memberCard: deps.memberCard(env) }, now, { limit: 100 })
  console.log(JSON.stringify({ event: 'mobile-order.outbox', cron, ...summary }))
}
