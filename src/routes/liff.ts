/** お客さま用（LIFF）。LINEユーザーIDは、IDトークンをLINEの検証APIで確かめたものだけを使う。 */
import { Hono } from 'hono'
import type { AppContext, HonoEnv } from '../context'
import { isLocalRequest } from '../auth/liff'
import { requireCustomer } from '../auth/middleware'
import { issueCustomerSession, issueTableSession, verifyTableQrToken, verifyTableSession } from '../auth/tokens'
import { requireSecret } from '../env'
import { dineInAvailability, takeoutAvailability, takeoutSlots } from '../domain/hours'
import { loadMenu, menuForKind, parseCart, type OrderKind } from '../domain/menu'
import { checkView, openCheckForTable, ordersForChecks, placeOrder, requireCheck, slotCounts, type CheckRow } from '../domain/orders'
import { getConfig, publicConfig } from '../domain/settings'
import { memberCardConfigProblem } from '../integrations/member-card'
import { checkVoiceResult, takeVoiceQuota, toVoiceMenu, VOICE_TEXT_MAX } from '../domain/voice'
import { VoiceParserError } from '../integrations/voice-order'
import { AppError, badRequest, notFound } from '../lib/errors'
import { businessDate } from '../lib/time'
import { asObject, reqStr, str } from '../lib/validate'

export const liffRoutes = new Hono<HonoEnv>()

export function idempotencyKey(c: AppContext): string {
  const key = c.req.header('Idempotency-Key')
  if (!key || key.length < 8 || key.length > 100 || !/^[A-Za-z0-9._:-]+$/.test(key)) {
    throw badRequest('idempotency_key_required', '操作キーがありません。画面を読み込み直してください。')
  }
  return key
}

/** LIFF画面が使う公開設定（秘密の値は含めない） */
liffRoutes.get('/liff/config', async c => {
  const config = await getConfig(c.env.DB)
  const now = c.get('deps').now()
  return c.json({
    liffId: c.env.LIFF_ID || null,
    devLogin: c.env.DEV_FAKE_LIFF === 'true' && isLocalRequest(c.req.url),
    store: publicConfig(config),
    dineIn: dineInAvailability(config, now),
    takeout: takeoutAvailability(config, now),
    points: config.pointsEnabled && !memberCardConfigProblem(c.env),
    voiceOrder: config.voiceOrderEnabled && c.get('deps').voiceParser(c.env) !== null,
  })
})

/** メニューの写真。中身が変わるときはIDが変わるので長くキャッシュする。 */
liffRoutes.get('/images/:id', async c => {
  const id = c.req.param('id')
  if (!/^[0-9a-f-]{36}$/.test(id)) throw notFound()
  const row = await c.env.DB.prepare('SELECT content_type, data FROM images WHERE id = ?').bind(id).first<{ content_type: string; data: ArrayBuffer }>()
  if (!row) throw notFound()
  return new Response(new Uint8Array(row.data), {
    headers: {
      'Content-Type': row.content_type,
      'Cache-Control': 'public, max-age=31536000, immutable',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'",
    },
  })
})

/** LIFFのIDトークンをサーバーで検証し、お客さまセッションを発行 */
liffRoutes.post('/liff/session', async c => {
  const body = asObject(await c.req.json().catch(() => null))
  const idToken = reqStr(body.idToken, 'idToken', { max: 4096 })
  const deps = c.get('deps')
  const identity = await deps.verifyLiffIdToken(c.env, idToken, c.req.url)
  const now = deps.now()
  const nowIso = now.toISOString()
  await c.env.DB.prepare(
    `INSERT INTO customers (line_user_id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(line_user_id) DO UPDATE SET display_name = COALESCE(excluded.display_name, customers.display_name), updated_at = excluded.updated_at`,
  )
    .bind(identity.lineUserId, identity.displayName ? identity.displayName.slice(0, 100) : null, nowIso, nowIso)
    .run()
  const session = await issueCustomerSession(requireSecret(c.env, 'SESSION_SECRET'), identity.lineUserId, now)
  return c.json({ sessionToken: session.token, expiresAt: session.expiresAt, displayName: identity.displayName })
})

