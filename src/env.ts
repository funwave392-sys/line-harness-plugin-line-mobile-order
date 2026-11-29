/** Workerの環境変数・バインディング。secret は wrangler secret / .dev.vars で設定する。 */
export interface AppEnv {
  DB: D1Database
  ASSETS?: Fetcher
  LINE_HARNESS_API_URL: string
  LINE_ACCOUNT_ID: string
  DRY_RUN: string
  LIFF_ID: string
  LINE_LOGIN_CHANNEL_ID: string
  /** 会員カード（ポイント連携）。URL が空ならポイント連携はしない */
  MEMBER_CARD_API_URL?: string
  MEMBER_CARD_STORE_ID?: string
  // secrets
  LINE_HARNESS_API_KEY?: string
  /** テーブルQRの署名鍵 */
  QR_SIGNING_SECRET?: string
  /** お客さまセッション（LIFF）の署名鍵 */
  SESSION_SECRET?: string
  /** 会員カードの POINTS_API_SECRET と同じ値 */
  MEMBER_CARD_API_SECRET?: string
  /** 「話して注文」で使う Claude API のキー。なければ「話して注文」は出さない */
  ANTHROPIC_API_KEY?: string
  /** ローカル専用。localhost からの要求だけで有効。 */
  DEV_FAKE_LIFF?: string
}

export function isDryRun(env: AppEnv): boolean {
  // "false" と明示したときだけ書き込む。打ち間違いは確認モード扱い。
  return env.DRY_RUN !== 'false'
}

export function requireSecret(env: AppEnv, name: 'QR_SIGNING_SECRET' | 'SESSION_SECRET' | 'MEMBER_CARD_API_SECRET'): string {
  const value = env[name]
  if (!value || value.length < 32) {
    throw new Error(`${name} を32文字以上でsecretに設定してください。`)
  }
  return value
}
