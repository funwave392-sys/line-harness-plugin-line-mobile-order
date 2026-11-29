/**
 * Claude（MCPクライアント）に Zerdy の操作を許可するための OAuth 2.1。
 * - 動的クライアント登録（RFC 7591）・PKCE（S256 のみ）・更新トークンの入れ替え
 * - 許可の画面では、毎回オーナーのログインIDとパスワードを入れてもらう（スタッフは許可できない）
 *   スタッフ画面の Cookie は SameSite=Strict のため、Claude から開いた最初の画面には届かない。そのため Cookie には頼らない。
 * - トークン・コードはハッシュで保存。オーナーが停止・権限変更されたら、そのトークンは使えない
 */
import { Hono } from 'hono'
import type { HonoEnv } from '../context'
import type { Actor } from '../domain/audit'
import { auditStatement } from '../domain/audit'
import { base64url, newId, randomToken, sha256Hex, timingSafeEqualStr } from '../lib/crypto'
import { AppError } from '../lib/errors'
import { login, logout } from './staff-session'

export const ACCESS_TOKEN_SECONDS = 60 * 60
export const REFRESH_TOKEN_DAYS = 90
const CODE_SECONDS = 5 * 60

export function oauthMetadata(origin: string) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/api/oauth/authorize`,
    token_endpoint: `${origin}/api/oauth/token`,
    registration_endpoint: `${origin}/api/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: ['zerdy'],
  }
}

export function protectedResourceMetadata(origin: string) {
  return {
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    bearer_methods_supported: ['header'],
    scopes_supported: ['zerdy'],
    resource_name: 'Zerdy',
  }
}

function oauthError(status: 400 | 401, error: string, description: string) {
  return new Response(JSON.stringify({ error, error_description: description }), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  })
}

/** 戻り先は https か、手元のPC（localhost）だけ */
function validRedirectUri(u: unknown): u is string {
  if (typeof u !== 'string' || u.length > 500) return false
  try {
    const url = new URL(u)
    if (url.hash) return false
    if (url.protocol === 'https:') return true
    return url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1')
  } catch {
    return false
  }
}

interface ClientRow {
  id: string
  name: string
  redirect_uris: string
}

async function getClient(db: D1Database, clientId: string | undefined): Promise<ClientRow | null> {
  if (!clientId || clientId.length > 64) return null
  return db.prepare('SELECT * FROM oauth_clients WHERE id = ?').bind(clientId).first<ClientRow>()
}

function clientAllows(client: ClientRow, redirectUri: string): boolean {
  try {
    return (JSON.parse(client.redirect_uris) as string[]).includes(redirectUri)
  } catch {
    return false
  }
}

async function s256(verifier: string): Promise<string> {
  return base64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)))
}

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

function consentPage(p: { clientName: string; hidden: Record<string, string>; error?: string; denyUrl: string }) {
  const hidden = Object.entries(p.hidden)
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`)
    .join('')
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>Zerdy と Claude をつなぐ</title>
<style>
:root{--bg:#f5f6f8;--card:#fff;--ink:#1d2330;--muted:#667085;--line:#e3e6eb;--accent:#06c755;--danger:#d92d20}
@media (prefers-color-scheme: dark){:root{--bg:#12161c;--card:#1b2129;--ink:#e8ebf0;--muted:#a2abb9;--line:#2e3642;color-scheme:dark}}
body{margin:0;background:var(--bg);color:var(--ink);font-family:system-ui,-apple-system,"Hiragino Sans","Noto Sans JP",sans-serif;line-height:1.7}
.w{max-width:440px;margin:0 auto;padding:24px max(16px,env(safe-area-inset-left))}
.c{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:20px}
h1{font-size:20px;margin:0 0 8px}ul{padding-left:1.2em;color:var(--muted);font-size:14px}
label{display:block;font-size:13px;color:var(--muted);margin:12px 0 4px}
input[type=text],input[type=password]{width:100%;box-sizing:border-box;font:inherit;padding:10px 12px;border:1px solid var(--line);border-radius:10px;background:var(--bg);color:var(--ink)}
button{width:100%;font:inherit;font-weight:700;padding:12px;border-radius:10px;border:0;background:var(--accent);color:#fff;margin-top:16px;cursor:pointer}
a{color:var(--muted);display:block;text-align:center;margin-top:14px;font-size:14px}
.e{background:#fef3f2;color:var(--danger);border-radius:10px;padding:10px 12px;margin-top:12px;font-size:14px}
</style></head><body><div class="w"><div class="c">
<h1>Claude に Zerdy の操作を許可しますか？</h1>
<p style="color:var(--muted);font-size:14px">接続元：${esc(p.clientName)}</p>
<ul><li>メニュー・売り切れ・営業時間・受付停止・通知の文面を変えられます</li><li>売上と伝票を見られます</li><li>返金・取り消しは、Claude があなたに確認してから行います</li><li>管理画面の「Claude 連携」から、いつでも止められます</li></ul>
<form method="post" action="/api/oauth/authorize">${hidden}
<label for="loginId">オーナーのログインID</label><input id="loginId" name="loginId" type="text" autocomplete="username" required>
<label for="password">パスワード</label><input id="password" name="password" type="password" autocomplete="current-password" required>
${p.error ? `<div class="e">${esc(p.error)}</div>` : ''}
<button type="submit">許可する</button></form>
<a href="${esc(p.denyUrl)}">許可しない</a>
</div></div></body></html>`
}