/** メニュー（その注文の形で出す商品。売り切れも印を付けて返す） */
liffRoutes.get('/menu', async c => {
  const kind = c.req.query('kind') as OrderKind
  if (kind !== 'dine_in' && kind !== 'takeout') throw badRequest('invalid_kind', '注文の形が正しくありません。')
  const at = c.req.query('at')
  const when = at && !Number.isNaN(Date.parse(at)) ? new Date(at) : c.get('deps').now()
  return c.json({ categories: menuForKind(await loadMenu(c.env.DB), kind, when) })
})

// ---- 話して注文 ----

/** 話した（打った）文を、カートに入れる候補に置き換える。注文はしない。 */
liffRoutes.post('/voice/parse', requireCustomer, async c => {
  const body = asObject(await c.req.json().catch(() => null))
  const kind = body.kind as OrderKind
  if (kind !== 'dine_in' && kind !== 'takeout') throw badRequest('invalid_kind', '注文の形が正しくありません。')
  const text = reqStr(body.text, '話した内容', { max: VOICE_TEXT_MAX }).replace(/\s+/g, ' ').trim()
  const db = c.env.DB
  const deps = c.get('deps')
  const config = await getConfig(db)
  const parser = deps.voiceParser(c.env)
  if (!config.voiceOrderEnabled || !parser) throw new AppError(404, 'voice_disabled', 'このお店では「話して注文」は使えません。')
  const now = deps.now()
  const at = typeof body.at === 'string' && !Number.isNaN(Date.parse(body.at)) ? new Date(body.at) : now
  const menu = menuForKind(await loadMenu(db), kind, at)
  if (menu.length === 0) throw badRequest('empty_menu', 'いま注文できるメニューはありません。')
  await takeVoiceQuota(db, c.get('lineUserId'), businessDate(now), now)
  let raw
  try {
    raw = await parser.parse(text, toVoiceMenu(menu))
  } catch (err) {
    if (err instanceof VoiceParserError) throw new AppError(502, 'voice_failed', err.message)
    throw err
  }
  return c.json(checkVoiceResult(text, menu, raw))
})

// ---- 店内 ----

/** テーブルのQRを読んで席に着く。開いている伝票がなければ作る。 */
liffRoutes.post('/table/join', requireCustomer, async c => {
  const body = asObject(await c.req.json().catch(() => null))
  const db = c.env.DB
  const now = c.get('deps').now()
  const { tableId, version } = await verifyTableQrToken(requireSecret(c.env, 'QR_SIGNING_SECRET'), body.tableToken)
  const table = await db.prepare('SELECT * FROM tables WHERE id = ?').bind(tableId).first<any>()
  if (!table || table.is_active !== 1 || table.qr_version !== version) {
    throw badRequest('invalid_table_qr', 'このQRコードは使えなくなっています。お店の方にお声がけください。')
  }
  const config = await getConfig(db)
  const existing = await db.prepare("SELECT 1 AS ok FROM checks WHERE table_id = ? AND status = 'open'").bind(tableId).first()
  if (!existing) {
    const avail = dineInAvailability(config, now)
    if (!avail.ok) throw badRequest('not_accepting', avail.reason)
  }
  const check = await openCheckForTable(db, table, now)
  const lineUserId = c.get('lineUserId')
  await db
    .prepare('INSERT OR IGNORE INTO check_customers (check_id, line_user_id, joined_at) VALUES (?, ?, ?)')
    .bind(check.id, lineUserId, now.toISOString())
    .run()
  const session = await issueTableSession(requireSecret(c.env, 'SESSION_SECRET'), check.id, lineUserId, now)
  return c.json({ tableSession: session.token, expiresAt: session.expiresAt, table: { label: table.label }, checkNo: check.check_no })
})

