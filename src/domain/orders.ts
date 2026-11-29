/**
 * 伝票・注文・会計。
 * - 金額は必ずサーバーでメニューから計算する（画面から来た金額は使わない）
 * - 注文は Idempotency-Key で二重登録を防ぐ（同じキーの再送は最初の結果を返す）
 * - 伝票の変更は check_locks に (id, version+1) を入れてから行い、同時更新を片方だけ通す
 * - 金額は CHECK 制約でもマイナスにならないよう守る。変更は audit_logs に残す
 */
import { newId, sha256Hex } from '../lib/crypto'
import { AppError, badRequest, conflict, isConstraintError, notFound } from '../lib/errors'
import { businessDate, jstClock, minutesToHhmm } from '../lib/time'
import { auditStatement, type Actor } from './audit'
import { dineInAvailability, takeoutAvailability, takeoutSlots } from './hours'
import { loadMenu, priceCart, type CartLineInput, type OrderKind } from './menu'
import { enqueueStatement, messageKey, pointsEarnKey, pointsReverseKey, renderTemplate } from './outbox'
import type { StoreConfig } from './settings'

export type OrderStatus = 'new' | 'accepted' | 'cooking' | 'ready' | 'served' | 'cancelled'
export type CheckStatus = 'open' | 'paid' | 'cancelled' | 'refunded'

/** 支払い方法（お店のレジで受けた方法を、会計のときにスタッフが選ぶ） */
export const PAYMENT_METHODS = ['cash', 'card', 'qr', 'emoney', 'other'] as const
export type PaymentMethod = (typeof PAYMENT_METHODS)[number]
export const PAYMENT_METHOD_LABEL: Record<PaymentMethod, string> = {
  cash: '現金',
  card: 'クレジットカード',
  qr: 'QRコード決済',
  emoney: '電子マネー',
  other: 'その他',
}

export function parsePaymentMethod(v: unknown): PaymentMethod {
  if (typeof v === 'string' && (PAYMENT_METHODS as readonly string[]).includes(v)) return v as PaymentMethod
  throw badRequest('payment_method_required', '支払い方法を選んでください。')
}

export interface CheckRow {
  id: string
  kind: OrderKind
  table_id: string | null
  status: CheckStatus
  business_date: string
  check_no: number
  customer_name: string | null
  customer_phone: string | null
  pickup_at: string | null
  subtotal_yen: number
  discount_yen: number
  total_yen: number
  points_recipient: string | null
  version: number
  opened_at: string
  paid_at: string | null
  paid_by: string | null
  closed_reason: string | null
  /** 0004 から。それより前の伝票は null（未記録） */
  payment_method: PaymentMethod | null
  updated_at: string
}

export interface OrderRow {
  id: string
  check_id: string
  order_no: number
  source: 'customer' | 'staff'
  line_user_id: string | null
  staff_id: string | null
  status: OrderStatus
  subtotal_yen: number
  note: string
  idempotency_key: string
  request_hash: string
  cancel_reason: string | null
  created_at: string
  updated_at: string
}

export class CheckConflictError extends Error {}

/** 営業日ごとの連番（伝票番号・注文番号）。欠番は出てもよい。 */
export async function nextNumber(db: D1Database, name: string): Promise<number> {
  const row = await db
    .prepare('INSERT INTO counters (name, value) VALUES (?, 1) ON CONFLICT(name) DO UPDATE SET value = value + 1 RETURNING value')
    .bind(name)
    .first<{ value: number }>()
  return row!.value
}

export async function getCheck(db: D1Database, id: string): Promise<CheckRow | null> {
  return db.prepare('SELECT * FROM checks WHERE id = ?').bind(id).first<CheckRow>()
}

export async function requireCheck(db: D1Database, id: string): Promise<CheckRow> {
  const c = await getCheck(db, id)
  if (!c) throw notFound('伝票が見つかりません。')
  return c
}

/** 伝票を変える文の先頭に置くロック。同じ version を取りに来た2つ目の batch は主キー重複で丸ごと失敗する。 */
function lockStatement(db: D1Database, check: CheckRow): D1PreparedStatement {
  return db.prepare('INSERT INTO check_locks (check_id, version) VALUES (?, ?)').bind(check.id, check.version + 1)
}

async function commitCheckChange(db: D1Database, statements: D1PreparedStatement[]) {
  try {
    return await db.batch(statements)
  } catch (err) {
    if (isConstraintError(err, 'check_locks')) throw new CheckConflictError()
    throw err
  }
}

/** 同時更新でぶつかったら、読み直してやり直す（3回まで） */
export async function withCheckRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let i = 0; i < 3; i++) {
    try {
      return await fn()
    } catch (err) {
      if (!(err instanceof CheckConflictError)) throw err
    }
  }
  throw conflict('busy', 'ほかの操作と重なりました。もう一度お試しください。')
}