function withParams(uri: string, params: Record<string, string | undefined>): string {
  const url = new URL(uri)
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v)
  return url.toString()
}

export const oauthRoutes = new Hono<HonoEnv>()

/** 動的クライアント登録 */
oauthRoutes.post('/register', async c => {
  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null
  if (!body) return oauthError(400, 'invalid_client_metadata', '本文が正しくありません。')
  const uris = body.redirect_uris
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 5 || !uris.every(validRedirectUri)) {
    return oauthError(400, 'invalid_redirect_uri', '戻り先のURLが正しくありません。')
  }
  const name = typeof body.client_name === 'string' && body.client_name.trim() ? body.client_name.trim().slice(0, 80) : 'MCP クライアント'
  const id = newId()
  const nowIso = c.get('deps').now().toISOString()
  await c.env.DB.prepare('INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)')
    .bind(id, name, JSON.stringify(uris), nowIso)
    .run()
  return c.json(
    {
      client_id: id,
      client_name: name,
      redirect_uris: uris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      client_id_issued_at: Math.floor(Date.parse(nowIso) / 1000),
    },
    201,
  )
})

interface AuthorizeParams {
  client: ClientRow
  redirectUri: string
  state?: string
  codeChallenge: string
}

async function readAuthorizeParams(db: D1Database, get: (k: string) => string | undefined): Promise<AuthorizeParams | { error: string }> {
  const client = await getClient(db, get('client_id'))
  if (!client) return { error: '接続元が見つかりません。Claude の設定からもう一度つないでください。' }
  const redirectUri = get('redirect_uri')
  if (!redirectUri || !clientAllows(client, redirectUri)) return { error: '戻り先のURLが登録と違います。' }
  if (get('response_type') !== 'code') return { error: 'response_type は code にしてください。' }
  const challenge = get('code_challenge')
  if (get('code_challenge_method') !== 'S256' || !challenge || !/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) {
    return { error: 'PKCE（S256）が必要です。' }
  }
  const state = get('state')
  if (state && state.length > 500) return { error: 'state が長すぎます。' }
  return { client, redirectUri, state, codeChallenge: challenge }
}

oauthRoutes.get('/authorize', async c => {
  const p = await readAuthorizeParams(c.env.DB, k => c.req.query(k))
  if ('error' in p) return c.html(`<!doctype html><meta charset="utf-8"><p style="font-family:sans-serif;padding:24px">${esc(p.error)}</p>`, 400)
  c.header('Cache-Control', 'no-store')
  c.header('X-Frame-Options', 'DENY')
  c.header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'")
  return c.html(
    consentPage({
      clientName: p.client.name,
      hidden: {
        client_id: p.client.id,
        redirect_uri: p.redirectUri,
        response_type: 'code',
        code_challenge: p.codeChallenge,
        code_challenge_method: 'S256',
        ...(p.state ? { state: p.state } : {}),
      },
      denyUrl: withParams(p.redirectUri, { error: 'access_denied', state: p.state }),
    }),
  )
})

