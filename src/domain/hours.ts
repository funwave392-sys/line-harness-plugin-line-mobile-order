import { businessDate, hhmmToMinutes, jstClock, jstToDate, minutesToHhmm } from '../lib/time'
import { allowsDineIn, allowsTakeout, type StoreConfig } from './settings'

export interface BusinessWindow {
  date: string
  closedDay: boolean
  open: Date
  close: Date
  lastOrder: Date
}

/** 営業日（朝5時切り替え）の開店・閉店・ラストオーダー。閉店が開店より前なら翌日の時刻。 */
export function businessWindow(config: StoreConfig, now: Date): BusinessWindow {
  const date = businessDate(now)
  const openMin = hhmmToMinutes(config.openTime)
  let closeMin = hhmmToMinutes(config.closeTime)
  if (closeMin <= openMin) closeMin += 1440
  let loMin = config.lastOrderTime ? hhmmToMinutes(config.lastOrderTime) : closeMin
  if (loMin < openMin) loMin += 1440
  if (loMin > closeMin) loMin = closeMin
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay()
  return {
    date,
    closedDay: config.closedWeekdays.includes(weekday),
    open: jstToDate(date, openMin),
    close: jstToDate(date, closeMin),
    lastOrder: jstToDate(date, loMin),
  }
}

export type Availability = { ok: true } | { ok: false; reason: string }

/** 店内で今注文できるか */
export function dineInAvailability(config: StoreConfig, now: Date): Availability {
  if (!config.serviceMode) return { ok: false, reason: 'お店の準備中です。' }
  if (!allowsDineIn(config)) return { ok: false, reason: 'このお店は店内での注文を受け付けていません。' }
  if (config.orderingPaused) return { ok: false, reason: 'ただいま注文の受付を止めています。スタッフにお声がけください。' }
  const w = businessWindow(config, now)
  if (w.closedDay) return { ok: false, reason: '本日は定休日です。' }
  if (now < w.open) return { ok: false, reason: `営業時間は ${config.openTime} からです。` }
  if (now >= w.lastOrder) return { ok: false, reason: 'ラストオーダーの時間を過ぎました。' }
  return { ok: true }
}

export interface PickupSlot {
  at: string
  label: string
  remaining: number | null
}

/** テイクアウトの受け取り時間の候補（その営業日だけ）。counts は時刻ISO → 予約済みの数 */
export function takeoutSlots(config: StoreConfig, now: Date, counts: Map<string, number>): PickupSlot[] {
  const w = businessWindow(config, now)
  if (w.closedDay) return []
  const step = config.takeout.slotMinutes * 60_000
  const earliest = Math.max(w.open.getTime(), now.getTime() + config.takeout.leadMinutes * 60_000)
  // 刻みに合わせて切り上げ（開店時刻を基準にする）
  const base = w.open.getTime()
  let t = base + Math.ceil((earliest - base) / step) * step
  const out: PickupSlot[] = []
  while (t <= w.close.getTime() && out.length < 200) {
    const at = new Date(t).toISOString()
    const used = counts.get(at) ?? 0
    const remaining = config.takeout.maxOrdersPerSlot > 0 ? Math.max(config.takeout.maxOrdersPerSlot - used, 0) : null
    out.push({ at, label: minutesToHhmm(jstClock(new Date(t)).minutes), remaining })
    t += step
  }
  return out
}

/** テイクアウトの注文をいま受け付けられるか（受け取り時間の候補が残っているか） */
export function takeoutAvailability(config: StoreConfig, now: Date): Availability {
  if (!config.serviceMode) return { ok: false, reason: 'お店の準備中です。' }
  if (!allowsTakeout(config)) return { ok: false, reason: 'このお店はテイクアウトを受け付けていません。' }
  if (config.orderingPaused) return { ok: false, reason: 'ただいま注文の受付を止めています。' }
  const w = businessWindow(config, now)
  if (w.closedDay) return { ok: false, reason: '本日は定休日です。' }
  if (takeoutSlots(config, now, new Map()).length === 0) return { ok: false, reason: '本日のテイクアウトの受付は終了しました。' }
  return { ok: true }
}

/** 商品の販売時間帯（日本時間 HH:MM。片方だけ・両方なしは終日）に、その時刻が入っているか */
export function withinItemHours(from: string | null, to: string | null, at: Date): boolean {
  if (!from && !to) return true
  const m = jstClock(at).minutes
  const f = from ? hhmmToMinutes(from) : 0
  const t = to ? hhmmToMinutes(to) : 1440
  return f <= t ? m >= f && m < t : m >= f || m < t
}
