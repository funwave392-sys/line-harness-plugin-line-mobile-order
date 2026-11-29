/** 管理画面（オーナーだけ）。お店の設定・メニュー・テーブル・スタッフ・売上・お客さま・連携の状態。 */
import { Hono } from 'hono'
import { afterResponse, type AppContext, type HonoEnv } from '../context'
import { requireOwner, requireStaff, sameOrigin } from '../auth/middleware'
import { validatePasswordStrength } from '../auth/staff-session'
import { tableQrToken } from '../auth/tokens'
import { requireSecret, isDryRun } from '../env'
import { auditStatement } from '../domain/audit'
import { ALLERGENS, loadMenu, parseCategory, parseItem, saveItemStatements } from '../domain/menu'
import { CSV_FORMATS, dailyLedger, ledgerCsv, type CsvFormat } from '../domain/accounting'
import { changePaymentMethod, checkView, ordersForChecks, parsePaymentMethod, refundCheck, requireCheck, type CheckRow } from '../domain/orders'
import { TEMPLATE_VARS } from '../domain/outbox'
import { salesReport } from '../domain/reports'
import { applyConfigPatch, getConfig, saveConfigStatement } from '../domain/settings'
import { harnessConfigProblem } from '../harness/client'
import { memberCardConfigProblem } from '../integrations/member-card'
import { processOutbox } from '../jobs/dispatcher'
import { hashPassword, newId } from '../lib/crypto'
import { AppError, badRequest, conflict, isConstraintError, notFound } from '../lib/errors'
import { businessDate, jstDate } from '../lib/time'
import { checkVoiceCommands, issueVoiceToken, planContext, runVoiceActions, takeVoiceCommandQuota, toVoiceCommandStore, VOICE_COMMAND_TEXT_MAX } from '../domain/voice-command'
import { VoiceCommandError } from '../integrations/voice-command'
import { TOOLS, type ToolContext } from '../mcp/tools'
import { asObject, int, reqStr, str } from '../lib/validate'

export const adminRoutes = new Hono<HonoEnv>()

adminRoutes.use('*', sameOrigin, requireStaff, requireOwner)

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

// ---- 状態と設定 ----

adminRoutes.get('/status', async c => {
  const db = c.env.DB
  const { results: outbox } = await db.prepare('SELECT kind, status, COUNT(*) AS n FROM outbox GROUP BY kind, status').all()
  return c.json({
    dryRun: isDryRun(c.env),
    harness: { problem: harnessConfigProblem(c.env) },
    memberCard: { problem: memberCardConfigProblem(c.env), storeId: c.env.MEMBER_CARD_STORE_ID || null },
    liffId: c.env.LIFF_ID || null,
    outbox,
  })
})

adminRoutes.get('/config', async c =>
  c.json({
    config: await getConfig(c.env.DB),
    templateVars: TEMPLATE_VARS,
    allergens: ALLERGENS,
    voiceReady: c.get('deps').voiceParser(c.env) !== null,
    voiceCommandReady: c.get('deps').voiceCommand(c.env) !== null,
  }),
)

adminRoutes.put('/config', async c => {
  const body = asObject(await c.req.json().catch(() => null))
  const db = c.env.DB
  const nowIso = c.get('deps').now().toISOString()
  const current = await getConfig(db)
  const next = applyConfigPatch(current, body)
  await db.batch([saveConfigStatement(db, next, nowIso), auditStatement(db, c.get('actor'), 'config.update', {}, body, nowIso)])
  return c.json({ config: next })
})

// ---- 声で指示（売り切れ・受付停止・営業時間・様子を見る） ----

function toolContext(c: AppContext): ToolContext {
  const deps = c.get('deps')
  return {
    env: c.env,
    db: c.env.DB,
    actor: c.get('actor'),
    now: deps.now(),
    kick: () => afterResponse(c, () => processOutbox(c.env, { harness: deps.harness(c.env), memberCard: deps.memberCard(c.env) }, deps.now())),
  }
}