async function tableCheck(c: AppContext): Promise<CheckRow> {
  const checkId = await verifyTableSession(
    requireSecret(c.env, 'SESSION_SECRET'),
    c.req.header('X-Table-Session'),
    c.get('lineUserId'),
    c.get('deps').now(),
  )
  return requireCheck(c.env.DB, checkId)
}

/** テーブルの伝票（同じテーブルの人の注文もまとめて見える。誰が頼んだかは「自分の注文」だけ分かる） */
liffRoutes.get('/table/check', requireCustomer, async c => {
  const check = await tableCheck(c)
  const t = check.table_id ? await c.env.DB.prepare('SELECT label FROM tables WHERE id = ?').bind(check.table_id).first<{ label: string }>() : null
  const orders = await ordersForChecks(c.env.DB, [check.id], c.get('lineUserId'))
  return c.json({ check: checkView({ ...check, table_label: t?.label ?? null }), orders })
})

liffRoutes.post('/table/orders', requireCustomer, async c => {
  const key = idempotencyKey(c)
  const body = asObject(await c.req.json().catch(() => null))
  const check = await tableCheck(c)
  const db = c.env.DB
  const deps = c.get('deps')
  const config = await getConfig(db)
  const result = await placeOrder(
    db,
    config,
    { type: 'customer', lineUserId: c.get('lineUserId'), displayName: null },
    {
      kind: 'dine_in',
      checkId: check.id,
      lines: parseCart(body.lines, config.maxItemsPerOrder),
      note: str(body.note, '備考', { optional: true, max: 200 }) ?? '',
      idempotencyKey: key,
    },
    deps.now(),
  )
  return c.json(result)
})

// ---- テイクアウト ----

liffRoutes.get('/takeout/slots', async c => {
  const db = c.env.DB
  const now = c.get('deps').now()
  const config = await getConfig(db)
  const avail = takeoutAvailability(config, now)
  if (!avail.ok) return c.json({ available: false, reason: avail.reason, slots: [] })
  const slots = takeoutSlots(config, now, await slotCounts(db, businessDate(now)))
  return c.json({ available: true, slots })
})

liffRoutes.post('/takeout/orders', requireCustomer, async c => {
  const key = idempotencyKey(c)
  const body = asObject(await c.req.json().catch(() => null))
  const db = c.env.DB
  const deps = c.get('deps')
  const config = await getConfig(db)
  const result = await placeOrder(
    db,
    config,
    { type: 'customer', lineUserId: c.get('lineUserId'), displayName: null },
    {
      kind: 'takeout',
      pickupAt: reqStr(body.pickupAt, '受け取り時間', { max: 40 }),
      customerName: str(body.customerName, 'お名前', { optional: true, max: 40 }),
      lines: parseCart(body.lines, config.maxItemsPerOrder),
      note: str(body.note, '備考', { optional: true, max: 200 }) ?? '',
      idempotencyKey: key,
    },
    deps.now(),
  )
  return c.json(result)
})

/** 自分の最近の注文（テイクアウトの状況確認用） */
liffRoutes.get('/me/orders', requireCustomer, async c => {
  const db = c.env.DB
  const { results } = await db
    .prepare(
      `SELECT DISTINCT c.*, t.label AS table_label FROM checks c JOIN orders o ON o.check_id = c.id LEFT JOIN tables t ON t.id = c.table_id
       WHERE o.line_user_id = ? ORDER BY c.opened_at DESC LIMIT 10`,
    )
    .bind(c.get('lineUserId'))
    .all<CheckRow & { table_label: string | null }>()
  const orders = await ordersForChecks(db, results.map(r => r.id), c.get('lineUserId'))
  return c.json({
    checks: results.map(r => ({
      ...checkView(r),
      // 店内の伝票は、自分の注文だけ見せる（同じテーブルの人の注文は、テーブルの画面で見る）
      orders: orders.filter(o => o.checkId === r.id && (r.kind === 'takeout' || o.mine)),
    })),
  })
})
