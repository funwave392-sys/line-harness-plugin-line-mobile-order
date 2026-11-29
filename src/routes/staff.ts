/** スタッフ画面（キッチン・ホール・ハンディ注文・売り切れ・会計）。スタッフとオーナーが使える。 */
import { Hono } from 'hono'
import { afterResponse, type AppContext, type HonoEnv } from '../context'
import { requireStaff, sameOrigin } from '../auth/middleware'
import { auditStatement } from '../domain/audit'
import { dineInAvailability, takeoutAvailability, takeoutSlots } from '../domain/hours'
import { loadMenu, menuForKind, parseCart, type OrderKind } from '../domain/menu'
import {
  advanceOrder,
  cancelCheck,
  cancelOrder,
  cancelOrderItem,
  checkView,
  moveCheck,
  openCheckForTable,
  ordersForChecks,
  parsePaymentMethod,
  payCheck,
  placeOrder,
  requireCheck,
  requireTable,
  setKitchenDone,
  slotCounts,
  type CheckRow,
  type OrderStatus,
} from '../domain/orders'
import { applyConfigPatch, getConfig, publicConfig, saveConfigStatement } from '../domain/settings'
import { memberCardConfigProblem } from '../integrations/member-card'
import { processOutbox } from '../jobs/dispatcher'
import { badRequest, notFound } from '../lib/errors'
import { businessDate } from '../lib/time'
import { asObject, bool, int, reqInt, reqStr, str } from '../lib/validate'
import { idempotencyKey } from './liff'

export const staffRoutes = new Hono<HonoEnv>()

staffRoutes.use('*', sameOrigin, requireStaff)

function kick(c: AppContext, checkId?: string) {
  const deps = c.get('deps')
  afterResponse(c, () => processOutbox(c.env, { harness: deps.harness(c.env), memberCard: deps.memberCard(c.env) }, deps.now(), { checkId }))
}

/**
 * 定期処理（cron）が使えないときの代わり: スタッフ画面の読み直しのついでに、再送の時刻が来た送信待ちを送る。
 * 同じWorkerの中では1分に1回まで（スタッフ画面は数秒ごとに読み直すため）。
 */
let lastSweep = 0
function sweepOutbox(c: AppContext) {
  const now = c.get('deps').now().getTime()
  if (now - lastSweep < 60_000) return
  lastSweep = now
  const deps = c.get('deps')
  afterResponse(c, () => processOutbox(c.env, { harness: deps.harness(c.env), memberCard: deps.memberCard(c.env) }, deps.now(), { limit: 20 }))
}

/** テスト用: 1分に1回の制限を戻す */
export function resetSweepForTest() {
  lastSweep = 0
}

/** スタッフ画面の初期情報 */
staffRoutes.get('/context', async c => {
  const db = c.env.DB
  const now = c.get('deps').now()
  const config = await getConfig(db)
  const { results: tables } = await db
    .prepare('SELECT id, label, seats FROM tables WHERE is_active = 1 ORDER BY sort_order, label')
    .all()
  return c.json({
    staff: c.get('actor'),
    store: publicConfig(config),
    dineIn: dineInAvailability(config, now),
    takeout: takeoutAvailability(config, now),
    pointsAvailable: config.pointsEnabled && !memberCardConfigProblem(c.env),
    tables,
  })
})

/**
 * 画面に出す注文（数秒ごとに読み直す）。
 * 開いている伝票と、今日の会計済みの伝票で提供・受け渡しが済んでいない注文があるもの（先にお会計しても、キッチンから消えない）。
 */
staffRoutes.get('/board', async c => {
  sweepOutbox(c)
  const db = c.env.DB
  const now = c.get('deps').now()
  const bd = businessDate(now)
  const { results: checks } = await db
    .prepare(
      `SELECT c.*, t.label AS table_label FROM checks c LEFT JOIN tables t ON t.id = c.table_id
       WHERE c.status = 'open'
          OR (c.business_date = ? AND c.status = 'paid'
              AND EXISTS (SELECT 1 FROM orders o WHERE o.check_id = c.id AND o.status NOT IN ('served', 'cancelled')))
       ORDER BY c.opened_at`,
    )
    .bind(bd)
    .all<CheckRow & { table_label: string | null }>()
  const orders = await ordersForChecks(db, checks.map(ch => ch.id))
  const config = await getConfig(db)
  return c.json({
    now: now.toISOString(),
    orderingPaused: config.orderingPaused,
    checks: checks.map(checkView),
    orders,
  })
})

