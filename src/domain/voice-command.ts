/**
 * 管理画面の「声で指示」の後始末と実行。
 * - AI の答えはそのまま信じず、メニュー・設定と照らし合わせて「実行する内容」と説明文を作る
 * - 実行する内容には署名付きの確認コード（5分で切れる、1回だけ使える）を付け、オーナーが［実行する］を押したときだけ実行する
 * - 実行は Claude 連携（MCP）と同じ操作を使い、操作ログに残す
 */
import type { AppEnv } from '../env'
import { requireSecret } from '../env'
import type { RawCommand, VoiceCommandResult, VoiceCommandStore } from '../integrations/voice-command'
import { base64url, base64urlDecode, hmacSha256, timingSafeEqual } from '../lib/crypto'
import { AppError } from '../lib/errors'
import { findItem, TOOLS, ToolError, type ToolContext } from '../mcp/tools'
import type { Actor } from './audit'
import { loadMenu, type Category } from './menu'
import { applyConfigPatch, getConfig, type StoreConfig } from './settings'

export const VOICE_COMMAND_TEXT_MAX = 300
/** お店全体で 1日に使える回数（AI の利用料の上限の目安） */
export const VOICE_COMMAND_PER_DAY = 300
const MAX_ACTIONS = 10
const CONFIRM_SECONDS = 5 * 60
const WEEK = ['日', '月', '火', '水', '木', '金', '土']

/** 実行できる操作（お金が動く操作は入れない） */
const RUNNABLE = new Set(['set_sold_out', 'set_ordering_paused', 'set_business_hours'])

export interface VoiceAction {
  op: 'set_sold_out' | 'set_ordering_paused' | 'set_business_hours'
  args: Record<string, unknown>
  summary: string
  /** もうその状態になっている（押しても変わらない） */
  noChange?: boolean
}

export interface VoicePlan {
  heard: string
  actions: VoiceAction[]
  showOverview: boolean
  /** 操作にできなかったこと（理由つき） */
  problems: string[]
  token: string | null
}

export function toVoiceCommandStore(menu: Category[], config: StoreConfig): VoiceCommandStore {
  return {
    menu: menu.flatMap(c =>
      c.items.map(i => ({
        name: i.name,
        soldOut: i.soldOut,
        choices: i.optionGroups.flatMap(g => g.choices.map(ch => ({ name: ch.name, soldOut: ch.soldOut }))),
      })),
    ),
    orderingPaused: config.orderingPaused,
    openTime: config.openTime,
    closeTime: config.closeTime,
    lastOrderTime: config.lastOrderTime,
    closedWeekdays: config.closedWeekdays.map(d => WEEK[d]),
  }
}

const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim().slice(0, 60) : null)

function strList(v: unknown, max: number): string[] {
  return Array.isArray(v)
    ? v
        .filter((x): x is string => typeof x === 'string' && x.trim() !== '')
        .map(s => s.trim().slice(0, 80))
        .slice(0, max)
    : []
}