/** 話した（打った）文を、実行する内容にする。ここでは何も変えない */
adminRoutes.post('/voice/plan', async c => {
  const body = asObject(await c.req.json().catch(() => null))
  const text = typeof body.text === 'string' ? body.text.trim() : ''
  if (!text) throw badRequest('bad_request', '指示を話すか入力してください。')
  if (text.length > VOICE_COMMAND_TEXT_MAX) throw badRequest('bad_request', `指示は ${VOICE_COMMAND_TEXT_MAX} 文字以内にしてください。`)
  const deps = c.get('deps')
  const port = deps.voiceCommand(c.env)
  if (!port) throw new AppError(404, 'voice_disabled', 'Claude API のキーが設定されていないため、「声で指示」は使えません。')
  const db = c.env.DB
  const now = deps.now()
  await takeVoiceCommandQuota(db, businessDate(now))
  const { menu, config } = await planContext(db)
  let raw
  try {
    raw = await port.interpret(text, toVoiceCommandStore(menu, config))
  } catch (err) {
    if (err instanceof VoiceCommandError) throw new AppError(502, 'voice_failed', err.message)
    throw err
  }
  const plan = checkVoiceCommands(text, menu, config, raw)
  const ctx = toolContext(c)
  const overview = plan.showOverview ? await TOOLS.find(t => t.name === 'get_overview')!.run(ctx, {}) : null
  const runnable = plan.actions.filter(a => !a.noChange)
  return c.json({ ...plan, overview, token: runnable.length ? await issueVoiceToken(c.env, ctx.actor, runnable, now) : null })
})

/** 確認した内容を実行する（オーナーが［実行する］を押したとき）。確認コードは5分・1回だけ */
adminRoutes.post('/voice/run', async c => {
  const results = await runVoiceActions(toolContext(c), await c.req.json().catch(() => null))
  return c.json({ results })
})

// ---- メニュー ----

adminRoutes.get('/menu', async c => c.json({ categories: await loadMenu(c.env.DB, true) }))