// ---- 店内: テーブルに着く ----

export interface TableRow {
  id: string
  label: string
  seats: number
  qr_version: number
  is_active: number
}

/** テーブルの開いている伝票を返す。なければ作る（同時に作ろうとしたら、先にできた方を使う）。 */
export async function openCheckForTable(db: D1Database, table: TableRow, now: Date): Promise<CheckRow> {
  const existing = await db.prepare("SELECT * FROM checks WHERE table_id = ? AND status = 'open'").bind(table.id).first<CheckRow>()
  if (existing) return existing
  const bd = businessDate(now)
  const checkNo = await nextNumber(db, `check:${bd}`)
  const id = newId()
  const nowIso = now.toISOString()
  try {
    await db
      .prepare(
        `INSERT INTO checks (id, kind, table_id, status, business_date, check_no, opened_at, updated_at)
         VALUES (?, 'dine_in', ?, 'open', ?, ?, ?, ?)`,
      )
      .bind(id, table.id, bd, checkNo, nowIso, nowIso)
      .run()
  } catch (err) {
    if (!isConstraintError(err)) throw err
  }
  const row = await db.prepare("SELECT * FROM checks WHERE table_id = ? AND status = 'open'").bind(table.id).first<CheckRow>()
  if (!row) throw conflict('busy', 'もう一度お試しください。')
  return row
}

export async function requireTable(db: D1Database, tableId: string): Promise<TableRow> {
  const t = await db.prepare('SELECT * FROM tables WHERE id = ?').bind(tableId).first<TableRow>()
  if (!t || t.is_active !== 1) throw notFound('テーブルが見つかりません。')
  return t
}

// ---- 注文 ----

export interface PlaceOrderInput {
  kind: OrderKind
  /** 店内: 伝票ID（テーブルセッション、またはスタッフが選んだテーブルから） */
  checkId?: string
  /** テイクアウト: 受け取り時刻（ISO。候補の中から） */
  pickupAt?: string
  customerName?: string
  customerPhone?: string
  lines: CartLineInput[]
  note: string
  idempotencyKey: string
}

export type OrderActor = { type: 'customer'; lineUserId: string; displayName: string | null } | { type: 'staff'; actor: Actor }

export interface PlaceOrderResult {
  orderId: string
  orderNo: number
  checkId: string
  checkNo: number
  subtotalYen: number
  pickupAt: string | null
  replayed: boolean
}

