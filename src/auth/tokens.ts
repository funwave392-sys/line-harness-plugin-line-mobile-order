/**
 * 署名付きトークン（HMAC-SHA256）。
 * - テーブルQR: 印刷して置くので期限はなし。QRの作り直し（qr_version を上げる）で古いものを無効にする。
 *   QRを読んだだけでは注文できず、LIFFでLINEログインしたあとに発行する「テーブルセッション」（短い期限）が必要。
 * - お客さまセッション: LIFFのIDトークンをLINEの検証APIで確かめたあとに発行。1時間。
 * - テーブルセッション: 伝票・LINEユーザーに結びつく。3時間、かつ伝票が開いている間だけ有効。
 */
import { base64url, base64urlDecode, hmacSha256, timingSafeEqual } from '../lib/crypto'
import { AppError, unauthorized } from '../lib/errors'

const CUSTOMER_SESSION_SECONDS = 60 * 60
const TABLE_SESSION_SECONDS = 3 * 60 * 60

async function sign(secret: string, purpose: string, body: string, bytes = 32): Promise<string> {
  return base64url((await hmacSha256(secret, `${purpose}:${body}`)).slice(0, bytes))
}

async function verifySig(secret: string, purpose: string, body: string, sig: string, bytes = 32): Promise<boolean> {
  let given: Uint8Array
  try {
    given = base64urlDecode(sig)
  } catch {
    return false
  }
  const expected = (await hmacSha256(secret, `${purpose}:${body}`)).slice(0, bytes)
  return timingSafeEqual(expected, given)
}

// ---- テーブルQR ----

export async function tableQrToken(secret: string, tableId: string, version: number): Promise<string> {
  const body = `t1.${tableId}.${version}`
  // QRを小さくするため署名は16バイト（128ビット）
  return `${body}.${await sign(secret, 'table-qr', body, 16)}`
}

export async function verifyTableQrToken(secret: string, token: unknown): Promise<{ tableId: string; version: number }> {
  const bad = new AppError(400, 'invalid_table_qr', 'テーブルのQRコードが読み取れませんでした。お店の方にお声がけください。')
  if (typeof token !== 'string' || token.length > 200) throw bad
  const parts = token.split('.')
  if (parts.length !== 4 || parts[0] !== 't1' || !/^\d{1,6}$/.test(parts[2])) throw bad
  const body = parts.slice(0, 3).join('.')
  if (!(await verifySig(secret, 'table-qr', body, parts[3], 16))) throw bad
  return { tableId: parts[1], version: Number(parts[2]) }
}

// ---- お客さまセッション ----

export async function issueCustomerSession(secret: string, lineUserId: string, now: Date) {
  const exp = Math.floor(now.getTime() / 1000) + CUSTOMER_SESSION_SECONDS
  const body = `c1.${lineUserId}.${exp}`
  return { token: `${body}.${await sign(secret, 'customer-session', body)}`, expiresAt: new Date(exp * 1000).toISOString() }
}

export async function verifyCustomerSession(secret: string, token: string, now: Date): Promise<string> {
  const parts = token.split('.')
  if (parts.length !== 4 || parts[0] !== 'c1' || !/^\d+$/.test(parts[2])) throw unauthorized('LINEから開き直してください。')
  if (!(await verifySig(secret, 'customer-session', parts.slice(0, 3).join('.'), parts[3]))) throw unauthorized('LINEから開き直してください。')
  if (Number(parts[2]) * 1000 <= now.getTime()) throw unauthorized('画面の有効期限が切れました。開き直してください。')
  return parts[1]
}

// ---- テーブルセッション ----

export async function issueTableSession(secret: string, checkId: string, lineUserId: string, now: Date) {
  const exp = Math.floor(now.getTime() / 1000) + TABLE_SESSION_SECONDS
  const body = `tb1.${checkId}.${lineUserId}.${exp}`
  return { token: `${body}.${await sign(secret, 'table-session', body)}`, expiresAt: new Date(exp * 1000).toISOString() }
}

export async function verifyTableSession(secret: string, token: unknown, lineUserId: string, now: Date): Promise<string> {
  const bad = new AppError(401, 'table_session_invalid', 'もう一度テーブルのQRコードを読み取ってください。')
  if (typeof token !== 'string' || token.length > 300) throw bad
  const parts = token.split('.')
  if (parts.length !== 5 || parts[0] !== 'tb1' || !/^\d+$/.test(parts[3])) throw bad
  if (!(await verifySig(secret, 'table-session', parts.slice(0, 4).join('.'), parts[4]))) throw bad
  if (parts[2] !== lineUserId) throw bad
  if (Number(parts[3]) * 1000 <= now.getTime()) throw bad
  return parts[1]
}
