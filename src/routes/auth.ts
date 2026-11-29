import { Hono } from 'hono'
import { deleteCookie, getCookie, setCookie } from 'hono/cookie'
import type { HonoEnv } from '../context'
import { requireStaff, sameOrigin } from '../auth/middleware'
import { login, logout, SESSION_COOKIE, SESSION_HOURS, validatePasswordStrength } from '../auth/staff-session'
import { auditStatement } from '../domain/audit'
import { hashPassword, verifyPassword } from '../lib/crypto'
import { badRequest, unauthorized } from '../lib/errors'
import { asObject, reqStr } from '../lib/validate'

export const authRoutes = new Hono<HonoEnv>()

authRoutes.use('*', sameOrigin)

authRoutes.post('/login', async c => {
  const body = asObject(await c.req.json().catch(() => null))
  const loginId = reqStr(body.loginId, 'ログインID', { max: 64 })
  const password = reqStr(body.password, 'パスワード', { max: 200 })
  const now = c.get('deps').now()
  const ip = c.req.header('CF-Connecting-IP') ?? 'local'
  const { token, actor } = await login(c.env.DB, loginId, password, ip, now)
  await auditStatement(c.env.DB, actor, 'auth.login', { type: 'staff', id: actor.id }, null, now.toISOString()).run()
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: 'Strict',
    path: '/api',
    maxAge: SESSION_HOURS * 3600,
  })
  return c.json({ staff: actor })
})

authRoutes.post('/logout', async c => {
  await logout(c.env.DB, getCookie(c, SESSION_COOKIE))
  deleteCookie(c, SESSION_COOKIE, { path: '/api', secure: true })
  return c.json({ ok: true })
})

authRoutes.get('/me', requireStaff, async c => c.json({ staff: c.get('actor') }))

/** 自分のパスワード変更（現在のパスワードが必要） */
authRoutes.post('/password', requireStaff, async c => {
  const body = asObject(await c.req.json().catch(() => null))
  const current = reqStr(body.currentPassword, '現在のパスワード', { max: 200 })
  const next = reqStr(body.newPassword, '新しいパスワード', { max: 200 })
  const problem = validatePasswordStrength(next)
  if (problem) throw badRequest('weak_password', problem)
  const actor = c.get('actor')
  const row = await c.env.DB.prepare('SELECT password_hash FROM staff WHERE id = ?').bind(actor.id).first<{ password_hash: string }>()
  if (!row || !(await verifyPassword(current, row.password_hash))) throw unauthorized('現在のパスワードが違います。')
  const nowIso = c.get('deps').now().toISOString()
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE staff SET password_hash = ?, updated_at = ? WHERE id = ?').bind(await hashPassword(next), nowIso, actor.id),
    // ほかの端末のセッションは無効にする
    c.env.DB.prepare('DELETE FROM staff_sessions WHERE staff_id = ?').bind(actor.id),
    auditStatement(c.env.DB, actor, 'auth.password_changed', { type: 'staff', id: actor.id }, null, nowIso),
  ])
  deleteCookie(c, SESSION_COOKIE, { path: '/api', secure: true })
  return c.json({ ok: true, reloginRequired: true })
})