/** AI の答えを、メニュー・設定と照らし合わせて「実行する内容」にする */
export function checkVoiceCommands(text: string, menu: Category[], config: StoreConfig, raw: VoiceCommandResult): Omit<VoicePlan, 'token'> {
  const out: Omit<VoicePlan, 'token'> = {
    heard: text,
    actions: [],
    showOverview: false,
    problems: strList(raw?.unclear, 5).map(s => `「${s}」は、ここではできないか、分かりませんでした。`),
  }
  const commands = Array.isArray(raw?.commands) ? (raw.commands as RawCommand[]).slice(0, MAX_ACTIONS) : []
  const seen = new Set<string>()
  const push = (a: VoiceAction) => {
    const key = JSON.stringify([a.op, a.args])
    if (seen.has(key)) return
    seen.add(key)
    out.actions.push(a)
  }
  for (const c of commands) {
    if (!c || typeof c !== 'object') continue
    if (c.type === 'show_overview') {
      out.showOverview = true
    } else if (c.type === 'set_sold_out') {
      const name = strOrNull(c.item)
      if (!name || typeof c.sold_out !== 'boolean') continue
      let item
      try {
        item = findItem(menu, name)
      } catch (err) {
        if (err instanceof ToolError) {
          out.problems.push(err.message.replace(/list_menu で名前を確かめてください。/, 'メニューの名前を確かめてください。'))
          continue
        }
        throw err
      }
      const choiceName = strOrNull(c.option_choice)
      const label = c.sold_out ? '売り切れにします' : '販売中に戻します'
      if (choiceName) {
        const all = item.optionGroups.flatMap(g => g.choices)
        const exact = all.filter(ch => ch.name === choiceName)
        const hits = exact.length ? exact : all.filter(ch => ch.name.includes(choiceName))
        if (hits.length !== 1) {
          out.problems.push(`「${item.name}」の選択肢「${choiceName}」が${hits.length ? '複数あります' : '見つかりません'}。`)
          continue
        }
        push({
          op: 'set_sold_out',
          args: {
            item: item.id,
            option_choice: hits[0].name,
            sold_out: c.sold_out,
          },
          summary: `「${item.name}」の「${hits[0].name}」を${label}`,
          ...(hits[0].soldOut === c.sold_out ? { noChange: true } : {}),
        })
      } else {
        push({
          op: 'set_sold_out',
          args: { item: item.id, sold_out: c.sold_out },
          summary: `「${item.name}」を${label}`,
          ...(item.soldOut === c.sold_out ? { noChange: true } : {}),
        })
      }
    } else if (c.type === 'set_ordering_paused') {
      if (typeof c.paused !== 'boolean') continue
      push({
        op: 'set_ordering_paused',
        args: { paused: c.paused },
        summary: c.paused ? 'LINEからの注文の受付を止めます（スタッフの入力はできます）' : 'LINEからの注文の受付を再開します',
        ...(config.orderingPaused === c.paused ? { noChange: true } : {}),
      })
    } else if (c.type === 'set_business_hours') {
      const args: Record<string, unknown> = {}
      const patch: Record<string, unknown> = {}
      const parts: string[] = []
      const open = strOrNull(c.open_time)
      const close = strOrNull(c.close_time)
      if (open) ((args.open_time = open), (patch.openTime = open))
      if (close) ((args.close_time = close), (patch.closeTime = close))
      if (open || close) parts.push(`営業時間を ${open ?? config.openTime}〜${close ?? config.closeTime}`)
      if (typeof c.last_order_time === 'string') {
        const lo = c.last_order_time.trim()
        args.last_order_time = lo
        patch.lastOrderTime = lo === '' ? null : lo
        parts.push(lo === '' ? 'ラストオーダーを「閉店まで」' : `ラストオーダーを ${lo}`)
      }
      if (Array.isArray(c.closed_weekdays)) {
        const days = c.closed_weekdays.map(d => String(d).replace('曜日', '').replace('曜', '').trim())
        const idx = days.map(d => WEEK.indexOf(d))
        if (idx.some(i => i < 0)) {
          out.problems.push(`曜日「${days.filter((_, k) => idx[k] < 0).join('、')}」が分かりません。`)
          continue
        }
        args.closed_weekdays = days
        patch.closedWeekdays = idx
        parts.push(days.length ? `定休日を ${days.join('・')}曜日` : '定休日を「なし」')
      }
      if (parts.length === 0) continue
      try {
        applyConfigPatch(config, patch)
      } catch (err) {
        if (err instanceof AppError) {
          out.problems.push(err.message)
          continue
        }
        throw err
      }
      push({
        op: 'set_business_hours',
        args,
        summary: `${parts.join('、')}に変えます`,
      })
    }
  }
  return out
}

// ---- 確認コード ----

function canonical(actorId: string, actions: { op: string; summary: string; args: Record<string, unknown> }[]) {
  return JSON.stringify([
    actorId,
    actions.map(a => [
      a.op,
      a.summary,
      Object.keys(a.args)
        .sort()
        .map(k => [k, a.args[k]]),
    ]),
  ])
}

