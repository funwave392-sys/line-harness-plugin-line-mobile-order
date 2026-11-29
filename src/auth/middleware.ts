import { getCookie } from 'hono/cookie'
import type { MiddlewareHandler } from 'hono'
import type { HonoEnv } from '../context'
import { requireSecret } from '../env'
import { forbidden, unauthorized } from '../lib/errors'
import { verifyCustomerSession } from './tokens'
import { actorFromSession, SESSION_COOKIE } from './staff-session'

/** Cookie認証の書き換え要求は、同じオリジンから来たものだけ受け付ける（CSRF対策。Cookieは SameSite=Strict も併用） */
export const sameOrigin: MiddlewareHandler<HonoEnv> = async (c, next) => {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) {
    const origin = c.req.header('Origin')
    const self = new URL(c.req.url).origin
    if (!origin || origin !== self) throw forbidden('画面を読み込み直してから操作してください。')
  }
  await next()
}

/** スタッフ・オーナーのログインが必要 */
export const requireStaff: MiddlewareHandler<HonoEnv> = async (c, next) => {
  const actor = await actorFromSession(c.env.DB, getCookie(c, SESSION_COOKIE), c.get('deps').now())
  if (!actor) throw unauthorized()
  c.set('actor', actor)
  await next()
}

/** オーナー権限が必要（管理画面すべて） */
export const requireOwner: MiddlewareHandler<HonoEnv> = async (c, next) => {
  const actor = c.get('actor')
  if (!actor || actor.role !== 'owner') throw forbidden('この操作はオーナーだけができます。')
  await next()
}

/** LIFF画面のお客さまセッション（Authorization: Bearer）。LINEユーザーIDはサーバーで検証済みのもの。 */
export const requireCustomer: MiddlewareHandler<HonoEnv> = async (c, next) => {
  const auth = c.req.header('Authorization') ?? ''
  if (!auth.startsWith('Bearer ')) throw unauthorized('LINEから開き直してください。')
  const lineUserId = await verifyCustomerSession(requireSecret(c.env, 'SESSION_SECRET'), auth.slice(7), c.get('deps').now())
  c.set('lineUserId', lineUserId)
  await next()
}
