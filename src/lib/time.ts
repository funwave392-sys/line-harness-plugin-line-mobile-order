const JST_OFFSET_MS = 9 * 60 * 60 * 1000

/** 日本時間の日付 YYYY-MM-DD */
export function jstDate(d: Date): string {
  return new Date(d.getTime() + JST_OFFSET_MS).toISOString().slice(0, 10)
}


export function addMinutesIso(d: Date, minutes: number): string {
  return new Date(d.getTime() + minutes * 60_000).toISOString()
}

/** "HH:MM" → 0:00 からの分 */
export function hhmmToMinutes(s: string): number {
  const [h, m] = s.split(':').map(Number)
  return h * 60 + m
}

export function minutesToHhmm(min: number): string {
  const m = ((min % 1440) + 1440) % 1440
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
}

/** 日本時間の 0:00 からの分と曜日（0=日） */
export function jstClock(d: Date): { date: string; minutes: number; weekday: number } {
  const j = new Date(d.getTime() + JST_OFFSET_MS)
  return { date: j.toISOString().slice(0, 10), minutes: j.getUTCHours() * 60 + j.getUTCMinutes(), weekday: j.getUTCDay() }
}

/** 日本時間の日付と 0:00 からの分 → UTC の Date */
export function jstToDate(date: string, minutes: number): Date {
  return new Date(Date.parse(`${date}T00:00:00Z`) - JST_OFFSET_MS + minutes * 60_000)
}

/** 営業日。日本時間の朝5時で切り替える（深夜営業でも同じ日の伝票番号が続く）。 */
export function businessDate(d: Date): string {
  return jstDate(new Date(d.getTime() - 5 * 3600_000))
}