/** メニュー（ハンディ注文・売り切れの切り替え用。売り切れも含む） */
staffRoutes.get('/menu', async c => {
  const kind = c.req.query('kind') as OrderKind | undefined
  const menu = await loadMenu(c.env.DB)
  if (kind === 'dine_in' || kind === 'takeout') return c.json({ categories: menuForKind(menu, kind, c.get('deps').now()) })
  return c.json({
    categories: menu.map(cat => ({
      id: cat.id,
      name: cat.name,
      items: cat.items.map(i => ({ id: i.id, name: i.name, priceYen: i.priceYen, soldOut: i.soldOut, optionGroups: i.optionGroups })),
    })),
  })
})

/** 売り切れの切り替え（商品、またはオプションの選択肢） */
staffRoutes.post('/sold-out', async c => {
  const body = asObject(await c.req.json().catch(() => null))
  const soldOut = bool(body.soldOut, '売り切れ')
  const db = c.env.DB
  const nowIso = c.get('deps').now().toISOString()
  const itemId = str(body.menuItemId, '商品', { optional: true, max: 64 })
  const choiceId = str(body.choiceId, '選択肢', { optional: true, max: 64 })
  if (!itemId && !choiceId) throw badRequest('invalid_target', '商品を選んでください。')
  const stmt = itemId
    ? db.prepare('UPDATE menu_items SET sold_out = ?, updated_at = ? WHERE id = ?').bind(soldOut ? 1 : 0, nowIso, itemId)
    : db.prepare('UPDATE option_choices SET sold_out = ? WHERE id = ?').bind(soldOut ? 1 : 0, choiceId)
  const [r] = await db.batch([
    stmt,
    auditStatement(db, c.get('actor'), 'menu.sold_out', { type: itemId ? 'menu_item' : 'option_choice', id: itemId ?? choiceId }, { soldOut }, nowIso),
  ])
  if (!r.meta.changes) throw notFound('商品が見つかりません。')
  return c.json({ ok: true })
})

/** 注文の受付を一時的に止める・再開する */
staffRoutes.post('/pause', async c => {
  const body = asObject(await c.req.json().catch(() => null))
  const paused = bool(body.paused, '受付停止')
  const db = c.env.DB
  const nowIso = c.get('deps').now().toISOString()
  const next = applyConfigPatch(await getConfig(db), { orderingPaused: paused })
  await db.batch([saveConfigStatement(db, next, nowIso), auditStatement(db, c.get('actor'), 'store.pause', {}, { paused }, nowIso)])
  return c.json({ orderingPaused: paused })
})

staffRoutes.get('/takeout/slots', async c => {
  const db = c.env.DB
  const now = c.get('deps').now()
  const config = await getConfig(db)
  return c.json({ slots: takeoutSlots(config, now, await slotCounts(db, businessDate(now))) })
})

/** ハンディ注文・電話注文。店内はテーブルを選ぶ（開いている伝票がなければ作る）。 */
staffRoutes.post('/orders', async c => {
  const key = idempotencyKey(c)
  const body = asObject(await c.req.json().catch(() => null))
  const db = c.env.DB
  const now = c.get('deps').now()
  const config = await getConfig(db)
  const kind = body.kind
  if (kind !== 'dine_in' && kind !== 'takeout') throw badRequest('invalid_kind', '店内かテイクアウトかを選んでください。')
  let checkId: string | undefined
  if (kind === 'dine_in') {
    const table = await requireTable(db, reqStr(body.tableId, 'テーブル', { max: 64 }))
    checkId = (await openCheckForTable(db, table, now)).id
  }
  const result = await placeOrder(
    db,
    config,
    { type: 'staff', actor: c.get('actor') },
    {
      kind,
      checkId,
      pickupAt: kind === 'takeout' ? reqStr(body.pickupAt, '受け取り時間', { max: 40 }) : undefined,
      customerName: str(body.customerName, 'お名前', { optional: true, max: 40 }),
      customerPhone: str(body.customerPhone, '電話番号', { optional: true, max: 20, pattern: /^[0-9+\-() ]+$/ }),
      lines: parseCart(body.lines, config.maxItemsPerOrder),
      note: str(body.note, '備考', { optional: true, max: 200 }) ?? '',
      idempotencyKey: key,
    },
    now,
  )
  return c.json(result)
})

const STATUSES: OrderStatus[] = ['accepted', 'cooking', 'ready', 'served']

staffRoutes.post('/orders/:id/status', async c => {
  const body = asObject(await c.req.json().catch(() => null))
  const to = body.status as Exclude<OrderStatus, 'cancelled'>
  if (!STATUSES.includes(to)) throw badRequest('invalid_status', '状態が正しくありません。')
  const db = c.env.DB
  const r = await advanceOrder(db, await getConfig(db), c.get('actor'), c.req.param('id'), to, c.get('deps').now())
  if (r.notified.length) kick(c)
  return c.json(r)
})

