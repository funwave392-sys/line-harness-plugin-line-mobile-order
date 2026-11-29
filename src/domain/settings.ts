import { badRequest } from '../lib/errors'
import { asObject } from '../lib/validate'

export type ServiceMode = 'dine_in' | 'takeout' | 'both'

export interface NotifyTemplate {
  enabled: boolean
  text: string
}

/** お店の設定。D1 の settings に key='config' の JSON で1行だけ持つ。 */
export interface StoreConfig {
  /** 最初の設定が済むまで null（お客さまは注文できない） */
  serviceMode: ServiceMode | null
  storeName: string
  /** 一時的に受付を止める（スタッフ画面のボタン） */
  orderingPaused: boolean
  /** 営業時間（日本時間 HH:MM）。closeTime < openTime なら日をまたぐ */
  openTime: string
  closeTime: string
  /** 店内のラストオーダー（null なら閉店まで） */
  lastOrderTime: string | null
  /** 定休日（0=日 … 6=土） */
  closedWeekdays: number[]
  takeout: {
    /** 受け取り時間の刻み（分） */
    slotMinutes: number
    /** 注文から受け取りまでの最短（分） */
    leadMinutes: number
    /** 1枠あたりの上限（0 = 上限なし） */
    maxOrdersPerSlot: number
  }
  /** 1回の注文で頼める数の合計の上限 */
  maxItemsPerOrder: number
  /** 会員カードへのポイント連携（環境変数の設定も必要） */
  pointsEnabled: boolean
  /** 「話して注文」（AIで聞き取り。1回ごとにAIの利用料が少しかかる） */
  voiceOrderEnabled: boolean
  /** お客さまへのLINE通知（L Harness経由。送るたびに通数を使う） */
  notify: {
    dineInAccepted: NotifyTemplate
    takeoutAccepted: NotifyTemplate
    takeoutReady: NotifyTemplate
  }
}

export const DEFAULT_CONFIG: StoreConfig = {
  serviceMode: null,
  storeName: 'お店',
  orderingPaused: false,
  openTime: '11:00',
  closeTime: '21:00',
  lastOrderTime: '20:30',
  closedWeekdays: [],
  takeout: { slotMinutes: 15, leadMinutes: 20, maxOrdersPerSlot: 5 },
  maxItemsPerOrder: 30,
  pointsEnabled: true,
  voiceOrderEnabled: false,
  notify: {
    dineInAccepted: { enabled: false, text: 'ご注文を受け付けました（注文番号 {orderNo}）。できあがりまで少々お待ちください。' },
    takeoutAccepted: {
      enabled: false,
      text: 'テイクアウトのご注文を受け付けました。\n注文番号：{orderNo}\n受け取り予定：{pickupTime}\n合計：{total}',
    },
    takeoutReady: {
      enabled: true,
      text: 'ご注文の商品ができあがりました。\n注文番号：{orderNo}\nお店でお名前か注文番号をお伝えください。',
    },
  },
}

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/

export async function getConfig(db: D1Database): Promise<StoreConfig> {
  const row = await db.prepare("SELECT value FROM settings WHERE key = 'config'").first<{ value: string }>()
  if (!row) return structuredClone(DEFAULT_CONFIG)
  try {
    return mergeConfig(DEFAULT_CONFIG, JSON.parse(row.value))
  } catch {
    return structuredClone(DEFAULT_CONFIG)
  }
}

/** 保存されている値を既定値に重ねる（項目が増えても古い設定で動く） */
function mergeConfig(base: StoreConfig, saved: Partial<StoreConfig>): StoreConfig {
  const out = structuredClone(base)
  Object.assign(out, saved)
  out.takeout = { ...base.takeout, ...(saved.takeout ?? {}) }
  out.notify = {
    dineInAccepted: { ...base.notify.dineInAccepted, ...(saved.notify?.dineInAccepted ?? {}) },
    takeoutAccepted: { ...base.notify.takeoutAccepted, ...(saved.notify?.takeoutAccepted ?? {}) },
    takeoutReady: { ...base.notify.takeoutReady, ...(saved.notify?.takeoutReady ?? {}) },
  }
  return out
}

function time(v: unknown, field: string, nullable = false): string | null {
  if (nullable && (v === null || v === '')) return null
  if (typeof v !== 'string' || !TIME_RE.test(v)) throw badRequest('invalid_' + field, `${field} は 09:30 のように入力してください。`)
  return v
}

function intIn(v: unknown, field: string, min: number, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    throw badRequest('invalid_' + field, `${field} は ${min}〜${max} の整数にしてください。`)
  }
  return v
}