export async function issueVoiceToken(env: AppEnv, actor: Actor, actions: VoiceAction[], now: Date): Promise<string> {
  const exp = Math.floor(now.getTime() / 1000) + CONFIRM_SECONDS
  const sig = base64url((await hmacSha256(requireSecret(env, 'SESSION_SECRET'), `voice-cmd:${exp}:${canonical(actor.id, actions)}`)).slice(0, 16))
  return `${exp}.${sig}`
}

async function verifyVoiceToken(
  env: AppEnv,
  actor: Actor,
  actions: { op: string; summary: string; args: Record<string, unknown> }[],
  token: string,
  now: Date,
) {
  const m = /^(\d{10})\.([A-Za-z0-9_-]{22})$/.exec(token)
  if (!m || Number(m[1]) * 1000 <= now.getTime()) return false
  const expected = (await hmacSha256(requireSecret(env, 'SESSION_SECRET'), `voice-cmd:${m[1]}:${canonical(actor.id, actions)}`)).slice(0, 16)
  let given: Uint8Array
  try {
    given = base64urlDecode(m[2])
  } catch {
    return false
  }
  return timingSafeEqual(expected, given)
}

/** 1日に使える回数。超えたら 429 */
export async function takeVoiceCommandQuota(db: D1Database, businessDay: string): Promise<void> {
  const r = await db
    .prepare(
      `INSERT INTO usage_counters (key, window_started_at, count) VALUES (?, ?, 1)
       ON CONFLICT(key) DO UPDATE SET count = count + 1 WHERE count < ?`,
    )
    .bind(`voicecmd:store:${businessDay}`, businessDay, VOICE_COMMAND_PER_DAY)
    .run()
  if (!r.meta.changes) throw new AppError(429, 'voice_limit', '今日の「声で指示」の回数の上限に達しました。画面から操作してください。')
}

export interface VoiceRunResult {
  summary: string
  ok: boolean
  message?: string
}

/** 確認コードを確かめてから、決まった操作だけを順に実行する */
export async function runVoiceActions(ctx: ToolContext, body: unknown): Promise<VoiceRunResult[]> {
  const o = (body ?? {}) as Record<string, unknown>
  const token = typeof o.token === 'string' ? o.token : ''
  const list = Array.isArray(o.actions) ? o.actions.slice(0, MAX_ACTIONS + 1) : []
  if (list.length === 0 || list.length > MAX_ACTIONS) throw new AppError(400, 'bad_request', '実行する内容がありません。')
  const actions = list.map(a => {
    const x = (a ?? {}) as Record<string, unknown>
    if (typeof x.op !== 'string' || !RUNNABLE.has(x.op) || !x.args || typeof x.args !== 'object' || Array.isArray(x.args)) {
      throw new AppError(400, 'bad_request', '実行できない内容が含まれています。')
    }
    return {
      op: x.op,
      args: x.args as Record<string, unknown>,
      summary: typeof x.summary === 'string' ? x.summary.slice(0, 200) : x.op,
    }
  })
  if (!(await verifyVoiceToken(ctx.env, ctx.actor, actions, token, ctx.now))) {
    throw new AppError(409, 'voice_expired', '確認の期限（5分）が切れたか、内容が変わっています。もう一度話してください。')
  }
  // 同じ確認コードでは1回だけ（二重押し・やり直しで同じ操作が重ならないように）
  const used = await ctx.db
    .prepare('INSERT INTO usage_counters (key, window_started_at, count) VALUES (?, ?, 1) ON CONFLICT(key) DO NOTHING')
    .bind(`voicecmd:used:${token}`, ctx.now.toISOString())
    .run()
  if (!used.meta.changes) throw new AppError(409, 'voice_used', 'この内容はもう実行しました。')

  const results: VoiceRunResult[] = []
  for (const a of actions) {
    const tool = TOOLS.find(t => t.name === a.op)!
    try {
      await tool.run(ctx, a.args)
      results.push({ summary: a.summary, ok: true })
    } catch (err) {
      if (err instanceof ToolError || err instanceof AppError) results.push({ summary: a.summary, ok: false, message: err.message })
      else throw err
    }
  }
  return results
}

export async function planContext(db: D1Database) {
  const [menu, config] = await Promise.all([loadMenu(db, false), getConfig(db)])
  return { menu, config }
}