export async function placeOrder(
  db: D1Database,
  config: StoreConfig,
  who: OrderActor,
  input: PlaceOrderInput,
  now: Date,
): Promise<PlaceOrderResult> {
  const requestHash = await sha256Hex(
    JSON.stringify([
      who.type === 'customer' ? who.lineUserId : who.actor.id,
      input.kind,
      input.checkId ?? null,
      input.pickupAt ?? null,
      input.customerName ?? null,
      input.lines,
      input.note,
    ]),
  )
  const replay = await findOrderReplay(db, input.idempotencyKey, requestHash)
  if (replay) return replay

  const isStaff = who.type === 'staff'
  const nowIso = now.toISOString()
  const bd = businessDate(now)

  if (input.kind === 'dine_in') {
    if (!input.checkId) throw badRequest('table_required', 'テーブルを選んでください。')
    // スタッフは受付停止中・ラストオーダー後でも入力できる（お店の判断）。営業の形は守る。
    const avail = dineInAvailability(config, now)
    if (!avail.ok && (!isStaff || !config.serviceMode || config.serviceMode === 'takeout')) {
      throw new AppError(409, 'not_accepting', avail.reason)
    }
  } else {
    const avail = takeoutAvailability(config, now)
    if (!avail.ok && (!isStaff || !config.serviceMode || config.serviceMode === 'dine_in')) {
      throw new AppError(409, 'not_accepting', avail.reason)
    }
  }

  const menu = await loadMenu(db)
  let pickupAt: string | null = null
  if (input.kind === 'takeout') {
    if (!input.pickupAt) throw badRequest('pickup_required', '受け取り時間を選んでください。')
    const slots = takeoutSlots(config, now, await slotCounts(db, bd))
    const slot = slots.find(s => s.at === input.pickupAt)
    if (!slot) throw new AppError(409, 'pickup_unavailable', 'その受け取り時間は選べなくなりました。選び直してください。')
    // 上限はお客さまの注文にだけ使う（電話注文などはスタッフの判断で入れられる）
    if (!isStaff && slot.remaining !== null && slot.remaining <= 0) {
      throw new AppError(409, 'pickup_full', 'その受け取り時間は埋まりました。ほかの時間を選んでください。')
    }
    pickupAt = slot.at
    if (isStaff && !input.customerName) throw badRequest('name_required', 'お客さまのお名前を入力してください。')
  }
  const at = pickupAt ? new Date(pickupAt) : now
  const priced = priceCart(menu, input.lines, input.kind, at)
  const subtotal = priced.reduce((s, l) => s + l.lineTotalYen, 0)
  if (subtotal > 9_999_999) throw badRequest('amount_too_large', '金額が大きすぎます。')

  const orderNo = await nextNumber(db, `order:${bd}`)
  const orderId = newId()

  const orderStatements = (checkId: string): D1PreparedStatement[] => {
    const s: D1PreparedStatement[] = [
      db
        .prepare(
          `INSERT INTO orders (id, check_id, order_no, source, line_user_id, staff_id, status, subtotal_yen, note, idempotency_key, request_hash, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'new', ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          orderId,
          checkId,
          orderNo,
          who.type,
          who.type === 'customer' ? who.lineUserId : null,
          who.type === 'staff' ? who.actor.id : null,
          subtotal,
          input.note,
          input.idempotencyKey,
          requestHash,
          nowIso,
          nowIso,
        ),
    ]
    for (const l of priced) {
      s.push(
        db
          .prepare(
            `INSERT INTO order_items (id, order_id, menu_item_id, name, unit_price_yen, options_json, quantity, line_total_yen, tax_rate)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(newId(), orderId, l.menuItemId, l.name, l.unitPriceYen, JSON.stringify(l.options), l.quantity, l.lineTotalYen, l.taxRate),
      )
    }
    if (who.type === 'customer') {
      s.push(
        db
          .prepare(
            `INSERT INTO customers (line_user_id, display_name, order_count, first_order_at, last_order_at, created_at, updated_at)
             VALUES (?, ?, 1, ?, ?, ?, ?)
             ON CONFLICT(line_user_id) DO UPDATE SET display_name = COALESCE(excluded.display_name, customers.display_name),
               order_count = customers.order_count + 1, last_order_at = excluded.last_order_at, updated_at = excluded.updated_at`,
          )
          .bind(who.lineUserId, who.displayName, nowIso, nowIso, nowIso, nowIso),
        db
          .prepare('INSERT OR IGNORE INTO check_customers (check_id, line_user_id, joined_at) VALUES (?, ?, ?)')
          .bind(checkId, who.lineUserId, nowIso),
      )
    } else {
      s.push(auditStatement(db, who.actor, 'order.create', { type: 'order', id: orderId }, { checkId, subtotal, kind: input.kind }, nowIso))
    }
    return s
  }

  try {
    if (input.kind === 'takeout') {
      const checkId = newId()
      const checkNo = await nextNumber(db, `check:${bd}`)
      await db.batch([
        db
          .prepare(
            `INSERT INTO checks (id, kind, table_id, status, business_date, check_no, customer_name, customer_phone, pickup_at,
               subtotal_yen, discount_yen, total_yen, opened_at, updated_at)
             VALUES (?, 'takeout', NULL, 'open', ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
          )
          .bind(checkId, bd, checkNo, input.customerName ?? null, input.customerPhone ?? null, pickupAt, subtotal, subtotal, nowIso, nowIso),
        ...orderStatements(checkId),
      ])
      return { orderId, orderNo, checkId, checkNo, subtotalYen: subtotal, pickupAt, replayed: false }
    }

    return await withCheckRetry(async () => {
      const check = await requireCheck(db, input.checkId!)
      if (check.kind !== 'dine_in' || check.status !== 'open') {
        throw new AppError(409, 'check_closed', 'このテーブルのお会計は終わっています。もう一度QRコードを読み取ってください。')
      }
      await commitCheckChange(db, [
        lockStatement(db, check),
        db
          .prepare('UPDATE checks SET subtotal_yen = subtotal_yen + ?, total_yen = total_yen + ?, version = ?, updated_at = ? WHERE id = ?')
          .bind(subtotal, subtotal, check.version + 1, nowIso, check.id),
        ...orderStatements(check.id),
      ])
      return { orderId, orderNo, checkId: check.id, checkNo: check.check_no, subtotalYen: subtotal, pickupAt: null, replayed: false }
    })
  } catch (err) {
    // 同じ冪等キーが同時に来たとき
    if (isConstraintError(err, 'idempotency_key')) {
      const again = await findOrderReplay(db, input.idempotencyKey, requestHash)
      if (again) return again
    }
    throw err
  }
}

async function findOrderReplay(db: D1Database, key: string, requestHash: string): Promise<PlaceOrderResult | null> {
  const row = await db
    .prepare(
      `SELECT o.id, o.order_no, o.check_id, o.subtotal_yen, o.request_hash, c.check_no, c.pickup_at
       FROM orders o JOIN checks c ON c.id = o.check_id WHERE o.idempotency_key = ?`,
    )
    .bind(key)
    .first<{ id: string; order_no: number; check_id: string; subtotal_yen: number; request_hash: string; check_no: number; pickup_at: string | null }>()
  if (!row) return null
  if (row.request_hash !== requestHash) {
    throw new AppError(422, 'idempotency_key_reused', '同じ操作キーで別の注文が送られました。画面を読み込み直してください。')
  }
  return {
    orderId: row.id,
    orderNo: row.order_no,
    checkId: row.check_id,
    checkNo: row.check_no,
    subtotalYen: row.subtotal_yen,
    pickupAt: row.pickup_at,
    replayed: true,
  }
}

/** 受け取り時刻ごとの予約数（取り消し以外のテイクアウト伝票） */
export async function slotCounts(db: D1Database, bd: string): Promise<Map<string, number>> {
  const { results } = await db
    .prepare(
      "SELECT pickup_at, COUNT(*) AS n FROM checks WHERE kind = 'takeout' AND business_date = ? AND status IN ('open', 'paid') GROUP BY pickup_at",
    )
    .bind(bd)
    .all<{ pickup_at: string; n: number }>()
  return new Map(results.map(r => [r.pickup_at, r.n]))
}

// ---- 注文の状態（キッチン・ホール） ----

const STATUS_ORDER: OrderStatus[] = ['new', 'accepted', 'cooking', 'ready', 'served']

export async function requireOrder(db: D1Database, id: string): Promise<OrderRow> {
  const o = await db.prepare('SELECT * FROM orders WHERE id = ?').bind(id).first<OrderRow>()
  if (!o) throw notFound('注文が見つかりません。')
  return o
}

/** 注文を先へ進める（戻すことはできない）。受付・できあがりのときに、設定に応じてLINE通知を送信待ちに積む。 */
export async function advanceOrder(
  db: D1Database,
  config: StoreConfig,
  actor: Actor,
  orderId: string,
  to: Exclude<OrderStatus, 'cancelled'>,
  now: Date,
): Promise<{ status: OrderStatus; notified: string[] }> {
  const order = await requireOrder(db, orderId)
  if (order.status === to) return { status: to, notified: [] }
  if (order.status === 'cancelled') throw conflict('order_cancelled', 'この注文は取り消されています。')
  if (STATUS_ORDER.indexOf(to) < STATUS_ORDER.indexOf(order.status)) {
    throw conflict('invalid_transition', '注文の状態を前に戻すことはできません。')
  }
  const check = await requireCheck(db, order.check_id)
  const nowIso = now.toISOString()
  const s: D1PreparedStatement[] = [
    db.prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ? AND status = ?').bind(to, nowIso, order.id, order.status),
    auditStatement(db, actor, 'order.status', { type: 'order', id: order.id }, { from: order.status, to }, nowIso),
  ]
  const notified: string[] = []
  const passed = (s: OrderStatus) => STATUS_ORDER.indexOf(order.status) < STATUS_ORDER.indexOf(s) && STATUS_ORDER.indexOf(to) >= STATUS_ORDER.indexOf(s)
  if (order.source === 'customer' && order.line_user_id) {
    const vars = await messageVars(db, config, order, check)
    const events: { event: string; tpl: { enabled: boolean; text: string } }[] = []
    if (passed('accepted')) events.push({ event: 'accepted', tpl: check.kind === 'dine_in' ? config.notify.dineInAccepted : config.notify.takeoutAccepted })
    if (check.kind === 'takeout' && passed('ready')) events.push({ event: 'ready', tpl: config.notify.takeoutReady })
    for (const e of events) {
      if (!e.tpl.enabled) continue
      s.push(
        enqueueStatement(db, {
          kind: 'customer_message',
          checkId: check.id,
          lineUserId: order.line_user_id,
          idempotencyKey: messageKey(order.id, e.event),
          payload: { text: renderTemplate(e.tpl.text, vars), event: e.event, orderId: order.id },
          nowIso,
        }),
      )
      notified.push(e.event)
    }
  }
  const [res] = await db.batch(s)
  if (!res.meta.changes) throw conflict('busy', 'ほかの端末で状態が変わりました。画面を読み込み直してください。')
  return { status: to, notified }
}

async function messageVars(db: D1Database, config: StoreConfig, order: OrderRow, check: CheckRow) {
  let tableLabel = ''
  if (check.table_id) {
    const t = await db.prepare('SELECT label FROM tables WHERE id = ?').bind(check.table_id).first<{ label: string }>()
    tableLabel = t?.label ?? ''
  }
  return {
    storeName: config.storeName,
    orderNo: String(order.order_no),
    checkNo: String(check.check_no),
    table: tableLabel,
    pickupTime: check.pickup_at ? minutesToHhmm(jstClock(new Date(check.pickup_at)).minutes) : '',
    total: `${order.subtotal_yen.toLocaleString('ja-JP')}円`,
  }
}

/** 注文を取り消す（提供済み・会計済みは不可）。伝票の金額から差し引く。 */
export async function cancelOrder(db: D1Database, actor: Actor, orderId: string, reason: string, now: Date) {
  return withCheckRetry(async () => {
    const order = await requireOrder(db, orderId)
    if (order.status === 'cancelled') return { status: 'cancelled' as const }
    const check = await requireCheck(db, order.check_id)
    if (check.status !== 'open') throw conflict('check_closed', '会計が済んだ伝票の注文は取り消せません。')
    const { subtotal, discount, total } = afterRemoval(check, order.subtotal_yen)
    const nowIso = now.toISOString()
    const s = [
      lockStatement(db, check),
      db.prepare("UPDATE orders SET status = 'cancelled', cancel_reason = ?, updated_at = ? WHERE id = ?").bind(reason, nowIso, order.id),
      db.prepare('UPDATE order_items SET cancelled = 1, cancel_reason = COALESCE(cancel_reason, ?) WHERE order_id = ? AND cancelled = 0').bind(reason, order.id),
      db
        .prepare('UPDATE checks SET subtotal_yen = ?, discount_yen = ?, total_yen = ?, version = ?, updated_at = ? WHERE id = ?')
        .bind(subtotal, discount, total, check.version + 1, nowIso, check.id),
      auditStatement(db, actor, 'order.cancel', { type: 'order', id: order.id }, { reason, amount: order.subtotal_yen }, nowIso),
    ]
    // テイクアウトは注文がすべて取り消されたら伝票も取り消し
    if (check.kind === 'takeout') {
      s.push(
        db
          .prepare(
            "UPDATE checks SET status = 'cancelled', closed_reason = ? WHERE id = ? AND NOT EXISTS (SELECT 1 FROM orders WHERE check_id = ? AND status != 'cancelled')",
          )
          .bind(reason, check.id, check.id),
      )
    }
    await commitCheckChange(db, s)
    return { status: 'cancelled' as const }
  })
}

/** 品目を1行だけ取り消す */
export async function cancelOrderItem(db: D1Database, actor: Actor, itemId: string, reason: string, now: Date) {
  return withCheckRetry(async () => {
    const item = await db
      .prepare('SELECT id, order_id, line_total_yen, cancelled, name FROM order_items WHERE id = ?')
      .bind(itemId)
      .first<{ id: string; order_id: string; line_total_yen: number; cancelled: number; name: string }>()
    if (!item) throw notFound('品目が見つかりません。')
    if (item.cancelled === 1) return { ok: true }
    const order = await requireOrder(db, item.order_id)
    if (order.status === 'cancelled') return { ok: true }
    const check = await requireCheck(db, order.check_id)
    if (check.status !== 'open') throw conflict('check_closed', '会計が済んだ伝票の品目は取り消せません。')
    const { subtotal, discount, total } = afterRemoval(check, item.line_total_yen)
    const nowIso = now.toISOString()
    const s = [
      lockStatement(db, check),
      db.prepare('UPDATE order_items SET cancelled = 1, cancel_reason = ? WHERE id = ? AND cancelled = 0').bind(reason, item.id),
      db.prepare('UPDATE orders SET subtotal_yen = subtotal_yen - ?, updated_at = ? WHERE id = ?').bind(item.line_total_yen, nowIso, order.id),
      // 残りがすべて取り消しになった注文は、注文ごと取り消し
      db
        .prepare(
          "UPDATE orders SET status = 'cancelled', cancel_reason = ? WHERE id = ? AND NOT EXISTS (SELECT 1 FROM order_items WHERE order_id = ? AND cancelled = 0)",
        )
        .bind(reason, order.id, order.id),
      db
        .prepare('UPDATE checks SET subtotal_yen = ?, discount_yen = ?, total_yen = ?, version = ?, updated_at = ? WHERE id = ?')
        .bind(subtotal, discount, total, check.version + 1, nowIso, check.id),
      auditStatement(db, actor, 'order_item.cancel', { type: 'order_item', id: item.id }, { reason, name: item.name, amount: item.line_total_yen }, nowIso),
    ]
    await commitCheckChange(db, s)
    return { ok: true }
  })
}

/** 金額を差し引いたあとの小計・値引き・合計。値引きは小計を超えないよう切り詰める（合計がマイナスにならない）。 */
function afterRemoval(check: CheckRow, amount: number) {
  const subtotal = Math.max(check.subtotal_yen - amount, 0)
  const discount = Math.min(check.discount_yen, subtotal)
  return { subtotal, discount, total: subtotal - discount }
}

export async function setKitchenDone(db: D1Database, itemId: string, done: boolean) {
  const r = await db.prepare('UPDATE order_items SET kitchen_done = ? WHERE id = ?').bind(done ? 1 : 0, itemId).run()
  if (!r.meta.changes) throw notFound('品目が見つかりません。')
}

// ---- 会計 ----

export interface PayInput {
  discountYen: number
  /** 画面に表示していた合計（値引き前）。違っていたら、注文が増えたので確認してもらう */
  expectedSubtotalYen: number
  /** null: 注文した人それぞれに、その人の注文分 / LINEユーザーID: 全額をその人に / 'none': 付けない */
  pointsRecipient: string | null
  paymentMethod: PaymentMethod
}

export interface PointsPlanLine {
  lineUserId: string
  amountYen: number
}

/**
 * ポイントを付ける相手と金額。
 * - 相手を選んだとき: 合計（値引き後）をその人に
 * - 選ばないとき: お客さまがLINEで注文した分を、その人ごとに。スタッフが入れた分は最初に参加した人へ。
 *   値引きは金額の割合で按分（1円未満切り捨て。合計を超えない）
 */
export async function planPoints(db: D1Database, check: CheckRow, recipient: string | null, discount: number): Promise<PointsPlanLine[]> {
  const total = check.subtotal_yen - discount
  if (total <= 0 || recipient === 'none') return []
  const { results: members } = await db
    .prepare('SELECT line_user_id FROM check_customers WHERE check_id = ? ORDER BY joined_at, rowid')
    .bind(check.id)
    .all<{ line_user_id: string }>()
  if (recipient) {
    if (!members.some(m => m.line_user_id === recipient)) throw badRequest('invalid_recipient', 'ポイントを付ける相手は、この伝票のお客さまから選んでください。')
    return [{ lineUserId: recipient, amountYen: total }]
  }
  if (members.length === 0) return []
  const { results } = await db
    .prepare("SELECT line_user_id, SUM(subtotal_yen) AS amount FROM orders WHERE check_id = ? AND status != 'cancelled' GROUP BY line_user_id")
    .bind(check.id)
    .all<{ line_user_id: string | null; amount: number }>()
  const amounts = new Map<string, number>()
  for (const r of results) {
    const user = r.line_user_id ?? members[0].line_user_id
    amounts.set(user, (amounts.get(user) ?? 0) + r.amount)
  }
  const sum = [...amounts.values()].reduce((a, b) => a + b, 0)
  const out: PointsPlanLine[] = []
  for (const [lineUserId, amount] of amounts) {
    const share = sum > 0 ? Math.floor((amount * total) / sum) : 0
    if (share > 0) out.push({ lineUserId, amountYen: share })
  }
  return out
}

export async function payCheck(
  db: D1Database,
  config: StoreConfig,
  pointsAvailable: boolean,
  actor: Actor,
  checkId: string,
  input: PayInput,
  now: Date,
) {
  return withCheckRetry(async () => {
    const check = await requireCheck(db, checkId)
    if (check.status === 'paid' && check.subtotal_yen === input.expectedSubtotalYen && check.discount_yen === input.discountYen) {
      return { checkId, status: 'paid' as const, totalYen: check.total_yen, replayed: true, points: [] as PointsPlanLine[] }
    }
    if (check.status !== 'open') throw conflict('check_closed', 'この伝票はすでに閉じています。')
    if (check.subtotal_yen !== input.expectedSubtotalYen) {
      throw new AppError(409, 'subtotal_changed', '注文が増えたか取り消されました。金額を確かめてからもう一度お会計してください。', {
        subtotalYen: check.subtotal_yen,
      })
    }
    if (input.discountYen < 0 || input.discountYen > check.subtotal_yen) throw badRequest('invalid_discount', '値引きは小計以下にしてください。')
    const total = check.subtotal_yen - input.discountYen
    const nowIso = now.toISOString()
    const points = config.pointsEnabled && pointsAvailable ? await planPoints(db, check, input.pointsRecipient, input.discountYen) : []
    const s: D1PreparedStatement[] = [
      lockStatement(db, check),
      db
        .prepare(
          "UPDATE checks SET status = 'paid', discount_yen = ?, total_yen = ?, points_recipient = ?, payment_method = ?, paid_at = ?, paid_by = ?, version = ?, updated_at = ? WHERE id = ?",
        )
        .bind(input.discountYen, total, input.pointsRecipient, input.paymentMethod, nowIso, actor.id, check.version + 1, nowIso, check.id),
      auditStatement(
        db,
        actor,
        'check.pay',
        { type: 'check', id: check.id },
        { subtotal: check.subtotal_yen, discount: input.discountYen, total, paymentMethod: input.paymentMethod, points },
        nowIso,
      ),
    ]
    for (const p of points) {
      s.push(
        enqueueStatement(db, {
          kind: 'points_earn',
          checkId: check.id,
          lineUserId: p.lineUserId,
          idempotencyKey: await pointsEarnKey(check.id, p.lineUserId),
          payload: { amountYen: p.amountYen, externalRef: check.id },
          nowIso,
        }),
      )
    }
    await commitCheckChange(db, s)
    return { checkId, status: 'paid' as const, totalYen: total, replayed: false, points }
  })
}

/** 会計前の伝票を取り消す（間違えて開いたテーブルなど） */
export async function cancelCheck(db: D1Database, actor: Actor, checkId: string, reason: string, now: Date) {
  return withCheckRetry(async () => {
    const check = await requireCheck(db, checkId)
    if (check.status === 'cancelled') return { status: 'cancelled' as const }
    if (check.status !== 'open') throw conflict('check_closed', '会計が済んだ伝票は「返金」から取り消してください。')
    const nowIso = now.toISOString()
    await commitCheckChange(db, [
      lockStatement(db, check),
      db
        .prepare("UPDATE checks SET status = 'cancelled', closed_reason = ?, version = ?, updated_at = ? WHERE id = ?")
        .bind(reason, check.version + 1, nowIso, check.id),
      db.prepare("UPDATE orders SET status = 'cancelled', cancel_reason = COALESCE(cancel_reason, ?), updated_at = ? WHERE check_id = ? AND status != 'cancelled'").bind(reason, nowIso, check.id),
      auditStatement(db, actor, 'check.cancel', { type: 'check', id: check.id }, { reason, total: check.total_yen }, nowIso),
    ])
    return { status: 'cancelled' as const }
  })
}

/**
 * 会計後の取り消し（返金。オーナーのみ）。付けたポイントは会員カードで取り消す。
 * まだ送っていないポイントは送らずに止める。
 */
export async function refundCheck(db: D1Database, actor: Actor, checkId: string, reason: string, now: Date) {
  return withCheckRetry(async () => {
    const check = await requireCheck(db, checkId)
    if (check.status === 'refunded') return { status: 'refunded' as const }
    if (check.status !== 'paid') throw conflict('not_paid', '会計が済んだ伝票だけ返金にできます。')
    const nowIso = now.toISOString()
    const { results: earns } = await db
      .prepare("SELECT id, line_user_id, idempotency_key, status FROM outbox WHERE check_id = ? AND kind = 'points_earn'")
      .bind(check.id)
      .all<{ id: string; line_user_id: string; idempotency_key: string; status: string }>()
    const s: D1PreparedStatement[] = [
      lockStatement(db, check),
      db
        .prepare("UPDATE checks SET status = 'refunded', closed_reason = ?, version = ?, updated_at = ? WHERE id = ?")
        .bind(reason, check.version + 1, nowIso, check.id),
      auditStatement(db, actor, 'check.refund', { type: 'check', id: check.id }, { reason, total: check.total_yen }, nowIso),
    ]
    for (const e of earns) {
      if (e.status === 'pending' || e.status === 'failed') {
        s.push(
          db
            .prepare("UPDATE outbox SET status = 'skipped', result = ?, updated_at = ? WHERE id = ? AND status IN ('pending', 'failed')")
            .bind(JSON.stringify({ note: '送る前に返金されたため送りませんでした。' }), nowIso, e.id),
        )
      }
      // 送信済み・送信中・確認モードは取り消しを送る（会員カードに記録がなければ送信時に「対象なし」で終わる）
      if (e.status === 'sent' || e.status === 'processing' || e.status === 'dry_run') {
        s.push(
          enqueueStatement(db, {
            kind: 'points_reverse',
            checkId: check.id,
            lineUserId: e.line_user_id,
            idempotencyKey: pointsReverseKey(e.idempotency_key),
            payload: { originalIdempotencyKey: e.idempotency_key, reason: reason.slice(0, 200) },
            nowIso,
          }),
        )
      }
    }
    await commitCheckChange(db, s)
    return { status: 'refunded' as const }
  })
}

/** 席の移動（開いている伝票を、空いているテーブルへ） */
export async function moveCheck(db: D1Database, actor: Actor, checkId: string, tableId: string, now: Date) {
  const table = await requireTable(db, tableId)
  return withCheckRetry(async () => {
    const check = await requireCheck(db, checkId)
    if (check.kind !== 'dine_in' || check.status !== 'open') throw conflict('check_closed', '開いている店内の伝票だけ移動できます。')
    const nowIso = now.toISOString()
    try {
      await commitCheckChange(db, [
        lockStatement(db, check),
        db.prepare('UPDATE checks SET table_id = ?, version = ?, updated_at = ? WHERE id = ?').bind(table.id, check.version + 1, nowIso, check.id),
        auditStatement(db, actor, 'check.move', { type: 'check', id: check.id }, { from: check.table_id, to: table.id }, nowIso),
      ])
    } catch (err) {
      if (isConstraintError(err, 'checks.table_id') || isConstraintError(err, 'idx_checks_open_table')) {
        throw conflict('table_in_use', `${table.label} には開いている伝票があります。`)
      }
      if (err instanceof CheckConflictError) throw err
      if (isConstraintError(err) && !isConstraintError(err, 'check_locks')) throw conflict('table_in_use', `${table.label} には開いている伝票があります。`)
      throw err
    }
    return { ok: true }
  })
}

// ---- 表示用 ----

export interface OrderView {
  id: string
  orderNo: number
  checkId: string
  source: 'customer' | 'staff'
  status: OrderStatus
  subtotalYen: number
  note: string
  createdAt: string
  staffName: string | null
  customerName: string | null
  mine?: boolean
  items: {
    id: string
    name: string
    unitPriceYen: number
    quantity: number
    lineTotalYen: number
    options: { group: string; choice: string; priceDeltaYen: number }[]
    kitchenDone: boolean
    cancelled: boolean
  }[]
}

export async function ordersForChecks(db: D1Database, checkIds: string[], viewer?: string): Promise<OrderView[]> {
  if (checkIds.length === 0) return []
  const out: OrderView[] = []
  // D1 の bind 上限に気をつけて分ける
  for (let i = 0; i < checkIds.length; i += 50) {
    const ids = checkIds.slice(i, i + 50)
    const ph = ids.map(() => '?').join(',')
    const [orders, items] = await db.batch([
      db
        .prepare(
          `SELECT o.*, s.display_name AS staff_name, cu.display_name AS customer_name FROM orders o
           LEFT JOIN staff s ON s.id = o.staff_id LEFT JOIN customers cu ON cu.line_user_id = o.line_user_id
           WHERE o.check_id IN (${ph}) ORDER BY o.created_at, o.rowid`,
        )
        .bind(...ids),
      db
        .prepare(`SELECT oi.* FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.check_id IN (${ph}) ORDER BY oi.rowid`)
        .bind(...ids),
    ])
    const byOrder = new Map<string, OrderView['items']>()
    for (const it of items.results as any[]) {
      const list = byOrder.get(it.order_id) ?? []
      list.push({
        id: it.id,
        name: it.name,
        unitPriceYen: it.unit_price_yen,
        quantity: it.quantity,
        lineTotalYen: it.line_total_yen,
        options: JSON.parse(it.options_json),
        kitchenDone: it.kitchen_done === 1,
        cancelled: it.cancelled === 1,
      })
      byOrder.set(it.order_id, list)
    }
    for (const o of orders.results as any[]) {
      out.push({
        id: o.id,
        orderNo: o.order_no,
        checkId: o.check_id,
        source: o.source,
        status: o.status,
        subtotalYen: o.subtotal_yen,
        note: o.note,
        createdAt: o.created_at,
        staffName: o.staff_name ?? null,
        customerName: viewer === undefined ? (o.customer_name ?? null) : null,
        ...(viewer !== undefined ? { mine: o.line_user_id === viewer } : {}),
        items: byOrder.get(o.id) ?? [],
      })
    }
  }
  return out
}

export function checkView(c: CheckRow & { table_label?: string | null }) {
  return {
    id: c.id,
    kind: c.kind,
    tableId: c.table_id,
    tableLabel: c.table_label ?? null,
    status: c.status,
    checkNo: c.check_no,
    businessDate: c.business_date,
    customerName: c.customer_name,
    pickupAt: c.pickup_at,
    subtotalYen: c.subtotal_yen,
    discountYen: c.discount_yen,
    totalYen: c.total_yen,
    openedAt: c.opened_at,
    paidAt: c.paid_at,
    paymentMethod: c.payment_method ?? null,
  }
}

/**
 * 会計済みの伝票の支払い方法を直す（オーナーのみ。選び間違いの訂正）。
 * 金額は変わらないので check_locks は使わず、会計済みのときだけ書き換える。
 */
export async function changePaymentMethod(db: D1Database, actor: Actor, checkId: string, method: PaymentMethod, now: Date) {
  const check = await requireCheck(db, checkId)
  if (check.status !== 'paid') throw conflict('not_paid', '会計が済んだ伝票だけ、支払い方法を直せます。')
  if (check.payment_method === method) return { paymentMethod: method }
  const nowIso = now.toISOString()
  const [upd] = await db.batch([
    db.prepare("UPDATE checks SET payment_method = ?, updated_at = ? WHERE id = ? AND status = 'paid'").bind(method, nowIso, check.id),
    auditStatement(db, actor, 'check.payment_method', { type: 'check', id: check.id }, { from: check.payment_method, to: method }, nowIso),
  ])
  if (!upd.meta.changes) throw conflict('not_paid', '会計が済んだ伝票だけ、支払い方法を直せます。')
  return { paymentMethod: method }
}
