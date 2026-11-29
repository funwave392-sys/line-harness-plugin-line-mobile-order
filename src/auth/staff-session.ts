import type { Actor } from '../domain/audit'
import { DUMMY_PASSWORD_HASH, randomToken, sha256Hex, verifyPassword } from '../lib/crypto'
import { AppError, unauthorized } from '../lib/errors'

export const SESSION_COOKIE = 'lmo_staff'
export const SESSION_HOURS = 12

/** ログイン試行の上限: ログインIDごとに15分で5回、IPごとに15分で20回。超えたら15分ロック。 */
const WINDOW_MS = 15 * 60_000
const LOCK_MS = 15 * 60_000
const LIMIT_PER_LOGIN = 5
const LIMIT_PER_IP = 20

interface AttemptRow {
  key: string
  failures: number
  window_started_at: string
  locked_until: string | null
}

async function isLocked(db: D1Database, key: string, now: Date): Promise<boolean> {
  const row = await db.prepare('SELECT * FROM login_attempts WHERE key = ?').bind(key).first<AttemptRow>()
  return !!row?.locked_until && Date.parse(row.locked_until) > now.getTime()
}

async function recordFailure(db: D1Database, key: string, limit: number, now: Date): Promise<void> {
  const row = await db.prepare('SELECT * FROM login_attempts WHERE key = ?').bind(key).first<AttemptRow>()
  const nowIso = now.toISOString()
  const inWindow = row && Date.parse(row.window_started_at) + WINDOW_MS > now.getTime()
  const failures = inWindow ? row!.failures + 1 : 1
  const windowStart = inWindow ? row!.window_started_at : nowIso
  const lockedUntil = failures >= limit ? new Date(now.getTime() + LOCK_MS).toISOString() : null
  await db
    .prepare(
      `INSERT INTO login_attempts (key, failures, window_started_at, locked_until) VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET failures = excluded.failures, window_started_at = excluded.window_started_at, locked_until = excluded.locked_until`,
    )
    .bind(key, failures, windowStart, lockedUntil)
    .run()
}

interface StaffRow {
  id: string
  login_id: string
  display_name: string
  password_hash: string
  role: 'owner' | 'staff'
  is_active: number
}

const LOCKED_MESSAGE = 'ログインの失敗が続いたため、しばらくログインできません。15分ほど待ってからお試しください。'

export async function login(
  db: D1Database,
  loginId: string,
  password: string,
  ip: string,
  now: Date,
): Promise<{ token: string; actor: Actor }> {
  const loginKey = `login:${loginId.toLowerCase()}`
  const ipKey = `ip:${ip}`
  if ((await isLocked(db, loginKey, now)) || (await isLocked(db, ipKey, now))) {
    throw new AppError(429, 'login_locked', LOCKED_MESSAGE)
  }
  const staff = await db
    .prepare('SELECT * FROM staff WHERE login_id = ? COLLATE NOCASE')
    .bind(loginId)
    .first<StaffRow>()
  // ログインIDがなくても同じ時間をかけ、存在の有無を推測されにくくする
  const ok = await verifyPassword(password, staff?.password_hash ?? DUMMY_PASSWORD_HASH)
  if (!staff || !ok || staff.is_active !== 1) {
    await recordFailure(db, loginKey, LIMIT_PER_LOGIN, now)
    await recordFailure(db, ipKey, LIMIT_PER_IP, now)
    throw unauthorized('ログインIDかパスワードが違います。')
  }
  await db.prepare('DELETE FROM login_attempts WHERE key = ?').bind(loginKey).run()
  const token = randomToken(32)
  const expires = new Date(now.getTime() + SESSION_HOURS * 3600_000).toISOString()
  await db.batch([
    db
      .prepare('INSERT INTO staff_sessions (id_hash, staff_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .bind(await sha256Hex(token), staff.id, now.toISOString(), expires),
    db.prepare('DELETE FROM staff_sessions WHERE expires_at < ?').bind(now.toISOString()),
  ])
  return { token, actor: { id: staff.id, loginId: staff.login_id, role: staff.role, displayName: staff.display_name } }
}

/** セッションから操作者を取り出す。停止されたスタッフのセッションは使えない。 */
export async function actorFromSession(db: D1Database, token: string | undefined, now: Date): Promise<Actor | null> {
  if (!token || token.length > 100) return null
  const row = await db
    .prepare(
      `SELECT s.id, s.login_id, s.display_name, s.role FROM staff_sessions ss JOIN staff s ON s.id = ss.staff_id
       WHERE ss.id_hash = ? AND ss.expires_at > ? AND s.is_active = 1`,
    )
    .bind(await sha256Hex(token), now.toISOString())
    .first<{ id: string; login_id: string; display_name: string; role: 'owner' | 'staff' }>()
  return row ? { id: row.id, loginId: row.login_id, displayName: row.display_name, role: row.role } : null
}

export async function logout(db: D1Database, token: string | undefined): Promise<void> {
  if (!token) return
  await db.prepare('DELETE FROM staff_sessions WHERE id_hash = ?').bind(await sha256Hex(token)).run()
}

export function validatePasswordStrength(password: string): string | null {
  if (password.length < 10) return 'パスワードは10文字以上にしてください。'
  if (password.length > 200) return 'パスワードが長すぎます。'
  return null
}
