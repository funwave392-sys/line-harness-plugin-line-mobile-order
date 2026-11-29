import { Hono } from 'hono'
import type { Deps, HonoEnv } from './context'
import { verifyLiffIdTokenWithLine } from './auth/liff'
import { createHarnessPort } from './harness/client'
import { createMemberCardPort } from './integrations/member-card'
import { createVoiceCommand } from './integrations/voice-command'
import { createVoiceParser } from './integrations/voice-order'
import { AppError } from './lib/errors'
import { oauthMetadata, oauthRoutes, protectedResourceMetadata } from './auth/oauth'
import { mcpRoutes } from './mcp/server'
import { adminRoutes } from './routes/admin'
import { authRoutes } from './routes/auth'
import { liffRoutes } from './routes/liff'
import { staffRoutes } from './routes/staff'

export const defaultDeps: Deps = {
  harness: env => createHarnessPort(env),
  memberCard: env => createMemberCardPort(env),
  voiceParser: env => createVoiceParser(env),
  voiceCommand: env => createVoiceCommand(env),
  verifyLiffIdToken: verifyLiffIdTokenWithLine,
  now: () => new Date(),
}

export function createApp(deps: Deps = defaultDeps) {
  const app = new Hono<HonoEnv>()

  app.use('*', async (c, next) => {
    c.set('deps', deps)
    await next()
    if (c.req.path.startsWith('/api/')) {
      // メニューの写真（/api/images/:id）は中身が変わるとIDが変わるので、自分で付けたキャッシュ指定を残す
      if (!(c.req.path.startsWith('/api/images/') && c.res.ok)) c.header('Cache-Control', 'no-store')
      c.header('X-Content-Type-Options', 'nosniff')
      c.header('Referrer-Policy', 'no-referrer')
    }
  })

  app.onError((err, c) => {
    if (err instanceof AppError) {
      return c.json({ error: { code: err.code, message: err.message, ...err.extra } }, err.status)
    }
    console.error(JSON.stringify({ event: 'unhandled_error', path: c.req.path, error: String(err) }))
    return c.json({ error: { code: 'internal_error', message: 'エラーが発生しました。時間をおいてお試しください。' } }, 500)
  })

  app.get('/health', c => c.json({ status: 'ok', plugin: 'line-mobile-order' }))
  app.get('/', c => c.redirect('/admin/', 302))

  // Claude との連携（MCP と、その許可の OAuth）
  app.get('/.well-known/oauth-authorization-server', c => c.json(oauthMetadata(new URL(c.req.url).origin)))
  app.get('/.well-known/oauth-protected-resource', c => c.json(protectedResourceMetadata(new URL(c.req.url).origin)))
  app.get('/.well-known/oauth-protected-resource/mcp', c => c.json(protectedResourceMetadata(new URL(c.req.url).origin)))
  app.route('/api/oauth', oauthRoutes)
  app.route('/mcp', mcpRoutes)

  app.route('/api/auth', authRoutes)
  app.route('/api/staff', staffRoutes)
  app.route('/api/admin', adminRoutes)
  app.route('/api', liffRoutes)

  app.all('/api/*', c => c.json({ error: { code: 'not_found', message: 'Not Found' } }, 404))

  return app
}
