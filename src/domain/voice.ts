/**
 * 「話して注文」の後始末。AI の答えはそのまま信じず、ここでメニューと照らし合わせる。
 * 返すのは「カートに入れる候補」だけ。値段は画面の表示用で、注文のときはいつもどおりサーバーが計算し直す。
 */
import type { VoiceMenuItem, VoiceParseResult } from '../integrations/voice-order'
import { AppError } from '../lib/errors'
import type { menuForKind } from './menu'

type KindMenu = ReturnType<typeof menuForKind>

export const VOICE_TEXT_MAX = 300
/** お客さま1人あたり 1時間に使える回数 */
export const VOICE_PER_USER_PER_HOUR = 15
/** お店全体で 1日に使える回数（AI の利用料の上限の目安） */
export const VOICE_PER_STORE_PER_DAY = 1000

/** AI に任せず、言葉だけでも必ず拾う（AI が見落としても注意を出すため） */
const ALLERGY_RE = /アレルギ|あれるぎ|抜き|ぬき|抜いて|ぬいて|除いて|除去|食べられない|たべられない|苦手|にがて|入れないで|いれないで|控え|ひかえ|ヴィーガン|ビーガン|ベジタリアン|ハラール|グルテン|乳製品|なしで|無しで/

export function toVoiceMenu(menu: KindMenu): VoiceMenuItem[] {
  return menu.flatMap(c =>
    c.items.map(i => ({
      id: i.id,
      name: i.name,
      description: i.description,
      soldOut: i.soldOut || !i.availableNow,
      optionGroups: i.optionGroups.map(g => ({
        id: g.id,
        name: g.name,
        minSelect: g.minSelect,
        maxSelect: g.maxSelect,
        choices: g.choices.filter(ch => !ch.soldOut).map(ch => ({ id: ch.id, name: ch.name })),
      })),
    })),
  )
}

export interface VoiceSuggestion {
  heard: string
  lines: { menuItemId: string; quantity: number; choiceIds: string[]; needsOptions: boolean }[]
  unavailable: { name: string; reason: string }[]
  unmatched: string[]
  /** アレルギー・食材を抜く話が出たら、その言葉（空でなければ画面で注意を出し、確認のチェックを求める） */
  allergyMentions: string[]
}

function strList(v: unknown, max: number): string[] {
  if (!Array.isArray(v)) return []
  return v
    .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    .map(s => s.trim().slice(0, 60))
    .slice(0, max)
}

export function checkVoiceResult(text: string, menu: KindMenu, raw: VoiceParseResult): VoiceSuggestion {
  const items = new Map(menu.flatMap(c => c.items).map(i => [i.id, i]))
  const out: VoiceSuggestion = { heard: text, lines: [], unavailable: [], unmatched: strList(raw?.unmatched, 10), allergyMentions: strList(raw?.allergyMentions, 10) }
  const rawLines = Array.isArray(raw?.lines) ? raw.lines.slice(0, 20) : []
  for (const l of rawLines) {
    const item = typeof l?.menuItemId === 'string' ? items.get(l.menuItemId) : undefined
    if (!item) continue // メニューにないIDは捨てる
    if (item.soldOut || !item.availableNow) {
      if (!out.unavailable.some(u => u.name === item.name)) {
        out.unavailable.push({ name: item.name, reason: item.soldOut ? '売り切れ' : `${item.availableFrom ?? ''}〜${item.availableTo ?? ''}の販売` })
      }
      continue
    }
    const quantity = Number.isInteger(l.quantity) && l.quantity >= 1 ? Math.min(l.quantity, 20) : 1
    // その商品の、売り切れでない選択肢だけ残す。グループの上限を超えた分は落とす
    const wanted = new Set(Array.isArray(l.choiceIds) ? l.choiceIds.filter((x: unknown) => typeof x === 'string') : [])
    const choiceIds: string[] = []
    let needsOptions = false
    for (const g of item.optionGroups) {
      const picked = g.choices.filter(ch => !ch.soldOut && wanted.has(ch.id)).slice(0, g.maxSelect)
      choiceIds.push(...picked.map(ch => ch.id))
      if (picked.length < g.minSelect) needsOptions = true
    }
    out.lines.push({ menuItemId: item.id, quantity, choiceIds, needsOptions })
  }
  if (out.allergyMentions.length === 0) {
    // 区切り（、。など）ごとに見て、引っかかった部分をそのまま見せる
    const parts = text.split(/[、。,.!?！？\n]/).map(s => s.trim()).filter(s => ALLERGY_RE.test(s))
    out.allergyMentions.push(...parts.map(s => s.slice(0, 60)).slice(0, 5))
  }
  return out
}

async function bump(db: D1Database, key: string, windowMs: number, limit: number, now: Date): Promise<boolean> {
  const row = await db.prepare('SELECT window_started_at, count FROM usage_counters WHERE key = ?').bind(key).first<{ window_started_at: string; count: number }>()
  const inWindow = row && Date.parse(row.window_started_at) + windowMs > now.getTime()
  if (inWindow && row!.count >= limit) return false
  await db
    .prepare(
      `INSERT INTO usage_counters (key, window_started_at, count) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET window_started_at = excluded.window_started_at, count = excluded.count`,
    )
    .bind(key, inWindow ? row!.window_started_at : now.toISOString(), inWindow ? row!.count + 1 : 1)
    .run()
  return true
}

/** 使いすぎの確認。上限を超えたら 429 */
export async function takeVoiceQuota(db: D1Database, lineUserId: string, businessDay: string, now: Date): Promise<void> {
  if (!(await bump(db, `voice:store:${businessDay}`, 24 * 3600_000, VOICE_PER_STORE_PER_DAY, now))) {
    throw new AppError(429, 'voice_limit', 'いまは「話して注文」を使えません。メニューから選んでください。')
  }
  if (!(await bump(db, `voice:user:${lineUserId}`, 3600_000, VOICE_PER_USER_PER_HOUR, now))) {
    throw new AppError(429, 'voice_limit', '「話して注文」を続けて使いすぎています。少し時間をおくか、メニューから選んでください。')
  }
}