function template(v: unknown, field: string): NotifyTemplate {
  const o = asObject(v)
  if (typeof o.enabled !== 'boolean') throw badRequest('invalid_' + field, `${field} のオン・オフが正しくありません。`)
  if (typeof o.text !== 'string' || o.text.trim().length === 0 || o.text.length > 1000) {
    throw badRequest('invalid_' + field, `${field} の文面は1〜1000文字にしてください。`)
  }
  return { enabled: o.enabled, text: o.text.trim() }
}

/** 管理画面からの更新。送られた項目だけ確かめて差し替える。 */
export function applyConfigPatch(current: StoreConfig, patch: Record<string, unknown>): StoreConfig {
  const next = structuredClone(current)
  if ('serviceMode' in patch) {
    if (!['dine_in', 'takeout', 'both'].includes(patch.serviceMode as string)) {
      throw badRequest('invalid_serviceMode', '営業の形は「店内のみ」「テイクアウトのみ」「両方」から選んでください。')
    }
    next.serviceMode = patch.serviceMode as ServiceMode
  }
  if ('storeName' in patch) {
    if (typeof patch.storeName !== 'string' || !patch.storeName.trim() || patch.storeName.length > 60) {
      throw badRequest('invalid_storeName', '店名は1〜60文字にしてください。')
    }
    next.storeName = patch.storeName.trim()
  }
  if ('orderingPaused' in patch) {
    if (typeof patch.orderingPaused !== 'boolean') throw badRequest('invalid_orderingPaused', '受付停止の値が正しくありません。')
    next.orderingPaused = patch.orderingPaused
  }
  if ('openTime' in patch) next.openTime = time(patch.openTime, '開店時刻')!
  if ('closeTime' in patch) next.closeTime = time(patch.closeTime, '閉店時刻')!
  if ('lastOrderTime' in patch) next.lastOrderTime = time(patch.lastOrderTime, 'ラストオーダー', true)
  if ('closedWeekdays' in patch) {
    const v = patch.closedWeekdays
    if (!Array.isArray(v) || v.some(d => !Number.isInteger(d) || d < 0 || d > 6)) {
      throw badRequest('invalid_closedWeekdays', '定休日が正しくありません。')
    }
    next.closedWeekdays = [...new Set(v as number[])].sort()
  }
  if ('takeout' in patch) {
    const t = asObject(patch.takeout)
    next.takeout = {
      slotMinutes: intIn(t.slotMinutes ?? current.takeout.slotMinutes, '受け取り時間の刻み', 5, 60),
      leadMinutes: intIn(t.leadMinutes ?? current.takeout.leadMinutes, '準備にかかる時間', 0, 240),
      maxOrdersPerSlot: intIn(t.maxOrdersPerSlot ?? current.takeout.maxOrdersPerSlot, '1枠あたりの上限', 0, 500),
    }
  }
  if ('maxItemsPerOrder' in patch) next.maxItemsPerOrder = intIn(patch.maxItemsPerOrder, '1回の注文の上限', 1, 200)
  if ('pointsEnabled' in patch) {
    if (typeof patch.pointsEnabled !== 'boolean') throw badRequest('invalid_pointsEnabled', 'ポイント連携の値が正しくありません。')
    next.pointsEnabled = patch.pointsEnabled
  }
  if ('voiceOrderEnabled' in patch) {
    if (typeof patch.voiceOrderEnabled !== 'boolean') throw badRequest('invalid_voiceOrderEnabled', '話して注文の値が正しくありません。')
    next.voiceOrderEnabled = patch.voiceOrderEnabled
  }
  if ('notify' in patch) {
    const n = asObject(patch.notify)
    if ('dineInAccepted' in n) next.notify.dineInAccepted = template(n.dineInAccepted, '店内の受付通知')
    if ('takeoutAccepted' in n) next.notify.takeoutAccepted = template(n.takeoutAccepted, 'テイクアウトの受付通知')
    if ('takeoutReady' in n) next.notify.takeoutReady = template(n.takeoutReady, 'できあがり通知')
  }
  return next
}

export function saveConfigStatement(db: D1Database, config: StoreConfig, nowIso: string): D1PreparedStatement {
  return db
    .prepare(
      "INSERT INTO settings (key, value, updated_at) VALUES ('config', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
    )
    .bind(JSON.stringify(config), nowIso)
}

export function allowsDineIn(c: StoreConfig): boolean {
  return c.serviceMode === 'dine_in' || c.serviceMode === 'both'
}

export function allowsTakeout(c: StoreConfig): boolean {
  return c.serviceMode === 'takeout' || c.serviceMode === 'both'
}

/** お客さまに見せてよい設定だけ */
export function publicConfig(c: StoreConfig) {
  return {
    serviceMode: c.serviceMode,
    storeName: c.storeName,
    orderingPaused: c.orderingPaused,
    openTime: c.openTime,
    closeTime: c.closeTime,
    lastOrderTime: c.lastOrderTime,
    closedWeekdays: c.closedWeekdays,
    maxItemsPerOrder: c.maxItemsPerOrder,
  }
}