oauthRoutes.post('/authorize', async c => {
  // 同じオリジンの画面から送られたものだけ（CSRF対策）
  if (c.req.header('Origin') !== new URL(c.req.url).origin) throw new AppError(403, 'forbidden', '画面を開き直してください。')
  const form = await c.req.parseBody()
  const get = (k: string) => (typeof form[k] === 'string' ? (form[k] as string) : undefined)
  const db = c.env.DB
  const p = await readAuthorizeParams(db, get)
  if ('error' in p) return c.html(`<!doctype html><meta charset="utf-8"><p style="font-family:sans-serif;padding:24px">${esc(p.error)}</p>`, 400)
  const now = c.get('deps').now()
  const page = (error: string, status: 401 | 403 | 429 = 401) => {
    c.header('Cache-Control', 'no-store')
    c.header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'")
    return c.html(
      consentPage({
        clientName: p.client.name,
        hidden: {
          client_id: p.client.id,
          redirect_uri: p.redirectUri,
          response_type: 'code',
          code_challenge: p.codeChallenge,
          code_challenge_method: 'S256',
          ...(p.state ? { state: p.state } : {}),
        },
        error,
        denyUrl: withParams(p.redirectUri, { error: 'access_denied', state: p.state }),
      }),
      status,
    )
  }
  const loginId = (get('loginId') ?? '').trim().slice(0, 64)
  const password = (get('password') ?? '').slice(0, 200)
  let actor: Actor
  try {
    const r = await login(db, loginId, password, c.req.header('CF-Connecting-IP') ?? 'local', now)
    actor = r.actor
    await logout(db, r.token) // ここで作られたスタッフ画面用のセッションは使わない
  } catch (err) {
    if (err instanceof AppError) return page(err.message, err.status === 429 ? 429 : 401)
    throw err
  }
  if (actor.role !== 'owner') return page('Claude との連携は、オーナーだけが許可できます。', 403)
  const code = randomToken(32)
  const nowIso = now.toISOString()
  await db.batch([
    db
      .prepare('INSERT INTO oauth_codes (code_hash, client_id, staff_id, redirect_uri, code_challenge, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(await sha256Hex(code), p.client.id, actor.id, p.redirectUri, p.codeChallenge, new Date(now.getTime() + CODE_SECONDS * 1000).toISOString()),
    auditStatement(db, actor, 'claude.authorize', { type: 'oauth_client', id: p.client.id }, { client: p.client.name }, nowIso),
  ])
  return c.redirect(withParams(p.redirectUri, { code, state: p.state }), 302)
})

async function issueTokens(db: D1Database, clientId: string, staffId: string, now: Date, existingId?: string) {
  const access = randomToken(32)
  const refresh = randomToken(32)
  const nowIso = now.toISOString()
  const accessExp = new Date(now.getTime() + ACCESS_TOKEN_SECONDS * 1000).toISOString()
  const refreshExp = new Date(now.getTime() + REFRESH_TOKEN_DAYS * 86400_000).toISOString()
  if (existingId) {
    await db
      .prepare('UPDATE oauth_tokens SET access_hash = ?, refresh_hash = ?, access_expires_at = ?, refresh_expires_at = ? WHERE id = ?')
      .bind(await sha256Hex(access), await sha256Hex(refresh), accessExp, refreshExp, existingId)
      .run()
  } else {
    await db
      .prepare(
        `INSERT INTO oauth_tokens (id, client_id, staff_id, access_hash, refresh_hash, access_expires_at, refresh_expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(newId(), clientId, staffId, await sha256Hex(access), await sha256Hex(refresh), accessExp, refreshExp, nowIso)
      .run()
  }
  return new Response(
    JSON.stringify({ access_token: access, token_type: 'Bearer', expires_in: ACCESS_TOKEN_SECONDS, refresh_token: refresh, scope: 'zerdy' }),
    { headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Pragma: 'no-cache' } },
  )
}

oauthRoutes.post('/token', async c => {
  const form = await c.req.parseBody()
  const get = (k: string) => (typeof form[k] === 'string' ? (form[k] as string) : undefined)
  const db = c.env.DB
  const now = c.get('deps').now()
  const client = await getClient(db, get('client_id'))
  if (!client) return oauthError(401, 'invalid_client', '接続元が見つかりません。')

  if (get('grant_type') === 'authorization_code') {
    const code = get('code')
    const verifier = get('code_verifier')
    const redirectUri = get('redirect_uri')
    if (!code || !verifier || !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return oauthError(400, 'invalid_request', 'code と code_verifier が必要です。')
    const codeHash = await sha256Hex(code)
    const row = await db
      .prepare('SELECT * FROM oauth_codes WHERE code_hash = ?')
      .bind(codeHash)
      .first<{ client_id: string; staff_id: string; redirect_uri: string; code_challenge: string; expires_at: string; used_at: string | null }>()
    if (!row || row.client_id !== client.id || row.used_at || Date.parse(row.expires_at) <= now.getTime()) {
      return oauthError(400, 'invalid_grant', '認可コードが正しくないか、期限が切れています。')
    }
    if (redirectUri && redirectUri !== row.redirect_uri) return oauthError(400, 'invalid_grant', '戻り先のURLが違います。')
    if (!timingSafeEqualStr(await s256(verifier), row.code_challenge)) return oauthError(400, 'invalid_grant', 'PKCE の確認に失敗しました。')
    // 1回だけ使える（同時に来ても片方だけ通す）
    const used = await db.prepare('UPDATE oauth_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL').bind(now.toISOString(), codeHash).run()
    if (!used.meta.changes) return oauthError(400, 'invalid_grant', '認可コードはすでに使われています。')
    return issueTokens(db, client.id, row.staff_id, now)
  }

  if (get('grant_type') === 'refresh_token') {
    const refresh = get('refresh_token')
    if (!refresh) return oauthError(400, 'invalid_request', 'refresh_token が必要です。')
    const row = await db
      .prepare('SELECT id, client_id, staff_id, refresh_expires_at, revoked_at FROM oauth_tokens WHERE refresh_hash = ?')
      .bind(await sha256Hex(refresh))
      .first<{ id: string; client_id: string; staff_id: string; refresh_expires_at: string; revoked_at: string | null }>()
    if (!row || row.client_id !== client.id || row.revoked_at || Date.parse(row.refresh_expires_at) <= now.getTime()) {
      return oauthError(400, 'invalid_grant', '更新トークンが正しくないか、期限が切れています。')
    }
    if (!(await ownerActor(db, row.staff_id))) return oauthError(400, 'invalid_grant', 'このオーナーのアカウントは使えません。')
    return issueTokens(db, client.id, row.staff_id, now, row.id)
  }

  return oauthError(400, 'unsupported_grant_type', 'grant_type が正しくありません。')
})

async function ownerActor(db: D1Database, staffId: string): Promise<Actor | null> {
  const s = await db
    .prepare("SELECT id, login_id, display_name, role FROM staff WHERE id = ? AND is_active = 1 AND role = 'owner'")
    .bind(staffId)
    .first<{ id: string; login_id: string; display_name: string; role: 'owner' }>()
  // 操作ログで「Claude 経由」と分かるよう、ログインIDに印を付ける
  return s ? { id: s.id, loginId: `${s.login_id} (Claude)`, displayName: s.display_name, role: 'owner' } : null
}

/** MCP の要求のアクセストークンを確かめ、操作するオーナーを返す。だめなら null */
export async function actorFromAccessToken(db: D1Database, header: string | undefined, now: Date): Promise<Actor | null> {
  if (!header?.startsWith('Bearer ')) return null
  const token = header.slice(7).trim()
  if (!token || token.length > 200) return null
  const row = await db
    .prepare('SELECT id, staff_id, access_expires_at, revoked_at, last_used_at FROM oauth_tokens WHERE access_hash = ?')
    .bind(await sha256Hex(token))
    .first<{ id: string; staff_id: string; access_expires_at: string; revoked_at: string | null; last_used_at: string | null }>()
  if (!row || row.revoked_at || Date.parse(row.access_expires_at) <= now.getTime()) return null
  const actor = await ownerActor(db, row.staff_id)
  if (!actor) return null
  // 最終利用は1分に1回だけ書く
  if (!row.last_used_at || now.getTime() - Date.parse(row.last_used_at) > 60_000) {
    await db.prepare('UPDATE oauth_tokens SET last_used_at = ? WHERE id = ?').bind(now.toISOString(), row.id).run()
  }
  return actor
}
