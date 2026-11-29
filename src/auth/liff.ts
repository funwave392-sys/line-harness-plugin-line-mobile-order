import type { AppEnv } from '../env'
import { unauthorized } from '../lib/errors'

export interface LiffIdentity {
  lineUserId: string
  displayName: string | null
}

export type VerifyLiffIdToken = (env: AppEnv, idToken: string, requestUrl: string) => Promise<LiffIdentity>

export function isLocalRequest(requestUrl: string): boolean {
  const host = new URL(requestUrl).hostname
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host.endsWith('.localhost')
}

/**
 * LIFFのIDトークンをLINEの検証APIで確かめる（ユーザーIDをクライアントの言うまま信じない）。
 * https://developers.line.biz/ja/reference/line-login/#verify-id-token
 * これはLINEログインの検証APIで、メッセージ送信APIではない。
 */
export const verifyLiffIdTokenWithLine: VerifyLiffIdToken = async (env, idToken, requestUrl) => {
  // ローカル確認用。.dev.vars の DEV_FAKE_LIFF=true かつ localhost からの要求だけ。
  if (env.DEV_FAKE_LIFF === 'true' && isLocalRequest(requestUrl) && idToken.startsWith('dev:')) {
    const [, userId, ...name] = idToken.split(':')
    if (!/^U[0-9a-f]{32}$/.test(userId ?? '')) throw unauthorized('開発用ログインのユーザーIDは U + 英数字32桁にしてください。')
    return { lineUserId: userId, displayName: name.join(':') || '開発テスト' }
  }
  if (!env.LINE_LOGIN_CHANNEL_ID) throw new Error('LINE_LOGIN_CHANNEL_ID を設定してください。')
  const res = await fetch('https://api.line.me/oauth2/v2.1/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ id_token: idToken, client_id: env.LINE_LOGIN_CHANNEL_ID }),
  })
  if (!res.ok) throw unauthorized('LINEのログイン情報を確認できませんでした。LINEアプリから開き直してください。')
  const body = (await res.json()) as { sub?: string; aud?: string; name?: string; exp?: number }
  if (!body.sub || body.aud !== env.LINE_LOGIN_CHANNEL_ID) throw unauthorized('LINEのログイン情報が正しくありません。')
  if (typeof body.exp === 'number' && body.exp * 1000 < Date.now()) throw unauthorized('LINEのログインの期限が切れています。')
  return { lineUserId: body.sub, displayName: body.name ?? null }
}