adminRoutes.post('/categories', async c => {
  const input = parseCategory(asObject(await c.req.json().catch(() => null)))
  const db = c.env.DB
  const id = newId()
  const nowIso = c.get('deps').now().toISOString()
  await db.batch([
    db
      .prepare('INSERT INTO categories (id, name, sort_order, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(id, input.name, input.sortOrder, input.isActive ? 1 : 0, nowIso, nowIso),
    auditStatement(db, c.get('actor'), 'category.create', { type: 'category', id }, input, nowIso),
  ])
  return c.json({ id })
})

adminRoutes.put('/categories/:id', async c => {
  const input = parseCategory(asObject(await c.req.json().catch(() => null)))
  const db = c.env.DB
  const id = c.req.param('id')
  const nowIso = c.get('deps').now().toISOString()
  const [r] = await db.batch([
    db
      .prepare('UPDATE categories SET name = ?, sort_order = ?, is_active = ?, updated_at = ? WHERE id = ?')
      .bind(input.name, input.sortOrder, input.isActive ? 1 : 0, nowIso, id),
    auditStatement(db, c.get('actor'), 'category.update', { type: 'category', id }, input, nowIso),
  ])
  if (!r.meta.changes) throw notFound('カテゴリが見つかりません。')
  return c.json({ ok: true })
})

adminRoutes.post('/items', async c => {
  const input = parseItem(asObject(await c.req.json().catch(() => null)))
  const db = c.env.DB
  const id = newId()
  const nowIso = c.get('deps').now().toISOString()
  await db.batch([
    ...(await saveItemStatements(db, id, input, true, nowIso)),
    auditStatement(db, c.get('actor'), 'menu_item.create', { type: 'menu_item', id }, { name: input.name, priceYen: input.priceYen }, nowIso),
  ])
  return c.json({ id })
})

adminRoutes.put('/items/:id', async c => {
  const input = parseItem(asObject(await c.req.json().catch(() => null)))
  const db = c.env.DB
  const id = c.req.param('id')
  const exists = await db.prepare('SELECT price_yen FROM menu_items WHERE id = ?').bind(id).first<{ price_yen: number }>()
  if (!exists) throw notFound('商品が見つかりません。')
  const nowIso = c.get('deps').now().toISOString()
  await db.batch([
    ...(await saveItemStatements(db, id, input, false, nowIso)),
    auditStatement(db, c.get('actor'), 'menu_item.update', { type: 'menu_item', id }, { name: input.name, priceYen: input.priceYen, before: exists.price_yen }, nowIso),
  ])
  return c.json({ ok: true })
})

/** 写真のアップロード（画面側で縮小したJPEG/PNG/WebP。1MBまで）。本文は画像そのもの。 */
adminRoutes.post('/images', async c => {
  const type = (c.req.header('Content-Type') ?? '').split(';')[0].trim()
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(type)) throw badRequest('invalid_image', '写真は JPEG・PNG・WebP にしてください。')
  const buf = new Uint8Array(await c.req.arrayBuffer())
  if (buf.length === 0 || buf.length > 1_000_000) throw new AppError(413, 'too_large', '写真は1MB以下にしてください。')
  // 中身が本当にその形式か、先頭の数バイトで確かめる
  const isJpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff
  const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
  const isWebp = String.fromCharCode(...buf.slice(0, 4)) === 'RIFF' && String.fromCharCode(...buf.slice(8, 12)) === 'WEBP'
  if (!((type === 'image/jpeg' && isJpeg) || (type === 'image/png' && isPng) || (type === 'image/webp' && isWebp))) {
    throw badRequest('invalid_image', '写真の形式を読み取れませんでした。')
  }
  const id = newId()
  await c.env.DB.prepare('INSERT INTO images (id, content_type, data, byte_size, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(id, type, buf, buf.length, c.get('deps').now().toISOString())
    .run()
  return c.json({ id })
})

// ---- テーブル ----

adminRoutes.get('/tables', async c => {
  const { results } = await c.env.DB.prepare('SELECT * FROM tables ORDER BY sort_order, label').all<any>()
  return c.json({
    tables: results.map(t => ({ id: t.id, label: t.label, seats: t.seats, isActive: t.is_active === 1, sortOrder: t.sort_order, qrVersion: t.qr_version })),
  })
})

function parseTable(body: Record<string, unknown>) {
  return {
    label: reqStr(body.label, 'テーブル番号', { max: 20 }),
    seats: int(body.seats, '席数', { min: 1, max: 100, optional: true }) ?? 4,
    sortOrder: int(body.sortOrder, '並び順', { min: 0, max: 9999, optional: true }) ?? 0,
    isActive: body.isActive === undefined ? true : body.isActive === true,
  }
}

adminRoutes.post('/tables', async c => {
  const input = parseTable(asObject(await c.req.json().catch(() => null)))
  const db = c.env.DB
  const id = newId()
  const nowIso = c.get('deps').now().toISOString()
  try {
    await db.batch([
      db
        .prepare('INSERT INTO tables (id, label, seats, sort_order, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(id, input.label, input.seats, input.sortOrder, input.isActive ? 1 : 0, nowIso, nowIso),
      auditStatement(db, c.get('actor'), 'table.create', { type: 'table', id }, input, nowIso),
    ])
  } catch (err) {
    if (isConstraintError(err, 'label')) throw conflict('duplicate_label', `「${input.label}」はすでにあります。`)
    throw err
  }
  return c.json({ id })
})

adminRoutes.put('/tables/:id', async c => {
  const input = parseTable(asObject(await c.req.json().catch(() => null)))
  const db = c.env.DB
  const id = c.req.param('id')
  const nowIso = c.get('deps').now().toISOString()
  try {
    const [r] = await db.batch([
      db
        .prepare('UPDATE tables SET label = ?, seats = ?, sort_order = ?, is_active = ?, updated_at = ? WHERE id = ?')
        .bind(input.label, input.seats, input.sortOrder, input.isActive ? 1 : 0, nowIso, id),
      auditStatement(db, c.get('actor'), 'table.update', { type: 'table', id }, input, nowIso),
    ])
    if (!r.meta.changes) throw notFound('テーブルが見つかりません。')
  } catch (err) {
    if (isConstraintError(err, 'label')) throw conflict('duplicate_label', `「${input.label}」はすでにあります。`)
    throw err
  }
  return c.json({ ok: true })
})

/** テーブルのQRに入れるURL。LIFF のURLに署名付きのテーブルトークンを付ける。 */
adminRoutes.get('/tables/qr', async c => {
  const secret = requireSecret(c.env, 'QR_SIGNING_SECRET')
  const { results } = await c.env.DB.prepare('SELECT id, label, qr_version FROM tables WHERE is_active = 1 ORDER BY sort_order, label').all<any>()
  const origin = new URL(c.req.url).origin
  const base = c.env.LIFF_ID ? `https://liff.line.me/${c.env.LIFF_ID}` : `${origin}/liff/`
  const out = []
  for (const t of results) {
    const token = await tableQrToken(secret, t.id, t.qr_version)
    out.push({ id: t.id, label: t.label, url: `${base}?t=${encodeURIComponent(token)}` })
  }
  return c.json({ tables: out, takeoutUrl: `${base}?mode=takeout`, liffConfigured: !!c.env.LIFF_ID })
})

/** QRの作り直し（印刷済みの古いQRは使えなくなる） */
adminRoutes.post('/tables/:id/rotate-qr', async c => {
  const db = c.env.DB
  const id = c.req.param('id')
  const nowIso = c.get('deps').now().toISOString()
  const [r] = await db.batch([
    db.prepare('UPDATE tables SET qr_version = qr_version + 1, updated_at = ? WHERE id = ?').bind(nowIso, id),
    auditStatement(db, c.get('actor'), 'table.rotate_qr', { type: 'table', id }, null, nowIso),
  ])
  if (!r.meta.changes) throw notFound('テーブルが見つかりません。')
  return c.json({ ok: true })
})

// ---- スタッフ ----

adminRoutes.get('/staff', async c => {
  const { results } = await c.env.DB.prepare(
    'SELECT id, login_id AS loginId, display_name AS displayName, role, is_active AS isActive, created_at AS createdAt FROM staff ORDER BY created_at',
  ).all()
  return c.json({ staff: results.map((s: any) => ({ ...s, isActive: s.isActive === 1 })) })
})

adminRoutes.post('/staff', async c => {
  const body = asObject(await c.req.json().catch(() => null))
  const loginId = reqStr(body.loginId, 'ログインID', { min: 3, max: 64, pattern: /^[A-Za-z0-9._@-]+$/ })
  const displayName = reqStr(body.displayName, '表示名', { max: 40 })
  const role = body.role === 'owner' ? 'owner' : 'staff'
  const password = reqStr(body.password, 'パスワード', { max: 200 })
  const problem = validatePasswordStrength(password)
  if (problem) throw badRequest('weak_password', problem)
  const db = c.env.DB
  const id = newId()
  const nowIso = c.get('deps').now().toISOString()
  try {
    await db.batch([
      db
        .prepare('INSERT INTO staff (id, login_id, display_name, password_hash, role, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .bind(id, loginId, displayName, await hashPassword(password), role, nowIso, nowIso),
      auditStatement(db, c.get('actor'), 'staff.create', { type: 'staff', id }, { loginId, role }, nowIso),
    ])
  } catch (err) {
    if (isConstraintError(err, 'login_id')) throw conflict('duplicate_login_id', 'そのログインIDはすでに使われています。')
    throw err
  }
  return c.json({ id })
})

adminRoutes.put('/staff/:id', async c => {
  const body = asObject(await c.req.json().catch(() => null))
  const db = c.env.DB
  const id = c.req.param('id')
  const actor = c.get('actor')
  const nowIso = c.get('deps').now().toISOString()
  const target = await db.prepare('SELECT id, role FROM staff WHERE id = ?').bind(id).first<{ id: string; role: string }>()
  if (!target) throw notFound('スタッフが見つかりません。')
  const s: D1PreparedStatement[] = []
  const detail: Record<string, unknown> = {}
  if (body.displayName !== undefined) {
    detail.displayName = reqStr(body.displayName, '表示名', { max: 40 })
    s.push(db.prepare('UPDATE staff SET display_name = ?, updated_at = ? WHERE id = ?').bind(detail.displayName, nowIso, id))
  }
  if (body.isActive !== undefined) {
    if (id === actor.id && body.isActive !== true) throw badRequest('cannot_disable_self', '自分を停止することはできません。')
    detail.isActive = body.isActive === true
    s.push(db.prepare('UPDATE staff SET is_active = ?, updated_at = ? WHERE id = ?').bind(detail.isActive ? 1 : 0, nowIso, id))
    if (!detail.isActive) s.push(db.prepare('DELETE FROM staff_sessions WHERE staff_id = ?').bind(id))
  }
  if (body.role !== undefined) {
    if (id === actor.id) throw badRequest('cannot_change_own_role', '自分の権限は変えられません。')
    detail.role = body.role === 'owner' ? 'owner' : 'staff'
    s.push(db.prepare('UPDATE staff SET role = ?, updated_at = ? WHERE id = ?').bind(detail.role, nowIso, id))
    s.push(db.prepare('DELETE FROM staff_sessions WHERE staff_id = ?').bind(id))
  }
  if (body.password !== undefined) {
    const password = reqStr(body.password, 'パスワード', { max: 200 })
    const problem = validatePasswordStrength(password)
    if (problem) throw badRequest('weak_password', problem)
    detail.password = 'reset'
    s.push(db.prepare('UPDATE staff SET password_hash = ?, updated_at = ? WHERE id = ?').bind(await hashPassword(password), nowIso, id))
    s.push(db.prepare('DELETE FROM staff_sessions WHERE staff_id = ?').bind(id))
  }
  if (s.length === 0) throw badRequest('nothing_to_update', '変更する項目がありません。')
  s.push(auditStatement(db, actor, 'staff.update', { type: 'staff', id }, detail, nowIso))
  await db.batch(s)
  return c.json({ ok: true })
})

// ---- 伝票・売上 ----

adminRoutes.get('/checks', async c => {
  const date = c.req.query('date') ?? jstDate(c.get('deps').now())
  if (!DATE_RE.test(date)) throw badRequest('invalid_date', '日付が正しくありません。')
  const { results } = await c.env.DB.prepare(
    `SELECT c.*, t.label AS table_label FROM checks c LEFT JOIN tables t ON t.id = c.table_id
     WHERE c.business_date = ? ORDER BY c.check_no`,
  )
    .bind(date)
    .all<CheckRow & { table_label: string | null }>()
  return c.json({ date, checks: results.map(checkView) })
})

adminRoutes.get('/checks/:id', async c => {
  const db = c.env.DB
  const check = await requireCheck(db, c.req.param('id'))
  const t = check.table_id ? await db.prepare('SELECT label FROM tables WHERE id = ?').bind(check.table_id).first<{ label: string }>() : null
  const { results: points } = await db
    .prepare('SELECT kind, status, payload, result, last_error AS lastError, attempts, updated_at AS updatedAt FROM outbox WHERE check_id = ? ORDER BY created_at, rowid')
    .bind(check.id)
    .all<any>()
  return c.json({
    check: checkView({ ...check, table_label: t?.label ?? null }),
    orders: await ordersForChecks(db, [check.id]),
    outbox: points.map(p => ({ ...p, payload: JSON.parse(p.payload), result: p.result ? JSON.parse(p.result) : null })),
  })
})

/** 返金（会計後の取り消し）。付けたポイントは会員カードで取り消す。 */
adminRoutes.post('/checks/:id/refund', async c => {
  const body = asObject(await c.req.json().catch(() => null))
  const reason = reqStr(body.reason, '返金の理由', { max: 200 })
  const deps = c.get('deps')
  const id = c.req.param('id')
  const r = await refundCheck(c.env.DB, c.get('actor'), id, reason, deps.now())
  afterResponse(c, () => processOutbox(c.env, { harness: deps.harness(c.env), memberCard: deps.memberCard(c.env) }, deps.now(), { checkId: id }))
  return c.json(r)
})

/** 日ごとの売上（会計済みのみ。返金は除く） */
adminRoutes.get('/sales', async c => {
  const from = c.req.query('from') ?? ''
  const to = c.req.query('to') ?? ''
  if (!DATE_RE.test(from) || !DATE_RE.test(to)) throw badRequest('invalid_date', '期間が正しくありません。')
  const r = await salesReport(c.env.DB, from, to)
  return c.json({ from, to, daily: r.daily, items: r.items })
})

/** 会計済みの伝票の支払い方法を直す（選び間違いの訂正） */
adminRoutes.post('/checks/:id/payment-method', async c => {
  const body = asObject(await c.req.json().catch(() => null))
  const r = await changePaymentMethod(c.env.DB, c.get('actor'), c.req.param('id'), parsePaymentMethod(body.paymentMethod), c.get('deps').now())
  return c.json(r)
})

/** 日計（税率別・支払い方法別）。会計ソフトに取り込む前の確認用 */
adminRoutes.get('/accounting/daily', async c => {
  const from = c.req.query('from') ?? ''
  const to = c.req.query('to') ?? ''
  return c.json({ from, to, days: await dailyLedger(c.env.DB, from, to) })
})

/** 日計の CSV（summary: Excel で見る用 / freee: freee会計の仕訳インポート / mf: マネーフォワードの仕訳帳インポート） */
adminRoutes.get('/accounting/daily.csv', async c => {
  const from = c.req.query('from') ?? ''
  const to = c.req.query('to') ?? ''
  const format = (c.req.query('format') ?? 'summary') as CsvFormat
  if (!CSV_FORMATS.includes(format)) throw badRequest('invalid_format', '書き出しの形式が正しくありません。')
  const days = await dailyLedger(c.env.DB, from, to)
  const nowIso = c.get('deps').now().toISOString()
  await c.env.DB.batch([auditStatement(c.env.DB, c.get('actor'), 'accounting.export', { type: 'accounting', id: format }, { from, to, days: days.length }, nowIso)])
  const name = `zerdy-nikkei-${format}-${from}_${to}.csv`
  return new Response(ledgerCsv(days, format), {
    headers: {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${name}"`,
      'Cache-Control': 'no-store',
    },
  })
})

// ---- お客さま（個人情報。オーナーだけ） ----

adminRoutes.get('/customers', async c => {
  const q = str(c.req.query('q'), '検索', { optional: true, max: 40 })
  const offset = int(c.req.query('offset'), 'offset', { min: 0, max: 1_000_000, optional: true }) ?? 0
  const db = c.env.DB
  const like = q ? `%${q.replace(/[%_\\]/g, m => `\\${m}`)}%` : null
  const { results } = await db
    .prepare(
      `SELECT line_user_id AS lineUserId, display_name AS displayName, order_count AS orderCount, first_order_at AS firstOrderAt, last_order_at AS lastOrderAt
       FROM customers WHERE order_count > 0 ${like ? "AND display_name LIKE ? ESCAPE '\\'" : ''}
       ORDER BY last_order_at DESC LIMIT 100 OFFSET ?`,
    )
    .bind(...(like ? [like] : []), offset)
    .all()
  return c.json({ customers: results })
})

// ---- 送信の状態 ----

adminRoutes.get('/outbox', async c => {
  const status = c.req.query('status')
  const where = status ? 'WHERE o.status = ?' : ''
  const { results } = await c.env.DB.prepare(
    `SELECT o.id, o.kind, o.check_id AS checkId, c.check_no AS checkNo, c.business_date AS businessDate, o.status, o.attempts,
            o.last_error AS lastError, o.result, o.payload, o.created_at AS createdAt, o.updated_at AS updatedAt
     FROM outbox o LEFT JOIN checks c ON c.id = o.check_id ${where} ORDER BY o.created_at DESC LIMIT 200`,
  )
    .bind(...(status ? [status] : []))
    .all<any>()
  return c.json({ items: results.map(r => ({ ...r, payload: JSON.parse(r.payload), result: r.result ? JSON.parse(r.result) : null })) })
})

/** 失敗した送信をもう一度送る（同じ冪等キーなので二重にはならない） */
adminRoutes.post('/outbox/:id/retry', async c => {
  const db = c.env.DB
  const deps = c.get('deps')
  const nowIso = deps.now().toISOString()
  const id = c.req.param('id')
  const [r] = await db.batch([
    db
      .prepare("UPDATE outbox SET status = 'pending', attempts = 0, next_attempt_at = ?, updated_at = ? WHERE id = ? AND status = 'failed'")
      .bind(nowIso, nowIso, id),
    auditStatement(db, c.get('actor'), 'outbox.retry', { type: 'outbox', id }, null, nowIso),
  ])
  if (!r.meta.changes) throw conflict('not_failed', '失敗した送信だけやり直せます。')
  afterResponse(c, () => processOutbox(c.env, { harness: deps.harness(c.env), memberCard: deps.memberCard(c.env) }, deps.now()))
  return c.json({ ok: true })
})

// ---- Claude 連携 ----

/** つないでいる Claude（許可したトークン）の一覧と、コネクタに入れるURL */
adminRoutes.get('/claude', async c => {
  const now = c.get('deps').now().toISOString()
  const { results } = await c.env.DB.prepare(
    `SELECT t.id, c.name AS clientName, s.login_id AS loginId, t.created_at AS createdAt, t.last_used_at AS lastUsedAt, t.refresh_expires_at AS expiresAt
     FROM oauth_tokens t JOIN oauth_clients c ON c.id = t.client_id JOIN staff s ON s.id = t.staff_id
     WHERE t.revoked_at IS NULL AND t.refresh_expires_at > ? ORDER BY t.created_at DESC`,
  )
    .bind(now)
    .all()
  return c.json({ mcpUrl: `${new URL(c.req.url).origin}/mcp`, connections: results })
})

/** 連携を止める（すぐに使えなくなる） */
adminRoutes.post('/claude/:id/revoke', async c => {
  const db = c.env.DB
  const id = c.req.param('id')
  const nowIso = c.get('deps').now().toISOString()
  const [r] = await db.batch([
    db.prepare('UPDATE oauth_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').bind(nowIso, id),
    auditStatement(db, c.get('actor'), 'claude.revoke', { type: 'oauth_token', id }, null, nowIso),
  ])
  if (!r.meta.changes) throw notFound('その連携は見つかりません。')
  return c.json({ ok: true })
})

adminRoutes.get('/audit', async c => {
  const { results } = await c.env.DB.prepare(
    'SELECT created_at AS createdAt, staff_login_id AS loginId, action, target_type AS targetType, target_id AS targetId, detail FROM audit_logs ORDER BY created_at DESC, rowid DESC LIMIT 200',
  ).all()
  return c.json({ items: results })
})
