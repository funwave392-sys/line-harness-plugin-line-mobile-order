import type { Context } from 'hono'
import type { VerifyLiffIdToken } from './auth/liff'
import type { Actor } from './domain/audit'
import type { AppEnv } from './env'
import type { HarnessPort } from './harness/client'
import type { MemberCardPort } from './integrations/member-card'
import type { VoiceCommandPort } from './integrations/voice-command'
import type { VoiceParserPort } from './integrations/voice-order'

/** テストで差し替えられる外部依存 */
export interface Deps {
  harness(env: AppEnv): HarnessPort | null
  memberCard(env: AppEnv): MemberCardPort | null
  voiceParser(env: AppEnv): VoiceParserPort | null
  voiceCommand(env: AppEnv): VoiceCommandPort | null
  verifyLiffIdToken: VerifyLiffIdToken
  now(): Date
}

export type HonoEnv = {
  Bindings: AppEnv
  Variables: {
    deps: Deps
    actor: Actor
    lineUserId: string
  }
}

export type AppContext = Context<HonoEnv>

/** レスポンス後に外への送信を進める（失敗しても注文・会計の結果には影響しない） */
export function afterResponse(c: AppContext, task: () => Promise<unknown>): void {
  const p = task().catch(err => console.error(JSON.stringify({ event: 'background_task_failed', error: String(err) })))
  try {
    c.executionCtx.waitUntil(p)
  } catch {
    // テストなど executionCtx がない環境
  }
}