staffRoutes.post('/orders/:id/cancel', async c => {
  const body = asObject(await c.req.json().catch(() => null))
  const reason = reqStr(body.reason, '取り消しの理由', { max: 100 })
  return c.json(await cancelOrder(c.env.DB, c.get('actor'), c.req.param('id'), reason, c.get('deps').now()))
})

staffRoutes.post('/order-items/:id/cancel', async c => {
  const body = asObject(await c.req.json().catch(() => null))
  const reason = reqStr(body.reason, '取り消しの理由', { max: 100 })
  return c.json(await cancelOrderItem(c.env.DB, c.get('actor'), c.req.param('id'), reason, c.get('deps').now()))
})

staffRoutes.post('/order-items/:id/done', async c => {
  const body = asObject(await c.req.json().catch(() => null))
  await setKitchenDone(c.env.DB, c.req.param('id'), bool(body.done, 'できた'))
  return c.json({ ok: true })
})

/** 伝票の詳細（会計の画面）。ポイントの相手を選ぶため、この伝票のお客さまの表示名も返す。 */
staffRoutes.get('/checks/:id', async c => {
  const db = c.env.DB
  const check = await requireCheck(db, c.req.param('id'))
  const t = check.table_id ? await db.prepare('SELECT label FROM tables WHERE id = ?').bind(check.table_id).first<{ label: string }>() : null
  const { results: customers } = await db
    .prepare(
      `SELECT cc.line_user_id AS lineUserId, cu.display_name AS displayName FROM check_customers cc
       LEFT JOIN customers cu ON cu.line_user_id = cc.line_user_id WHERE cc.check_id = ? ORDER BY cc.joined_at, cc.rowid`,
    )
    .bind(check.id)
    .all<{ lineUserId: string; displayName: string | null }>()
  return c.json({
    check: checkView({ ...check, table_label: t?.label ?? null }),
    orders: await ordersForChecks(db, [check.id]),
    // LINEユーザーIDそのものは見せず、選ぶための番号にする
    customers: customers.map((cu, i) => ({ ref: i + 1, displayName: cu.displayName ?? `お客さま${i + 1}` })),
  })
})

staffRoutes.post('/checks/:id/pay', async c => {
  const body = asObject(await c.req.json().catch(() => null))
  const db = c.env.DB
  const check = await requireCheck(db, c.req.param('id'))
  // ポイントの相手: "all"（注文した人それぞれ）/ "none" / 番号（GET /checks/:id の ref）
  let recipient: string | null = null
  const r = body.pointsRecipient ?? 'all'
  if (r === 'none') recipient = 'none'
  else if (r !== 'all') {
    const ref = reqInt(r, 'ポイントの相手', { min: 1, max: 100 })
    const row = await db
      .prepare('SELECT line_user_id FROM check_customers WHERE check_id = ? ORDER BY joined_at, rowid LIMIT 1 OFFSET ?')
      .bind(check.id, ref - 1)
      .first<{ line_user_id: string }>()
    if (!row) throw badRequest('invalid_recipient', 'ポイントを付ける相手が見つかりません。')
    recipient = row.line_user_id
  }
  const config = await getConfig(db)
  const result = await payCheck(
    db,
    config,
    !memberCardConfigProblem(c.env),
    c.get('actor'),
    check.id,
    {
      discountYen: int(body.discountYen, '値引き', { min: 0, max: 9_999_999, optional: true }) ?? 0,
      expectedSubtotalYen: reqInt(body.expectedSubtotalYen, '小計', { min: 0, max: 9_999_999 }),
      pointsRecipient: recipient,
      paymentMethod: parsePaymentMethod(body.paymentMethod),
    },
    c.get('deps').now(),
  )
  if (result.points.length) kick(c, check.id)
  return c.json({ ...result, points: result.points.map(p => ({ amountYen: p.amountYen })) })
})

staffRoutes.post('/checks/:id/cancel', async c => {
  const body = asObject(await c.req.json().catch(() => null))
  const reason = reqStr(body.reason, '取り消しの理由', { max: 100 })
  return c.json(await cancelCheck(c.env.DB, c.get('actor'), c.req.param('id'), reason, c.get('deps').now()))
})

staffRoutes.post('/checks/:id/move', async c => {
  const body = asObject(await c.req.json().catch(() => null))
  return c.json(await moveCheck(c.env.DB, c.get('actor'), c.req.param('id'), reqStr(body.tableId, 'テーブル', { max: 64 }), c.get('deps').now()))
})
